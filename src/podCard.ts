import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { podName, podRoster, setCardMessage, setWaitingMessage, type PodMate } from './db/store.js';
import { podChannelName, podTitle } from './podNames.js';
import { fetchRoom } from './rooms.js';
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
    return `- **${mate.nickname}**${you} · ${spoke}`;
  });
  return [
    `**${podTitle(name)}**`,
    ...lines,
    '',
    `Hold the microphone button to record a voice note of up to ${formatDuration(noteCapSeconds)}. ` +
      'Everyone above hears it, and you hear theirs here. Typed messages are removed.',
    'How to react to a note, mute someone or report someone is pinned at your front desk.',
  ].join('\n');
}

/**
 * Bring every member's pod card up to date. A member seeing their pod for the first time has
 * their waiting room turned into the pod's room: it takes the pod's number as its name and
 * description, the waiting count goes, and the card is posted and pinned.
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
      // One edit for both, because Discord allows a channel only two of these in ten minutes.
      if (room.name !== podChannelName(name) || room.topic !== podTitle(name)) {
        await room.edit({ name: podChannelName(name), topic: podTitle(name) }).catch(() => undefined);
      }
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
