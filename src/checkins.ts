import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  RadioGroupBuilder,
  type ButtonInteraction,
  type Guild,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { Db } from './db/client.js';
import { memberByDesk, openSeat, podsDueCheckin, saveAnswer, seatedRooms, setCheckinWeek } from './db/store.js';
import { fetchRoom } from './rooms.js';

export const CHECKIN_PREFIX = 'checkin:';
export const CHECKIN_FORM_PREFIX = 'checkin-form:';
export const EXIT_START = 'exit:start';
export const EXIT_FORM = 'exit:form';

interface Question {
  key: string;
  label: string;
  /** Answers in the order shown, each with the score that is stored. */
  options: { label: string; value: number }[];
}

const scale = (low: string, high: string, top = 5): Question['options'] =>
  Array.from({ length: top }, (_, index) => {
    const score = index + 1;
    const label = score === 1 ? `1 · ${low}` : score === top ? `${top} · ${high}` : String(score);
    return { label, value: score };
  });

/** The weekly check-in: the three questions from the plan, plus one on comfort. */
export const WEEKLY_QUESTIONS: Question[] = [
  { key: 'active', label: 'How active is your pod?', options: scale('Silent', 'Very active') },
  { key: 'enjoying', label: 'Are you enjoying your pod?', options: scale('Not at all', 'Very much') },
  { key: 'connections', label: 'Are you making meaningful connections?', options: scale('Not at all', 'Very much') },
  { key: 'comfortable', label: 'Do you feel comfortable in your pod?', options: scale('Not at all', 'Completely') },
];

/** The exit survey. The loneliness question repeats the one asked at sign-up, so the two can be compared. */
export const EXIT_QUESTIONS: Question[] = [
  {
    key: 'lonely',
    label: 'How often do you feel lonely?',
    options: ['Never', 'Hardly ever', 'Occasionally', 'Some of the time', 'Often or always'].map((label, index) => ({
      label,
      value: index + 1,
    })),
  },
  { key: 'closeness', label: 'How close do you feel to your pod?', options: scale('Not close', 'Very close', 7) },
  {
    key: 'disappointed',
    label: 'How would you feel if this ended?',
    options: [
      { label: 'Very disappointed', value: 3 },
      { label: 'Somewhat disappointed', value: 2 },
      { label: 'Not disappointed', value: 1 },
    ],
  },
  {
    key: 'in_touch',
    label: 'In touch with a pod-mate outside Discord?',
    options: [
      { label: 'Yes', value: 1 },
      { label: 'No', value: 0 },
    ],
  },
];

function surveyModal(customId: string, title: string, questions: Question[]): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(customId)
    .setTitle(title)
    .addLabelComponents(
      questions.map((question) =>
        new LabelBuilder()
          .setLabel(question.label)
          .setRadioGroupComponent(
            new RadioGroupBuilder()
              .setCustomId(question.key)
              .setRequired(true)
              .addOptions(question.options.map((option) => ({ label: option.label, value: String(option.value) }))),
          ),
      ),
    );
}

function startButton(customId: string, label: string) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(ButtonStyle.Primary),
  );
}

/** Post this week's check-in at the front desk of everyone in a pod that has entered a new week. */
export async function postDueCheckins(guild: Guild, db: Db, now: Date): Promise<void> {
  for (const { podId, week } of await podsDueCheckin(db, guild.id, now)) {
    await setCheckinWeek(db, podId, week);
    for (const roomId of await seatedRooms(db, guild.id, podId, 'desk')) {
      const room = await fetchRoom(guild, roomId);
      await room
        ?.send({
          content: `**Week ${week} check-in.** Four quick questions about your pod. Your answers are private.`,
          components: [startButton(`${CHECKIN_PREFIX}${week}`, 'Check in')],
        })
        .catch((error) => console.error(`Pod ${podId}: could not post the check-in:`, error));
    }
  }
}

/** Post the exit survey at every seated member's front desk. Returns how many people it reached. */
export async function postExitSurvey(guild: Guild, db: Db): Promise<number> {
  let reached = 0;
  for (const roomId of await seatedRooms(db, guild.id, null, 'desk')) {
    const room = await fetchRoom(guild, roomId);
    if (!room) continue;
    await room.send({
      content: '**One last survey.** Four questions about your time in the pod. Your answers are private.',
      components: [startButton(EXIT_START, 'Start')],
    });
    reached += 1;
  }
  return reached;
}

const NOT_YOURS = { content: 'Only the member this front desk belongs to can do that.', flags: MessageFlags.Ephemeral } as const;

async function ownerAndPod(db: Db, channelId: string | null, userId: string) {
  const member = channelId ? await memberByDesk(db, channelId) : undefined;
  if (member?.userId !== userId) return undefined;
  return { member, seat: await openSeat(db, member.id) };
}

export async function handleSurveyStart(interaction: ButtonInteraction<'cached'>, db: Db): Promise<void> {
  if (!(await ownerAndPod(db, interaction.channelId, interaction.user.id))) {
    await interaction.reply(NOT_YOURS);
    return;
  }
  if (interaction.customId === EXIT_START) {
    await interaction.showModal(surveyModal(EXIT_FORM, 'Exit survey', EXIT_QUESTIONS));
    return;
  }
  const week = interaction.customId.slice(CHECKIN_PREFIX.length);
  await interaction.showModal(surveyModal(`${CHECKIN_FORM_PREFIX}${week}`, `Week ${week} check-in`, WEEKLY_QUESTIONS));
}

export async function handleSurveyForm(interaction: ModalSubmitInteraction<'cached'>, db: Db): Promise<void> {
  const found = await ownerAndPod(db, interaction.channelId, interaction.user.id);
  if (!found) {
    await interaction.reply(NOT_YOURS);
    return;
  }
  const exit = interaction.customId === EXIT_FORM;
  const period = exit ? 0 : Number(interaction.customId.slice(CHECKIN_FORM_PREFIX.length));
  const questions = exit ? EXIT_QUESTIONS : WEEKLY_QUESTIONS;
  if (!Number.isInteger(period)) {
    await interaction.reply({ content: 'That form could not be read. Please try again.', flags: MessageFlags.Ephemeral });
    return;
  }

  for (const question of questions) {
    const value = Number(interaction.fields.getRadioGroup(question.key, true));
    if (!question.options.some((option) => option.value === value)) continue;
    await saveAnswer(db, {
      memberId: found.member.id,
      survey: exit ? 'exit' : 'weekly',
      period,
      question: question.key,
      value,
      ...(found.seat ? { podId: found.seat.podId } : {}),
    });
  }
  const thanks = { content: 'Thank you. Your answers are saved.', components: [] };
  // Replace the message that held the button, so it cannot be pressed again by mistake.
  if (interaction.isFromMessage()) await interaction.update(thanks);
  else await interaction.reply({ ...thanks, flags: MessageFlags.Ephemeral });
}
