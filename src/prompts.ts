import { MessageFlags, type Guild, type Message } from 'discord.js';
import type { Db } from './db/client.js';
import {
  claimDailyPrompt,
  duePrompts,
  markPromptSent,
  nextDailyPrompt,
  podRoster,
  podsDueDailyPrompt,
  seatedRooms,
  setDailyPromptReach,
  setPromptReach,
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

/** How long a pod waits after one prompt from the list before it gets the next. */
export const PROMPT_EVERY_MS = 24 * 60 * 60 * 1000;

/** How a prompt from the daily list reads in a pod room. */
export const dailyPromptText = (body: string) => `**Today’s prompt:** ${body}`;

// Prompts from the list go out one pod at a time in each server, so a pass that is still
// running when the next one starts cannot send a pod two in a day.
const onePass = serialQueue();

/**
 * Send this pod the next prompt on the list it has not had, unless it has had one in the
 * last day. Returns 'last' when that was the final prompt the list has for it.
 */
async function sendNextTo(guild: Guild, db: Db, podId: number, now: Date, mention: boolean): Promise<'none' | 'sent' | 'last'> {
  const prompt = await nextDailyPrompt(db, guild.id, podId);
  // Claimed before sending, so a slow send is never repeated.
  if (!prompt || !(await claimDailyPrompt(db, podId, prompt.id, now, new Date(now.getTime() - PROMPT_EVERY_MS)))) return 'none';
  const content = dailyPromptText(prompt.body);
  let reached = 0;
  for (const mate of await podRoster(db, podId)) {
    try {
      const room = await fetchRoom(guild, mate.roomChannelId);
      if (!room) continue;
      // The mention is what notifies each member, in the room only they can see. The host, who
      // is in every pod, sees the prompt without being notified once for each.
      await room.send(mention && !mate.host ? pinging(mate.userId, content) : { content, allowedMentions: { parse: [] } });
      reached += 1;
    } catch (error) {
      // One room failing must not stop the prompt reaching the rest.
      console.error(`Daily prompt ${prompt.id}: could not reach room ${mate.roomChannelId}:`, error);
    }
  }
  await setDailyPromptReach(db, podId, prompt.id, reached);
  return (await nextDailyPrompt(db, guild.id, podId)) ? 'sent' : 'last';
}

async function sendTo(guild: Guild, db: Db, podIds: number[], now: Date, mention: boolean): Promise<void> {
  const usedUp: string[] = [];
  for (const podId of podIds) {
    try {
      if ((await sendNextTo(guild, db, podId, now, mention)) === 'last') usedUp.push(await podLabel(db, podId));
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

/**
 * Give every pod that is due one its next prompt from the daily list: the first prompt it
 * has not had, a day after its last. A pod that has had them all waits until staff add more.
 */
export function sendDailyPrompts(guild: Guild, db: Db, now: Date): Promise<void> {
  return onePass(guild.id, async () =>
    sendTo(guild, db, await podsDueDailyPrompt(db, guild.id, new Date(now.getTime() - PROMPT_EVERY_MS)), now, true),
  );
}

/**
 * Pods that have just opened get their first prompt at once. It comes straight after the
 * message that tells members their pod is open, which has already mentioned them.
 */
export function sendOpeningPrompts(guild: Guild, db: Db, podIds: number[], now: Date): Promise<void> {
  return onePass(guild.id, () => sendTo(guild, db, podIds, now, false));
}
