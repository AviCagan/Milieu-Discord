import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { hasLaunched, podlessMembers, setWaitingMessage, type Member } from './db/store.js';
import { fetchRoom } from './rooms.js';

export const BACK_BUTTON = 'waiting:back';

/** Days without a voice note before a member is moved to the waiting room. */
export const INACTIVE_AFTER_DAYS = 3;
/** Days someone has to sign up after joining the server, before they are removed from it. */
export const SIGN_UP_WITHIN_DAYS = 3;

/**
 * What a waiting room shows. It gives no numbers: members are not told how many people have
 * signed up or how many are needed. `launched` says whether the first pods have opened.
 */
export function renderWaiting(member: Member, launched: boolean): string {
  if (member.inactive) {
    return [
      `**Waiting room.** You were moved here after ${INACTIVE_AFTER_DAYS} days without a voice note.`,
      'Press **I’m back** when you are ready. You will join a pod that needs someone, or the next new pod.',
    ].join('\n');
  }
  return [
    `**Waiting room.** You are signed up as **${member.nickname}**.`,
    launched
      ? 'You will be placed in a pod soon, as a seat opens up or once enough people are waiting for a new one.'
      : 'Pods will start soon, once we have enough people.',
    'This room becomes your pod. Until then it stays quiet.',
  ].join('\n');
}

function backButton() {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(BACK_BUTTON).setLabel('I’m back').setStyle(ButtonStyle.Primary),
  );
}

/**
 * Bring every waiting room up to date. Call it whenever someone is moved into or out of the
 * waiting room, or the first pods open.
 */
export async function refreshWaitingRooms(guild: Guild, db: Db): Promise<void> {
  const launched = await hasLaunched(db, guild.id);
  // One room failing must not leave the others showing an old number.
  const outcomes = await Promise.allSettled(
    (await podlessMembers(db, guild.id)).map(async (member) => {
      const room = await fetchRoom(guild, member.roomChannelId);
      if (!room) return;
      const message = {
        content: renderWaiting(member, launched),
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
