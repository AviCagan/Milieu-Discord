import type { Guild, GuildMember } from 'discord.js';
import type { Db } from './db/client.js';
import {
  getGuildSettings,
  recordLastCall,
  recordReminder,
  signUpProgress,
  signUpReminders,
  type RemindersSent,
  type SignUpReminder,
} from './db/store.js';
import { farewellBeforeRemoval, neverSignedUpFarewell } from './departures.js';
import { canTakePart, handleLeave, kickFromServer, kickProblem } from './members.js';
import { notifyStaff } from './staff.js';
import { SIGN_UP_WITHIN_DAYS } from './waiting.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** When each reminder goes out, in minutes after someone joins (or after their sign-up was taken back). */
export const REMINDER_AFTER_MINUTES: Record<SignUpReminder, number> = { welcome: 10, hour: 60, six: 6 * 60 };
/** However late they come, two messages to the same person are never closer together than this. */
export const MIN_GAP_MINUTES = 45;
/** The last reminder goes out a day before removal, and nobody is removed sooner than this long after it. */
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

/** Where someone has got to, which decides how a reminder is worded. */
export interface SignUpStage {
  /** They answered the form. */
  answeredForm?: boolean;
  /** Their sign-up was taken back, because sign-up changed for everyone. */
  again?: boolean;
  /** Their room, when they have one: all that is left is to record their hello there. */
  roomId?: string | null;
}

/** The first reminder, ten minutes after joining: a welcome, and how to sign up. */
export function welcomeReminder(serverName: string, intakeChannelId: string, stage: SignUpStage = {}): string {
  if (stage.roomId) {
    return `Hi! You are one step from joining a pod in **${serverName}**: record a short voice note to say hello in <#${stage.roomId}>, on your phone, and you are in.`;
  }
  if (stage.answeredForm) {
    return `Hi! You are nearly there in **${serverName}**: you answered the questions. Press **Get started** in <#${intakeChannelId}> to pick a picture and record a short voice note to say hello.`;
  }
  if (stage.again) {
    return (
      `Hi! **${serverName}** has a new, shorter way to sign up, and everyone is signing up again with it. ` +
      `Press **Get started** in <#${intakeChannelId}>: you give the first name you go by, answer a few quick questions and record a short voice note to say hello. ` +
      'If it is not for you any more, no problem at all.'
    );
  }
  return (
    `Hi, welcome to **${serverName}**! To join a pod, press **Get started** in <#${intakeChannelId}>. ` +
    'It takes about two minutes: the first name you go by, a few quick questions, a picture, and a short voice note to say hello, recorded on your phone.'
  );
}

/** The second, an hour after joining. */
export function hourReminder(serverName: string, intakeChannelId: string, stage: SignUpStage = {}): string {
  if (stage.roomId) {
    return `Just a nudge from **${serverName}**: your hello is the last step. Record a short voice note in <#${stage.roomId}>, on your phone, and you will be placed in a pod.`;
  }
  if (stage.answeredForm) {
    return `Just a nudge from **${serverName}**: you are one step away. Press **Get started** in <#${intakeChannelId}> to carry on where you left off.`;
  }
  return `Just a nudge from **${serverName}**: people are waiting to meet you in a pod. Signing up takes about two minutes: press **Get started** in <#${intakeChannelId}>.`;
}

/** The third, six hours after joining, which says how long they have. */
export function signUpNudge(serverName: string, intakeChannelId: string, stage: SignUpStage = {}): string {
  if (stage.roomId) {
    return `Hi! You are one step from joining a pod in **${serverName}**: record a short voice note to say hello in <#${stage.roomId}>, on your phone. ${DEADLINE}`;
  }
  if (stage.answeredForm) {
    return (
      `Hi! You are nearly there in **${serverName}**: you answered the questions, but have not finished. All that is left is to pick a picture and record a short voice note to say hello. ` +
      `Press **Get started** in <#${intakeChannelId}> to carry on where you left off. ${DEADLINE}`
    );
  }
  if (stage.again) {
    return `Hi! A reminder from **${serverName}**: sign-up has changed, and everyone is signing up again. Press **Get started** in <#${intakeChannelId}>. ${DEADLINE} If it is not for you any more, no problem at all.`;
  }
  return (
    `Hi! You joined **${serverName}** a little while ago and have not signed up yet. It takes about two minutes: ` +
    `press **Get started** in <#${intakeChannelId}>. ${DEADLINE} If it is not for you, no problem at all.`
  );
}

const REMINDER_TEXT: Record<SignUpReminder, (serverName: string, intakeChannelId: string, stage: SignUpStage) => string> = {
  welcome: welcomeReminder,
  hour: hourReminder,
  six: signUpNudge,
};

/** The last reminder, a day before someone is removed for not signing up. */
export function lastCall(serverName: string, intakeChannelId: string): string {
  return (
    `Last reminder from **${serverName}**: you have not signed up yet, and tomorrow you will be removed from the server. ` +
    `If you want to stay, it takes about two minutes: press **Get started** in <#${intakeChannelId}>. ` +
    'If it is not for you, there is nothing you need to do, and you are welcome back any time.'
  );
}

export interface SignUpTally {
  /** Reminders sent ten minutes after joining. */
  welcomes: number;
  /** Reminders sent an hour after joining. */
  hours: number;
  /** Reminders sent six hours after joining. */
  sent: number;
  /** Last reminders sent. */
  lastCalls: number;
  /** People who could not be reached, because their direct messages are closed. */
  unreachable: number;
  /** People removed from the server for not signing up. */
  removed: number;
}

