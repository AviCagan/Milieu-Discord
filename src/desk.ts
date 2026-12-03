import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type MessageCreateOptions,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { Db } from './db/client.js';
import { addMemberReport, memberByDesk, openSeat, podRoster } from './db/store.js';
import { notifyStaff } from './staff.js';

export const DESK_CALL = 'desk:call';
export const DESK_REPORT = 'desk:report';
export const DESK_REPORT_FORM = 'desk:report-form';

const MAX_REPORT_LENGTH = 1000;

/** The buttons at a member's front desk. Anything else members may do later is added here. */
export function deskMenu(): MessageCreateOptions {
  return {
    content: [
      '**Front desk.** This room is just you and the bot. Your pod never sees it.',
      'Use the buttons below at any time. They are also under this channel’s pinned messages.',
    ].join('\n'),
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(DESK_CALL).setLabel('Request a call').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(DESK_REPORT).setLabel('Report a member').setStyle(ButtonStyle.Secondary),
      ),
    ],
  };
}

const NOT_YOUR_DESK = { content: 'Only the member this front desk belongs to can do that.', flags: MessageFlags.Ephemeral } as const;
const NOT_IN_A_POD = { content: 'You are not in a pod yet, so there is nobody to report.', flags: MessageFlags.Ephemeral } as const;

/** The member a desk belongs to, with their pod, if the person pressing is that member. */
export async function deskOwner(db: Db, channelId: string | null, userId: string) {
  const member = channelId ? await memberByDesk(db, channelId) : undefined;
  if (member?.userId !== userId) return undefined;
  return { member, seat: await openSeat(db, member.id) };
}

export async function handleReportStart(interaction: ButtonInteraction<'cached'>, db: Db): Promise<void> {
  const owner = await deskOwner(db, interaction.channelId, interaction.user.id);
  if (!owner) {
    await interaction.reply(NOT_YOUR_DESK);
    return;
  }
  const podMates = owner.seat ? (await podRoster(db, owner.seat.podId)).filter((mate) => mate.memberId !== owner.member.id) : [];
  if (podMates.length === 0) {
    await interaction.reply(NOT_IN_A_POD);
    return;
  }
  await interaction.showModal(
    new ModalBuilder()
      .setCustomId(DESK_REPORT_FORM)
      .setTitle('Report a member')
      .addLabelComponents(
        new LabelBuilder()
          .setLabel('Who is this about?')
          .setStringSelectMenuComponent(
            new StringSelectMenuBuilder()
              .setCustomId('who')
              .setPlaceholder('Choose a pod-mate')
              .addOptions(podMates.map((mate) => ({ label: mate.podName, value: String(mate.memberId) }))),
          ),
        new LabelBuilder()
          .setLabel('What happened?')
          .setDescription('Only staff read this. Your pod is not told.')
          .setTextInputComponent(
            new TextInputBuilder()
              .setCustomId('details')
              .setStyle(TextInputStyle.Paragraph)
              .setMinLength(5)
              .setMaxLength(MAX_REPORT_LENGTH)
              .setRequired(true),
          ),
      ),
  );
}

export async function handleReportForm(interaction: ModalSubmitInteraction<'cached'>, db: Db): Promise<void> {
  const owner = await deskOwner(db, interaction.channelId, interaction.user.id);
  if (!owner) {
    await interaction.reply(NOT_YOUR_DESK);
    return;
  }
  const reportedId = Number(interaction.fields.getStringSelectValues('who')[0]);
  const details = interaction.fields.getTextInputValue('details').trim();
  // The pod may have changed while the form was open, so check the person is still a pod-mate.
  const reported = owner.seat
    ? (await podRoster(db, owner.seat.podId)).find((mate) => mate.memberId === reportedId && mate.memberId !== owner.member.id)
    : undefined;
  if (!owner.seat || !reported || !details) {
    await interaction.reply(NOT_IN_A_POD);
    return;
  }
  await addMemberReport(db, { reporterId: owner.member.id, reportedId, podId: owner.seat.podId, details });
  await interaction.reply({ content: 'Thank you. Staff have your report and will look into it.', flags: MessageFlags.Ephemeral });
  await notifyStaff(
    interaction.guild,
    db,
    `**Report** in pod ${owner.seat.podId}: **${owner.member.podName}** reported **${reported.podName}**.\n> ${details.replace(/\n/g, '\n> ')}`,
  );
}
