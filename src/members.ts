import { PermissionFlagsBits, type Guild, type GuildMember } from 'discord.js';
import type { Db } from './db/client.js';
import {
  REMOVED_BY_STAFF,
  copiesOf,
  countRemoval,
  endSeat,
  ensureMember,
  eraseMember,
  getGuildSettings,
  hostSeats,
  markLeft,
  memberById,
  memberByUser,
  noteCopiesBy,
  openSeat,
  podRoster,
  setDesk,
  setHello,
  setInactive,
  setNickname,
  setRemoved,
  setRoom,
  signedUpMembers,
  type Member,
} from './db/store.js';
import { markRemovedByBot, noticeLeaving, wasRemovedByBot, whereTheyWere } from './departures.js';
import { deskMenu } from './desk.js';
import { loadNote } from './history.js';
import { stopHosting, syncHost } from './host.js';
import { avatarUrl, cleanName } from './nicknames.js';
import { tellAtDesk } from './notify.js';
import { refreshPodCards } from './podCard.js';
import { oneAtATime, settlePods } from './placement.js';
import { setInactiveRoleFor } from './roles.js';
import { POD_ROOM_NAME, WAITING_ROOM_NAME, createDesk, createPodRoom, deleteRoom, fetchRoom } from './rooms.js';
import { notifyStaff } from './staff.js';
import { refreshWaitingRooms } from './waiting.js';
import { forgetWebhook, sendVoiceNote } from './webhooks.js';

/**
 * Staff cannot join a pod: an administrator can see every channel, so they could never be
 * anonymous in one. Someone who runs the pilot and wants to take part needs a second,
 * ordinary account.
 */
export function canTakePart(member: GuildMember): boolean {
  return !member.user.bot && !member.permissions.has(PermissionFlagsBits.Administrator);
}

/**
 * Make sure a signed-up member has both private rooms. Their own room is a waiting room until
 * they are in a pod; the caller refreshes the waiting rooms afterwards, so the count appears.
 * `note` is posted at their front desk, to explain a change. `signingUp` makes the rooms for
 * someone who has done everything but record their hello, which they do in the first of them.
 * Returns true if a room was made.
 */
export async function ensureRooms(guild: Guild, db: Db, member: Member, note?: string, signingUp = false): Promise<boolean> {
  // Someone staff removed keeps no rooms.
  if ((!member.signedUp && !signingUp) || member.removed) return false;
  const { settings } = await getGuildSettings(db, guild.id);
  const seat = await openSeat(db, member.id);
  let made = false;

  // The member's own room is made first so it sits above the front desk, as the layout asks.
  if (!(await fetchRoom(guild, member.roomChannelId))) {
    const room = await createPodRoom(guild, member.userId, seat ? POD_ROOM_NAME : WAITING_ROOM_NAME);
    await setRoom(db, member.id, room.id);
    if (seat) await refreshPodCards(guild, db, seat.podId, settings.noteCapSeconds);
    made = true;
  }
  let desk = await fetchRoom(guild, member.deskChannelId);
  if (!desk) {
    desk = await createDesk(guild, member.userId);
    await setDesk(db, member.id, desk.id);
    made = true;
    const menu = await desk.send(deskMenu());
    // Pinned so the button is always one tap away, however much has been posted since.
    await menu.pin().catch(() => undefined);
  }
  if (note) await tellAtDesk(guild, db, desk.id, note);
  return made;
}

const UNKNOWN_MEMBER = 10007;

/** Whether this person has left the server. Only Discord saying so outright counts; any other failure does not. */
async function hasLeft(guild: Guild, userId: string): Promise<boolean> {
  return guild.members
    .fetch(userId)
    .then(() => false)
    .catch((error: { code?: unknown }) => error?.code === UNKNOWN_MEMBER);
}

/**
 * Catch up after the bot was offline: tidy up after anyone who left the server meanwhile, and
 * put back any missing rooms for everyone else who has signed up.
 */
