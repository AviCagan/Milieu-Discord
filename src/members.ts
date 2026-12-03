import { PermissionFlagsBits, type Guild, type GuildMember } from 'discord.js';
import type { Db } from './db/client.js';
import {
  counts,
  endSeat,
  ensureMember,
  getGuildSettings,
  markLeft,
  memberByUser,
  openSeat,
  setRoom,
  type Member,
} from './db/store.js';
import { waitingMessage, welcomeMessage } from './intake.js';
import { refreshPodCards } from './podCard.js';
import { fillOpenSeats } from './pods.js';
import { createRoom, deleteRoom, fetchRoom } from './rooms.js';
import { forgetWebhook } from './webhooks.js';

/**
 * Staff are not given a room: an administrator can see every channel, so they could never
 * be anonymous in a pod. Someone who runs the pilot and wants to take part needs a second,
 * ordinary account.
 */
function takesPart(member: GuildMember): boolean {
  return !member.user.bot && !member.permissions.has(PermissionFlagsBits.Administrator);
}

/**
 * Make sure this person has a private room showing the right thing for where they are:
 * the welcome and sign-up button, the waiting note, or their pod card. Returns true if a room was made.
 * `preface` is posted first in a new room, to explain why the member is seeing a fresh one.
 */
export async function ensureRoom(guildMember: GuildMember, db: Db, preface?: string): Promise<boolean> {
  if (!takesPart(guildMember)) return false;
  const { guild } = guildMember;
  const member = await ensureMember(db, guild.id, guildMember.id);
  if (await fetchRoom(guild, member.roomChannelId)) return false;

  const room = await createRoom(guild, guildMember.id);
  await setRoom(db, member.id, room.id);
  const { settings } = await getGuildSettings(db, guild.id);
  if (preface) await room.send(preface);

  if (!member.signedUp) {
    await room.send(welcomeMessage());
    return true;
  }
  const seat = await openSeat(db, member.id);
  if (seat) {
    await refreshPodCards(guild, db, seat.podId, settings.noteCapSeconds);
  } else {
    const totals = await counts(db, guild.id);
    await room.send(waitingMessage(member, settings, totals.signedUp));
  }
  return true;
}

/**
 * Replace a member's room with a new, empty one. Used when they leave a pod, so the pod's
 * notes do not stay with them. `preface` explains what happened.
 */
export async function freshRoom(guild: Guild, db: Db, member: Member, preface: string): Promise<void> {
  if (member.roomChannelId) {
    forgetWebhook(member.roomChannelId);
    await deleteRoom(guild, member.roomChannelId);
    await setRoom(db, member.id, null);
  }
  const guildMember = await guild.members.fetch(member.userId).catch(() => null);
  if (guildMember) await ensureRoom(guildMember, db, preface);
}

/** Give a room to everyone in the server who should have one and does not. */
export async function syncRooms(guild: Guild, db: Db): Promise<number> {
  let created = 0;
  for (const guildMember of (await guild.members.fetch()).values()) {
    if (await ensureRoom(guildMember, db)) created += 1;
  }
  return created;
}

/** Someone left the server: free their seat, remove their room and update their pod's cards. */
export async function handleLeave(guild: Guild, userId: string, db: Db): Promise<void> {
  const member = await memberByUser(db, guild.id, userId);
  if (!member) return;
  const podId = await endSeat(db, member.id, 'left the server');
  await markLeft(db, member.id);
  if (member.roomChannelId) {
    forgetWebhook(member.roomChannelId);
    await deleteRoom(guild, member.roomChannelId);
  }
  if (podId !== undefined) {
    const { settings } = await getGuildSettings(db, guild.id);
    await refreshPodCards(guild, db, podId, settings.noteCapSeconds);
    await fillOpenSeats(guild, db, settings);
  }
}
