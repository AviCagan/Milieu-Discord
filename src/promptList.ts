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
  getGuildSettings,
  moveDailyPrompt,
  podsDueDailyPrompt,
  promptProgress,
  removeDailyPrompt,
  type DailyPrompt,
  type NewPrompt,
  type PromptProgress,
} from './db/store.js';
import { podTitle } from './podNames.js';
import { nextPromptTime, promptTime, promptWindow } from './prompts.js';
import { splitMessage } from './staff.js';

/**
 * The daily prompt list, as staff see and change it. Staff keep one ordered list; every pod
 * gets the first prompt on it that it has not had, one a day at the hour staff have set. A
 * prompt can carry an example answer, which is shown under it.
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
        .setDescription('One on each line, in order. For an example answer, add | and the example after the prompt.')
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

/**
 * A prompt as staff type it: the prompt, then, if they want one shown with it, a | and an
 * example answer. "A food you love? | I could eat pizza every day."
 */
export function parsePrompt(line: string): NewPrompt {
  const [body = '', ...rest] = line.split('|');
  const example = rest.join('|').trim();
  return { body: body.trim(), example: example || null };
}

/** The list and how far each open pod has got through it. `hourUtc` is when the day's prompt goes out. */
export function renderPromptList(list: DailyPrompt[], pods: PromptProgress[], now: Date, hourUtc: number): string {
  if (list.length === 0) {
    return 'The daily prompt list is empty. Add to it with `/pilot prompts add`; leave `text` empty to paste several at once, one on each line.';
  }
  const today = promptTime(now, hourUtc);
  const next = Math.floor(nextPromptTime(now, hourUtc).getTime() / 1000);
  const lines = [`**Daily prompts.** Each pod gets one a day in this order, at ${hourUtc}:00 UTC. The next go out <t:${next}:R>.`];
  for (const prompt of list) lines.push(`**${prompt.position}.** ${prompt.body}${prompt.example ? ` · e.g. “${prompt.example}”` : ''}`);
  if (pods.length > 0) lines.push('', '**Where each pod is**');
  for (const pod of pods) {
    const had = list.filter((prompt) => pod.had.has(prompt.id)).length;
    const upNext = list.find((prompt) => !pod.had.has(prompt.id));
    const hadToday = pod.lastSentAt !== null && pod.lastSentAt.getTime() >= today.getTime();
    const when = !upNext ? 'waiting for a new prompt' : `next is ${upNext.position}${hadToday ? '' : ', with the next that go out'}`;
    lines.push(`${podTitle(pod.name)}: had ${had} of ${list.length} · ${when}`);
  }
  return lines.join('\n');
}

const quoted = (body: string) => `“${body.length > 120 ? `${body.slice(0, 117)}…` : body}”`;

async function listNow(db: Db, guildId: string, now: Date): Promise<string> {
  const { settings } = await getGuildSettings(db, guildId);
  return renderPromptList(await dailyPrompts(db, guildId), await promptProgress(db, guildId), now, settings.promptHourUtc);
}

/** What changed, then the list as it now stands. */
async function changed(db: Db, guildId: string, what: string, now: Date): Promise<string> {
  const { settings } = await getGuildSettings(db, guildId);
  // A pod that has had nothing since today's prompt went out, such as one that had run out, gets one now.
  const { today, since } = promptWindow(now, settings.promptHourUtc);
  const due = (await podsDueDailyPrompt(db, guildId, today, since)).length;
  const waiting = due > 0 ? `\n${due} pod${due === 1 ? ' is' : 's are'} due a prompt and get${due === 1 ? 's' : ''} the next one within a minute.` : '';
  return `${what}${waiting}\n\n${await listNow(db, guildId, now)}`;
}

/**
 * Add prompts to the list. Each is a prompt and its example, or a line as staff type it, with
 * the example after a |. Returns what to tell the staff member.
 */
export async function addToPromptList(
  db: Db,
  guildId: string,
  lines: (string | NewPrompt)[],
  position: number | null,
  createdBy: string,
  now: Date,
): Promise<string> {
  const prompts = lines.map((line) => (typeof line === 'string' ? parsePrompt(line) : line)).filter((prompt) => prompt.body);
  if (prompts.length === 0) return 'There was no prompt in that. Nothing was added.';
  const tooLong = prompts.findIndex((prompt) => prompt.body.length + (prompt.example?.length ?? 0) > MAX_PROMPT_LENGTH);
  if (tooLong >= 0) {
    return `Line ${tooLong + 1} is longer than ${MAX_PROMPT_LENGTH} characters, which is more than a prompt can be. Nothing was added.`;
  }
  const at = await addDailyPrompts(db, guildId, prompts, position, createdBy);
  const what =
    prompts.length === 1
      ? `Added as prompt ${at}: ${quoted(prompts[0]?.body ?? '')}`
      : `Added ${prompts.length} prompts, as ${at} to ${at + prompts.length - 1}.`;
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
      const added = { body: options.getString('text', true).trim(), example: options.getString('example')?.trim() || null };
      answer = await addToPromptList(db, guildId, [added], options.getInteger('position'), interaction.user.id, now);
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
      // An example given here replaces the old one; left out, the old one stays.
      const example = options.getString('example')?.trim();
      const before = await editDailyPrompt(db, guildId, position, options.getString('text', true).trim(), example || undefined);
      answer = before
        ? await changed(db, guildId, `Changed prompt ${position}. It was: ${quoted(before.body)}\nPods that have had it are not sent it again.`, now)
        : noSuch(position);
      break;
    }
    default:
      answer = await listNow(db, guildId, now);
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
