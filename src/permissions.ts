import { PermissionFlagsBits as P } from 'discord.js';

/** What a pod member may do in their own pod room. */
export const MEMBER_ALLOW = [
  P.ViewChannel,
  P.ReadMessageHistory,
  P.SendMessages,
  P.SendVoiceMessages,
  P.AddReactions,
] as const;

/** Everything that would let something other than a voice note into a pod room. */
export const MEMBER_DENY = [
  P.AttachFiles,
  P.EmbedLinks,
  P.SendPolls,
  P.UseExternalEmojis,
  P.UseExternalStickers,
  P.CreatePublicThreads,
  P.CreatePrivateThreads,
  P.UseApplicationCommands,
  P.UseExternalApps,
  P.MentionEveryone,
  P.SendTTSMessages,
] as const;

/** What the bot needs inside a pod room to relay, tidy up and mirror reactions. */
export const BOT_ROOM_ALLOW = [
  P.ViewChannel,
  P.ReadMessageHistory,
  P.SendMessages,
  P.SendVoiceMessages,
  P.AttachFiles,
  P.EmbedLinks,
  P.AddReactions,
  P.ManageMessages,
  P.PinMessages,
  P.ManageWebhooks,
] as const;

/**
 * Server-level permissions for the invite link. Discord only lets a bot allow or deny,
 * in a channel, permissions it holds itself, so this includes everything in the lists above.
 */
export const INVITE_PERMISSIONS = [
  ...new Set<bigint>([
    ...MEMBER_ALLOW,
    ...MEMBER_DENY,
    ...BOT_ROOM_ALLOW,
    P.ManageChannels,
    P.ManageRoles,
    P.ManageGuild,
  ]),
];
