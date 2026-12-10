import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { getGuildSettings, nudgedToSignUp, recordSignUpNudge, signUpProgress } from './db/store.js';
import { canTakePart } from './members.js';
import { notifyStaff } from './staff.js';

/** How long after joining the server someone is reminded to finish signing up. */
export const NUDGE_AFTER_HOURS = 6;
/**
 * The most reminders sent in one pass. Discord slows down or blocks a bot that opens many
 * direct messages at once, so a backlog is worked through a few at a time.
 */
export const NUDGES_PER_PASS = 5;

// Discord's codes for "this person does not accept direct messages" and "you are opening them too fast".
const CANNOT_MESSAGE_USER = 50007;
const OPENING_DMS_TOO_FAST = 40003;

/**
 * The reminder itself. Someone who answered the form but stopped there is told how close they
 * are. Someone whose earlier sign-up was taken back, because sign-up changed, is told that.
 */
export function signUpNudge(serverName: string, intakeChannelId: string, answeredForm: boolean, again = false): string {
  if (again && !answeredForm) {
    return (
      `Hi! **${serverName}** has a new, shorter way to sign up, and everyone is signing up again with it. ` +
      `You give the first name you go by, answer a few quick questions and record a short voice note to say hello: ` +
      `press **Get started** in <#${intakeChannelId}>. If it is not for you any more, no problem at all. This is the only reminder you will get.`
    );
  }
  return answeredForm
    ? `Hi! You are nearly there in **${serverName}**: you answered the questions, but have not finished. All that is left is to pick a picture and record a short voice note to say hello. ` +
        `Press **Get started** in <#${intakeChannelId}> to carry on where you left off. This is the only reminder you will get.`
    : `Hi! You joined **${serverName}** a little while ago and have not signed up yet. It takes about two minutes: ` +
        `press **Get started** in <#${intakeChannelId}>. If it is not for you, no problem at all. This is the only reminder you will get.`;
}

/**
 * Send a direct message, once ever, to each person who joined at least six hours ago and has
 * not finished signing up. A direct message is the only private way to reach them, because
 * they have no front desk yet. Staff accounts, bots and people staff removed are left alone.
 * Someone whose direct messages are closed is not tried again.
 */
export async function nudgeUnfinishedSignUps(guild: Guild, db: Db, now: Date): Promise<{ sent: number; unreachable: number }> {
  const tally = { sent: 0, unreachable: 0 };
  const { intakeChannelId, hostUserId } = await getGuildSettings(db, guild.id);
  // If the member list cannot be fetched, or there is nowhere to send people, nobody is messaged.
  const everyone = intakeChannelId ? await guild.members.fetch().catch(() => null) : null;
  if (!intakeChannelId || !everyone) return tally;

  const progress = await signUpProgress(db, guild.id);
  const already = await nudgedToSignUp(db, guild.id);
  const due = [...everyone.values()]
    // The host is one of the team, and has nothing to sign up for.
    .filter((person) => canTakePart(person) && !already.has(person.id) && person.id !== hostUserId)
    .filter((person) => !progress.get(person.id)?.signedUp && !progress.get(person.id)?.removed)
    .filter((person) => person.joinedTimestamp !== null && now.getTime() - person.joinedTimestamp >= NUDGE_AFTER_HOURS * 3_600_000)
    // Whoever has waited longest goes first.
    .sort((a, b) => (a.joinedTimestamp ?? 0) - (b.joinedTimestamp ?? 0));

  for (const person of due.slice(0, NUDGES_PER_PASS)) {
    try {
      const reached = progress.get(person.id);
      await person.send(signUpNudge(guild.name, intakeChannelId, reached?.answeredForm ?? false, reached?.again ?? false));
      await recordSignUpNudge(db, guild.id, person.id, now, true);
      tally.sent += 1;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === CANNOT_MESSAGE_USER) {
        await recordSignUpNudge(db, guild.id, person.id, now, false);
        tally.unreachable += 1;
        continue;
      }
      // Too fast, or something passing: stop here, and the rest are picked up on the next pass.
      console.error(`Could not send the sign-up reminder${code === OPENING_DMS_TOO_FAST ? ', because Discord says the bot is opening direct messages too fast' : ''}:`, error);
      break;
    }
  }
  if (tally.sent + tally.unreachable > 0) {
    await notifyStaff(
      guild,
      db,
      `Reminded ${tally.sent} ${tally.sent === 1 ? 'person' : 'people'} by direct message to finish signing up.` +
        (tally.unreachable > 0 ? ` ${tally.unreachable} could not be reached, because their direct messages are closed.` : ''),
    );
  }
  return tally;
}
