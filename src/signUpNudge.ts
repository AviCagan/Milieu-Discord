import type { Guild, GuildMember } from 'discord.js';
import type { Db } from './db/client.js';
import {
  getGuildSettings,
  recordReminder,
  signUpProgress,
  signUpReminders,
  type RemindersSent,
  type SignUpReminder,
} from './db/store.js';
import { canTakePart } from './members.js';
import { notifyStaff } from './staff.js';

const MINUTE_MS = 60_000;

/** When each reminder goes out, in minutes after someone joins (or after their sign-up was taken back). */
export const REMINDER_AFTER_MINUTES: Record<SignUpReminder, number> = { welcome: 10, hour: 60, six: 6 * 60 };
/** However late they come, two messages to the same person are never closer together than this. */
export const MIN_GAP_MINUTES = 45;
/**
 * The most reminders sent in one pass. Discord slows down or blocks a bot that opens many
 * direct messages at once, so a backlog is worked through a few at a time.
 */
export const NUDGES_PER_PASS = 5;

// Discord's codes for "this person does not accept direct messages" and "you are opening them too fast".
const CANNOT_MESSAGE_USER = 50007;
const OPENING_DMS_TOO_FAST = 40003;

/** Where someone has got to, which decides how a reminder is worded. */
export interface SignUpStage {
  /** They answered the form. */
  answeredForm?: boolean;
  /** Their sign-up was taken back, because sign-up changed for everyone. */
  again?: boolean;
}

/** The first reminder, ten minutes after joining: a welcome, and how to sign up. */
export function welcomeReminder(serverName: string, intakeChannelId: string, stage: SignUpStage = {}): string {
  if (stage.answeredForm) {
    return `Hi! You are nearly there in **${serverName}**: you answered the questions. Press **Get started** in <#${intakeChannelId}> and pick a picture, and you are in.`;
  }
  if (stage.again) {
    return (
      `Hi! **${serverName}** has a new, shorter way to sign up, and everyone is signing up again with it. ` +
      `Press **Get started** in <#${intakeChannelId}>: you give the first name you go by, answer a few quick questions and pick a picture. ` +
      'If it is not for you any more, no problem at all.'
    );
  }
  return (
    `Hi, welcome to **${serverName}**! To join a pod, press **Get started** in <#${intakeChannelId}>. ` +
    'It takes about two minutes: the first name you go by, a few quick questions, and a picture.'
  );
}

/** The second, an hour after joining. */
export function hourReminder(serverName: string, intakeChannelId: string, stage: SignUpStage = {}): string {
  if (stage.answeredForm) {
    return `Just a nudge from **${serverName}**: you are one step away. Press **Get started** in <#${intakeChannelId}> to carry on where you left off.`;
  }
  return `Just a nudge from **${serverName}**: people are waiting to meet you in a pod. Signing up takes about two minutes: press **Get started** in <#${intakeChannelId}>.`;
}

/** The third, six hours after joining, and the last. */
export function signUpNudge(serverName: string, intakeChannelId: string, stage: SignUpStage = {}): string {
  if (stage.answeredForm) {
    return (
      `Hi! You are nearly there in **${serverName}**: you answered the questions, but have not finished. All that is left is to pick a picture. ` +
      `Press **Get started** in <#${intakeChannelId}> to carry on where you left off. This is the last reminder you will get.`
    );
  }
  if (stage.again) {
    return `Hi! A last reminder from **${serverName}**: sign-up has changed, and everyone is signing up again. Press **Get started** in <#${intakeChannelId}>. If it is not for you any more, no problem at all.`;
  }
  return (
    `Hi! You joined **${serverName}** a little while ago and have not signed up yet. It takes about two minutes: ` +
    `press **Get started** in <#${intakeChannelId}>. If it is not for you, no problem at all. This is the last reminder you will get.`
  );
}

const REMINDER_TEXT: Record<SignUpReminder, (serverName: string, intakeChannelId: string, stage: SignUpStage) => string> = {
  welcome: welcomeReminder,
  hour: hourReminder,
  six: signUpNudge,
};

export interface SignUpTally {
  /** Reminders sent ten minutes after joining. */
  welcomes: number;
  /** Reminders sent an hour after joining. */
  hours: number;
  /** Reminders sent six hours after joining. */
  sent: number;
  /** People who could not be reached, because their direct messages are closed. */
  unreachable: number;
}

