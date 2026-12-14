import type { Guild, GuildMember } from 'discord.js';
import type { Db } from './db/client.js';
import { getGuildSettings, recordLastCall, recordSignUpNudge, signUpProgress, signUpReminders } from './db/store.js';
import { farewellBeforeRemoval, neverSignedUpFarewell } from './departures.js';
import { canTakePart, handleLeave, kickFromServer, kickProblem } from './members.js';
import { notifyStaff } from './staff.js';
import { SIGN_UP_WITHIN_DAYS } from './waiting.js';

const HOUR_MS = 3_600_000;

/** How long after joining the server someone is reminded to finish signing up. */
export const NUDGE_AFTER_HOURS = 6;
/** The last reminder goes out a day before that, and nobody is removed sooner than this long after it. */
const LAST_CALL_AFTER_HOURS = (SIGN_UP_WITHIN_DAYS - 1) * 24;
const REMOVE_AFTER_LAST_CALL_HOURS = 20;
/**
 * The most reminders sent in one pass. Discord slows down or blocks a bot that opens many
 * direct messages at once, so a backlog is worked through a few at a time.
 */
export const NUDGES_PER_PASS = 5;
/** The most people removed in one pass, so a backlog is worked through steadily. */
export const REMOVALS_PER_PASS = 10;

// Discord's codes for "this person does not accept direct messages" and "you are opening them too fast".
const CANNOT_MESSAGE_USER = 50007;
const OPENING_DMS_TOO_FAST = 40003;

const DEADLINE = `Anyone who has not signed up within ${SIGN_UP_WITHIN_DAYS} days of joining is removed, to keep the server to people who are taking part.`;

/**
 * The first reminder. Someone who answered the form but stopped there is told how close they
 * are. Someone whose earlier sign-up was taken back, because sign-up changed, is told that.
 */
export function signUpNudge(serverName: string, intakeChannelId: string, answeredForm: boolean, again = false): string {
  if (again && !answeredForm) {
    return (
      `Hi! **${serverName}** has a new, shorter way to sign up, and everyone is signing up again with it. ` +
      `You give the first name you go by, answer a few quick questions and record a short voice note to say hello: ` +
      `press **Get started** in <#${intakeChannelId}>. ${DEADLINE} If it is not for you any more, no problem at all.`
    );
  }
  return answeredForm
    ? `Hi! You are nearly there in **${serverName}**: you answered the questions, but have not finished. All that is left is to pick a picture and record a short voice note to say hello. ` +
        `Press **Get started** in <#${intakeChannelId}> to carry on where you left off. ${DEADLINE}`
    : `Hi! You joined **${serverName}** a little while ago and have not signed up yet. It takes about two minutes: ` +
        `press **Get started** in <#${intakeChannelId}>. ${DEADLINE} If it is not for you, no problem at all.`;
}

/** The last reminder, a day before someone is removed for not signing up. */
export function lastCall(serverName: string, intakeChannelId: string): string {
  return (
    `Last reminder from **${serverName}**: you have not signed up yet, and tomorrow you will be removed from the server. ` +
    `If you want to stay, it takes about two minutes: press **Get started** in <#${intakeChannelId}>. ` +
    'If it is not for you, there is nothing you need to do, and you are welcome back any time.'
  );
}

export interface SignUpTally {
  /** First reminders sent. */
  sent: number;
  /** Last reminders sent. */
  lastCalls: number;
  /** People who could not be reached, because their direct messages are closed. */
  unreachable: number;
  /** People removed from the server for not signing up. */
  removed: number;
}

/**
 * Look after everyone who is in the server and has not finished signing up. Staff accounts,
 * bots, the host and people staff removed are left alone.
 *
 * - Six hours after joining they get one direct message: a direct message is the only private
 *   way to reach them, because they have no front desk yet.
 * - After two days they get a last reminder, which says they will be removed the next day.
 * - After three days, and not less than most of a day after that last reminder, they are
 *   removed from the server. They can join again whenever they like.
 *
 * The days are counted from when the person joined, or from when their sign-up was taken back,
 * and never from before this rule came in.
 */
