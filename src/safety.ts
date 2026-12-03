import type { Guild, MessageReaction, PartialMessageReaction, PartialUser, User } from 'discord.js';
import type { Db } from './db/client.js';
import { addBlock, addReport, memberByRoom, noteByCopy } from './db/store.js';
import { fetchRoom } from './rooms.js';
import { notifyStaff, podLabel } from './staff.js';

/** Reacting to a note with one of these asks the bot for help. They are never shown to the pod. */
export const REPORT_EMOJI = '🚩';
export const BLOCK_EMOJI = '🔇';

/**
 * Handle a report or block reaction. A voice note cannot be scanned automatically, so a
 * report sends staff a link to listen. Returns true if the reaction was one of these,
 * whether or not it led anywhere, so the caller knows not to mirror it.
 */
export async function handleSafetyReaction(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser,
  guild: Guild,
  db: Db,
): Promise<boolean> {
  const emoji = reaction.emoji.name;
  if (emoji !== REPORT_EMOJI && emoji !== BLOCK_EMOJI) return false;

  const channelId = reaction.message.channelId;
  const reporter = await memberByRoom(db, channelId);
  const note = await noteByCopy(db, reaction.message.id);
  // Only a member reacting in their own room to someone else's note counts.
  if (!reporter || reporter.userId !== user.id || !note || note.senderId === reporter.id) return true;

  const desk = await fetchRoom(guild, reporter.deskChannelId);
  const link = `https://discord.com/channels/${guild.id}/${channelId}/${reaction.message.id}`;
  if (emoji === REPORT_EMOJI) {
    await addReport(db, note.noteId, reporter.id);
    await notifyStaff(
      guild,
      db,
      `**Report** in ${await podLabel(db, note.podId)}: **${reporter.nickname}** flagged a note from **${note.senderNickname}**. Listen: ${link}`,
    );
    await desk?.send('Thank you. Staff have been told and will listen to the note you flagged.');
    return true;
  }

  if (await addBlock(db, reporter.id, note.senderId)) {
    await notifyStaff(guild, db, `**Block** in ${await podLabel(db, note.podId)}: **${reporter.nickname}** blocked **${note.senderNickname}**. Latest note: ${link}`);
  }
  await desk?.send(
    `You will no longer hear **${note.senderNickname}**, and they will no longer hear you. Staff have been told in case you need more help.`,
  );
  return true;
}
