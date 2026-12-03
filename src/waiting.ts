import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type Guild } from 'discord.js';
import type { Db } from './db/client.js';
import {
  counts,
  getGuildSettings,
  hasLaunched,
  podlessMembers,
  setWaitingMessage,
  type Counts,
  type Member,
} from './db/store.js';
import { fetchRoom } from './rooms.js';
import type { Settings } from './settings.js';

export const BACK_BUTTON = 'waiting:back';

/** Days without a voice note before a member is moved to the waiting room. */
export const INACTIVE_AFTER_DAYS = 5;

/**
 * What a waiting room shows: how many people are waiting, and what happens next.
 * `launched` says whether the first pods have opened; after that a new pod forms by itself.
 */
export function renderWaiting(member: Member, settings: Settings, totals: Counts, launched: boolean): string {
  if (member.inactive) {
    return [
      `**Waiting room.** You were moved here after ${INACTIVE_AFTER_DAYS} days without a voice note.`,
      'Press **I’m back** when you are ready. You will join a pod that needs someone, or the next new pod.',
    ].join('\n');
  }
  const lines = [`**Waiting room.** You are signed up as **${member.nickname}**.`];
  if (launched) {
    lines.push(
      `**${totals.waiting} of ${settings.podSize}** people are waiting for the next pod. ` +
        'It opens by itself when it is full, and a seat that frees up in a running pod may reach you sooner.',
    );
  } else if (totals.signedUp < settings.podsOpenAt) {
    lines.push(
      `**${totals.signedUp} of ${settings.podsOpenAt}** people have signed up. Pods open by themselves when the last one arrives.`,
    );
  } else {
    lines.push(`**${totals.signedUp}** people have signed up. Pods are about to open.`);
  }
  lines.push('This room becomes your pod. Until then it stays quiet.');
  return lines.join('\n');
}

function backButton() {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(BACK_BUTTON).setLabel('I’m back').setStyle(ButtonStyle.Primary),
  );
}

/**
 * Bring every waiting room up to date. Call it whenever the number of people signed up or
 * waiting changes, or someone is moved into or out of the waiting room.
 */
export async function refreshWaitingRooms(guild: Guild, db: Db): Promise<void> {
  const { settings } = await getGuildSettings(db, guild.id);
  const totals = await counts(db, guild.id);
  const launched = await hasLaunched(db, guild.id);
  // One room failing must not leave the others showing an old number.
  const outcomes = await Promise.allSettled(
    (await podlessMembers(db, guild.id)).map(async (member) => {
      const room = await fetchRoom(guild, member.roomChannelId);
      if (!room) return;
      const message = {
        content: renderWaiting(member, settings, totals, launched),
        components: member.inactive ? [backButton()] : [],
        allowedMentions: { parse: [] },
      };
      if (member.waitingMessageId) {
        const edited = await room.messages.edit(member.waitingMessageId, message).catch(() => null);
        if (edited) return;
      }
      const posted = await room.send(message);
      await setWaitingMessage(db, member.id, posted.id);
    }),
  );
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') console.error('Could not update a waiting room:', outcome.reason);
  }
}
