import { ChannelType, type Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { getGuildSettings, memberChannels, wipeGuild } from './db/store.js';
import { HOST_CATEGORY, ROOMS_CATEGORY } from './rooms.js';
import { prepareServer, type Prepared } from './setup.js';
import { forgetWebhook } from './webhooks.js';

/** The rule the first phone-test version of the bot could add; nothing uses it now. */
const OLD_AUTOMOD_RULE = 'Pods: voice notes only';

export interface ResetResult extends Prepared {
  /** Channels and categories deleted. */
  deleted: number;
  /** Members whose sign-ups were forgotten. */
  forgotten: number;
  /** Channels the bot did not make and so did not touch, apart from the staff channel. */
  leftAlone: string[];
}

/**
 * Take the server back to the moment after `/pilot setup`: every member room, front desk,
 * pod and report goes, every sign-up is forgotten, and the sign-up button is ready again.
 * The settings, who the host is, the staff channel and the two shared channels, with whatever
 * staff wrote in them, are kept. People stay in the server and can sign up afresh. The host's
 * rooms go with the pods, and they get new ones as new pods open.
 */
export async function resetPilot(guild: Guild, db: Db): Promise<ResetResult> {
  const settings = await getGuildSettings(db, guild.id);
  const all = [...(await guild.channels.fetch()).values()].filter((channel) => channel !== null);
  const categories = new Set(
    all
      .filter((channel) => channel.type === ChannelType.GuildCategory && (channel.name === ROOMS_CATEGORY || channel.name === HOST_CATEGORY))
      .map((channel) => channel.id),
  );
  const recorded = new Set([...(await memberChannels(db, guild.id)), ...(settings.reportsChannelId ? [settings.reportsChannelId] : [])]);
  const kept = new Set([settings.staffChannelId, settings.intakeChannelId, settings.aboutChannelId]);

  // Rooms go before the categories that hold them.
  const doomed = [
    ...all.filter((channel) => !categories.has(channel.id) && (recorded.has(channel.id) || (channel.parentId !== null && categories.has(channel.parentId)))),
    ...all.filter((channel) => categories.has(channel.id)),
  ];
  // The database is cleared first. If the bot stops part-way, nothing is left on record to
  // bring a deleted room back at the next start, and running the reset again finishes the job.
  const forgotten = await wipeGuild(db, guild.id);

  let deleted = 0;
  for (const channel of doomed) {
    forgetWebhook(channel.id);
    const gone = await channel
      .delete('Pilot reset')
      .then(() => true)
      .catch((error) => {
        console.error(`Reset: could not delete #${channel.name}:`, error);
        return false;
      });
    if (gone) deleted += 1;
  }

  if (settings.inactiveRoleId) {
    const role = await guild.roles.fetch(settings.inactiveRoleId).catch(() => null);
    await role?.delete('Pilot reset').catch(() => undefined);
  }
  const rules = await guild.autoModerationRules.fetch().catch(() => null);
  for (const rule of rules?.values() ?? []) {
    if (rule.name === OLD_AUTOMOD_RULE) await rule.delete('Pilot reset').catch(() => undefined);
  }

  const prepared = await prepareServer(guild, db);

  const gone = new Set(doomed.map((channel) => channel.id));
  const leftAlone = all
    .filter((channel) => !gone.has(channel.id) && !kept.has(channel.id) && channel.type !== ChannelType.GuildCategory)
    .map((channel) => channel.name);
  return { ...prepared, deleted, forgotten, leftAlone };
}
