import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { counts, getGuildSettings, setWaitingMessage, waitingMembers, type Counts, type Member } from './db/store.js';
import { fetchRoom } from './rooms.js';
import type { Settings } from './settings.js';

/** What a waiting room shows: how many people have signed up, and what happens next. */
export function renderWaiting(member: Member, settings: Settings, totals: Counts): string {
  const lines = [`**Waiting room.** You are signed up as **${member.nickname}**.`];
  if (totals.pods > 0) {
    lines.push(
      `**${totals.waiting} of ${settings.podSize}** people are waiting for the next pod. ` +
        'A seat that frees up in a running pod may reach you sooner.',
    );
  } else if (totals.signedUp < settings.podsOpenAt) {
    lines.push(`**${totals.signedUp} of ${settings.podsOpenAt}** people have signed up. Pods open when everyone has arrived.`);
  } else {
    lines.push(`**${totals.signedUp}** people have signed up. Pods are about to open.`);
  }
  lines.push('This room becomes your pod. Until then it stays quiet.');
  return lines.join('\n');
}

/**
 * Bring the count up to date in every waiting room. Call it whenever the number of people
 * signed up or waiting changes.
 */
export async function refreshWaitingRooms(guild: Guild, db: Db): Promise<void> {
  const { settings } = await getGuildSettings(db, guild.id);
  const totals = await counts(db, guild.id);
  // One room failing must not leave the others showing an old number.
  const outcomes = await Promise.allSettled(
    (await waitingMembers(db, guild.id)).map(async (member) => {
      const room = await fetchRoom(guild, member.roomChannelId);
      if (!room) return;
      const content = renderWaiting(member, settings, totals);
      if (member.waitingMessageId) {
        const edited = await room.messages.edit(member.waitingMessageId, { content }).catch(() => null);
        if (edited) return;
      }
      const posted = await room.send({ content, allowedMentions: { parse: [] } });
      await setWaitingMessage(db, member.id, posted.id);
    }),
  );
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') console.error('Could not update a waiting room:', outcome.reason);
  }
}