/**
 * Which reminder, if any, is due to this person now. A reminder they have had is not sent
 * again, the hour one is skipped once the six-hour one has gone, and nobody is sent two within
 * `MIN_GAP_MINUTES`. Someone whose direct messages are closed is sent no more.
 */
function dueReminder(now: number, since: number, sent: RemindersSent | undefined): SignUpReminder | null {
  const minutesSince = (then: number) => (now - then) / MINUTE_MS;
  if (sent?.reached === false) return null;
  const times = [sent?.welcomeAt, sent?.hourAt, sent?.sixAt, sent?.lastCallAt].flatMap((at) => (at ? [at.getTime()] : []));
  if (times.length > 0 && minutesSince(Math.max(...times)) < MIN_GAP_MINUTES) return null;
  // The welcome goes to everyone who has not had it, including people who joined before it existed.
  if (!sent?.welcomeAt && minutesSince(since) >= REMINDER_AFTER_MINUTES.welcome) return 'welcome';
  if (!sent?.hourAt && !sent?.sixAt && minutesSince(since) >= REMINDER_AFTER_MINUTES.hour) return 'hour';
  if (!sent?.sixAt && minutesSince(since) >= REMINDER_AFTER_MINUTES.six) return 'six';
  return null;
}

const ORDER: Record<SignUpReminder, number> = { welcome: 0, hour: 1, six: 2 };

/**
 * Remind everyone who is in the server and has not finished signing up, by direct message:
 * the only private way to reach them, because they have no front desk yet. Ten minutes after
 * joining they are welcomed and told how to sign up, an hour after they get a nudge, and six
 * hours after a last reminder. Nobody is removed for not signing up. Staff accounts, bots, the
 * host and people staff removed are left alone. The reminders are timed from when the person
 * joined, or from when their sign-up was taken back.
 */
export async function nudgeUnfinishedSignUps(guild: Guild, db: Db, now: Date): Promise<SignUpTally> {
  const tally: SignUpTally = { welcomes: 0, hours: 0, sent: 0, unreachable: 0 };
  const { intakeChannelId, hostUserId } = await getGuildSettings(db, guild.id);
  // If the member list cannot be fetched, or there is nowhere to send people, nobody is messaged.
  const everyone = intakeChannelId ? await guild.members.fetch().catch(() => null) : null;
  if (!intakeChannelId || !everyone) return tally;

  const progress = await signUpProgress(db, guild.id);
  const reminders = await signUpReminders(db, guild.id);
  const due = [...everyone.values()]
    .filter((person) => canTakePart(person) && person.id !== hostUserId && person.joinedTimestamp !== null)
    .filter((person) => !progress.get(person.id)?.signedUp && !progress.get(person.id)?.removed)
    .map((person) => {
      const joined = person.joinedTimestamp ?? now.getTime();
      const since = Math.max(joined, progress.get(person.id)?.restartedAt?.getTime() ?? 0);
      return { person, joined, since, reminder: dueReminder(now.getTime(), since, reminders.get(person.id)) };
    })
    .flatMap((entry) => (entry.reminder ? [{ ...entry, reminder: entry.reminder }] : []))
    // The earliest reminders are the most timely, and within each, whoever has waited longest goes first.
    .sort((a, b) => ORDER[a.reminder] - ORDER[b.reminder] || a.since - b.since || a.joined - b.joined);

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

  for (const { person, reminder } of due.slice(0, NUDGES_PER_PASS)) {
    const outcome = await send(person, REMINDER_TEXT[reminder](guild.name, intakeChannelId, progress.get(person.id) ?? {}), (ok) =>
      recordReminder(db, guild.id, person.id, reminder, now, ok),
    );
    if (outcome === 'stop') break;
    if (outcome === 'closed') tally.unreachable += 1;
    else if (reminder === 'welcome') tally.welcomes += 1;
    else if (reminder === 'hour') tally.hours += 1;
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
    tally.unreachable > 0 ? `${count(tally.unreachable)} could not be reached, because their direct messages are closed.` : '',
  ].filter(Boolean);
  if (lines.length > 0) await notifyStaff(guild, db, lines.join(' '));
  return tally;
}
