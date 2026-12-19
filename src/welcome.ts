import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type Guild,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { Db } from './db/client.js';
import { saveWelcomeAnswers, setWelcomeAsked, waitingWithoutWelcome, type Member } from './db/store.js';
import { deskOwner } from './desk.js';
import { tellAtDesk } from './notify.js';
import { notifyStaff } from './staff.js';
import { refreshWaitingRooms } from './waiting.js';

/**
 * The welcome questions: a few written questions at the front desk after signing up, about what
 * people want from the pilot. They give someone something to do while they wait for a pod, and
 * tell staff what people are looking for. Only staff read the answers.
 */

export const WELCOME_ANSWER = 'welcome:answer';
export const WELCOME_FORM = 'welcome:form';

/** The questions, in order. `key` names each one in the records and the spreadsheet. */
export const WELCOME_QUESTIONS = [
  { key: 'hoping_for', label: 'What are you hoping to get out of this?' },
  { key: 'keep_coming_back', label: 'What would keep you coming back to your pod?' },
  { key: 'heard_about_us', label: 'How did you hear about us?' },
] as const;

const MAX_ANSWER = 1000;

/** The message at the front desk with the questions and a button to answer them. */
export function welcomeMessage() {
  return {
    content: [
      '**Three quick questions**, something to do while you wait for your pod. Only staff read your answers; your pod never sees them.',
      ...WELCOME_QUESTIONS.map((question, index) => `${index + 1}. ${question.label}`),
      'Press **Answer** to write your answers. Skip any you like.',
    ].join('\n'),
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(WELCOME_ANSWER).setLabel('Answer').setStyle(ButtonStyle.Primary),
      ),
    ],
  };
}

/** Post the questions at a member's front desk, once. Returns false if they could not be posted. */
export async function askWelcomeQuestions(guild: Guild, db: Db, member: Member): Promise<boolean> {
  if (member.welcomeAnswered) return false;
  const posted = await tellAtDesk(guild, db, member.deskChannelId, welcomeMessage());
  if (posted) await setWelcomeAsked(db, member.id, new Date());
  return posted;
}

/** Ask everyone waiting for a pod who has not been asked yet, such as people who signed up before the questions existed. */
export async function askWaitingMembers(guild: Guild, db: Db): Promise<number> {
  let asked = 0;
  for (const member of await waitingWithoutWelcome(db, guild.id)) {
    if (await askWelcomeQuestions(guild, db, member)) asked += 1;
  }
  return asked;
}

const NOT_YOUR_DESK = { content: 'Only the member this front desk belongs to can do that.', flags: MessageFlags.Ephemeral } as const;

/** "Answer" was pressed: the questions as a form, one box each. */
export async function handleWelcomeStart(interaction: ButtonInteraction<'cached'>, db: Db): Promise<void> {
  if (!(await deskOwner(db, interaction.channelId, interaction.user.id))) {
    await interaction.reply(NOT_YOUR_DESK);
    return;
  }
  await interaction.showModal(
    new ModalBuilder()
      .setCustomId(WELCOME_FORM)
      .setTitle('Three quick questions')
      .addLabelComponents(
        ...WELCOME_QUESTIONS.map((question) =>
          new LabelBuilder()
            .setLabel(question.label)
            .setTextInputComponent(
              new TextInputBuilder().setCustomId(question.key).setStyle(TextInputStyle.Paragraph).setMaxLength(MAX_ANSWER).setRequired(false),
            ),
        ),
      ),
  );
}

/** The form was sent in: the answers are kept, staff see them, and the member is thanked. */
export async function handleWelcomeForm(interaction: ModalSubmitInteraction<'cached'>, db: Db): Promise<void> {
  const owner = await deskOwner(db, interaction.channelId, interaction.user.id);
  if (!owner) {
    await interaction.reply(NOT_YOUR_DESK);
    return;
  }
  const answers = WELCOME_QUESTIONS.map((question) => ({ question: question.key, label: question.label, answer: interaction.fields.getTextInputValue(question.key).trim() })).filter(
    (answer) => answer.answer.length > 0,
  );
  if (answers.length === 0) {
    await interaction.reply({ content: 'Nothing was written, so nothing was saved. Press **Answer** whenever you like.', flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await saveWelcomeAnswers(db, owner.member.id, answers, new Date());
  await interaction.editReply('Thank you. That helps us a lot. You can press **Answer** again to change what you wrote.');
  const quoted = (text: string) => `> ${text.replace(/\n/g, '\n> ')}`;
  await notifyStaff(
    interaction.guild,
    db,
    [`**${owner.member.nickname}** answered the welcome questions:`, ...answers.flatMap((answer) => [`**${answer.label}**`, quoted(answer.answer)])].join('\n'),
  );
  // Their waiting room stops pointing them at the questions.
  await refreshWaitingRooms(interaction.guild, db);
}
