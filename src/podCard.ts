import type { Guild, TextChannel } from 'discord.js';
import type { Db } from './db/client.js';
import { podRoster, setCardMessage, type PodMate } from './db/store.js';
import { fetchRoom } from './rooms.js';
import { BLOCK_EMOJI, REPORT_EMOJI } from './safety.js';
import { formatDuration } from './voice.js';

/** What a pod room says before its member has a pod. */
export const POD_ROOM_PLACEHOLDER =
  'This is your pod room. It is quiet until your pod opens; then your pod-mates’ voice notes appear here, and you record yours here.';

/** Take the "not open yet" message out of a room, now that it is no longer true. */
async function clearPlaceholder(room: TextChannel): Promise<void> {
  const recent = await room.messages.fetch({ limit: 20 }).catch(() => null);
  for (const message of recent?.values() ?? []) {
    if (message.author.id === room.client.user.id && message.content === POD_ROOM_PLACEHOLDER) {
      await message.delete().catch(() => undefined);
    }
  }
}

/** The pinned message that shows a member who is in their pod and when each last spoke. */
export function renderPodCard(roster: PodMate[], viewerMemberId: number, noteCapSeconds: number): string {
  const lines = roster.map((mate) => {
    const you = mate.memberId === viewerMemberId ? ' (you)' : '';
    // Discord turns <t:…:R> into "3 hours ago" and keeps it current on its own.
    const spoke = mate.lastNoteAt ? `last note <t:${Math.floor(mate.lastNoteAt.getTime() / 1000)}:R>` : 'no notes yet';
    return `- **${mate.podName}**${you} · ${spoke}${mate.inactive ? ' · **inactive**' : ''}`;
  });
  return [
    '**Your pod**',
    ...lines,
    '',
    `Hold the microphone button to record a voice note of up to ${formatDuration(noteCapSeconds)}. ` +
      'Everyone above hears it, and you hear theirs here. Typed messages are removed.',
    `React to a note with ${REPORT_EMOJI} to report it to staff, or ${BLOCK_EMOJI} to stop hearing that person. Nobody in your pod sees either.`,
    'To request a pod call or report a member, use your front desk.',
  ].join('\n');
}

/** Bring every member's pod card up to date, posting and pinning a new one where it is missing. */
export async function refreshPodCards(guild: Guild, db: Db, podId: number, noteCapSeconds: number): Promise<void> {
  const roster = await podRoster(db, podId);
  // A room that cannot be updated must not stop the cards in the other rooms.
  const outcomes = await Promise.allSettled(
    roster.map(async (mate) => {
      const room = await fetchRoom(guild, mate.roomChannelId);
      if (!room) return;
      const card = { content: renderPodCard(roster, mate.memberId, noteCapSeconds), allowedMentions: { parse: [] } };
      if (mate.cardMessageId) {
        const edited = await room.messages.edit(mate.cardMessageId, card).catch(() => null);
        if (edited) return;
      }
      await clearPlaceholder(room);
      const posted = await room.send(card);
      // Pinning is a nicety; the card still works if Discord refuses it.
      await posted.pin().catch(() => undefined);
      await setCardMessage(db, mate.seatId, posted.id);
    }),
  );
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') console.error(`Pod ${podId}: could not update a pod card:`, outcome.reason);
  }
}
