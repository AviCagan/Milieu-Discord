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

/** A channel a member reads and uses through buttons only: their front desk, and the shared top channels. */
export const READ_ONLY_ALLOW = [P.ViewChannel, P.ReadMessageHistory] as const;
export const READ_ONLY_DENY = [P.SendMessages, P.SendVoiceMessages, P.AddReactions, ...MEMBER_DENY] as const;

/** A pod call is voice only: no video, screen share, soundboard, activities or typed chat. */
export const CALL_ALLOW = [P.ViewChannel, P.Connect, P.Speak, P.UseVAD] as const;
export const CALL_DENY = [
  P.Stream,
  P.UseSoundboard,
  P.UseExternalSounds,
  P.UseEmbeddedActivities,
  P.SendMessages,
  P.SendVoiceMessages,
  P.AddReactions,
  ...MEMBER_DENY,
] as const;

/** What the bot needs inside a member's room to relay, tidy up and mirror reactions. */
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
    ...READ_ONLY_DENY,
    ...CALL_ALLOW,
    ...CALL_DENY,
    ...BOT_ROOM_ALLOW,
    P.ManageChannels,
    P.ManageRoles,
    P.ManageGuild,
  ]),
];
