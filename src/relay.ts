import type {
  Client,
  Guild,
  Message,
  MessageReaction,
  PartialMessageReaction,
  PartialUser,
  User,
} from 'discord.js';
import type { Db } from './db/client.js';
import {
  blockedWith,
  getGuildSettings,
  helloRooms,
  hostSeatByRoom,
  hostSeats,
  memberByRoom,
  noteSender,
  noteStreak,
  openSeat,
  otherCopies,
  podRoster,
  recordNote,
  recordedMessages,
  setHello,
  signedUpMembers,
  type Member,
  type NoteCopy,
} from './db/store.js';
import { memberSpoke } from './habit.js';
import { finishSignUp, owesHello } from './intake.js';
import { refreshPodCards } from './podCard.js';
import { avatarUrl } from './nicknames.js';
import { fetchRoom } from './rooms.js';
import { notifyStaff } from './staff.js';
import { exceedsCap, formatDuration, isVoiceNote, noteInfo } from './voice.js';
import { download, sendVoiceNote } from './webhooks.js';

const NOTICE_LIFETIME_MS = 12_000;

/** Tell a member something in their own room, then clear it so the room stays voice-only. */
async function notice(message: Message<true>, text: string): Promise<void> {
  const sent = await message.channel.send({ content: text, allowedMentions: { parse: [] } });
  // unref: a pending clean-up must not keep the process alive at shutdown.
  setTimeout(() => void sent.delete().catch(() => undefined), NOTICE_LIFETIME_MS).unref();
}

// Messages being handled at this moment, and messages the catch-up pass has already tried.
const inHand = new Set<string>();
const caughtUp = new Set<string>();

/**
 * How far back in a room the catch-up pass looks, and how old a message must be before it
 * steps in. The wait gives the ordinary handling time to go first.
 */
const CATCH_UP_MESSAGES = 30;
const CATCH_UP_AFTER_MS = 15 * 1000;

const UNKNOWN_MESSAGE = 10008;

// Staff are told when a message cannot be removed, but not more than once in this long.
const REMOVAL_ALERT_EVERY_MS = 10 * 60 * 1000;
const lastRemovalAlert = new Map<string, number>();

/** Take a message out of a member's room. If Discord refuses, staff are told, because the room is no longer voice-only. */
async function remove(message: Message<true>, db: Db): Promise<void> {
  try {
    await message.delete();
  } catch (error) {
    // Already gone is as good as removed.
    if ((error as { code?: unknown }).code === UNKNOWN_MESSAGE) return;
    console.error(`Could not remove a message in room ${message.channelId}:`, error);
    const last = lastRemovalAlert.get(message.guildId) ?? 0;
    if (Date.now() - last < REMOVAL_ALERT_EVERY_MS) return;
    lastRemovalAlert.set(message.guildId, Date.now());
    await notifyStaff(
      message.guild,
      db,
      `The bot could not remove a message from a member's room (${error instanceof Error ? error.message : String(error)}). ` +
        'Check that it still has the Manage Messages permission.',
    ).catch(() => undefined);
  }
}

/**
 * Handle a message posted in a member's room: remove anything that is not a voice note from
 * that member, and copy a voice note into every pod-mate's room as a voice note under the
 * sender's nickname.
 */
export async function handleRoomMessage(message: Message, db: Db): Promise<void> {
  // The bot's own posts and the voice notes it relays are left alone. Another bot's post is not:
  // it is handled like anyone else's, which in a member's room means it is removed.
  if (!message.inGuild() || message.webhookId || message.author.id === message.guild.client.user.id) return;
  // The catch-up pass must not pick up a message that is being dealt with right now.
  if (inHand.has(message.id)) return;
  inHand.add(message.id);
  try {
    await handleMemberRoomMessage(message, db);
  } finally {
    inHand.delete(message.id);
  }
}

