import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { blockedWith, copiesOf, memberById, podRoster, recordNote, recordedMessages, setHelloNote, type NoteCopy } from './db/store.js';
import { loadNote } from './history.js';
import { avatarUrl } from './nicknames.js';
import { fetchRoom } from './rooms.js';
import { sendVoiceNote } from './webhooks.js';

/**
 * The hello: a short voice note someone can record in their waiting room. It is not needed to
 * join. Each pod they join is played it straight away, under their name, as if they had just
 * said it there, so they do not arrive as a silent name.
 */

/**
 * Play a member's hello to the pod they have just joined. It becomes a voice note of theirs in
 * that pod like any other. Returns false if they have no hello, or its audio can no longer be found.
 */
export async function shareHello(guild: Guild, db: Db, podId: number, memberId: number, now: Date = new Date()): Promise<boolean> {
  const member = await memberById(db, memberId);
  const roster = await podRoster(db, podId);
  const seat = roster.find((mate) => mate.memberId === memberId);
  if (!member?.hello || member.nickname === null || member.avatar === null || !seat) return false;
  const { hello } = member;

  // The recording itself, or failing that a copy an earlier pod heard.
  const original: NoteCopy = { channelId: hello.channelId, messageId: hello.messageId };
  const audio = await loadNote(guild, [original, ...(hello.noteId ? await copiesOf(db, hello.noteId) : [])]);
  if (!audio) return false;

  const blocked = await blockedWith(db, memberId);
  const identity = { username: member.nickname, avatarURL: avatarUrl(member.avatar) };
  const outcomes = await Promise.allSettled(
    roster
      .filter((mate) => mate.memberId !== memberId && mate.roomChannelId !== null && !blocked.has(mate.memberId))
      .map(async (mate): Promise<NoteCopy> => {
        const room = await fetchRoom(guild, mate.roomChannelId);
        if (!room) throw new Error(`Room for member ${mate.memberId} is missing.`);
        return { channelId: room.id, messageId: await sendVoiceNote(room, identity, audio) };
      }),
  );
  const delivered = outcomes.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []));
  const failed = outcomes.length - delivered.length;
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') console.error(`Pod ${podId}: a hello was not delivered to one room:`, outcome.reason);
  }

  // Their own recording counts as a copy too, the first time it is shared from the room it is still in.
  const own = hello.channelId === seat.roomChannelId && (await recordedMessages(db, [hello.messageId])).size === 0 ? [original] : [];
  const noteId = await recordNote(
    db,
    { podId, seatId: seat.seatId, memberId, seconds: hello.seconds, failed, sentAt: now, delivered: delivered.length },
    [...own, ...delivered],
  );
  await setHelloNote(db, memberId, noteId);
  return true;
}