export async function syncRooms(guild: Guild, db: Db): Promise<number> {
  let restored = 0;
  // If the member list cannot be fetched, nobody is treated as gone.
  const present = await guild.members.fetch().catch(() => null);
  for (const member of await signedUpMembers(db, guild.id)) {
    // Missing from the list and confirmed one by one, since a wrong answer here deletes rooms.
    if (present && !present.has(member.userId) && (await hasLeft(guild, member.userId))) {
      await handleLeave(guild, member.userId, db, { offline: true });
      continue;
    }
    if (await ensureRooms(guild, db, member)) restored += 1;
  }
  // The host: gone if they left while the bot was offline, and otherwise a seat and a room in every open pod.
  const { hostUserId } = await getGuildSettings(db, guild.id);
  if (hostUserId && present && !present.has(hostUserId) && (await hasLeft(guild, hostUserId))) {
    await handleLeave(guild, hostUserId, db);
  } else {
    await oneAtATime(guild.id, () => syncHost(guild, db));
  }
  await refreshWaitingRooms(guild, db);
  return restored;
}

/** Someone who signed up before has come back: give them their rooms again. */
export async function handleJoin(guildMember: GuildMember, db: Db): Promise<void> {
  if (!canTakePart(guildMember)) return;
  const member = await memberByUser(db, guildMember.guild.id, guildMember.id);
  if (!member?.signedUp || member.removed) return;
  // Looking the record up this way also clears the mark that they had left.
  await ensureMember(db, guildMember.guild.id, guildMember.id);
  await ensureRooms(guildMember.guild, db, member);
  // Discord drops a person's roles when they leave, so the inactive role is given again.
  if (member.inactive) await setInactiveRoleFor(guildMember.guild, db, member.userId, true);
  // They may be able to take a free seat, or complete a new pod, straight away.
  await settlePods(guildMember.guild, db);
}

/**
 * Swap a member's pod room for a fresh waiting room, and tell them why at their front desk.
 * Used when they leave a pod, so that pod's notes do not stay with them.
 */
export async function resetPodRoom(guild: Guild, db: Db, memberId: number, note: string): Promise<void> {
  const member = await memberById(db, memberId);
  if (!member) return;
  // Their hello is a recording in the room that is about to go, so its audio is taken out first.
  const hello =
    member.hello && member.nickname !== null && member.avatar !== null
      ? await loadNote(guild, [
          { channelId: member.hello.channelId, messageId: member.hello.messageId },
          ...(member.hello.noteId ? await copiesOf(db, member.hello.noteId) : []),
        ]).catch(() => null)
      : null;
  if (member.roomChannelId) {
    forgetWebhook(member.roomChannelId);
    await deleteRoom(guild, member.roomChannelId);
    await setRoom(db, member.id, null);
  }
  await ensureRooms(guild, db, { ...member, roomChannelId: null }, note || undefined);
  if (hello && member.hello && member.nickname !== null && member.avatar !== null) {
    // And put in the new room, so their next pod can still be played it.
    const room = await fetchRoom(guild, (await memberById(db, memberId))?.roomChannelId ?? null);
    try {
      if (room) {
        await room.send({ content: 'Your hello, kept from before. Your next pod hears it when you join. Record a new one here to replace it.', allowedMentions: { parse: [] } });
        const messageId = await sendVoiceNote(room, { username: member.nickname, avatarURL: avatarUrl(member.avatar) }, hello);
        await setHello(db, member.id, { channelId: room.id, messageId, seconds: member.hello.seconds });
      }
    } catch (error) {
      console.error(`Could not carry member ${memberId}'s hello to their new room:`, error);
    }
  }
  await refreshWaitingRooms(guild, db);
}

/** What Discord says about someone who has left, when it says anything. */
export interface Leaver {
  /** Their Discord username. */
  username?: string | null;
  bot?: boolean;
  /** Set when they left while the bot was offline, and it is only finding out now. */
  offline?: boolean;
}

/**
 * Someone left the server: free their seat, remove their rooms and update their pod's cards.
 * If they left of their own accord, staff are told who they were and where, and they are asked
 * by direct message why they left, with a link back. If the bot removed them, whatever removed
 * them has told staff already, so nothing more is said.
 */
