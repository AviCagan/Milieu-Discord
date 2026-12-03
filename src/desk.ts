import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type MessageCreateOptions } from 'discord.js';
import type { Db } from './db/client.js';
import { memberByDesk, openSeat } from './db/store.js';
import { BLOCK_EMOJI } from './safety.js';

export const DESK_REPORT = 'desk:report';

/** What a member can do at their front desk. Anything else they may do later is added here as another button. */
export function deskMenu(): MessageCreateOptions {
  return {
    content: [
      '**Front desk.** This room is just you and the bot. Your pod never sees it.',
      'Reminders and check-ins arrive here. This message is pinned, so it is always under this channel’s pinned messages.',
      '',
      '**How your pod works**',
      '- **Talk.** In your pod room, hold the microphone button to record a voice note. Typed messages are removed.',
      '- **React.** Add an emoji to a voice note. Your pod sees the reaction, but not who left it.',
      `- **Mute someone.** React to one of their voice notes with ${BLOCK_EMOJI}. The two of you stop hearing each other, and nobody in your pod is told. Take the reaction off to hear each other again.`,
      '- **Report someone.** Press the button below. Only staff see a report.',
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
