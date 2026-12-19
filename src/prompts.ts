import { MessageFlags, type Guild, type Message } from 'discord.js';
import type { Db } from './db/client.js';
import {
  claimDailyPrompt,
  duePrompts,
  getGuildSettings,
  markPromptSent,
  nextDailyPrompt,
  podRoster,
  podsDueDailyPrompt,
  putPromptsFirst,
  seatedRooms,
  setDailyPromptReach,
  setPromptReach,
  type DailyPrompt,
  type NewPrompt,
  type Prompt,
} from './db/store.js';
import { avatarOf, avatarUrl } from './nicknames.js';
import { pinging } from './notify.js';
import { serialQueue } from './queue.js';
import { fetchRoom } from './rooms.js';
import { notifyStaff, podLabel } from './staff.js';
import { noteInfo } from './voice.js';
import { download, sendVoiceNote, type VoiceAudio } from './webhooks.js';

// A spoken prompt arrives under this name, so it is not mistaken for a pod-mate.
// The sparkle on grey, kept for prompts.
const PROMPT_IDENTITY = { username: 'Prompt', avatarURL: avatarUrl(avatarOf(19, 1)) };

/** The newest voice note this person recorded among `recent` messages, if any. */
export function latestVoiceNoteBy(recent: Iterable<Message>, userId: string): Message | undefined {
  return [...recent]
    .filter((message) => message.author.id === userId && message.flags.has(MessageFlags.IsVoiceMessage))
    .sort((a, b) => b.createdTimestamp - a.createdTimestamp)[0];
}

/** Fetch the staff member's recording afresh, since Discord's download links expire. */
async function loadVoice(guild: Guild, prompt: Prompt): Promise<VoiceAudio | null> {
  if (!prompt.voice) return null;
  const channel = await fetchRoom(guild, prompt.voice.channelId);
  const source = await channel?.messages.fetch(prompt.voice.messageId).catch(() => null);
  const info = source && noteInfo(source);
  if (!info) throw new Error('The recorded prompt is no longer in the staff channel.');
  return { data: await download(info.url), durationSeconds: info.durationSeconds, waveform: info.waveform };
}

/** Put one prompt into every room it is meant for. Returns how many rooms it reached. */
async function deliver(guild: Guild, db: Db, prompt: Prompt): Promise<number> {
  const voice = await loadVoice(guild, prompt);
  let reached = 0;
  for (const roomId of await seatedRooms(db, guild.id, prompt.podId)) {
    try {
      const room = await fetchRoom(guild, roomId);
      if (!room) continue;
      if (voice) await sendVoiceNote(room, PROMPT_IDENTITY, voice);
      else await room.send({ content: `**Prompt:** ${prompt.body ?? ''}`, allowedMentions: { parse: [] } });
      reached += 1;
    } catch (error) {
      // One room failing must not stop the prompt reaching the rest.
      console.error(`Prompt ${prompt.id}: could not reach room ${roomId}:`, error);
    }
  }
  return reached;
}

