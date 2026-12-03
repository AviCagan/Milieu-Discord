import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  CheckboxBuilder,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type MessageCreateOptions,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import type { Db } from './db/client.js';
import {
  completeIntake,
  counts,
  getGuildSettings,
  memberByRoom,
  saveAnswer,
  setAvatar,
  type Member,
} from './db/store.js';
import { AVATARS, cleanPodName } from './podNames.js';
import { fillOpenSeats } from './pods.js';
import { AGE_BANDS, GENDERS, type Gender, type Settings } from './settings.js';
import { notifyStaff } from './staff.js';

export const INTAKE_START = 'intake:start';
export const INTAKE_FORM = 'intake:form';
export const INTAKE_AVATAR = 'intake:avatar';
export const BASELINE_LONELY = 'survey:baseline:lonely';

const GENDER_LABELS: Record<Gender, string> = { man: 'Man', woman: 'Woman', other: 'Other' };

// The UK Office for National Statistics loneliness question and its five answers.
const LONELY_ANSWERS = ['Never', 'Hardly ever', 'Occasionally', 'Some of the time', 'Often or always'] as const;

/** The first message in a new member's room. */
export function welcomeMessage(): MessageCreateOptions {
  return {
    content: [
      '**Welcome.** This is your private room. Only you and the bot can see it.',
      '',
      'You will be placed in a small pod of people who talk only by voice note. ' +
        'Your pod never sees your Discord profile, only the pod name you choose.',
      '',
      'Press **Get started** to answer five quick questions.',
    ].join('\n'),
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(INTAKE_START).setLabel('Get started').setStyle(ButtonStyle.Primary),
      ),
    ],
  };
}

export function waitingMessage(member: Member, settings: Settings, signedUp: number): string {
  const progress =
    signedUp < settings.podsOpenAt
      ? `Pods open once ${settings.podsOpenAt} people have signed up. So far there are ${signedUp}.`
      : 'You are on the waiting list for the next pod.';
  return `You are signed up as **${member.podName}**. ${progress} A message will appear here when your pod is ready.`;
}

function intakeModal(settings: Settings): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(INTAKE_FORM)
    .setTitle('Join a pod')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Gender')
        .setDescription('Used only to form pods. Never shown to your pod.')
        .setStringSelectMenuComponent(
          new StringSelectMenuBuilder()
            .setCustomId('gender')
            .setPlaceholder('Choose one')
            .addOptions(GENDERS.map((gender) => ({ label: GENDER_LABELS[gender], value: gender }))),
        ),
      new LabelBuilder()
        .setLabel('Age')
        .setDescription('Used only to form pods. Never shown to your pod.')
        .setStringSelectMenuComponent(
          new StringSelectMenuBuilder()
            .setCustomId('age')
            .setPlaceholder('Choose your age range')
            .addOptions(AGE_BANDS.map((band, index) => ({ label: band, value: String(index) }))),
        ),
      new LabelBuilder()
        .setLabel('Interests')
        .setDescription('Pick up to five.')
        .setStringSelectMenuComponent(
          new StringSelectMenuBuilder()
            .setCustomId('interests')
            .setPlaceholder('Choose a few')
            .setMinValues(1)
            .setMaxValues(Math.min(5, settings.interests.length))
            .addOptions(settings.interests.map((interest) => ({ label: interest, value: interest }))),
        ),
      new LabelBuilder()
        .setLabel('Pod name')
        .setDescription('One or two words. This is the only name your pod sees.')
        .setTextInputComponent(
          new TextInputBuilder()
            .setCustomId('pod_name')
            .setStyle(TextInputStyle.Short)
            .setMinLength(3)
            .setMaxLength(24)
            .setRequired(true),
        ),
      new LabelBuilder()
        .setLabel('I am 18 or older')
        .setDescription('This pilot is for adults only.')
        .setCheckboxComponent(new CheckboxBuilder().setCustomId('adult')),
    );
}

/** The room's own member, or undefined if someone else (such as staff) pressed the control. */
async function roomOwner(db: Db, channelId: string | null, userId: string): Promise<Member | undefined> {
  if (!channelId) return undefined;
  const member = await memberByRoom(db, channelId);
  return member?.userId === userId ? member : undefined;
}

const NOT_YOUR_ROOM = { content: 'Only the member this room belongs to can do that.', flags: MessageFlags.Ephemeral } as const;

export async function handleIntakeStart(interaction: ButtonInteraction<'cached'>, db: Db): Promise<void> {
  const member = await roomOwner(db, interaction.channelId, interaction.user.id);
  if (!member) {
    await interaction.reply(NOT_YOUR_ROOM);
    return;
  }
  if (member.signedUp) {
    await interaction.reply({ content: `You are already signed up as **${member.podName}**.`, flags: MessageFlags.Ephemeral });
    return;
  }
  const { settings } = await getGuildSettings(db, interaction.guildId);
  await interaction.showModal(intakeModal(settings));
}

