import {
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  TextInputBuilder,
  TextInputStyle,
  type ChatInputCommandInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { Db } from './db/client.js';
import {
  addDailyPrompts,
  dailyPrompts,
  editDailyPrompt,
  moveDailyPrompt,
  podsDueDailyPrompt,
  promptProgress,
  removeDailyPrompt,
  type DailyPrompt,
  type PromptProgress,
} from './db/store.js';
import { podTitle } from './podNames.js';
import { PROMPT_EVERY_MS } from './prompts.js';
import { splitMessage } from './staff.js';

/**
 * The daily prompt list, as staff see and change it. Staff keep one ordered list; every pod
 * gets the first prompt on it that it has not had, one a day, starting when the pod opens.
 */

export const PROMPTS_GROUP = 'prompts';
export const PROMPTS_FORM_PREFIX = 'prompts-add:';
export const MAX_PROMPT_LENGTH = 1500;

/** The pop-up for adding several prompts at once. */
export function promptsForm(position: number | null): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(`${PROMPTS_FORM_PREFIX}${position ?? ''}`)
    .setTitle('Add daily prompts')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Prompts')
        .setDescription('One prompt on each line. They are added in this order.')
        .setTextInputComponent(new TextInputBuilder().setCustomId('prompts').setStyle(TextInputStyle.Paragraph).setRequired(true)),
    );
}

/** The prompts in a pasted list: one on each line, without any numbering or bullet in front. */
export function parsePromptLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:\d+[.)]|[-*•])\s+/, '').trim())
    .filter(Boolean);
}

/** The list and how far each open pod has got through it. */
export function renderPromptList(list: DailyPrompt[], pods: PromptProgress[], now: Date): string {
  if (list.length === 0) {
    return 'The daily prompt list is empty. Add to it with `/pilot prompts add`; leave `text` empty to paste several at once, one on each line.';
  }
  const lines = ['**Daily prompts.** Each pod gets one a day in this order, starting when it opens.'];
  for (const prompt of list) lines.push(`**${prompt.position}.** ${prompt.body}`);
  if (pods.length > 0) lines.push('', '**Where each pod is**');
  for (const pod of pods) {
    const had = list.filter((prompt) => pod.had.has(prompt.id)).length;
    const next = list.find((prompt) => !pod.had.has(prompt.id));
    const dueAt = pod.lastSentAt ? pod.lastSentAt.getTime() + PROMPT_EVERY_MS : 0;
    const when = !next
      ? 'waiting for a new prompt'
      : dueAt <= now.getTime()
        ? `next is ${next.position}, due now`
        : `next is ${next.position}, <t:${Math.floor(dueAt / 1000)}:R>`;
    lines.push(`${podTitle(pod.name)}: had ${had} of ${list.length} · ${when}`);
  }
  return lines.join('\n');
}

const quoted = (body: string) => `“${body.length > 120 ? `${body.slice(0, 117)}…` : body}”`;

/** What changed, then the list as it now stands. */
async function changed(db: Db, guildId: string, what: string, now: Date): Promise<string> {
  const due = (await podsDueDailyPrompt(db, guildId, new Date(now.getTime() - PROMPT_EVERY_MS))).length;
  const waiting = due > 0 ? `\n${due} pod${due === 1 ? ' is' : 's are'} due a prompt and get${due === 1 ? 's' : ''} the next one within a minute.` : '';
  return `${what}${waiting}\n\n${renderPromptList(await dailyPrompts(db, guildId), await promptProgress(db, guildId), now)}`;
}

/** Add prompts to the list. Returns what to tell the staff member. */
export async function addToPromptList(
  db: Db,
  guildId: string,
  bodies: string[],
  position: number | null,
  createdBy: string,
  now: Date,
): Promise<string> {
  if (bodies.length === 0) return 'There was no prompt in that. Nothing was added.';
  const tooLong = bodies.findIndex((body) => body.length > MAX_PROMPT_LENGTH);
  if (tooLong >= 0) {
    return `Line ${tooLong + 1} is longer than ${MAX_PROMPT_LENGTH} characters, which is more than a prompt can be. Nothing was added.`;
  }
  const at = await addDailyPrompts(db, guildId, bodies, position, createdBy);
  const what =
    bodies.length === 1
      ? `Added as prompt ${at}: ${quoted(bodies[0] ?? '')}`
      : `Added ${bodies.length} prompts, as ${at} to ${at + bodies.length - 1}.`;
  return changed(db, guildId, what, now);
}

/** `/pilot prompts …`, once the command has been acknowledged. */
export async function handlePromptList(interaction: ChatInputCommandInteraction<'cached'>, db: Db, subcommand: string): Promise<void> {
  const { guildId, options } = interaction;
  const now = new Date();
  const noSuch = (position: number) => `There is no prompt ${position}. \`/pilot prompts list\` shows the list.`;
  let answer: string;
  switch (subcommand) {
    case 'add': {
      answer = await addToPromptList(db, guildId, [options.getString('text', true).trim()], options.getInteger('position'), interaction.user.id, now);
      break;
    }
    case 'move': {
      const from = options.getInteger('from', true);
      const moved = await moveDailyPrompt(db, guildId, from, options.getInteger('to', true));
      answer = moved ? await changed(db, guildId, `Moved prompt ${from} to ${moved.position}: ${quoted(moved.body)}`, now) : noSuch(from);
      break;
    }
    case 'remove': {
      const position = options.getInteger('number', true);
      const removed = await removeDailyPrompt(db, guildId, position, now);
      answer = removed
        ? await changed(db, guildId, `Removed prompt ${position}: ${quoted(removed.body)}\nPods that have not had it will not get it.`, now)
        : noSuch(position);
      break;
    }
    case 'edit': {
      const position = options.getInteger('number', true);
      const before = await editDailyPrompt(db, guildId, position, options.getString('text', true).trim());
      answer = before
        ? await changed(db, guildId, `Changed prompt ${position}. It was: ${quoted(before.body)}\nPods that have had it are not sent it again.`, now)
        : noSuch(position);
      break;
    }
    default:
      answer = renderPromptList(await dailyPrompts(db, guildId), await promptProgress(db, guildId), now);
  }
  const [first, ...rest] = splitMessage(answer);
  await interaction.editReply({ content: first ?? '', allowedMentions: { parse: [] } });
  for (const part of rest) await interaction.followUp({ content: part, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}

/** The pop-up for adding several prompts was sent in. */
export async function handlePromptsForm(interaction: ModalSubmitInteraction<'cached'>, db: Db): Promise<void> {
  if (!interaction.memberPermissions.has(PermissionFlagsBits.Administrator)) {
    await interaction.reply({ content: 'Only administrators can change the prompt list.', flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const position = Number(interaction.customId.slice(PROMPTS_FORM_PREFIX.length)) || null;
  const bodies = parsePromptLines(interaction.fields.getTextInputValue('prompts'));
  const answer = await addToPromptList(db, interaction.guildId, bodies, position, interaction.user.id, new Date());
  const [first, ...rest] = splitMessage(answer);
  await interaction.editReply({ content: first ?? '', allowedMentions: { parse: [] } });
  for (const part of rest) await interaction.followUp({ content: part, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}
