import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { getGuildSettings, hasLaunched, podlessMembers, setWaitingMessage, type Member } from './db/store.js';
import type { Settings } from './settings.js';
import { fetchRoom } from './rooms.js';

export const BACK_BUTTON = 'waiting:back';

/** Days without a voice note before a member is moved to the waiting room. */
export const INACTIVE_AFTER_DAYS = 5;

/**
 * What a waiting room shows. It gives no numbers: members are not told how many people have
 * signed up or how many are needed. `launched` says whether the first pods have opened.
 */
export function renderWaiting(
  member: Member,
  launched: boolean,
  settings?: Pick<Settings, 'helloPrompt' | 'helloExample' | 'refillSeats'>,
): string {
  if (member.inactive) {
    return [
      `**Waiting room.** You were moved here after ${INACTIVE_AFTER_DAYS} days without a voice note.`,
      'Press **I’m back** when you are ready, and you will be placed in a pod again.',
    ].join('\n');
  }
  return [
    `**Waiting room.** You are signed up as **${member.nickname}**.`,
    // No numbers: nobody is told how many are waiting or needed.
    launched && settings?.refillSeats !== 0
      ? 'You will be placed in a pod soon, as a seat opens up or once enough people are waiting for a new one.'
      : launched
        ? 'You will be placed in a new pod as soon as there are enough people waiting to start one together.'
        : 'Pods will start soon, once we have enough people.',
    'This room becomes your pod.',
    ...(member.welcomeAnswered ? [] : ['While you wait, there are three quick questions for you at your front desk.']),
    // A hello is not needed to join. Someone who records one is heard by their pod the moment they join it.
    ...(settings
      ? [
          '',
          member.hello
            ? 'Your pod will hear your hello when you join. Record another voice note here to replace it.'
            : `**Optional:** say hello while you wait. ${settings.helloPrompt}\nFor example: “${settings.helloExample}”\n` +
              'Record a short voice note here, on your phone, and your pod hears it when you join.',
        ]
      : []),
  ].join('\n');
}

/** The "I'm back" button. It is in the waiting room, and at the front desk with the message that they were moved. */
export function backButton() {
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
  const { settings } = await getGuildSettings(db, guild.id);
  // One room failing must not leave the others showing an old number.
  const outcomes = await Promise.allSettled(
    (await podlessMembers(db, guild.id)).map(async (member) => {
      const room = await fetchRoom(guild, member.roomChannelId);
      if (!room) return;
      const message = {
        content: renderWaiting(member, launched, settings),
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
