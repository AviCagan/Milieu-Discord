import type { Guild, Message } from 'discord.js';
import type { Db } from './db/client.js';
import {
  directMessageContext,
  getGuildSettings,
  openSeat,
  recordDeparture,
  setInviteUrl,
  type DepartureHow,
  type Member,
} from './db/store.js';
import { fetchRoom } from './rooms.js';
import { notifyStaff, podLabel } from './staff.js';

/**
 * People who leave. Staff are told who left and whether they were in a pod. The person is
 * asked, by direct message, why they left, with an invite link in case it was a mistake, and
 * whatever they reply is passed to staff.
 *
 * Discord only lets a bot message someone who shares a server with it, so once a person has
 * left this one the message usually cannot reach them. When the bot itself removes someone, it
 * sends the message first, while it still can.
 */

// People the bot removed in the last little while. Discord then reports that they left, and
// that report is not news: whatever removed them has already told staff.
const removedByBot = new Map<string, number>();
const REMOVAL_REMEMBERED_MS = 10 * 60 * 1000;
const removalKey = (guildId: string, userId: string) => `${guildId}:${userId}`;

/** The bot is removing this person from the server. */
export function markRemovedByBot(guildId: string, userId: string, now = Date.now()): void {
  removedByBot.set(removalKey(guildId, userId), now);
}

/** Whether the bot removed this person moments ago, as opposed to them leaving. */
export function wasRemovedByBot(guildId: string, userId: string, now = Date.now()): boolean {
  const at = removedByBot.get(removalKey(guildId, userId));
  return at !== undefined && now - at < REMOVAL_REMEMBERED_MS;
}

const INVITE_PREFIXES = ['https://discord.gg/', 'https://discord.com/invite/'];

/** Whether this is an invite link to a Discord server. */
export const isInviteLink = (text: string): boolean => INVITE_PREFIXES.some((prefix) => text.startsWith(prefix) && text.length > prefix.length);

/**
 * A link that brings someone back into the server: the one staff chose, or else the server's
 * own address, a lasting invite that already exists (one to the sign-up channel first), or
 * one the bot makes. Null if there is none and the bot is not allowed to make one.
 */
export async function inviteLink(guild: Guild, db: Db): Promise<string | null> {
  const { inviteUrl, intakeChannelId } = await getGuildSettings(db, guild.id);
  if (inviteUrl) return inviteUrl;
  if (guild.vanityURLCode) return `https://discord.gg/${guild.vanityURLCode}`;
  // Listing the server's invites needs the Manage Server permission, which the bot has.
  const invites = await guild.invites.fetch().catch(() => null);
  const lasting = [...(invites?.values() ?? [])].filter((invite) => !invite.maxAge && !invite.maxUses && !invite.temporary);
  const best = lasting.find((invite) => invite.channelId === intakeChannelId) ?? lasting[0];
  if (best) return best.url;
  // Making one needs the Create Invite permission. It is kept, so the same link is used every time.
  const channel = await fetchRoom(guild, intakeChannelId);
  const made = await channel?.createInvite({ maxAge: 0, maxUses: 0, unique: false, reason: 'A link for people who leave to come back' }).catch(() => null);
  if (!made) return null;
  await setInviteUrl(db, guild.id, made.url);
  return made.url;
}

const comeBack = (link: string | null) => (link ? ` If you want to come back, you are welcome any time: ${link}` : '');
const REPLY_HERE = 'Just reply to this message: the team reads every reply.';

/** What someone who left of their own accord is sent. */
export function askWhyTheyLeft(serverName: string, link: string | null): string {
  return (
    `Hi, sorry to see you go from **${serverName}**. Could you tell us why you left? It helps us make it better for everyone. ${REPLY_HERE}` +
    (link ? ` And if you left by mistake, here is the way back in: ${link}` : '')
  );
}

/** What someone removed for going quiet in their pod is sent, just before they are removed. */
export function quietFarewell(serverName: string, days: number, link: string | null): string {
  return (
    `You have been removed from **${serverName}** after ${days} days without a voice note in your pod, and your seat has gone to someone else. ` +
    `No hard feelings. If something about the pods did not work for you, we would like to know why, so we can improve it. ${REPLY_HERE}` +
    comeBack(link)
  );
}

/** What someone removed for not signing up is sent, just before they are removed. */
export function neverSignedUpFarewell(serverName: string, days: number, link: string | null): string {
  return (
    `You have been removed from **${serverName}** because you had not signed up within ${days} days of joining. No hard feelings. ` +
    `If something put you off, we would like to know why, so we can improve it. ${REPLY_HERE}` +
    comeBack(link)
  );
}

