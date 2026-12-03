import { ChannelType, OverwriteType, type CategoryChannel, type Guild, type TextChannel } from 'discord.js';
import { BOT_ROOM_ALLOW, MEMBER_ALLOW, MEMBER_DENY } from './permissions.js';

// Every room carries the same neutral name, so a leaked channel name says nothing about who is in it.
const ROOM_NAME = 'your-pod';
const CATEGORY_NAME = 'Pods';
// Discord allows 50 channels in a category.
const ROOMS_PER_CATEGORY = 50;

// Rooms are created one at a time per server, so two people joining together
// cannot both take the last free slot in a category.
const queues = new Map<string, Promise<unknown>>();

function inTurn<T>(guildId: string, task: () => Promise<T>): Promise<T> {
  const run = (queues.get(guildId) ?? Promise.resolve()).then(task, task);
  queues.set(
    guildId,
    run.catch(() => undefined),
  );
  return run;
}

async function categoryWithSpace(guild: Guild): Promise<CategoryChannel> {
  const existing = guild.channels.cache.find(
    (channel): channel is CategoryChannel =>
      channel.type === ChannelType.GuildCategory &&
      channel.name === CATEGORY_NAME &&
      channel.children.cache.size < ROOMS_PER_CATEGORY,
  );
  if (existing) return existing;
  return guild.channels.create({
    name: CATEGORY_NAME,
    type: ChannelType.GuildCategory,
    permissionOverwrites: [
      { id: guild.roles.everyone.id, type: OverwriteType.Role, deny: ['ViewChannel'] },
      { id: guild.client.user.id, type: OverwriteType.Member, allow: [...BOT_ROOM_ALLOW] },
    ],
  });
}

/** Create a private room that only this member and the bot can see. */
export function createRoom(guild: Guild, userId: string): Promise<TextChannel> {
  return inTurn(guild.id, async () => {
    const category = await categoryWithSpace(guild);
    return guild.channels.create({
      name: ROOM_NAME,
      type: ChannelType.GuildText,
      parent: category.id,
      permissionOverwrites: [
        { id: guild.roles.everyone.id, type: OverwriteType.Role, deny: ['ViewChannel'] },
        { id: guild.client.user.id, type: OverwriteType.Member, allow: [...BOT_ROOM_ALLOW] },
        { id: userId, type: OverwriteType.Member, allow: [...MEMBER_ALLOW], deny: [...MEMBER_DENY] },
      ],
    });
  });
}

/** A member's room as a text channel, or null if it is gone. */
export async function fetchRoom(guild: Guild, channelId: string | null): Promise<TextChannel | null> {
  if (!channelId) return null;
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  return channel?.type === ChannelType.GuildText ? channel : null;
}

export async function deleteRoom(guild: Guild, channelId: string): Promise<void> {
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  await channel?.delete().catch(() => undefined);
}
