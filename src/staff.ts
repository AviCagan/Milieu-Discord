import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { counts, getGuildSettings, podActivity, type Counts, type PodActivity } from './db/store.js';
import { fetchRoom } from './rooms.js';
import { formatDuration } from './voice.js';

const MESSAGE_LIMIT = 2000;

/** Post in the staff channel. Does nothing until `/pilot setup` has chosen one. */
export async function notifyStaff(guild: Guild, db: Db, text: string): Promise<void> {
  const { staffChannelId } = await getGuildSettings(db, guild.id);
  const channel = await fetchRoom(guild, staffChannelId);
  if (!channel) return;
  for (const part of splitMessage(text)) {
    await channel.send({ content: part, allowedMentions: { parse: [] } });
  }
}

/** Break long text into pieces Discord will accept, cutting only at line ends. */
export function splitMessage(text: string): string[] {
  const parts: string[] = [];
  let current = '';
  for (const line of text.split('\n')) {
    if (current && current.length + 1 + line.length > MESSAGE_LIMIT) {
      parts.push(current);
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) parts.push(current);
  return parts;
}

export function renderDigest(totals: Counts, pods: PodActivity[], day: string): string {
  const lines = [
    `**Daily digest, ${day}**`,
    `Signed up: ${totals.signedUp} · In pods: ${totals.seated} · Waiting: ${totals.waiting} · Pods: ${totals.pods}`,
  ];
  if (pods.length > 0) lines.push('');
  for (const pod of pods) {
    const last = pod.lastNoteAt ? `last note <t:${Math.floor(pod.lastNoteAt.getTime() / 1000)}:R>` : 'no notes yet';
    lines.push(
      `**Pod ${pod.podId}** (${pod.genderRecipe}, ${pod.ageRecipe} age) · ${pod.seated} seated · ` +
        `${pod.notesLastDay} notes and ${formatDuration(pod.secondsLastDay)} of audio in 24h · ` +
        `active in 1/3/7 days: ${pod.activeLastDay}/${pod.activeLast3Days}/${pod.activeLast7Days} · ${last}`,
    );
  }
  return lines.join('\n');
}

export async function buildDigest(db: Db, guildId: string, now: Date): Promise<string> {
  return renderDigest(await counts(db, guildId), await podActivity(db, guildId, now), now.toISOString().slice(0, 10));
}
