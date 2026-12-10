import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { getGuildSettings, setFrontChannels, setReportsChannel } from './db/store.js';
import { intakeMessage } from './intake.js';
import { inactiveRoleId } from './roles.js';
import { createFrontChannels, createStaffChannel, fetchRoom } from './rooms.js';

export interface Prepared {
  intakeId: string;
  aboutId: string;
  /** Whether the two shared channels had to be made. */
  frontCreated: boolean;
  reportsId: string;
}

/**
 * Make sure the two shared channels at the top exist, with the sign-up button in the first.
 * If staff deleted one, both are made again so they stay together and in order.
 */
async function ensureFrontChannels(guild: Guild, db: Db): Promise<{ intakeId: string; aboutId: string; created: boolean }> {
  const saved = await getGuildSettings(db, guild.id);
  const intake = await fetchRoom(guild, saved.intakeChannelId);
  const about = await fetchRoom(guild, saved.aboutChannelId);
  if (intake && about) return { intakeId: intake.id, aboutId: about.id, created: false };
  const made = await createFrontChannels(guild);
  await made.intake.send(intakeMessage());
  await setFrontChannels(db, guild.id, made.intake.id, made.about.id);
  return { intakeId: made.intake.id, aboutId: made.about.id, created: true };
}

// How far back in the sign-up channel to look for the bot's own sign-up message.
const RECENT_MESSAGES = 50;

/**
 * Bring the sign-up message in the shared channel up to date with the bot's current wording,
 * which changes when sign-up does. Whatever staff wrote under it is left alone. Returns
 * whether anything was changed.
 */
export async function refreshIntakeMessage(guild: Guild, db: Db): Promise<boolean> {
  const channel = await fetchRoom(guild, (await getGuildSettings(db, guild.id)).intakeChannelId);
  if (!channel) return false;
  const current = intakeMessage();
  const recent = await channel.messages.fetch({ limit: RECENT_MESSAGES }).catch(() => null);
  if (!recent) return false;
  const mine = [...recent.values()].find((message) => message.author.id === guild.client.user.id && message.content.startsWith('**Join a pod.**'));
  if (!mine) {
    await channel.send(current);
    return true;
  }
  if (mine.content === current.content) return false;
  await channel.messages.edit(mine.id, { content: current.content ?? '', components: current.components ?? [] });
  return true;
}

/** Make sure the staff-only reports channel exists, and return its id. */
async function ensureReportsChannel(guild: Guild, db: Db): Promise<string> {
  const saved = await fetchRoom(guild, (await getGuildSettings(db, guild.id)).reportsChannelId);
  if (saved) return saved.id;
  const channel = await createStaffChannel(guild, 'reports');
  await channel.send(
    '**Reports.** Each report from a member appears here with the voice note it is about. ' +
      'Use the buttons under a report to warn the member, remove them from their pod or from the server, or dismiss it.',
  );
  await setReportsChannel(db, guild.id, channel.id);
  return channel.id;
}

/** Everything a server needs before people can sign up: the shared channels, the reports channel and the inactive role. */
export async function prepareServer(guild: Guild, db: Db): Promise<Prepared> {
  const front = await ensureFrontChannels(guild, db);
  if (!front.created) await refreshIntakeMessage(guild, db);
  const reportsId = await ensureReportsChannel(guild, db);
  await inactiveRoleId(guild, db);
  return { intakeId: front.intakeId, aboutId: front.aboutId, frontCreated: front.created, reportsId };
}