/** Send a direct message by account id. Returns false if Discord did not let it through. */
export async function messageUser(guild: Guild, userId: string, text: string): Promise<boolean> {
  return guild.client.users
    .send(userId, { content: text, allowedMentions: { parse: [] } })
    .then(() => true)
    .catch(() => false);
}

/**
 * Message someone the bot is about to remove from the server, while it still can, and put the
 * departure on record. Returns whether the message reached them.
 */
export async function farewellBeforeRemoval(
  guild: Guild,
  db: Db,
  userId: string,
  how: Exclude<DepartureHow, 'left'>,
  text: (link: string | null) => string,
): Promise<boolean> {
  const reached = await messageUser(guild, userId, text(await inviteLink(guild, db)));
  await recordDeparture(db, guild.id, userId, how, reached, new Date());
  return reached;
}

/** Where a member was in the pilot, in a few words for staff. Read before their seat ends. */
export async function whereTheyWere(db: Db, member: Member | undefined): Promise<string> {
  if (!member) return 'They had not signed up.';
  if (member.removed) return 'Staff had already removed them from the pilot.';
  const seat = await openSeat(db, member.id);
  if (seat) return `They were in ${await podLabel(db, seat.podId)}.`;
  if (member.signedUp) return member.inactive ? 'They were in the waiting room, marked inactive.' : 'They were in the waiting room, not yet in a pod.';
  if (member.gender !== null || member.roomChannelId !== null) return 'They had started signing up but not finished.';
  return 'They had not signed up.';
}

/**
 * Someone left the server of their own accord: tell staff who they were and where, ask them by
 * direct message why they left, and put it on record. `where` is from `whereTheyWere`, read
 * before their seat was freed. `username` is their Discord username, if Discord said.
 */
export async function noticeLeaving(
  guild: Guild,
  db: Db,
  userId: string,
  member: Member | undefined,
  where: string,
  username: string | null,
  options: { offline?: boolean } = {},
): Promise<void> {
  const reached = await messageUser(guild, userId, askWhyTheyLeft(guild.name, await inviteLink(guild, db)));
  await recordDeparture(db, guild.id, userId, 'left', reached, new Date());
  const name = member?.nickname
    ? `**${member.nickname}**${username ? ` (${username} on Discord)` : ''}`
    : `**${username ?? 'Someone'}**`;
  await notifyStaff(
    guild,
    db,
    `${name} left the server${options.offline ? ' while the bot was offline' : ''}. ${where} ` +
      (reached
        ? 'They were asked by direct message why they left, with a link back. A reply will appear here.'
        : 'The bot could not message them to ask why: Discord does not let a bot message someone who no longer shares a server with it.'),
  );
}

// A thank-you is sent for the first reply, and again only after this long, so a run of messages gets one.
const THANKS_EVERY_MS = 60 * 60 * 1000;
const thanked = new Map<string, number>();
const MAX_FORWARDED = 1500;

/**
 * A direct message to the bot, from someone who left, was reminded to sign up, or signed up.
 * It is passed to the staff channel of the server it is about, and the person is thanked.
 * Returns false if it was not passed on: the bot does not know who they are, or the server is gone.
 */
export async function handleDirectMessage(message: Message, db: Db, guildOf: (guildId: string) => Guild | undefined): Promise<boolean> {
  if (message.inGuild() || message.author.bot) return false;
  const context = await directMessageContext(db, message.author.id);
  const guild = context && guildOf(context.guildId);
  if (!context || !guild) return false;

  const text = message.content.trim();
  const quoted = text ? `> ${(text.length > MAX_FORWARDED ? `${text.slice(0, MAX_FORWARDED)}…` : text).replace(/\n/g, '\n> ')}` : '';
  const files = [...message.attachments.values()].map((attachment) => attachment.url);
  const who = context.nickname ? `**${context.nickname}** (${message.author.username} on Discord)` : `**${message.author.username}**`;
  const since = context.leftAt ? `, who left <t:${Math.floor(context.leftAt.getTime() / 1000)}:R>` : '';
  await notifyStaff(
    guild,
    db,
    [`**Direct message to the bot** from ${who}${since}:`, quoted, ...files.map((url) => `Attached: ${url}`)].filter(Boolean).join('\n'),
  );

  const last = thanked.get(message.author.id) ?? 0;
  if (Date.now() - last >= THANKS_EVERY_MS) {
    thanked.set(message.author.id, Date.now());
    await message.reply({ content: 'Thank you. The team has your message.', allowedMentions: { parse: [] } }).catch(() => undefined);
  }
  return true;
}
