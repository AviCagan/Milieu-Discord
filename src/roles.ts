import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { getGuildSettings, setInactiveRole } from './db/store.js';

const INACTIVE_ROLE_NAME = 'inactive';

/** The role that marks someone as moved out for going quiet, made the first time it is needed. */
export async function inactiveRoleId(guild: Guild, db: Db): Promise<string> {
  const { inactiveRoleId: saved } = await getGuildSettings(db, guild.id);
  if (saved && (await guild.roles.fetch(saved).catch(() => null))) return saved;
  // It grants nothing; it is only a label staff and the bot can see at a glance.
  const role = await guild.roles.create({ name: INACTIVE_ROLE_NAME, permissions: [], hoist: false, mentionable: false });
  await setInactiveRole(db, guild.id, role.id);
  return role.id;
}

/**
 * Give someone the inactive role, or take it away. A person who has left the server is skipped.
 * The role is only a label, so if Discord refuses it the failure is logged and the caller carries on.
 */
export async function setInactiveRoleFor(guild: Guild, db: Db, userId: string, inactive: boolean): Promise<void> {
  try {
    const guildMember = await guild.members.fetch(userId).catch(() => null);
    if (!guildMember) return;
    const roleId = await inactiveRoleId(guild, db);
    if (inactive) await guildMember.roles.add(roleId);
    else await guildMember.roles.remove(roleId);
  } catch (error) {
    console.error(`Could not ${inactive ? 'give' : 'remove'} the inactive role:`, error);
  }
}
