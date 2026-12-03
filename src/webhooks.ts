import { AttachmentBuilder, MessageFlags, type TextChannel, type Webhook } from 'discord.js';

// One webhook per room, created on first use. Tokens stay in memory and are never stored.
const webhooks = new Map<string, Webhook>();

export async function webhookFor(room: TextChannel): Promise<Webhook> {
  const cached = webhooks.get(room.id);
  if (cached) return cached;
  const existing = await room.fetchWebhooks();
  const mine = existing.find((hook) => hook.owner?.id === room.client.user.id && hook.token !== null);
  const hook = mine ?? (await room.createWebhook({ name: 'pod relay' }));
  webhooks.set(room.id, hook);
  return hook;
}

export function forgetWebhook(channelId: string): void {
  webhooks.delete(channelId);
}

export async function download(url: string): Promise<Buffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not download the note (HTTP ${response.status}).`);
  return Buffer.from(await response.arrayBuffer());
}

export interface VoiceAudio {
  data: Buffer;
  durationSeconds: number;
  waveform: string;
}

/** Post audio into a room as a real voice note that appears to come from `username`. */
export async function sendVoiceNote(
  room: TextChannel,
  identity: { username: string; avatarURL: string },
  audio: VoiceAudio,
): Promise<string> {
  const post = async () =>
    (await webhookFor(room)).send({
      ...identity,
      files: [
        new AttachmentBuilder(audio.data, { name: 'voice-message.ogg' })
          .setDuration(audio.durationSeconds)
          .setWaveform(audio.waveform),
      ],
      flags: MessageFlags.IsVoiceMessage,
    });
  try {
    return (await post()).id;
  } catch {
    // The remembered webhook may have been deleted in Discord; look it up or make it again, once.
    forgetWebhook(room.id);
    return (await post()).id;
  }
}
