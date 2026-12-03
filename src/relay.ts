import {
  AttachmentBuilder,
  ChannelType,
  MessageFlags,
  type Guild,
  type Message,
  type TextChannel,
  type Webhook,
} from 'discord.js';
import type { RelayMode } from './config.js';
import type { NoteCopy, Room } from './store.js';
import type { NoteInfo } from './voice.js';

interface NoteAudio extends NoteInfo {
  data: Buffer;
}

interface CarryContext {
  audio: NoteAudio;
  from: Room;
  source: Message<true>;
  target: TextChannel;
}

// One webhook per pod room, created on first use. Tokens stay in memory and are never written to disk.
const webhooks = new Map<string, Webhook>();

async function webhookFor(channel: TextChannel): Promise<Webhook> {
  const cached = webhooks.get(channel.id);
  if (cached) return cached;
  const existing = await channel.fetchWebhooks();
  const mine = existing.find((hook) => hook.owner?.id === channel.client.user.id && hook.token !== null);
  const hook = mine ?? (await channel.createWebhook({ name: 'pod relay' }));
  webhooks.set(channel.id, hook);
  return hook;
}

export function forgetWebhook(channelId: string): void {
  webhooks.delete(channelId);
}

function asVoiceNote(audio: NoteAudio): AttachmentBuilder {
  return new AttachmentBuilder(audio.data, { name: 'voice-message.ogg' })
    .setDuration(audio.durationSeconds)
    .setWaveform(audio.waveform);
}

function nameLabel(from: Room) {
  return { content: `**${from.podName}**`, allowedMentions: { parse: [] } };
}

/**
 * The ways to show whose note this is. The phone test decides which one the pilot uses:
 * - webhook-voice: a real voice note posted under the sender's pod name and avatar.
 * - webhook-file:  the same name and avatar, but the audio as an ordinary file.
 * - bot-voice:     a real voice note posted by the bot, under a one-line name label.
 * - forward:       the sender's own note forwarded by the bot, under a name label.
 */
const carriers: Record<RelayMode, (context: CarryContext) => Promise<Message>> = {
  'webhook-voice': async ({ audio, from, target }) =>
    (await webhookFor(target)).send({
      username: from.podName,
      avatarURL: from.avatarUrl,
      files: [asVoiceNote(audio)],
      flags: MessageFlags.IsVoiceMessage,
    }),

  'webhook-file': async ({ audio, from, target }) =>
    (await webhookFor(target)).send({
      username: from.podName,
      avatarURL: from.avatarUrl,
      files: [new AttachmentBuilder(audio.data, { name: audio.name })],
    }),

  'bot-voice': async ({ audio, from, target }) => {
    await target.send(nameLabel(from));
    return target.send({ files: [asVoiceNote(audio)], flags: MessageFlags.IsVoiceMessage });
  },

  forward: async ({ from, source, target }) => {
    await target.send(nameLabel(from));
    return source.forward(target);
  },
};

export interface RelayResult {
  delivered: NoteCopy[];
  failures: { room: Room; reason: string }[];
}

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not download the note (HTTP ${response.status}).`);
  return Buffer.from(await response.arrayBuffer());
}

/** Copy one voice note into every other room of the pod. A failure in one room does not stop the rest. */
export async function relayNote(options: {
  guild: Guild;
  source: Message<true>;
  info: NoteInfo;
  from: Room;
  targets: Room[];
  mode: RelayMode;
}): Promise<RelayResult> {
  const { guild, source, info, from, targets, mode } = options;
  const audio: NoteAudio = { ...info, data: await download(info.url) };

  const settled = await Promise.allSettled(
    targets.map(async (room): Promise<NoteCopy> => {
      const target = await guild.channels.fetch(room.channelId);
      if (target?.type !== ChannelType.GuildText) throw new Error('The pod room no longer exists.');
      const sent = await carriers[mode]({ audio, from, source, target });
      return { channelId: room.channelId, messageId: sent.id };
    }),
  );

  const result: RelayResult = { delivered: [], failures: [] };
  settled.forEach((outcome, index) => {
    const room = targets[index];
    if (!room) return;
    if (outcome.status === 'fulfilled') {
      result.delivered.push(outcome.value);
    } else {
      const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
      result.failures.push({ room, reason });
    }
  });
  return result;
}