export async function handleIntakeForm(interaction: ModalSubmitInteraction<'cached'>, db: Db): Promise<void> {
  const member = await roomOwner(db, interaction.channelId, interaction.user.id);
  if (!member) {
    await interaction.reply(NOT_YOUR_ROOM);
    return;
  }
  const { settings } = await getGuildSettings(db, interaction.guildId);
  const retry = (problem: string) =>
    interaction.reply({ content: `${problem} Press **Get started** to try again.`, flags: MessageFlags.Ephemeral });

  const { fields } = interaction;
  if (!fields.getCheckbox('adult')) {
    await retry('This pilot is only for people aged 18 or older, so the box must be ticked to join.');
    return;
  }
  const gender = GENDERS.find((option) => option === fields.getStringSelectValues('gender')[0]);
  const ageBand = Number(fields.getStringSelectValues('age')[0]);
  // The list may have been edited while the form was open, so keep only choices that still exist.
  const interests = fields.getStringSelectValues('interests').filter((choice) => settings.interests.includes(choice));
  if (!gender || !Number.isInteger(ageBand) || !AGE_BANDS[ageBand] || interests.length === 0) {
    await retry('Something on the form did not come through.');
    return;
  }
  const name = cleanPodName(fields.getTextInputValue('pod_name'));
  if ('problem' in name) {
    await retry(name.problem);
    return;
  }

  const saved = await completeIntake(db, member, {
    podName: name.podName,
    avatar: member.id % AVATARS.length,
    gender,
    ageBand,
    interests,
  });
  if (!saved) {
    await retry(`Someone already has the pod name **${name.podName}**.`);
    return;
  }

  const totals = await counts(db, interaction.guildId);
  const confirmation = {
    content: waitingMessage({ ...member, podName: name.podName }, settings, totals.signedUp),
    components: [],
  };
  // Replace the welcome message, so the Get started button is gone once it has been used.
  if (interaction.isFromMessage()) await interaction.update(confirmation);
  else await interaction.reply(confirmation);

  await interaction.followUp({
    content: 'Pick the colour your pod sees beside your name.',
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(INTAKE_AVATAR)
          .setPlaceholder('Choose a colour')
          .addOptions(AVATARS.map((colour, index) => ({ label: colour, value: String(index) }))),
      ),
    ],
  });
  await interaction.followUp({
    content: 'One question before your pod opens: **How often do you feel lonely?** Your answer is private.',
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(BASELINE_LONELY)
          .setPlaceholder('Choose one')
          .addOptions(LONELY_ANSWERS.map((answer, index) => ({ label: answer, value: String(index + 1) }))),
      ),
    ],
  });

  await notifyStaff(interaction.guild, db, `Sign-up ${totals.signedUp}: **${name.podName}**.`);
  if (totals.pods === 0) {
    if (totals.signedUp === settings.podsOpenAt) {
      await notifyStaff(
        interaction.guild,
        db,
        `**${settings.podsOpenAt} people have signed up.** Run \`/pilot open-pods\` when you are ready to match them.`,
      );
    }
    return;
  }
  // Pods are already running: a free seat is offered first, and a full pod's worth of people waiting is flagged.
  await fillOpenSeats(interaction.guild, db, settings);
  const { waiting } = await counts(db, interaction.guildId);
  if (waiting === settings.podSize) {
    await notifyStaff(
      interaction.guild,
      db,
      `**${waiting} people are waiting**, enough for a new pod. Run \`/pilot open-pods\` to open it.`,
    );
  }
}

export async function handleAvatarPick(interaction: StringSelectMenuInteraction<'cached'>, db: Db): Promise<void> {
  const member = await roomOwner(db, interaction.channelId, interaction.user.id);
  const avatar = Number(interaction.values[0]);
  if (!member || !AVATARS[avatar]) {
    await interaction.reply(NOT_YOUR_ROOM);
    return;
  }
  await setAvatar(db, member.id, avatar);
  await interaction.update({ content: `Your colour is ${AVATARS[avatar].toLowerCase()}.`, components: [] });
}

export async function handleBaselineAnswer(interaction: StringSelectMenuInteraction<'cached'>, db: Db): Promise<void> {
  const member = await roomOwner(db, interaction.channelId, interaction.user.id);
  const value = Number(interaction.values[0]);
  if (!member || !Number.isInteger(value) || value < 1 || value > LONELY_ANSWERS.length) {
    await interaction.reply(NOT_YOUR_ROOM);
    return;
  }
  // Scored 1 (never) to 5 (often or always).
  await saveAnswer(db, { memberId: member.id, survey: 'baseline', period: 0, question: 'lonely', value });
  await interaction.update({ content: 'Thank you. Your answer is saved.', components: [] });
}
