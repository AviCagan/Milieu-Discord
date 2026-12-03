import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  RadioGroupBuilder,
  StringSelectMenuBuilder,
  type ButtonInteraction,
  type Guild,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import type { Db } from './db/client.js';
import {
  desksWithoutCheckin,
  memberByDesk,
  openSeat,
  podRoster,
  podsDueCheckin,
  podsDueReminder,
  saveAnswer,
  saveKeepPicks,
  seatedRooms,
  setCheckinWeek,
  setReminderWeek,
} from './db/store.js';
import { fetchRoom } from './rooms.js';
import { PRIVACY_NOTE } from './wording.js';

export const CHECKIN_PREFIX = 'checkin:';
export const CHECKIN_FORM_PREFIX = 'checkin-form:';
export const EXIT_START = 'exit:start';
export const EXIT_FORM = 'exit:form';

/** Two weeks in, each member is also asked who they would most like to stay with. */
export const KEEP_PICK_WEEK = 2;
export const KEEP_PICK = 'keep:pick';

/** How long after a check-in is posted the people who have not answered are reminded. */
export const REMIND_AFTER_MS = 24 * 60 * 60 * 1000;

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

// The UK Office for National Statistics loneliness answers, scored 1 (never) to 5 (often or always).
export const LONELY_OPTIONS: Question['options'] = ['Never', 'Hardly ever', 'Occasionally', 'Some of the time', 'Often or always'].map(
  (label, index) => ({ label, value: index + 1 }),
);

/**
 * The weekly check-in: the three questions from the plan, one on comfort, and loneliness, asked
 * the same way as at sign-up and in the exit survey so the three can be compared. Five is the
 * most a Discord form holds.
 */
export const WEEKLY_QUESTIONS: Question[] = [
  { key: 'active', label: 'How active is your pod?', options: scale('Silent', 'Very active') },
  { key: 'enjoying', label: 'Are you enjoying your pod?', options: scale('Not at all', 'Very much') },
  { key: 'connections', label: 'Are you making meaningful connections?', options: scale('Not at all', 'Very much') },
  { key: 'comfortable', label: 'Do you feel comfortable in your pod?', options: scale('Not at all', 'Completely') },
  { key: 'lonely', label: 'How often did you feel lonely this week?', options: LONELY_OPTIONS },
];

/** The exit survey. The loneliness question repeats the one asked at sign-up, so the two can be compared. */
export const EXIT_QUESTIONS: Question[] = [
  { key: 'lonely', label: 'How often do you feel lonely?', options: LONELY_OPTIONS },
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

const checkinPrompt = (week: number) => ({
  content: `**Week ${week} check-in.** Five quick questions about your week. ${PRIVACY_NOTE}`,
  components: [startButton(`${CHECKIN_PREFIX}${week}`, 'Check in')],
});

/** Ask everyone in a pod who they would most like to stay with. It is a list at the front desk, not part of the form. */
async function postKeepPicks(guild: Guild, db: Db, podId: number): Promise<void> {
  const roster = await podRoster(db, podId);
  for (const mate of roster) {
    const others = roster.filter((other) => other.memberId !== mate.memberId);
    const desk = await fetchRoom(guild, mate.deskChannelId);
    if (!desk || others.length === 0) continue;
    await desk
      .send({
        content:
          '**One more this week.** Who in your pod would you most like to stay with? Pick as many as you like, or skip it. ' +
          `Nobody in your pod sees your answer. ${PRIVACY_NOTE}`,
        components: [
          new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId(KEEP_PICK)
              .setPlaceholder('Choose pod-mates')
              .setMinValues(1)
              .setMaxValues(others.length)
              .addOptions(others.map((other) => ({ label: other.nickname, value: String(other.memberId) }))),
          ),
        ],
        allowedMentions: { parse: [] },
      })
      .catch((error) => console.error(`Pod ${podId}: could not ask who to stay with:`, error));
  }
}

/** Post this week's check-in at the front desk of everyone in a pod that has entered a new week. */
export async function postDueCheckins(guild: Guild, db: Db, now: Date): Promise<void> {
  for (const { podId, week } of await podsDueCheckin(db, guild.id, now)) {
    await setCheckinWeek(db, podId, week, now);
    for (const roomId of await seatedRooms(db, guild.id, podId, 'desk')) {
      const room = await fetchRoom(guild, roomId);
      await room?.send(checkinPrompt(week)).catch((error) => console.error(`Pod ${podId}: could not post the check-in:`, error));
    }
    if (week === KEEP_PICK_WEEK) await postKeepPicks(guild, db, podId);
  }
}

/** A day after a check-in is posted, remind the people in the pod who have not answered it. Each week is reminded once. */
export async function remindCheckins(guild: Guild, db: Db, now: Date): Promise<void> {
  for (const { podId, week } of await podsDueReminder(db, guild.id, now, REMIND_AFTER_MS)) {
    await setReminderWeek(db, podId, week);
    for (const deskId of await desksWithoutCheckin(db, podId, week)) {
      const desk = await fetchRoom(guild, deskId);
      await desk
        ?.send({
          content: `**A reminder.** Your week ${week} check-in is still waiting. It takes about a minute. ${PRIVACY_NOTE}`,
          components: [startButton(`${CHECKIN_PREFIX}${week}`, 'Check in')],
        })
        .catch((error) => console.error(`Pod ${podId}: could not post the check-in reminder:`, error));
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
      content: `**One last survey.** Four questions about your time in the pod. ${PRIVACY_NOTE}`,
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
  const found = await ownerAndPod(db, interaction.channelId, interaction.user.id);
  if (!found) {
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

/** The stay-with list at the front desk was answered: keep the picks, which replace any made before. */
export async function handleKeepPick(interaction: StringSelectMenuInteraction<'cached'>, db: Db): Promise<void> {
  const found = await ownerAndPod(db, interaction.channelId, interaction.user.id);
  if (!found) {
    await interaction.reply(NOT_YOURS);
    return;
  }
  if (!found.seat) {
    await interaction.update({ content: 'You are not in a pod at the moment, so there is nobody to pick.', components: [] });
    return;
  }
  // Only people in the pod now can be picked, whatever the list showed when it was posted.
  const podMates = new Set((await podRoster(db, found.seat.podId)).map((mate) => mate.memberId));
  podMates.delete(found.member.id);
  await saveKeepPicks(db, found.member.id, found.seat.podId, interaction.values.map(Number).filter((id) => podMates.has(id)));
  await interaction.update({ content: 'Thank you. Your picks are saved.', components: [] });
}