async function handleMemberRoomMessage(message: Message<true>, db: Db): Promise<void> {
  // The host has a room for each pod they sit in. It works as a member's room does.
  const hosting = await hostSeatByRoom(db, message.channelId);
  const member = hosting?.member ?? (await memberByRoom(db, message.channelId));
  if (!member) return;
  // Staff can see every room. Whatever anyone but the room's own member posts is taken out,
  // voice notes included, so the room only ever holds its pod's voices.
  if (member.userId !== message.author.id) {
    await remove(message, db);
    await notice(message, 'Only the member this room belongs to can post here, so that message was removed.');
    return;
  }

  if (!isVoiceNote(message)) {
    await remove(message, db);
    await notice(message, 'This room is voice notes only. Hold the microphone button to record one.');
    return;
  }

  // Discord can deliver a message late, after the catch-up pass has dealt with it. A note is passed on once.
  if (await noteSender(db, message.id)) return;
  // Their hello stays in their room. It is played to their pod when they join, not from here.
  if (member.hello?.messageId === message.id) return;

  const info = noteInfo(message);
  const { settings } = await getGuildSettings(db, message.guildId);
  const tooLong = info !== null && exceedsCap(info.durationSeconds, settings.noteCapSeconds);
  const seat = hosting ?? (await openSeat(db, member.id));

  // Not in a pod yet: the only voice note that belongs here is their hello.
  if (!seat && (owesHello(member) || (member.signedUp && !member.removed))) {
    await takeHello(message, db, member, info, tooLong ? settings.noteCapSeconds : null);
    return;
  }
  if (!seat || member.nickname === null || member.avatar === null) {
    await remove(message, db);
    await notice(message, 'Press **Get started** above to sign up first.');
    return;
  }

  if (!info) {
    await notice(message, 'That note arrived without its audio details, so it was not passed on. Please try again.');
    return;
  }
  if (tooLong) {
    await remove(message, db);
    await notice(
      message,
      `That note was ${formatDuration(info.durationSeconds)}. The limit is ` +
        `${formatDuration(settings.noteCapSeconds)}, so it was not passed on.`,
    );
    return;
  }

  // Nobody fills the room on their own: after so many notes in a row, the next waits until
  // someone else has spoken or a while has passed. The host, who is there to get a pod going, is exempt.
  if (!hosting && settings.notesInARow > 0) {
    const streak = await noteStreak(db, seat.podId, member.id, member.hello?.noteId ?? null);
    const waitMs = settings.cooldownMinutes * 60_000 - (message.createdTimestamp - (streak.lastAt?.getTime() ?? 0));
    if (streak.count >= settings.notesInARow && waitMs > 0) {
      await remove(message, db);
      const minutes = Math.ceil(waitMs / 60_000);
      await notice(
        message,
        `That is ${streak.count} voice notes in a row from you, so this one was not passed on. Give your pod a chance to reply: ` +
          `you can send another once someone else has spoken, or in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
      );
      return;
    }
  }

  const roster = await podRoster(db, seat.podId);
  const blocked = await blockedWith(db, member.id);
  const targets = roster.filter(
    (mate) => mate.memberId !== member.id && mate.roomChannelId !== null && !blocked.has(mate.memberId),
  );
  let data: Buffer;
  try {
    data = await download(info.url);
  } catch (error) {
    // Without the audio nothing can be passed on, and the sender must not think it was.
    console.error(`Pod ${seat.podId}: could not fetch a note's audio:`, error);
    await notice(message, 'That note could not be delivered. Please try again in a moment.');
    return;
  }
  const audio = { data, durationSeconds: info.durationSeconds, waveform: info.waveform };
  const identity = { username: member.nickname, avatarURL: avatarUrl(member.avatar) };

  // A failure in one room must not stop the note reaching the others.
  const outcomes = await Promise.allSettled(
    targets.map(async (mate): Promise<NoteCopy> => {
      const room = await fetchRoom(message.guild, mate.roomChannelId);
      if (!room) throw new Error(`Room for member ${mate.memberId} is missing.`);
      return { channelId: room.id, messageId: await sendVoiceNote(room, identity, audio) };
    }),
  );
  const delivered = outcomes.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []));
  const failures = outcomes.flatMap((outcome) => (outcome.status === 'rejected' ? [outcome.reason] : []));
  for (const reason of failures) console.error(`Pod ${seat.podId}: a note was not delivered to one room:`, reason);

  await recordNote(
    db,
    {
      podId: seat.podId,
      seatId: seat.seatId,
      memberId: member.id,
      seconds: info.durationSeconds,
      failed: failures.length,
      sentAt: message.createdAt,
    },
    [{ channelId: message.channelId, messageId: message.id }, ...delivered],
  );

  // Speaking again clears any nudges.
  await memberSpoke(db, seat.seatId);

  if (targets.length > 0 && delivered.length === 0) {
    await notice(message, 'That note could not be delivered. Please try again in a moment.');
  }
  await refreshPodCards(message.guild, db, seat.podId, settings.noteCapSeconds);
}

