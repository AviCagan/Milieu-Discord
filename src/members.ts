import { PermissionFlagsBits, type Guild, type GuildMember } from 'discord.js';
import type { Db } from './db/client.js';
import {
  endSeat,
  ensureMember,
  getGuildSettings,
  markLeft,
  memberById,
  memberByUser,
  openSeat,
  podName,
  setDesk,
  setRoom,
  signedUpMembers,
  type Member,
} from './db/store.js';
import { deskMenu } from './desk.js';
import { refreshPodCards } from './podCard.js';
import { podChannelName } from './podNames.js';
import { fillOpenSeats } from './pods.js';
import { WAITING_ROOM_NAME, createDesk, createPodRoom, deleteRoom, fetchRoom } from './rooms.js';
import { refreshWaitingRooms } from './waiting.js';
import { forgetWebhook } from './webhooks.js';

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
 * `note` is posted at their front desk, to explain a change. Returns true if a room was made.
 */
export async function ensureRooms(guild: Guild, db: Db, member: Member, note?: string): Promise<boolean> {
  if (!member.signedUp) return false;
  const { settings } = await getGuildSettings(db, guild.id);
  const seat = await openSeat(db, member.id);
  let made = false;

  // The member's own room is made first so it sits above the front desk, as the layout asks.
  if (!(await fetchRoom(guild, member.roomChannelId))) {
    const name = seat ? podChannelName(await podName(db, seat.podId)) : WAITING_ROOM_NAME;
    const room = await createPodRoom(guild, member.userId, name);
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
  if (note) await desk.send(note);
  return made;
}

/** Put back any missing rooms for everyone who has signed up, for example after the bot was offline. */
export async function syncRooms(guild: Guild, db: Db): Promise<number> {
  let restored = 0;
  for (const member of await signedUpMembers(db, guild.id)) {
    if (await ensureRooms(guild, db, member)) restored += 1;
  }
  await refreshWaitingRooms(guild, db);
  return restored;
}

/** Someone who signed up before has come back: give them their rooms again. */
export async function handleJoin(guildMember: GuildMember, db: Db): Promise<void> {
  if (!canTakePart(guildMember)) return;
  const member = await memberByUser(db, guildMember.guild.id, guildMember.id);
  if (!member?.signedUp) return;
  // Looking the record up this way also clears the mark that they had left.
  await ensureMember(db, guildMember.guild.id, guildMember.id);
  await ensureRooms(guildMember.guild, db, member);
  await refreshWaitingRooms(guildMember.guild, db);
}

/**
 * Swap a member's pod room for a fresh waiting room, and tell them why at their front desk.
 * Used when they leave a pod, so that pod's notes do not stay with them.
 */
export async function resetPodRoom(guild: Guild, db: Db, memberId: number, note: string): Promise<void> {
  const member = await memberById(db, memberId);
  if (!member) return;
  if (member.roomChannelId) {
    forgetWebhook(member.roomChannelId);
    await deleteRoom(guild, member.roomChannelId);
    await setRoom(db, member.id, null);
  }
  await ensureRooms(guild, db, { ...member, roomChannelId: null }, note);
  await refreshWaitingRooms(guild, db);
}

/** Someone left the server: free their seat, remove their rooms and update their pod's cards. */
export async function handleLeave(guild: Guild, userId: string, db: Db): Promise<void> {
  const member = await memberByUser(db, guild.id, userId);
  if (!member) return;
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
    await fillOpenSeats(guild, db, settings);
  }
  // One fewer person is signed up, so every waiting room's count changes.
  await refreshWaitingRooms(guild, db);
}
