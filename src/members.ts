import { PermissionFlagsBits, type Guild, type GuildMember } from 'discord.js';
import { endPodCall } from './calls.js';
import type { Db } from './db/client.js';
import {
  counts,
  endSeat,
  ensureMember,
  getGuildSettings,
  markLeft,
  memberById,
  memberByUser,
  openSeat,
  setDesk,
  setRoom,
  signedUpMembers,
  type Member,
} from './db/store.js';
import { deskMenu } from './desk.js';
import { POD_ROOM_PLACEHOLDER, refreshPodCards } from './podCard.js';
import { fillOpenSeats } from './pods.js';
import { createDesk, createPodRoom, deleteRoom, fetchRoom } from './rooms.js';
import type { Settings } from './settings.js';
import { forgetWebhook } from './webhooks.js';

/**
 * Staff cannot join a pod: an administrator can see every channel, so they could never be
 * anonymous in one. Someone who runs the pilot and wants to take part needs a second,
 * ordinary account.
 */
export function canTakePart(member: GuildMember): boolean {
  return !member.user.bot && !member.permissions.has(PermissionFlagsBits.Administrator);
}

export function waitingMessage(member: Member, settings: Settings, signedUp: number, podsOpen: number): string {
  const progress =
    podsOpen === 0 && signedUp < settings.podsOpenAt
      ? `Pods open once ${settings.podsOpenAt} people have signed up. So far there are ${signedUp}.`
      : 'You are on the waiting list for the next pod.';
  return `You are signed up as **${member.podName}**. ${progress} A message will appear here when your pod is ready.`;
}

/**
 * Make sure a signed-up member has both private rooms, each showing the right thing for where
 * they are. `note` is posted at their front desk first, to explain a change. Returns true if a room was made.
 */
export async function ensureRooms(guild: Guild, db: Db, member: Member, note?: string): Promise<boolean> {
  if (!member.signedUp) return false;
  const { settings } = await getGuildSettings(db, guild.id);
  const seat = await openSeat(db, member.id);
  let made = false;

  let desk = await fetchRoom(guild, member.deskChannelId);
  const hadDesk = desk !== null;
  // The pod room is made first so it sits above the front desk, as the layout asks.
  if (!(await fetchRoom(guild, member.roomChannelId))) {
    const room = await createPodRoom(guild, member.userId);
    await setRoom(db, member.id, room.id);
    if (seat) await refreshPodCards(guild, db, seat.podId, settings.noteCapSeconds);
    else await room.send(POD_ROOM_PLACEHOLDER);
    made = true;
  }
  if (!desk) {
    desk = await createDesk(guild, member.userId);
    await setDesk(db, member.id, desk.id);
    made = true;
  }

  if (note) await desk.send(note);
  if (!hadDesk || note) {
    if (!seat) {
      const totals = await counts(db, guild.id);
      await desk.send(waitingMessage(member, settings, totals.signedUp, totals.pods));
    }
  }
  if (!hadDesk) {
    const menu = await desk.send(deskMenu());
    // Pinned so the buttons are always one tap away, however much has been posted since.
    await menu.pin().catch(() => undefined);
  }
  return made;
}

/** Put back any missing rooms for everyone who has signed up, for example after the bot was offline. */
export async function syncRooms(guild: Guild, db: Db): Promise<number> {
  let restored = 0;
  for (const member of await signedUpMembers(db, guild.id)) {
    if (await ensureRooms(guild, db, member)) restored += 1;
  }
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
}

/**
 * Swap a member's pod room for a new, empty one, and tell them why at their front desk.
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
    // A call in progress ends, so nobody is left on it with someone who has gone.
    await endPodCall(guild, db, podId, new Date());
    await refreshPodCards(guild, db, podId, settings.noteCapSeconds);
    await fillOpenSeats(guild, db, settings);
  }
}
