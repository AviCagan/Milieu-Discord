import {
  ChannelType,
  OverwriteType,
  type CategoryChannel,
  type Guild,
  type OverwriteResolvable,
  type TextChannel,
} from 'discord.js';
import { serialQueue } from './queue.js';
import {
  BOT_ROOM_ALLOW,
  MEMBER_ALLOW,
  MEMBER_DENY,
  READ_ONLY_ALLOW,
  READ_ONLY_DENY,
} from './permissions.js';

/**
 * What a member sees, top to bottom: the two shared channels, then their own room (a waiting
 * room that becomes their pod) and front desk. The bot keeps track of channels by id.
 */
const INTAKE_NAME = 'rules-and-intake';
const ABOUT_NAME = 'what-is-milieu';
/** What a member's room is called until their pod opens. */
export const WAITING_ROOM_NAME = 'waiting-room';
/** What it is called once they are in a pod. The pod's number goes in the room's description, not its name. */
export const POD_ROOM_NAME = 'your-pod';
const DESK_NAME = 'front-desk';
/** The category, or categories, that hold every member's two rooms. */
export const ROOMS_CATEGORY = 'Pods';
// Discord allows 50 channels in a category.
const CHANNELS_PER_CATEGORY = 50;

// Channels are created one at a time per server, so two people signing up together
// cannot both take the last free slots in a category.
const inTurn = serialQueue();

function hiddenExceptBot(guild: Guild): OverwriteResolvable[] {
  return [
    { id: guild.roles.everyone.id, type: OverwriteType.Role, deny: ['ViewChannel'] },
    { id: guild.client.user.id, type: OverwriteType.Member, allow: [...BOT_ROOM_ALLOW] },
  ];
}

/** A category of the given name with room for `needed` more channels, made if there is none. */
async function categoryWithSpace(guild: Guild, name: string, needed: number): Promise<CategoryChannel> {
  const existing = guild.channels.cache.find(
    (channel): channel is CategoryChannel =>
      channel.type === ChannelType.GuildCategory &&
      channel.name === name &&
      channel.children.cache.size + needed <= CHANNELS_PER_CATEGORY,
  );
  if (existing) return existing;
  return guild.channels.create({ name, type: ChannelType.GuildCategory, permissionOverwrites: hiddenExceptBot(guild) });
}

/**
 * A member's room: their waiting room at first, then their pod. Only they and the bot can see
 * it, and only voice notes are allowed in. It asks for a category with two free slots, so the
 * front desk made next lands beside it.
 */
export function createPodRoom(guild: Guild, userId: string, name: string): Promise<TextChannel> {
  return inTurn(guild.id, async () => {
    const category = await categoryWithSpace(guild, ROOMS_CATEGORY, 2);
    return guild.channels.create({
      name,
      type: ChannelType.GuildText,
      parent: category.id,
      permissionOverwrites: [
        ...hiddenExceptBot(guild),
        { id: userId, type: OverwriteType.Member, allow: [...MEMBER_ALLOW], deny: [...MEMBER_DENY] },
      ],
    });
  });
}

/** The category that holds the host's rooms, one for each pod. */
export const HOST_CATEGORY = 'Hosting';
/** The host is in many pods at once, so each of their rooms is named after its pod. */
export const hostRoomName = (podName: string) => `pod-${podName}`;

/**
 * The host's room for one pod: they hear the pod there and record their own voice notes for it.
 * Only they and the bot can see it, and the rules are a member's: voice notes only.
 */
export function createHostRoom(guild: Guild, userId: string, podName: string, topic: string): Promise<TextChannel> {
  return inTurn(guild.id, async () => {
    const category = await categoryWithSpace(guild, HOST_CATEGORY, 1);
    return guild.channels.create({
      name: hostRoomName(podName),
      topic,
      type: ChannelType.GuildText,
      parent: category.id,
      permissionOverwrites: [
        ...hiddenExceptBot(guild),
        { id: userId, type: OverwriteType.Member, allow: [...MEMBER_ALLOW], deny: [...MEMBER_DENY] },
      ],
    });
  });
}

/** A member's front desk: just them and the bot, used through buttons, so they cannot type in it. */
export function createDesk(guild: Guild, userId: string): Promise<TextChannel> {
  return inTurn(guild.id, async () => {
    const category = await categoryWithSpace(guild, ROOMS_CATEGORY, 1);
    return guild.channels.create({
      name: DESK_NAME,
      type: ChannelType.GuildText,
      parent: category.id,
      permissionOverwrites: [
        ...hiddenExceptBot(guild),
        { id: userId, type: OverwriteType.Member, allow: [...READ_ONLY_ALLOW], deny: [...READ_ONLY_DENY] },
      ],
    });
  });
}

/**
 * The two channels everyone sees at the top: sign-up and rules, then what the project is.
 * Members can read them but not post; staff write the rules and the description by hand.
 */
export function createFrontChannels(guild: Guild): Promise<{ intake: TextChannel; about: TextChannel }> {
  return inTurn(guild.id, async () => {
    const permissionOverwrites: OverwriteResolvable[] = [
      { id: guild.roles.everyone.id, type: OverwriteType.Role, allow: [...READ_ONLY_ALLOW], deny: [...READ_ONLY_DENY] },
      { id: guild.client.user.id, type: OverwriteType.Member, allow: [...BOT_ROOM_ALLOW] },
    ];
    const intake = await guild.channels.create({ name: INTAKE_NAME, type: ChannelType.GuildText, position: 0, permissionOverwrites });
    const about = await guild.channels.create({ name: ABOUT_NAME, type: ChannelType.GuildText, position: 1, permissionOverwrites });
    return { intake, about };
  });
}

/** A channel only staff and the bot can see, such as the one where reports are settled. */
export function createStaffChannel(guild: Guild, name: string): Promise<TextChannel> {
  return inTurn(guild.id, () =>
    guild.channels.create({ name, type: ChannelType.GuildText, permissionOverwrites: hiddenExceptBot(guild) }),
  );
}

/** A text channel by id, or null if it is gone. */
export async function fetchRoom(guild: Guild, channelId: string | null): Promise<TextChannel | null> {
  if (!channelId) return null;
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  return channel?.type === ChannelType.GuildText ? channel : null;
}

/** Delete any channel by id. A channel that is already gone is fine. */
export async function deleteRoom(guild: Guild, channelId: string): Promise<void> {
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  await channel?.delete().catch(() => undefined);
}
