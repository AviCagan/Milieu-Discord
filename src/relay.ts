import type {
  Client,
  Message,
  MessageReaction,
  PartialMessageReaction,
  PartialUser,
  User,
} from 'discord.js';
import type { Db } from './db/client.js';
import {
  blockedWith,
  getGuildSettings,
  memberByRoom,
  openSeat,
  otherCopies,
  podRoster,
  recordNote,
  type NoteCopy,
} from './db/store.js';
import { memberSpoke } from './habit.js';
import { refreshPodCards } from './podCard.js';
import { avatarUrl } from './nicknames.js';
import { fetchRoom } from './rooms.js';
import { exceedsCap, formatDuration, isVoiceNote, noteInfo } from './voice.js';
import { download, sendVoiceNote } from './webhooks.js';

const NOTICE_LIFETIME_MS = 12_000;

/** Tell a member something in their own room, then clear it so the room stays voice-only. */
async function notice(message: Message<true>, text: string): Promise<void> {
  const sent = await message.channel.send({ content: text, allowedMentions: { parse: [] } });
  // unref: a pending clean-up must not keep the process alive at shutdown.
  setTimeout(() => void sent.delete().catch(() => undefined), NOTICE_LIFETIME_MS).unref();
}

/**
 * Handle a message posted in a member's room: remove anything that is not a voice note, and
 * copy a voice note into every pod-mate's room as a voice note under the sender's nickname.
 */
export async function handleRoomMessage(message: Message, db: Db): Promise<void> {
  if (!message.inGuild() || message.author.bot || message.webhookId) return;
  const member = await memberByRoom(db, message.channelId);
  // Only the room's own member is handled. Staff who can see the room are left alone.
  if (!member || member.userId !== message.author.id) return;

  if (!isVoiceNote(message)) {
    await message.delete().catch(() => undefined);
    await notice(message, 'This room is voice notes only. Hold the microphone button to record one.');
    return;
  }

  const seat = await openSeat(db, member.id);
  if (!seat || member.nickname === null || member.avatar === null) {
    await message.delete().catch(() => undefined);
    await notice(
      message,
      member.signedUp
        ? 'Your pod has not opened yet. Voice notes will work here as soon as it does.'
        : 'Press **Get started** above to sign up first.',
    );
    return;
  }

  const info = noteInfo(message);
  if (!info) {
    await notice(message, 'That note arrived without its audio details, so it was not passed on. Please try again.');
    return;
  }
  const { settings } = await getGuildSettings(db, message.guildId);
  if (exceedsCap(info.durationSeconds, settings.noteCapSeconds)) {
    await message.delete().catch(() => undefined);
    await notice(
      message,
      `That note was ${formatDuration(info.durationSeconds)}. The limit is ` +
        `${formatDuration(settings.noteCapSeconds)}, so it was not passed on.`,
    );
    return;
  }

  const roster = await podRoster(db, seat.podId);
  const blocked = await blockedWith(db, member.id);
  const targets = roster.filter(
    (mate) => mate.memberId !== member.id && mate.roomChannelId !== null && !blocked.has(mate.memberId),
  );
  let data: Buffer;
  try {
    data = await download(info.url);
  } catch (error) {
    // Without the audio nothing can be passed on, and the sender must not think it was.
    console.error(`Pod ${seat.podId}: could not fetch a note's audio:`, error);
    await notice(message, 'That note could not be delivered. Please try again in a moment.');
    return;
  }
  const audio = { data, durationSeconds: info.durationSeconds, waveform: info.waveform };
  const identity = { username: member.nickname, avatarURL: avatarUrl(member.avatar) };

  // A failure in one room must not stop the note reaching the others.
  const outcomes = await Promise.allSettled(
    targets.map(async (mate): Promise<NoteCopy> => {
      const room = await fetchRoom(message.guild, mate.roomChannelId);
      if (!room) throw new Error(`Room for member ${mate.memberId} is missing.`);
      return { channelId: room.id, messageId: await sendVoiceNote(room, identity, audio) };
    }),
  );
  const delivered = outcomes.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []));
  const failures = outcomes.flatMap((outcome) => (outcome.status === 'rejected' ? [outcome.reason] : []));
  for (const reason of failures) console.error(`Pod ${seat.podId}: a note was not delivered to one room:`, reason);

  await recordNote(
    db,
    {
      podId: seat.podId,
      seatId: seat.seatId,
      memberId: member.id,
      seconds: info.durationSeconds,
      failed: failures.length,
      sentAt: message.createdAt,
    },
    [{ channelId: message.channelId, messageId: message.id }, ...delivered],
  );

  // Speaking again clears any nudges.
  await memberSpoke(db, seat.seatId);

  if (targets.length > 0 && delivered.length === 0) {
    await notice(message, 'That note could not be delivered. Please try again in a moment.');
  }
  await refreshPodCards(message.guild, db, seat.podId, settings.noteCapSeconds);
}

/** Copy a standard emoji reaction onto every other copy of the same note. */
export async function mirrorReaction(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser,
  db: Db,
  client: Client,
): Promise<void> {
  // Custom emoji belong to other servers and cannot be mirrored reliably, so only standard ones cross.
  if (user.id === client.user?.id || reaction.emoji.id !== null || reaction.emoji.name === null) return;
  for (const copy of await otherCopies(db, reaction.message.id)) {
    const channel = await client.channels.fetch(copy.channelId).catch(() => null);
    if (!channel?.isTextBased()) continue;
    // The mirrored reaction is the bot's own, so it shows without saying who left it.
    await channel.messages.react(copy.messageId, reaction.emoji.name).catch(() => undefined);
  }
}
