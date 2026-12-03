import { MessageFlags, type Message } from 'discord.js';

export interface NoteInfo {
  url: string;
  name: string;
  durationSeconds: number;
  waveform: string;
}

export function isVoiceNote(message: Message): boolean {
  return message.flags.has(MessageFlags.IsVoiceMessage);
}

/** The audio details of a voice note, or null if Discord did not send them. */
export function noteInfo(message: Message): NoteInfo | null {
  const attachment = message.attachments.first();
  if (!attachment || attachment.duration === null || attachment.waveform === null) return null;
  return {
    url: attachment.url,
    name: attachment.name,
    durationSeconds: attachment.duration,
    waveform: attachment.waveform,
  };
}

export function exceedsCap(durationSeconds: number, capSeconds: number): boolean {
  return durationSeconds > capSeconds;
}

export function formatDuration(seconds: number): string {
  const whole = Math.round(seconds);
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return `${minutes}:${rest.toString().padStart(2, '0')}`;
}
