import {
  AttachmentBuilder,
  MessageFlags,
  type Client,
  type Message,
  type MessageReaction,
  type PartialMessageReaction,
  type PartialUser,
  type TextChannel,
  type User,
  type Webhook,
} from 'discord.js';
import type { Db } from './db/client.js';
import {
  getGuildSettings,
  memberByRoom,
  openSeat,
  otherCopies,
  podRoster,
  recordNote,
  type NoteCopy,
} from './db/store.js';
import { refreshPodCards } from './podCard.js';
import { avatarUrl } from './podNames.js';
import { fetchRoom } from './rooms.js';
import { exceedsCap, formatDuration, isVoiceNote, noteInfo } from './voice.js';

// One webhook per room, created on first use. Tokens stay in memory and are never stored.
const webhooks = new Map<string, Webhook>();

async function webhookFor(room: TextChannel): Promise<Webhook> {
  const cached = webhooks.get(room.id);
  if (cached) return cached;
  const existing = await room.fetchWebhooks();
  const mine = existing.find((hook) => hook.owner?.id === room.client.user.id && hook.token !== null);
  const hook = mine ?? (await room.createWebhook({ name: 'pod relay' }));
  webhooks.set(room.id, hook);
  return hook;
}

const NOTICE_LIFETIME_MS = 12_000;

/** Tell a member something in their own room, then clear it so the room stays voice-only. */
async function notice(message: Message<true>, text: string): Promise<void> {
  const sent = await message.channel.send({ content: text, allowedMentions: { parse: [] } });
  // unref: a pending clean-up must not keep the process alive at shutdown.
  setTimeout(() => void sent.delete().catch(() => undefined), NOTICE_LIFETIME_MS).unref();
}

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not download the note (HTTP ${response.status}).`);
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Handle a message posted in a member's room: remove anything that is not a voice note, and
 * copy a voice note into every pod-mate's room as a voice note under the sender's pod name.
 */
export async function handleRoomMessage(message: Message, db: Db): Promise<void> {
  if (!message.inGuild() || message.author.bot || message.webhookId) return;
  const member = await memberByRoom(db, message.channelId);
  // Only the room's own member is handled. Staff who can see the room are left alone.
  if (!member || member.userId !== message.author.id) return;

  if (!isVoiceNote(message)) {
    await message.delete().catch(() => undefined);
    await notice(message, 'This room is voice notes only. Hold the microphone button to record one.');
    return;
  }

  const seat = await openSeat(db, member.id);
  if (!seat || member.podName === null || member.avatar === null) {
    await message.delete().catch(() => undefined);
    await notice(
      message,
      member.signedUp
        ? 'Your pod has not opened yet. Voice notes will work here as soon as it does.'
        : 'Press **Get started** above to sign up first.',
    );
    return;
  }

  const info = noteInfo(message);
  if (!info) {
    await notice(message, 'That note arrived without its audio details, so it was not passed on. Please try again.');
    return;
  }
  const { settings } = await getGuildSettings(db, message.guildId);
  if (exceedsCap(info.durationSeconds, settings.noteCapSeconds)) {
    await message.delete().catch(() => undefined);
    await notice(
      message,
      `That note was ${formatDuration(info.durationSeconds)}. The limit is ` +
        `${formatDuration(settings.noteCapSeconds)}, so it was not passed on.`,
    );
    return;
  }

  const roster = await podRoster(db, seat.podId);
  const targets = roster.filter((mate) => mate.memberId !== member.id && mate.roomChannelId !== null);
  const audio = await download(info.url);
  const identity = { username: member.podName, avatarURL: avatarUrl(member.avatar) };

  // A failure in one room must not stop the note reaching the others.
  const outcomes = await Promise.allSettled(
    targets.map(async (mate): Promise<NoteCopy> => {
      const room = await fetchRoom(message.guild, mate.roomChannelId);
      if (!room) throw new Error(`Room for member ${mate.memberId} is missing.`);
      const sent = await (
        await webhookFor(room)
      ).send({
        ...identity,
        files: [
          new AttachmentBuilder(audio, { name: 'voice-message.ogg' })
            .setDuration(info.durationSeconds)
            .setWaveform(info.waveform),
        ],
        flags: MessageFlags.IsVoiceMessage,
      });
      return { channelId: room.id, messageId: sent.id };
    }),
  );
  const delivered = outcomes.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []));
  const failures = outcomes.flatMap((outcome) => (outcome.status === 'rejected' ? [outcome.reason] : []));
  for (const reason of failures) console.error(`Pod ${seat.podId}: a note was not delivered to one room:`, reason);

  await recordNote(
    db,
    {
      podId: seat.podId,
      seatId: seat.seatId,
      memberId: member.id,
      seconds: info.durationSeconds,
      failed: failures.length,
      sentAt: message.createdAt,
    },
    [{ channelId: message.channelId, messageId: message.id }, ...delivered],
  );

  if (targets.length > 0 && delivered.length === 0) {
    await notice(message, 'That note could not be delivered. Please try again in a moment.');
  }
  await refreshPodCards(message.guild, db, seat.podId, settings.noteCapSeconds);
}

/** Copy a standard emoji reaction onto every other copy of the same note. */
export async function mirrorReaction(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser,
  db: Db,
  client: Client,
): Promise<void> {
  // Custom emoji belong to other servers and cannot be mirrored reliably, so only standard ones cross.
  if (user.id === client.user?.id || reaction.emoji.id !== null || reaction.emoji.name === null) return;
  for (const copy of await otherCopies(db, reaction.message.id)) {
    const channel = await client.channels.fetch(copy.channelId).catch(() => null);
    if (!channel?.isTextBased()) continue;
    // The mirrored reaction is the bot's own, so it shows without saying who left it.
    await channel.messages.react(copy.messageId, reaction.emoji.name).catch(() => undefined);
  }
}

export function forgetWebhook(channelId: string): void {
  webhooks.delete(channelId);
}