export async function nudgeUnfinishedSignUps(guild: Guild, db: Db, now: Date): Promise<SignUpTally> {
  const tally: SignUpTally = { sent: 0, lastCalls: 0, unreachable: 0, removed: 0 };
  const { intakeChannelId, hostUserId, signUpClockFrom } = await getGuildSettings(db, guild.id);
  // If the member list cannot be fetched, or there is nowhere to send people, nobody is messaged or removed.
  const everyone = intakeChannelId ? await guild.members.fetch().catch(() => null) : null;
  if (!intakeChannelId || !everyone) return tally;

  const progress = await signUpProgress(db, guild.id);
  const reminders = await signUpReminders(db, guild.id);
  const hoursSince = (then: number) => (now.getTime() - then) / HOUR_MS;
  const people = [...everyone.values()]
    .filter((person) => canTakePart(person) && person.id !== hostUserId && person.joinedTimestamp !== null)
    .filter((person) => !progress.get(person.id)?.signedUp && !progress.get(person.id)?.removed)
    .map((person) => {
      const joined = person.joinedTimestamp ?? now.getTime();
      const clock = Math.max(joined, progress.get(person.id)?.restartedAt?.getTime() ?? 0, signUpClockFrom?.getTime() ?? 0);
      return { person, joined, clock, reminded: reminders.get(person.id) };
    })
    // Whoever has waited longest goes first.
    .sort((a, b) => a.clock - b.clock || a.joined - b.joined);

  // Removal comes first, so someone on their way out is not sent a reminder in the same pass.
  const leaving = people.filter(
    ({ clock, reminded }) =>
      hoursSince(clock) >= SIGN_UP_WITHIN_DAYS * 24 &&
      reminded?.lastCallAt != null &&
      hoursSince(reminded.lastCallAt.getTime()) >= REMOVE_AFTER_LAST_CALL_HOURS,
  );
  let stuck: string | null = null;
  for (const { person } of leaving.slice(0, REMOVALS_PER_PASS)) {
    const cannot = await kickProblem(guild, person.id);
    if (cannot) {
      stuck = cannot;
      continue;
    }
    // Told first, while the bot can still reach them, with a link back and a request to say why.
    await farewellBeforeRemoval(guild, db, person.id, 'never signed up', (link) => neverSignedUpFarewell(guild.name, SIGN_UP_WITHIN_DAYS, link));
    const problem = await kickFromServer(guild, person.id);
    if (problem) {
      stuck = problem;
      continue;
    }
    // Whatever rooms they had, if they got part-way, go with them.
    await handleLeave(guild, person.id, db);
    tally.removed += 1;
  }
  const gone = new Set(leaving.map(({ person }) => person.id));

  const send = async (person: GuildMember, text: string, record: (reached: boolean) => Promise<void>): Promise<'sent' | 'closed' | 'stop'> => {
    try {
      await person.send(text);
      await record(true);
      return 'sent';
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === CANNOT_MESSAGE_USER) {
        await record(false);
        return 'closed';
      }
      // Too fast, or something passing: stop here, and the rest are picked up on the next pass.
      console.error(`Could not send a sign-up reminder${code === OPENING_DMS_TOO_FAST ? ', because Discord says the bot is opening direct messages too fast' : ''}:`, error);
      return 'stop';
    }
  };

  // The last reminders go before the first ones, since more hangs on them.
  const due = [
    ...people
      .filter(({ person, clock, reminded }) => !gone.has(person.id) && hoursSince(clock) >= LAST_CALL_AFTER_HOURS && reminded?.lastCallAt == null)
      .map(({ person }) => ({ person, last: true })),
    ...people
      .filter(({ person, joined, clock, reminded }) => !gone.has(person.id) && hoursSince(clock) < LAST_CALL_AFTER_HOURS && !reminded && hoursSince(joined) >= NUDGE_AFTER_HOURS)
      .map(({ person }) => ({ person, last: false })),
  ];
  for (const { person, last } of due.slice(0, NUDGES_PER_PASS)) {
    const reached = progress.get(person.id);
    const outcome = last
      ? await send(person, lastCall(guild.name, intakeChannelId), (ok) => recordLastCall(db, guild.id, person.id, now, ok))
      : await send(person, signUpNudge(guild.name, intakeChannelId, reached?.answeredForm ?? false, reached?.again ?? false), (ok) =>
          recordSignUpNudge(db, guild.id, person.id, now, ok),
        );
    if (outcome === 'stop') break;
    if (outcome === 'closed') tally.unreachable += 1;
    else if (last) tally.lastCalls += 1;
    else tally.sent += 1;
  }

  const count = (number: number) => `${number} ${number === 1 ? 'person' : 'people'}`;
  const lines = [
    tally.sent > 0 ? `Reminded ${count(tally.sent)} by direct message to finish signing up.` : '',
    tally.lastCalls > 0 ? `Sent ${count(tally.lastCalls)} a last reminder: they are removed tomorrow if they have not signed up.` : '',
    tally.unreachable > 0 ? `${count(tally.unreachable)} could not be reached, because their direct messages are closed.` : '',
    tally.removed > 0 ? `Removed ${count(tally.removed)} from the server who had not signed up within ${SIGN_UP_WITHIN_DAYS} days.` : '',
    stuck ? `Some people who are due to be removed could not be. ${stuck}` : '',
  ].filter(Boolean);
  if (lines.length > 0) await notifyStaff(guild, db, lines.join(' '));
  return tally;
}
