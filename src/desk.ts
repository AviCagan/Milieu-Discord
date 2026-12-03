import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type MessageCreateOptions } from 'discord.js';
import type { Db } from './db/client.js';
import { memberByDesk, openSeat } from './db/store.js';

export const DESK_REPORT = 'desk:report';

/** What a member can do at their front desk. Anything else they may do later is added here as another button. */
export function deskMenu(): MessageCreateOptions {
  return {
    content: [
      '**Front desk.** This room is just you and the bot. Your pod never sees it.',
      'Reminders and check-ins arrive here, and the button below is always under this channel’s pinned messages.',
    ].join('\n'),
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(DESK_REPORT).setLabel('Report a member').setStyle(ButtonStyle.Secondary),
      ),
    ],
  };
}

/** The member a desk belongs to, with their pod, if the person pressing is that member. */
export async function deskOwner(db: Db, channelId: string | null, userId: string) {
  const member = channelId ? await memberByDesk(db, channelId) : undefined;
  if (member?.userId !== userId) return undefined;
  return { member, seat: await openSeat(db, member.id) };
}
