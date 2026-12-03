import type { Guild, MessageReaction, PartialMessageReaction, PartialUser, User } from 'discord.js';
import type { Db } from './db/client.js';
import { addBlock, blockedWith, memberByRoom, noteSender, removeBlock } from './db/store.js';
import { fetchRoom } from './rooms.js';
import { notifyStaff, podLabel } from './staff.js';

/** Reacting to a note with this stops notes passing between the two members. It is never shown to the pod. */
export const BLOCK_EMOJI = '🔇';

/**
 * Handle a block reaction. Returns true if the reaction was the block emoji, whether or not
 * it led anywhere, so the caller knows not to mirror it to the rest of the pod.
 */
export async function handleBlockReaction(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser,
  guild: Guild,
  db: Db,
): Promise<boolean> {
  if (reaction.emoji.name !== BLOCK_EMOJI) return false;

  const blocker = await memberByRoom(db, reaction.message.channelId);
  const note = await noteSender(db, reaction.message.id);
  // Only a member reacting in their own room to someone else's note counts.
  if (!blocker || blocker.userId !== user.id || !note || note.senderId === blocker.id) return true;

  if (await addBlock(db, blocker.id, note.senderId)) {
    await notifyStaff(guild, db, `**Block** in ${await podLabel(db, note.podId)}: **${blocker.nickname}** blocked **${note.nickname}**.`);
  }
  const desk = await fetchRoom(guild, blocker.deskChannelId);
  await desk?.send(
    `You will no longer hear **${note.nickname}**, and they will no longer hear you. Take the ${BLOCK_EMOJI} off their note to undo this. ` +
      'Staff have been told in case you need more help.',
  );
  return true;
}

/**
 * The mute reaction was taken off a note: the member hears that person again. Returns true if
 * the reaction was the mute emoji, so the caller knows there is nothing to mirror.
 */
export async function handleBlockReactionRemoved(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser,
  guild: Guild,
  db: Db,
): Promise<boolean> {
  if (reaction.emoji.name !== BLOCK_EMOJI) return false;

  const blocker = await memberByRoom(db, reaction.message.channelId);
  const note = await noteSender(db, reaction.message.id);
  if (!blocker || blocker.userId !== user.id || !note || note.senderId === blocker.id) return true;
  // Only their own mute is lifted. If the other person has muted them too, that one stands.
  if (!(await removeBlock(db, blocker.id, note.senderId))) return true;

  const stillMuted = (await blockedWith(db, blocker.id)).has(note.senderId);
  const desk = await fetchRoom(guild, blocker.deskChannelId);
  await desk?.send(
    stillMuted
      ? `You have taken your mute off **${note.nickname}**. They have muted you as well, so you will not hear each other until they undo theirs.`
      : `You will hear **${note.nickname}** again from now on, and they will hear you.`,
  );
  await notifyStaff(guild, db, `**Unblock** in ${await podLabel(db, note.podId)}: **${blocker.nickname}** unmuted **${note.nickname}**.`);
  return true;
}
