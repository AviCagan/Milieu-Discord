import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, type ButtonInteraction, type Guild } from 'discord.js';
import { postDueCheckins } from './checkins.js';
import { endPodCall } from './calls.js';
import type { Db } from './db/client.js';
import {
  addBallot,
  castBallot,
  clearQuiet,
  closeVote,
  endSeat,
  expiredVotes,
  getGuildSettings,
  getVote,
  markInactive,
  memberById,
  memberByUser,
  openVote,
  openVoteForSeat,
  seatActivity,
  seatMemberId,
  setNudgesSent,
  type SeatActivity,
  type Vote,
} from './db/store.js';
import { resetPodRoom } from './members.js';
import { refreshPodCards } from './podCard.js';
import { fillOpenSeats } from './pods.js';
import { fetchRoom } from './rooms.js';
import { notifyStaff } from './staff.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Hours of silence before the first and second private nudge. */
export const NUDGE_AFTER_HOURS = [48, 72] as const;
/** Days of silence before a member shows as inactive and their pod can vote. */
export const INACTIVE_AFTER_DAYS = 7;
/** How long a replace vote stays open. */
export const VOTE_OPEN_HOURS = 48;
/** If a vote keeps the member and they stay silent, the pod is asked again after this long. */
const REVOTE_AFTER_DAYS = 7;

// The wording changes from nudge to nudge and member to member, so it does not read as a form letter.
const NUDGES: readonly (readonly string[])[] = [
  [
    'Your pod has not heard from you in a couple of days. One short voice note is plenty.',
    'It has been a couple of days. Your pod would like to hear how you are, even in ten seconds.',
    'A quiet couple of days. Say hello to your pod with a quick voice note when you have a moment.',
  ],
  [
    'Three days without a note from you. Your pod is still here; a few words will do.',
    'Your pod has missed your voice for three days. Any small update counts.',
    'It has been three days. One voice note today keeps you in the conversation.',
  ],
];

export const VOTE_PREFIX = 'vote:';

async function sendNudge(guild: Guild, db: Db, seat: SeatActivity, level: 1 | 2): Promise<void> {
  const room = await fetchRoom(guild, seat.deskChannelId);
  const options = NUDGES[level - 1] ?? [];
  const text = options[seat.seatId % options.length];
  // Nudges go to the member's front desk, where only they see them.
  if (room && text) await room.send(text);
  await setNudgesSent(db, seat.seatId, level);
}

/** Ask the rest of the pod, each at their own front desk, whether a silent member's seat should go to someone new. */
async function startVote(guild: Guild, db: Db, seat: SeatActivity, voters: SeatActivity[], now: Date): Promise<void> {
  if (voters.length === 0) return;
  const closesAt = new Date(now.getTime() + VOTE_OPEN_HOURS * HOUR_MS);
  const voteId = await openVote(db, seat.seatId, now, closesAt);
  const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${VOTE_PREFIX}${voteId}:keep`).setLabel('Keep').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`${VOTE_PREFIX}${voteId}:replace`).setLabel('Replace').setStyle(ButtonStyle.Primary),
  );
  const content =
    `**${seat.podName}** has not sent a voice note for a week. Should their seat go to someone new?\n` +
    'The seat changes only if everyone in your pod votes **Replace**. Your vote is private. ' +
    `Voting closes <t:${Math.floor(closesAt.getTime() / 1000)}:R>.`;
  for (const voter of voters) {
    const room = await fetchRoom(guild, voter.deskChannelId);
    if (!room) continue;
    const posted = await room.send({ content, components: [buttons], allowedMentions: { parse: [] } });
    await addBallot(db, voteId, voter.memberId, { channelId: room.id, messageId: posted.id });
  }
}

const OUTCOME_TEXT: Record<NonNullable<Vote['outcome']>, (name: string) => string> = {
  replaced: (name) => `The vote is over. **${name}**'s seat will go to someone new.`,
  kept: (name) => `The vote is over. **${name}** keeps their seat.`,
  cancelled: (name) => `**${name}** is back, so the vote is cancelled.`,
};