/**
 * A voice note from someone who is not in a pod. If they owe their hello, this is it, and
 * their sign-up is complete. If they are already signed up and waiting, it replaces the hello
 * they recorded before. `capSeconds` is set when the note is over the limit.
 */
async function takeHello(
  message: Message<true>,
  db: Db,
  member: Member,
  info: ReturnType<typeof noteInfo>,
  capSeconds: number | null,
): Promise<void> {
  if (!info) {
    await notice(message, 'That note arrived without its audio details. Please record it again.');
    return;
  }
  if (capSeconds !== null) {
    await remove(message, db);
    await notice(message, `That note was ${formatDuration(info.durationSeconds)}. Keep your hello under ${formatDuration(capSeconds)} and record it again.`);
    return;
  }
  const hello = { channelId: message.channelId, messageId: message.id, seconds: info.durationSeconds };
  if (member.signedUp) {
    // Recorded again while waiting: the newer one is kept, and the older one goes from the room.
    await setHello(db, member.id, hello);
    if (member.hello && member.hello.messageId !== message.id) {
      await message.channel.messages.delete(member.hello.messageId).catch(() => undefined);
    }
    await notice(
      message,
      member.hello ? 'Your hello has been replaced with this one. Your pod hears it when you join.' : 'Thanks. Your pod hears this when you join.',
    );
    return;
  }
  if (!(await finishSignUp(message.guild, db, member, hello))) {
    await remove(message, db);
    await notice(message, 'Someone else has just taken your name. Press **Get started** above to choose another, then record your hello again.');
  }
}

/**
 * Deal with anything in members' rooms that the bot did not handle when it was posted, because
 * it was restarting or something failed at that moment. Typed messages are removed, and a
 * voice note that was never passed on is passed on now. Run at start-up and then regularly.
 * Each message is tried once; one that fails again is left for staff to see.
 */
export async function catchUpRooms(guild: Guild, db: Db, now: Date): Promise<void> {
  const roomIds = [
    ...(await signedUpMembers(db, guild.id)).map((member) => member.roomChannelId),
    ...(await hostSeats(db, guild.id)).map((seat) => seat.roomChannelId),
  ];
  // Someone who recorded their hello while the bot was away is signed up by this pass too.
  roomIds.push(...(await helloRooms(db, guild.id)));
  for (const roomId of roomIds) {
    const room = await fetchRoom(guild, roomId);
    const recent = await room?.messages.fetch({ limit: CATCH_UP_MESSAGES }).catch(() => null);
    if (!recent) continue;
    // Oldest first, so notes are passed on in the order they were recorded.
    const waiting = [...recent.values()]
      .filter((message) => !message.webhookId && message.author.id !== guild.client.user.id)
      .filter((message) => now.getTime() - message.createdTimestamp >= CATCH_UP_AFTER_MS)
      .filter((message) => !inHand.has(message.id) && !caughtUp.has(message.id))
      .sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    // A voice note on record has already been passed on.
    const done = await recordedMessages(db, waiting.map((message) => message.id));
    for (const message of waiting) {
      if (done.has(message.id)) continue;
      caughtUp.add(message.id);
      await handleRoomMessage(message, db).catch((error) => console.error(`Could not catch up on a message in room ${message.channelId}:`, error));
    }
  }
}

/** Copy a standard emoji reaction onto every other copy of the same note. */
export async function mirrorReaction(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser,
  db: Db,
  client: Client,
): Promise<void> {
  // Custom emoji belong to other servers and cannot be mirrored reliably, so only standard ones cross.
  if (user.id === client.user?.id || reaction.emoji.id !== null || reaction.emoji.name === null) return;
  for (const copy of await otherCopies(db, reaction.message.id)) {
    const channel = await client.channels.fetch(copy.channelId).catch(() => null);
    if (!channel?.isTextBased()) continue;
    // The mirrored reaction is the bot's own, so it shows without saying who left it.
    await channel.messages.react(copy.messageId, reaction.emoji.name).catch(() => undefined);
  }
}
