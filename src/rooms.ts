import {
  ChannelType,
  OverwriteType,
  type CategoryChannel,
  type Guild,
  type OverwriteResolvable,
  type TextChannel,
  type VoiceChannel,
} from 'discord.js';
import {
  BOT_ROOM_ALLOW,
  CALL_ALLOW,
  CALL_DENY,
  MEMBER_ALLOW,
  MEMBER_DENY,
  READ_ONLY_ALLOW,
  READ_ONLY_DENY,
} from './permissions.js';

/**
 * What a member sees, top to bottom: the two shared channels, then their own pod room and
 * front desk. The names can be changed in Discord afterwards; the bot keeps track by id.
 */
const INTAKE_NAME = 'rules-and-intake';
const ABOUT_NAME = 'what-is-milieu';
// Every pod room carries the same neutral name, so a leaked channel name says nothing about who is in it.
const POD_ROOM_NAME = 'your-pod';
const DESK_NAME = 'front-desk';
const ROOMS_CATEGORY = 'Pods';
const CALLS_CATEGORY = 'Calls';
const CALL_NAME = 'pod-call';
// Discord allows 50 channels in a category.
const CHANNELS_PER_CATEGORY = 50;

// Channels are created one at a time per server, so two people signing up together
// cannot both take the last free slots in a category.
const queues = new Map<string, Promise<unknown>>();

function inTurn<T>(guildId: string, task: () => Promise<T>): Promise<T> {
  const run = (queues.get(guildId) ?? Promise.resolve()).then(task, task);
  queues.set(
    guildId,
    run.catch(() => undefined),
  );
  return run;
}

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
 * A member's pod room: only they and the bot can see it, and only voice notes are allowed in.
 * It asks for a category with two free slots, so the front desk made next lands beside it.
 */
export function createPodRoom(guild: Guild, userId: string): Promise<TextChannel> {
  return inTurn(guild.id, async () => {
    const category = await categoryWithSpace(guild, ROOMS_CATEGORY, 2);
    return guild.channels.create({
      name: POD_ROOM_NAME,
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

/** A voice channel only these members can see and join. */
export function createCallChannel(guild: Guild, userIds: string[]): Promise<VoiceChannel> {
  return inTurn(guild.id, async () => {
    const category = await categoryWithSpace(guild, CALLS_CATEGORY, 1);
    return guild.channels.create({
      name: CALL_NAME,
      type: ChannelType.GuildVoice,
      parent: category.id,
      permissionOverwrites: [
        { id: guild.roles.everyone.id, type: OverwriteType.Role, deny: ['ViewChannel', 'Connect'] },
        { id: guild.client.user.id, type: OverwriteType.Member, allow: ['ViewChannel', 'Connect', 'ManageChannels'] },
        ...userIds.map(
          (id): OverwriteResolvable => ({ id, type: OverwriteType.Member, allow: [...CALL_ALLOW], deny: [...CALL_DENY] }),
        ),
      ],
    });
  });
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
