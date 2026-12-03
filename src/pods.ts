import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import {
  counts,
  createPods,
  podName,
  podRoster,
  podsWithSpace,
  seatMember,
  usedPodNames,
  waitingMembers,
  type CreatedPod,
  type Member,
} from './db/store.js';
import { matchPods, pickReplacement, type Candidate } from './matching.js';
import { refreshPodCards } from './podCard.js';
import { comfyNames, podTitle } from './podNames.js';
import { seeded } from './random.js';
import { fetchRoom } from './rooms.js';
import type { Settings } from './settings.js';
import { RECIPE_LABELS } from './staff.js';
import { refreshWaitingRooms } from './waiting.js';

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

const introduction = (name: string) =>
  `**${podTitle(name)} is open.** Say hello with a voice note: who are you, and what made you want to join?`;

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
  const names = comfyNames(plan.pods.length, await usedPodNames(db, guild.id), seeded(seed));
  const opened = await db.transaction((tx) => createPods(tx, guild.id, plan.pods, names));

  for (const pod of opened) {
    await refreshPodCards(guild, db, pod.podId, settings.noteCapSeconds);
    for (const mate of await podRoster(db, pod.podId)) {
      const room = await fetchRoom(guild, mate.roomChannelId);
      await room
        ?.send(introduction(pod.name))
        .catch((error) => console.error(`Pod ${pod.podId}: could not post the introduction:`, error));
    }
  }
  // Anyone still waiting sees the new count.
  await refreshWaitingRooms(guild, db);
  return { opened, waiting: plan.waiting.length };
}

/** A short line per new pod for the staff channel. */
export function describeOpened(pods: CreatedPod[]): string {
  return pods
    .map((pod) => `Pod ${pod.podId} · ${pod.name}: ${RECIPE_LABELS[pod.genderRecipe]}, ${pod.ageRecipe} age, ${pod.memberIds.length} members`)
    .join('\n');
}

const joining = (name: string) =>
  `**Welcome to ${podTitle(name)}.** You are joining a pod that is already talking. Say hello with a voice note: who are you, and what made you want to join?`;

/**
 * Give freed seats to people on the waiting list. Each seat goes to the best fit who suits the
 * pod's kind and has not sat in that pod before. Returns how many seats were filled.
 */
export async function fillOpenSeats(guild: Guild, db: Db, settings: Settings): Promise<number> {
  let filled = 0;
  for (const pod of await podsWithSpace(db, guild.id)) {
    for (let seat = 0; seat < pod.free; seat += 1) {
      const waiting = (await waitingMembers(db, guild.id)).flatMap((member) => toCandidate(member) ?? []);
      const newcomer = pickReplacement(pod, waiting, new Set(pod.everSeated));
      if (!newcomer) break;
      await seatMember(db, pod.podId, newcomer.id);
      pod.members.push(newcomer);
      pod.everSeated.push(newcomer.id);
      filled += 1;

      await refreshPodCards(guild, db, pod.podId, settings.noteCapSeconds);
      const roster = await podRoster(db, pod.podId);
      const name = roster.find((mate) => mate.memberId === newcomer.id)?.nickname;
      const title = await podName(db, pod.podId);
      for (const mate of roster) {
        const room = await fetchRoom(guild, mate.roomChannelId);
        const text = mate.memberId === newcomer.id ? joining(title) : `**${name}** has joined your pod.`;
        await room?.send({ content: text, allowedMentions: { parse: [] } }).catch(() => undefined);
      }
    }
  }
  // The waiting list is shorter, so its count changes.
  if (filled > 0) await refreshWaitingRooms(guild, db);
  return filled;
}
