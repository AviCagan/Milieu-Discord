import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import {
  counts,
  getGuildSettings,
  keepPickSummaries,
  latestCheckins,
  podActivity,
  podName,
  type CheckinSummary,
  type Counts,
  type KeepPickSummary,
  type PodActivity,
} from './db/store.js';
import { podTitle } from './podNames.js';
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

/** How each kind of pod is described to staff. */
export const RECIPE_LABELS = { men: 'male', women: 'female', other: 'other', mixed: 'mixed' } as const;

/** A pod with fewer active members than this is flagged for staff, as a candidate to close and re-match. */
const THIN_POD = 3;

/** How staff messages refer to a pod: by its number, which is also what the commands take. */
export async function podLabel(db: Db, podId: number): Promise<string> {
  return podTitle(await podName(db, podId));
}

export function renderDigest(
  totals: Counts,
  pods: PodActivity[],
  checkins: CheckinSummary[],
  day: string,
  keepPicks: KeepPickSummary[] = [],
): string {
  const lines = [
    `**Daily digest, ${day}**`,
    `Signed up: ${totals.signedUp} · In pods: ${totals.seated} · Waiting: ${totals.waiting} · Pods: ${totals.pods}`,
  ];
  for (const pod of pods) {
    const last = pod.lastNoteAt ? `last note <t:${Math.floor(pod.lastNoteAt.getTime() / 1000)}:R>` : 'no notes yet';
    // A pod that is still filling is small because it is new, not because it has gone quiet.
    const thin = !pod.filling && pod.activeLast7Days < THIN_POD ? ` · **under ${THIN_POD} active this week**` : '';
    const seated = pod.filling ? `${pod.seated} of ${pod.size} seated, still filling` : `${pod.seated} seated`;
    lines.push(
      '',
      `**${podTitle(pod.name)}** (${RECIPE_LABELS[pod.genderRecipe]}, ${pod.ageRecipe} age) · ${seated} · ` +
        `${pod.notesLastDay} notes and ${formatDuration(pod.secondsLastDay)} of audio in 24h · ` +
        `active in 1/3/7 days: ${pod.activeLastDay}/${pod.activeLast3Days}/${pod.activeLast7Days} · ${last}${thin}`,
    );
    const checkin = checkins.find((summary) => summary.podId === pod.podId);
    if (checkin) {
      const scores = Object.entries(checkin.averages)
        .map(([question, average]) => `${question} ${average.toFixed(1)}`)
        .join(' · ');
      lines.push(`Week ${checkin.week} check-in, ${checkin.answered} answered: ${scores}`);
    }
    const kept = keepPicks.find((summary) => summary.podId === pod.podId);
    if (kept) {
      lines.push(
        `Would stay with: ${kept.picks} pick${kept.picks === 1 ? '' : 's'}, ${kept.mutualPairs} mutual pair${kept.mutualPairs === 1 ? '' : 's'}`,
      );
    }
  }
  return lines.join('\n');
}

export async function buildDigest(db: Db, guildId: string, now: Date): Promise<string> {
  return renderDigest(
    await counts(db, guildId),
    await podActivity(db, guildId, now),
    await latestCheckins(db, guildId),
    now.toISOString().slice(0, 10),
    await keepPickSummaries(db, guildId),
  );
}