/** Close a vote, tell the voters how it ended, and if the pod chose to replace, free the seat. */
async function settleVote(guild: Guild, db: Db, vote: Vote, outcome: NonNullable<Vote['outcome']>): Promise<void> {
  // Only the first caller gets to act, so a vote is never settled twice.
  if (!(await closeVote(db, vote.voteId, outcome))) return;
  const seat = await seatMemberId(db, vote.seatId);
  const target = seat && (await memberById(db, seat.memberId));
  if (!seat || !target?.podName) return;

  for (const ballot of vote.ballots) {
    const room = await fetchRoom(guild, ballot.channelId);
    await room?.messages
      .edit(ballot.messageId, { content: OUTCOME_TEXT[outcome](target.podName), components: [] })
      .catch(() => undefined);
  }
  if (outcome !== 'replaced') return;

  await endSeat(db, target.id, 'voted out');
  // A call in progress ends, so the member who has left the pod cannot stay on it.
  await endPodCall(guild, db, seat.podId, new Date());
  // Their old pod room held the pod's notes, so they get a fresh one and go back on the waiting list.
  await resetPodRoom(
    guild,
    db,
    target.id,
    'Your pod gave your seat to someone new after a week without a voice note. You can join a new pod from the waiting list.',
  );

  const { settings } = await getGuildSettings(db, guild.id);
  await refreshPodCards(guild, db, seat.podId, settings.noteCapSeconds);
  await notifyStaff(guild, db, `Pod ${seat.podId} voted to replace **${target.podName}**.`);
  await fillOpenSeats(guild, db, settings);
}

/**
 * The regular check on every seated member: nudge the quiet ones, mark week-long silence
 * as inactive and open a vote, close votes that have run out, fill any free seats, and
 * post the weekly check-in to pods that have entered a new week.
 */
export async function runHabitSweep(guild: Guild, db: Db, now: Date): Promise<void> {
  const { settings } = await getGuildSettings(db, guild.id);
  for (const vote of await expiredVotes(db, guild.id, now)) {
    await settleVote(guild, db, vote, 'kept');
  }

  const seats = await seatActivity(db, guild.id);
  const quietMs = (seat: SeatActivity) => now.getTime() - seat.lastActiveAt.getTime();
  const isInactive = (seat: SeatActivity) => quietMs(seat) >= INACTIVE_AFTER_DAYS * DAY_MS;

  for (const seat of seats) {
    if (isInactive(seat)) {
      if (!seat.inactive) {
        await markInactive(db, seat.seatId, now);
        await refreshPodCards(guild, db, seat.podId, settings.noteCapSeconds);
        await notifyStaff(guild, db, `Pod ${seat.podId}: **${seat.podName}** is inactive after a week without a note.`);
      }
      const askAgain =
        seat.lastVoteClosesAt === null || now.getTime() - seat.lastVoteClosesAt.getTime() >= REVOTE_AFTER_DAYS * DAY_MS;
      if (!seat.voteOpen && askAgain) {
        // Only pod-mates who are themselves active get a vote.
        const voters = seats.filter((other) => other.podId === seat.podId && other.seatId !== seat.seatId && !isInactive(other));
        await startVote(guild, db, seat, voters, now);
      }
    } else if (quietMs(seat) >= NUDGE_AFTER_HOURS[1] * HOUR_MS && seat.nudgesSent < 2) {
      await sendNudge(guild, db, seat, 2);
    } else if (quietMs(seat) >= NUDGE_AFTER_HOURS[0] * HOUR_MS && seat.nudgesSent < 1) {
      await sendNudge(guild, db, seat, 1);
    }
  }

  await fillOpenSeats(guild, db, settings);
  await postDueCheckins(guild, db, now);
}

/** A member sent a note: drop their nudges and inactive mark, and cancel any vote about them. */
export async function memberSpoke(guild: Guild, db: Db, seatId: number): Promise<void> {
  if (!(await clearQuiet(db, seatId))) return;
  const vote = await openVoteForSeat(db, seatId);
  if (vote) await settleVote(guild, db, vote, 'cancelled');
}

export async function handleVoteButton(interaction: ButtonInteraction<'cached'>, db: Db): Promise<void> {
  const [id, choice] = interaction.customId.slice(VOTE_PREFIX.length).split(':');
  const voteId = Number(id);
  const member = await memberByUser(db, interaction.guildId, interaction.user.id);
  if (!member || !Number.isInteger(voteId) || (choice !== 'keep' && choice !== 'replace')) {
    await interaction.reply({ content: 'That vote is not yours to cast.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (!(await castBallot(db, voteId, member.id, choice))) {
    await interaction.reply({ content: 'This vote is over, or it is not yours to cast.', flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.reply({
    content: `Your vote is recorded: **${choice === 'keep' ? 'Keep' : 'Replace'}**. You can change it until the vote closes.`,
    flags: MessageFlags.Ephemeral,
  });

  const vote = await getVote(db, voteId);
  if (vote && vote.ballots.length > 0 && vote.ballots.every((ballot) => ballot.choice === 'replace')) {
    await settleVote(interaction.guild, db, vote, 'replaced');
  }
}
