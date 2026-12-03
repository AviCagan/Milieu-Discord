import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { counts, createPods, podRoster, waitingMembers, type CreatedPod, type Member } from './db/store.js';
import { matchPods, type Candidate } from './matching.js';
import { refreshPodCards } from './podCard.js';
import { fetchRoom } from './rooms.js';
import type { Settings } from './settings.js';

export interface OpenPodsResult {
  opened: CreatedPod[];
  /** How many signed-up people are still waiting afterwards. */
  waiting: number;
  /** Set when nothing opened: how many people must be waiting before pods can open. */
  needed?: number;
}

function toCandidate(member: Member): Candidate | null {
  if (member.gender === null || member.ageBand === null || member.interests === null) return null;
  return { id: member.id, gender: member.gender, ageBand: member.ageBand, interests: member.interests };
}

const INTRODUCTION =
  '**Your pod is open.** Say hello with a voice note: who are you, and what made you want to join?';

/**
 * Match the people who are waiting into pods and open them. The first pods need the
 * launch number of sign-ups; after that, one pod's worth of people waiting is enough.
 */
export async function openPods(guild: Guild, db: Db, settings: Settings, seed: number): Promise<OpenPodsResult> {
  const waiting = await waitingMembers(db, guild.id);
  const { pods: openPodCount } = await counts(db, guild.id);
  const needed = openPodCount === 0 ? settings.podsOpenAt : settings.podSize;
  if (waiting.length < needed) return { opened: [], waiting: waiting.length, needed };

  const candidates = waiting.flatMap((member) => toCandidate(member) ?? []);
  const plan = matchPods(candidates, settings.podSize, seed);
  const opened = await db.transaction((tx) => createPods(tx, guild.id, plan.pods));

  for (const pod of opened) {
    await refreshPodCards(guild, db, pod.podId, settings.noteCapSeconds);
    for (const mate of await podRoster(db, pod.podId)) {
      const room = await fetchRoom(guild, mate.roomChannelId);
      await room?.send(INTRODUCTION).catch((error) => console.error(`Pod ${pod.podId}: could not post the introduction:`, error));
    }
  }
  return { opened, waiting: plan.waiting.length };
}

/** A short line per new pod for the staff channel. */
export function describeOpened(pods: CreatedPod[]): string {
  return pods
    .map((pod) => `Pod ${pod.podId}: ${pod.genderRecipe}, ${pod.ageRecipe} age, ${pod.memberIds.length} members`)
    .join('\n');
}