/**
 * Which message, if any, is due to this person now. One goes per person per pass, and the last
 * reminder comes first. A reminder they have had is not sent again, the one before the six-hour
 * reminder is skipped once a later one has gone, and nobody is sent two messages within
 * `MIN_GAP_MINUTES`. Someone whose direct messages are closed is sent no more reminders, but is
 * still sent the last one, which the removal waits for.
 */
function dueMessage(now: number, since: number, clock: number, sent: RemindersSent | undefined): SignUpReminder | 'last' | null {
  const minutesSince = (then: number) => (now - then) / MINUTE_MS;
  const times = [sent?.welcomeAt, sent?.hourAt, sent?.sixAt, sent?.lastCallAt].flatMap((at) => (at ? [at.getTime()] : []));
  if (times.length > 0 && minutesSince(Math.max(...times)) < MIN_GAP_MINUTES) return null;
  if (minutesSince(clock) >= LAST_CALL_AFTER_HOURS * 60) return sent?.lastCallAt ? null : 'last';
  if (sent?.reached === false) return null;
  // The welcome goes to everyone who has not had it, including people who joined before it existed.
  if (!sent?.welcomeAt && minutesSince(since) >= REMINDER_AFTER_MINUTES.welcome) return 'welcome';
  if (!sent?.hourAt && !sent?.sixAt && minutesSince(since) >= REMINDER_AFTER_MINUTES.hour) return 'hour';
  if (!sent?.sixAt && minutesSince(since) >= REMINDER_AFTER_MINUTES.six) return 'six';
  return null;
}

const ORDER: Record<SignUpReminder | 'last', number> = { last: 0, welcome: 1, hour: 2, six: 3 };

/**
 * Look after everyone who is in the server and has not finished signing up. Staff accounts,
 * bots, the host and people staff removed are left alone. A direct message is the only private
 * way to reach them, because they have no front desk yet.
 *
 * - Ten minutes after joining they are welcomed and told how to sign up, an hour after they
 *   get a nudge, and six hours after a reminder that says how long they have.
 * - After two days they get a last reminder, which says they will be removed the next day.
 * - After three days, and not less than most of a day after that last reminder, they are
 *   removed from the server. They can join again whenever they like.
 *
 * The reminders are timed from when the person joined, or from when their sign-up was taken
 * back. The days before removal are never counted from before that rule came in.
 */
export async function nudgeUnfinishedSignUps(guild: Guild, db: Db, now: Date): Promise<SignUpTally> {
  const tally: SignUpTally = { welcomes: 0, hours: 0, sent: 0, lastCalls: 0, unreachable: 0, removed: 0 };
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
      const since = Math.max(joined, progress.get(person.id)?.restartedAt?.getTime() ?? 0);
      const clock = Math.max(since, signUpClockFrom?.getTime() ?? 0);
      return { person, joined, since, clock, reminded: reminders.get(person.id) };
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

  // The last reminders go first, since more hangs on them; then the earliest reminders, which are the most timely.
  const due = people
    .filter(({ person }) => !gone.has(person.id))
    .flatMap(({ person, since, clock, reminded }) => {
      const message = dueMessage(now.getTime(), since, clock, reminded);
      return message ? [{ person, message }] : [];
    })
    .sort((a, b) => ORDER[a.message] - ORDER[b.message]);
  for (const { person, message } of due.slice(0, NUDGES_PER_PASS)) {
    const stage = progress.get(person.id);
    const outcome =
      message === 'last'
        ? await send(person, lastCall(guild.name, intakeChannelId), (ok) => recordLastCall(db, guild.id, person.id, now, ok))
        : await send(person, REMINDER_TEXT[message](guild.name, intakeChannelId, stage ?? {}), (ok) =>
            recordReminder(db, guild.id, person.id, message, now, ok),
          );
    if (outcome === 'stop') break;
    if (outcome === 'closed') tally.unreachable += 1;
    else if (message === 'last') tally.lastCalls += 1;
    else if (message === 'welcome') tally.welcomes += 1;
    else if (message === 'hour') tally.hours += 1;
    else tally.sent += 1;
  }

  const count = (number: number) => `${number} ${number === 1 ? 'person' : 'people'}`;
  const reminded = [
    tally.welcomes > 0 ? `${tally.welcomes} welcome${tally.welcomes === 1 ? '' : 's'} (10 minutes after joining)` : '',
    tally.hours > 0 ? `${tally.hours} at 1 hour` : '',
    tally.sent > 0 ? `${tally.sent} at 6 hours` : '',
  ].filter(Boolean);
  const lines = [
    reminded.length > 0 ? `Sign-up reminders sent by direct message: ${reminded.join(', ')}.` : '',
    tally.lastCalls > 0 ? `Sent ${count(tally.lastCalls)} a last reminder: they are removed tomorrow if they have not signed up.` : '',
    tally.unreachable > 0 ? `${count(tally.unreachable)} could not be reached, because their direct messages are closed.` : '',
    tally.removed > 0 ? `Removed ${count(tally.removed)} from the server who had not signed up within ${SIGN_UP_WITHIN_DAYS} days.` : '',
    stuck ? `Some people who are due to be removed could not be. ${stuck}` : '',
  ].filter(Boolean);
  if (lines.length > 0) await notifyStaff(guild, db, lines.join(' '));
  return tally;
}