export async function handleLeave(guild: Guild, userId: string, db: Db, leaver: Leaver = {}): Promise<void> {
  const member = await memberByUser(db, guild.id, userId);
  const removedByUs = wasRemovedByBot(guild.id, userId);
  if (!member) {
    if (!removedByUs && !leaver.bot) {
      await noticeLeaving(guild, db, userId, undefined, await whereTheyWere(db, undefined), leaver.username ?? null, leaver);
    }
    return;
  }
  if (member.host) {
    // The host has no seat or rooms of a member's kind. They go from every pod at once.
    const stopped = await oneAtATime(guild.id, () => stopHosting(guild, db));
    await markLeft(db, member.id);
    if (stopped) await notifyStaff(guild, db, `The host, **${stopped.nickname}**, left the server, so they are out of ${stopped.pods} pod(s). There is no host now.`);
    return;
  }
  // Where they were is read before their seat is freed.
  const where = await whereTheyWere(db, member);
  const podId = await endSeat(db, member.id, 'left the server');
  await markLeft(db, member.id);
  for (const channelId of [member.roomChannelId, member.deskChannelId]) {
    if (!channelId) continue;
    forgetWebhook(channelId);
    await deleteRoom(guild, channelId);
  }
  if (podId !== undefined) {
    const { settings } = await getGuildSettings(db, guild.id);
    await refreshPodCards(guild, db, podId, settings.noteCapSeconds);
  }
  if (!removedByUs && !leaver.bot) await noticeLeaving(guild, db, userId, member, where, leaver.username ?? null, leaver);
  // Their seat is offered to the waiting room, and every count changes.
  await settlePods(guild, db);
}

const CANNOT_KICK =
  'The bot cannot remove that person from the server. It needs the Kick Members permission and a role above theirs.';

/** Why the bot could not remove this person from the server, or null if it can, or they have already gone. */
export async function kickProblem(guild: Guild, userId: string): Promise<string | null> {
  const target = await guild.members.fetch(userId).catch(() => null);
  return !target || target.kickable ? null : CANNOT_KICK;
}

/**
 * Remove someone from the Discord server. Discord then reports that they left, and
 * `handleLeave` tidies up their rooms. Returns why it failed, or null if they are gone.
 */
