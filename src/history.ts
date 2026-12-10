import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { addNoteCopy, earlierNotes, type NoteCopy } from './db/store.js';
import { avatarUrl } from './nicknames.js';
import { fetchRoom } from './rooms.js';
import { noteInfo } from './voice.js';
import { download, sendVoiceNote, type VoiceAudio } from './webhooks.js';

/**
 * Someone who joins a pod that is already talking hears what it said lately, so they arrive
 * in a conversation and not an empty room. The pod's most recent voice notes are played into
 * their room again, in order, under the names of the people who sent them.
 */

/** How many of a pod's latest voice notes a newcomer is given. */
export const EARLIER_NOTES = 20;

const HEADING = '**Earlier in your pod.** The voice notes just below are from before you joined, oldest first, so you can catch up.';

/** A note's audio, from whichever copy of it can still be fetched. Discord's download links expire, so it is fetched afresh. */
export async function loadNote(guild: Guild, copies: NoteCopy[]): Promise<VoiceAudio | null> {
  for (const copy of copies) {
    try {
      const room = await fetchRoom(guild, copy.channelId);
      const message = await room?.messages.fetch(copy.messageId).catch(() => null);
      const info = message && noteInfo(message);
      if (!info) continue;
      return { data: await download(info.url), durationSeconds: info.durationSeconds, waveform: info.waveform };
    } catch {
      // That copy is gone or could not be downloaded. Another may still be there.
    }
  }
  return null;
}

/**
 * Play a pod's recent voice notes into the room of someone who has just joined it. Each one
 * is put on record as a copy of the note, so a reaction, a mute or a report works on it as on
 * any other. Returns how many notes arrived.
 */
export async function replayEarlierNotes(
  guild: Guild,
  db: Db,
  podId: number,
  viewer: { memberId: number; roomChannelId: string | null },
): Promise<number> {
  const room = await fetchRoom(guild, viewer.roomChannelId);
  if (!room) return 0;
  const notes = await earlierNotes(db, podId, viewer.memberId, room.id, EARLIER_NOTES);
  if (notes.length === 0) return 0;

  const heading = await room.send({ content: HEADING, allowedMentions: { parse: [] } }).catch(() => null);
  let replayed = 0;
  for (const note of notes) {
    try {
      const audio = await loadNote(guild, note.copies);
      // A note with no copy left anywhere is skipped, and the rest still arrive.
      if (!audio) continue;
      const messageId = await sendVoiceNote(room, { username: note.nickname, avatarURL: avatarUrl(note.avatar) }, audio);
      await addNoteCopy(db, note.noteId, { channelId: room.id, messageId });
      replayed += 1;
    } catch (error) {
      console.error(`Pod ${podId}: an earlier note could not be replayed in room ${room.id}:`, error);
    }
  }
  // Nothing arrived, so there is nothing for the heading to introduce.
  if (replayed === 0) await heading?.delete().catch(() => undefined);
  return replayed;
}
