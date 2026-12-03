import { MessageFlags, type Guild, type Message } from 'discord.js';
import type { Db } from './db/client.js';
import { duePrompts, markPromptSent, seatedRooms, setPromptReach, type Prompt } from './db/store.js';
import { avatarOf, avatarUrl } from './nicknames.js';
import { fetchRoom } from './rooms.js';
import { notifyStaff } from './staff.js';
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