/** Send every prompt whose time has come, and tell staff how each went. */
export async function sendDuePrompts(guild: Guild, db: Db, now: Date): Promise<void> {
  for (const prompt of await duePrompts(db, guild.id, now)) {
    // Claimed before sending, so a slow send is never repeated by the next tick.
    if (!(await markPromptSent(db, prompt.id, now))) continue;
    try {
      const reached = await deliver(guild, db, prompt);
      await setPromptReach(db, prompt.id, reached);
      await notifyStaff(guild, db, `Prompt ${prompt.id} reached ${reached} room(s).`);
    } catch (error) {
      await notifyStaff(guild, db, `Prompt ${prompt.id} could not be sent: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

// ---- The daily prompt list ----

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The latest moment the day's prompt was due: today at `hourUtc`, or yesterday at that hour if
 * today's has not come yet. Every pod open before then is owed a prompt since then.
 */
export function promptTime(now: Date, hourUtc: number): Date {
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hourUtc));
  return today.getTime() <= now.getTime() ? today : new Date(today.getTime() - DAY_MS);
}

/** When the next prompt goes out. */
export const nextPromptTime = (now: Date, hourUtc: number): Date => new Date(promptTime(now, hourUtc).getTime() + DAY_MS);

/** An example answer, as it is shown under a prompt. */
export const exampleLine = (example: string | null) => (example ? `\nFor example: “${example}”` : '');

/** How a prompt from the daily list reads in a pod room. */
export const dailyPromptText = (body: string, example: string | null = null) => `**Today’s prompt:** ${body}${exampleLine(example)}`;

// Prompts from the list go out one pod at a time in each server, so a pass that is still
// running when the next one starts cannot send a pod two in a day.
const onePass = serialQueue();

/** A prompt from the list that went to a pod. `last` is true when the list has no more for it. */
export interface SentPrompt {
  prompt: DailyPrompt;
  reached: number;
  last: boolean;
}

/**
 * Send this pod the next prompt on the list it has not had, unless it has had one since
 * `since`. Returns what was sent, or nothing.
 */
async function sendNextTo(guild: Guild, db: Db, podId: number, now: Date, since: Date, mention: boolean): Promise<SentPrompt | undefined> {
  const prompt = await nextDailyPrompt(db, guild.id, podId);
  // Claimed before sending, so a slow send is never repeated.
  if (!prompt || !(await claimDailyPrompt(db, podId, prompt.id, now, since))) return undefined;
  const content = dailyPromptText(prompt.body, prompt.example);
  let reached = 0;
  for (const mate of await podRoster(db, podId)) {
    try {
      const room = await fetchRoom(guild, mate.roomChannelId);
      if (!room) continue;
      // The mention is what notifies each member, in the room only they can see. The host, who
      // is in every pod, sees the prompt without being notified once for each.
      await room.send(mate.host || !mention ? { content, allowedMentions: { parse: [] } } : pinging(mate.userId, content));
      reached += 1;
    } catch (error) {
      // One room failing must not stop the prompt reaching the rest.
      console.error(`Daily prompt ${prompt.id}: could not reach room ${mate.roomChannelId}:`, error);
    }
  }
  await setDailyPromptReach(db, podId, prompt.id, reached);
  return { prompt, reached, last: !(await nextDailyPrompt(db, guild.id, podId)) };
}

async function sendTo(guild: Guild, db: Db, podIds: number[], now: Date, since: Date, mention: boolean): Promise<void> {
  const usedUp: string[] = [];
  for (const podId of podIds) {
    try {
      if ((await sendNextTo(guild, db, podId, now, since, mention))?.last) usedUp.push(await podLabel(db, podId));
    } catch (error) {
      console.error(`Could not send pod ${podId} its daily prompt:`, error);
    }
  }
  // Told once, when a pod is sent the last prompt there is, so staff know to add more.
  if (usedUp.length > 0) {
    await notifyStaff(
      guild,
      db,
      `${usedUp.join(', ')} ${usedUp.length === 1 ? 'has' : 'have'} now had every prompt on the daily list. ` +
        'Add more with `/pilot prompts add` and they carry on from there.',
    );
  }
}

/** However the daily hour falls, a pod is never sent two prompts from the list closer together than this. */
export const MIN_PROMPT_GAP_MS = 12 * 60 * 60 * 1000;

/**
 * For the daily prompt now: the time today's went out, and the time since which a pod must
 * have had no prompt to be due one, which is that time or 12 hours ago, whichever is earlier.
 */
export function promptWindow(now: Date, hourUtc: number): { today: Date; since: Date } {
  const today = promptTime(now, hourUtc);
  return { today, since: new Date(Math.min(today.getTime(), now.getTime() - MIN_PROMPT_GAP_MS)) };
}

/**
 * Once a day, at the hour staff have set, every pod gets its next prompt from the daily list:
 * the first prompt on it that the pod has not had. A pod gets its first prompt when it opens,
 * and its second at the daily hour, unless that comes within 12 hours, when it waits a day.
 * A pod that has had every prompt waits until staff add more.
 */
export function sendDailyPrompts(guild: Guild, db: Db, now: Date): Promise<void> {
  return onePass(guild.id, async () => {
    const { settings } = await getGuildSettings(db, guild.id);
    const { today, since } = promptWindow(now, settings.promptHourUtc);
    await sendTo(guild, db, await podsDueDailyPrompt(db, guild.id, today, since), now, since, true);
  });
}

/**
 * Put these prompts at the top of the list and send one pod the first it has not had straight
 * away, whatever it was sent today, as staff asked. Both happen in one pass, so the daily
 * prompts cannot send that pod one in between. From then on it goes down the list one a day.
 */
export function putFirstAndSendNow(
  guild: Guild,
  db: Db,
  prompts: NewPrompt[],
  podId: number | undefined,
  createdBy: string,
  now: Date,
): Promise<{ added: number; moved: number; sent: SentPrompt | undefined }> {
  return onePass(guild.id, async () => {
    const loaded = await putPromptsFirst(db, guild.id, prompts, createdBy);
    const sent = podId === undefined ? undefined : await sendNextTo(guild, db, podId, now, now, true);
    return { ...loaded, sent };
  });
}

/**
 * Pods that have just opened get the first prompt on the list at once. It comes straight after
 * the message that tells members their pod is open, which has already mentioned them.
 */
export function sendOpeningPrompts(guild: Guild, db: Db, podIds: number[], now: Date): Promise<void> {
  // A pod that has had any prompt, such as one made by combining others, is not given one here.
  return onePass(guild.id, () => sendTo(guild, db, podIds, now, new Date(0), false));
}
