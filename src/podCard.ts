import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { podName, podRoster, setCardMessage, setWaitingMessage, type PodMate } from './db/store.js';
import { podChannelName, podTitle } from './podNames.js';
import { fetchRoom } from './rooms.js';
import { BLOCK_EMOJI, REPORT_EMOJI } from './safety.js';
import { formatDuration } from './voice.js';

/** The pinned message that shows a member who is in their pod and when each last spoke. */
export function renderPodCard(
  name: string,
  roster: PodMate[],
  viewerMemberId: number,
  noteCapSeconds: number,
): string {
  const lines = roster.map((mate) => {
    const you = mate.memberId === viewerMemberId ? ' (you)' : '';
    // Discord turns <t:…:R> into "3 hours ago" and keeps it current on its own.
    const spoke = mate.lastNoteAt ? `last note <t:${Math.floor(mate.lastNoteAt.getTime() / 1000)}:R>` : 'no notes yet';
    return `- **${mate.nickname}**${you} · ${spoke}${mate.inactive ? ' · **inactive**' : ''}`;
  });
  return [
    `**${podTitle(name)}**`,
    ...lines,
    '',
    `Hold the microphone button to record a voice note of up to ${formatDuration(noteCapSeconds)}. ` +
      'Everyone above hears it, and you hear theirs here. Typed messages are removed.',
    `React to a note with ${REPORT_EMOJI} to report it to staff, or ${BLOCK_EMOJI} to stop hearing that person. Nobody in your pod sees either.`,
    'To report a member, use your front desk.',
  ].join('\n');
}

/**
 * Bring every member's pod card up to date. A member seeing their pod for the first time has
 * their waiting room turned into the pod's room: it takes the pod's name, the waiting count
 * goes, and the card is posted and pinned.
 */
export async function refreshPodCards(guild: Guild, db: Db, podId: number, noteCapSeconds: number): Promise<void> {
  const name = await podName(db, podId);
  const roster = await podRoster(db, podId);
  // A room that cannot be updated must not stop the cards in the other rooms.
  const outcomes = await Promise.allSettled(
    roster.map(async (mate) => {
      const room = await fetchRoom(guild, mate.roomChannelId);
      if (!room) return;
      const card = { content: renderPodCard(name, roster, mate.memberId, noteCapSeconds), allowedMentions: { parse: [] } };
      if (mate.cardMessageId) {
        const edited = await room.messages.edit(mate.cardMessageId, card).catch(() => null);
        if (edited) return;
      }
      if (room.name !== podChannelName(name)) await room.setName(podChannelName(name)).catch(() => undefined);
      if (mate.waitingMessageId) {
        await room.messages.delete(mate.waitingMessageId).catch(() => undefined);
        await setWaitingMessage(db, mate.memberId, null);
      }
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
