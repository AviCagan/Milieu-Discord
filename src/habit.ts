import { MessageFlags, type ButtonInteraction, type Guild } from 'discord.js';
import { postDueCheckins, remindCheckins } from './checkins.js';
import type { Db } from './db/client.js';
import {
  clearNudges,
  endSeat,
  getGuildSettings,
  memberById,
  memberByUser,
  seatActivity,
  seatedRooms,
  setInactive,
  setNudgesSent,
  type SeatActivity,
} from './db/store.js';
import { resetPodRoom } from './members.js';
import { tellAtDesk } from './notify.js';
import { settlePods } from './placement.js';
import { refreshPodCards } from './podCard.js';
import { setInactiveRoleFor } from './roles.js';
import { fetchRoom } from './rooms.js';
import { notifyStaff, podLabel } from './staff.js';
import { INACTIVE_AFTER_DAYS } from './waiting.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Hours of silence before the first and second private nudge. The second is the last before they lose their place. */
export const NUDGE_AFTER_HOURS = [24, 48] as const;

// The wording changes from nudge to nudge and member to member, so it does not read as a form letter.
const NUDGES: readonly (readonly string[])[] = [
  [
    'Your pod has not heard from you since yesterday. One short voice note is plenty.',
    'It has been a day. Your pod would like to hear how you are, even in ten seconds.',
    'A quiet day. Say hello to your pod with a quick voice note when you have a moment.',
  ],
  [
    'Two days without a note from you. One more quiet day and your seat goes to someone waiting; a few words will keep it.',
    'Your pod has missed your voice for two days. Send any small update by tomorrow to keep your place.',
    'It has been two days. One voice note by tomorrow keeps you in your pod.',
  ],
];

async function sendNudge(guild: Guild, db: Db, seat: SeatActivity, level: 1 | 2): Promise<void> {
  const options = NUDGES[level - 1] ?? [];
  const text = options[seat.seatId % options.length];
  // Nudges go to the member's front desk, where only they see them, with a mention so they are notified.
  if (text) await tellAtDesk(guild, db, seat.deskChannelId, text);
  await setNudgesSent(db, seat.seatId, level);
}

/**
 * Someone has gone quiet for too long: free their seat, give them the inactive role and put
 * them in a waiting room, where they stay until they say they are back.
 */
async function moveToWaitingRoom(guild: Guild, db: Db, seat: SeatActivity, now: Date): Promise<void> {
  const { settings } = await getGuildSettings(db, guild.id);
  const label = await podLabel(db, seat.podId);
  await endSeat(db, seat.memberId, 'inactive');
  await setInactive(db, seat.memberId, now);
  await resetPodRoom(
    guild,
    db,
    seat.memberId,
    `You have been moved to the waiting room after ${INACTIVE_AFTER_DAYS} days without a voice note. ` +
      'Press **I’m back** there whenever you want to rejoin.',
  );
  const member = await memberById(db, seat.memberId);
  if (member) await setInactiveRoleFor(guild, db, member.userId, true);

  await refreshPodCards(guild, db, seat.podId, settings.noteCapSeconds);
  for (const roomId of await seatedRooms(db, guild.id, seat.podId)) {
    const room = await fetchRoom(guild, roomId);
    await room
      ?.send({ content: `**${seat.nickname}** has gone quiet and is no longer in your pod.`, allowedMentions: { parse: [] } })
      .catch(() => undefined);
  }
  await notifyStaff(guild, db, `**${seat.nickname}** was moved from ${label} to the waiting room as inactive.`);
}

/**
 * The regular check on every seated member: nudge the quiet ones, move anyone silent for
 * five days to the waiting room, then fill seats, form and combine pods, post the weekly
 * check-in to pods that have entered a new week, and remind anyone who has not answered
 * the last one after a day.
 */
export async function runHabitSweep(guild: Guild, db: Db, now: Date): Promise<void> {
  for (const seat of await seatActivity(db, guild.id)) {
    const quietMs = now.getTime() - seat.lastActiveAt.getTime();
    if (quietMs >= INACTIVE_AFTER_DAYS * DAY_MS) {
      await moveToWaitingRoom(guild, db, seat, now);
    } else if (quietMs >= NUDGE_AFTER_HOURS[1] * HOUR_MS && seat.nudgesSent < 2) {
      await sendNudge(guild, db, seat, 2);
    } else if (quietMs >= NUDGE_AFTER_HOURS[0] * HOUR_MS && seat.nudgesSent < 1) {
      await sendNudge(guild, db, seat, 1);
    }
  }
  await settlePods(guild, db);
  await postDueCheckins(guild, db, now);
  await remindCheckins(guild, db, now);
}

/** A member sent a note, so the nudges start again from nothing. */
export async function memberSpoke(db: Db, seatId: number): Promise<void> {
  await clearNudges(db, seatId);
}

/** "I'm back" in a waiting room: lift the inactive mark and place the member where there is room. */
export async function handleBack(interaction: ButtonInteraction<'cached'>, db: Db): Promise<void> {
  const member = await memberByUser(db, interaction.guildId, interaction.user.id);
  if (!member || member.roomChannelId !== interaction.channelId) {
    await interaction.reply({ content: 'Only the member this room belongs to can do that.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (!member.inactive) {
    await interaction.reply({ content: 'You are already on the waiting list.', flags: MessageFlags.Ephemeral });
    return;
  }
  // Placing someone can take longer than Discord waits for an answer, so acknowledge first.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await setInactive(db, member.id, null);
  await setInactiveRoleFor(interaction.guild, db, member.userId, false);
  await settlePods(interaction.guild, db);
  await interaction.editReply('Welcome back. You will join a pod as soon as one has room.');
  await notifyStaff(interaction.guild, db, `**${member.nickname}** is back and waiting for a pod.`);
}