export async function kickFromServer(guild: Guild, userId: string): Promise<string | null> {
  const target = await guild.members.fetch(userId).catch(() => null);
  if (!target) return null;
  if (!target.kickable) return CANNOT_KICK;
  try {
    // Discord then reports that they left. That report is not news: whatever removed them tells staff.
    markRemovedByBot(guild.id, userId);
    await target.kick('Removed from the pilot by staff');
    return null;
  } catch (error) {
    return `The bot could not remove that person from the server: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** What a removal did: `moved` to a waiting room for a different pod, or `out` for good. */
export type Removal = 'moved' | 'out';

/**
 * Staff remove someone from their pod. Their seat is freed and offered to the waiting room.
 * The first time, they go back to a waiting room and are placed in a different pod, never the
 * one they were removed from. After that, or with `final`, they are not placed in a pod again:
 * they stay in the server with only their front desk. Returns what happened, or null if they
 * were already out for good.
 */
export async function removeFromPod(
  guild: Guild,
  db: Db,
  memberId: number,
  now: Date,
  options: { final?: boolean } = {},
): Promise<Removal | null> {
  const member = await memberById(db, memberId);
  if (!member || member.removed) return null;
  const podId = await endSeat(db, member.id, REMOVED_BY_STAFF);
  const removals = await countRemoval(db, member.id);
  const outcome: Removal = options.final || removals > 1 ? 'out' : 'moved';

  if (outcome === 'out') {
    await setRemoved(db, member.id, now);
    if (member.inactive) await setInactiveRoleFor(guild, db, member.userId, false);
    if (member.roomChannelId) {
      forgetWebhook(member.roomChannelId);
      await deleteRoom(guild, member.roomChannelId);
      await setRoom(db, member.id, null);
    }
    await tellAtDesk(
      guild,
      db,
      member.deskChannelId,
      removals > 1
        ? 'Staff have removed you from a pod for the second time. You will not be placed in a pod again.'
        : 'Staff have removed you from your pod. You will not be placed in a pod again.',
    );
  } else if (podId !== undefined) {
    // Their old room goes with its notes, and a waiting room takes its place.
    await resetPodRoom(
      guild,
      db,
      member.id,
      'Staff have removed you from your pod. You will be placed in a different one. If it happens again, you will not be placed in a pod.',
    );
  } else {
    await tellAtDesk(
      guild,
      db,
      member.deskChannelId,
      'Staff have upheld a report about you. If it happens again, you will not be placed in a pod.',
    );
  }

  if (podId !== undefined) {
    const { settings } = await getGuildSettings(db, guild.id);
    await refreshPodCards(guild, db, podId, settings.noteCapSeconds);
    for (const mate of await podRoster(db, podId)) {
      const room = await fetchRoom(guild, mate.roomChannelId);
      await room
        ?.send({ content: `**${member.nickname}** is no longer in your pod.`, allowedMentions: { parse: [] } })
        .catch(() => undefined);
    }
  }
  await settlePods(guild, db);
  return outcome;
}

/**
 * Erase a member's personal data at their request: both rooms, every copy of their voice notes
 * in other members' rooms, and everything that says who they were. Returns how many copies of
 * their notes were taken out of other rooms.
 */
export async function eraseFromPilot(guild: Guild, db: Db, member: Member): Promise<number> {
  const seat = await openSeat(db, member.id);
  if (member.inactive) await setInactiveRoleFor(guild, db, member.userId, false);

  let removed = 0;
  const rooms = new Map<string, Awaited<ReturnType<typeof fetchRoom>>>();
  for (const copy of await noteCopiesBy(db, member.id)) {
    // Their own room is deleted whole below.
    if (copy.channelId === member.roomChannelId) continue;
    if (!rooms.has(copy.channelId)) rooms.set(copy.channelId, await fetchRoom(guild, copy.channelId));
    const deleted = await rooms
      .get(copy.channelId)
      ?.messages.delete(copy.messageId)
      .then(() => true)
      .catch(() => false);
    if (deleted) removed += 1;
  }
  for (const channelId of [member.roomChannelId, member.deskChannelId]) {
    if (!channelId) continue;
    forgetWebhook(channelId);
    await deleteRoom(guild, channelId);
  }
  await eraseMember(db, member.id);

  if (seat) {
    const { settings } = await getGuildSettings(db, guild.id);
    await refreshPodCards(guild, db, seat.podId, settings.noteCapSeconds);
    for (const mate of await podRoster(db, seat.podId)) {
      const room = await fetchRoom(guild, mate.roomChannelId);
      await room
        ?.send({ content: `**${member.nickname}** is no longer in your pod.`, allowedMentions: { parse: [] } })
        .catch(() => undefined);
    }
  }
  await settlePods(guild, db);
  return removed;
}

/**
 * Undo a removal: it no longer counts, and the member can be placed again. If they are in the
 * server and have no room they get a waiting room straight away; if they were removed from the
 * server they get one when they rejoin. Returns whether they are in the server now.
 */
export async function restoreToPilot(guild: Guild, db: Db, member: Member): Promise<boolean> {
  await setRemoved(db, member.id, null);
  // The removal being undone no longer counts against them.
  await countRemoval(db, member.id, -1);
  const here = await guild.members.fetch(member.userId).catch(() => null);
  // Someone who was only moved to a different pod carries on where they are, with a clean record.
  if (!member.removed) {
    if (here) await tellAtDesk(guild, db, member.deskChannelId, 'Staff have taken a removal off your record.');
    return here !== null;
  }
  // Someone removed while marked inactive comes back ready to be placed, not needing "I'm back".
  await setInactive(db, member.id, null);
  if (!here) return false;
  await ensureRooms(
    guild,
    db,
    { ...member, removed: false, inactive: false },
    'Staff have put you back in the pilot. You are in the waiting room for a pod.',
  );
  await settlePods(guild, db);
  return true;
}

/**
 * Staff give a member a different name, for one that got past the sign-up checks. The new
 * name goes through the same checks. Voice notes already passed on keep the old name, because
 * Discord does not let a sent note be renamed.
 */
export async function renameMember(
  guild: Guild,
  db: Db,
  member: Member,
  raw: string,
): Promise<{ nickname: string } | { problem: string }> {
  const account = await guild.members.fetch(member.userId).catch(() => null);
  const name = cleanName(raw, account?.user.username ? [account.user.username] : []);
  if ('problem' in name) return name;
  if (!(await setNickname(db, member, name.nickname))) {
    return { problem: `Someone already has the nickname **${name.nickname}**.` };
  }

  const seat = await openSeat(db, member.id);
  // The host's new name goes on the card of every pod they sit in.
  const podIds = member.host ? (await hostSeats(db, guild.id)).map((hosted) => hosted.podId) : seat ? [seat.podId] : [];
  const { settings } = await getGuildSettings(db, guild.id);
  for (const podId of podIds) await refreshPodCards(guild, db, podId, settings.noteCapSeconds);
  if (podIds.length === 0) await refreshWaitingRooms(guild, db);
  await tellAtDesk(
    guild,
    db,
    member.deskChannelId,
    `Staff have changed your nickname to **${name.nickname}**. This is the name your pod sees from now on.`,
  );
  return name;
}
