import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import {
  anyBlockAmong,
  blockedPairs,
  blockedWith,
  closePod,
  combinePods,
  createPods,
  dailyPrompts,
  getGuildSettings,
  latestDailyPrompt,
  hasLaunched,
  lastClosedPods,
  mutualKeepPairs,
  podName,
  podRoster,
  podsWithSpace,
  seatMember,
  usedPodNames,
  waitingMembers,
  type CreatedPod,
  type Member,
  type PodWithSpace,
} from './db/store.js';
import {
  bondKey,
  combinedRecipe,
  matchPods,
  matchStarter,
  pickReplacement,
  type Bonds,
  type Candidate,
  type GenderRecipe,
  type PlannedPod,
} from './matching.js';
import { shareHello } from './hello.js';
import { replayEarlierNotes } from './history.js';
import { clearHostRooms, seatHost } from './host.js';
import { refreshPodCards } from './podCard.js';
import { pinging } from './notify.js';
import { podNumbers, podTitle } from './podNames.js';
import { exampleLine, sendOpeningPrompts } from './prompts.js';
import { offerRecap } from './transcripts.js';
import { seeded } from './random.js';
import { fetchRoom } from './rooms.js';
import type { Settings } from './settings.js';
import { RECIPE_LABELS, notifyStaff } from './staff.js';
import { refreshWaitingRooms } from './waiting.js';

export interface OpenPodsResult {
  opened: CreatedPod[];
  /** How many signed-up people are still waiting afterwards. */
  waiting: number;
  /** Set when nothing opened: how many people must be waiting before pods can open. */
  needed?: number;
  /** Whether these are the first pods this server has opened. */
  first: boolean;
}

function toCandidate(member: Member): Candidate | null {
  if (member.gender === null || member.ageBand === null || member.interests === null) return null;
  return { id: member.id, gender: member.gender, ageBand: member.ageBand, interests: member.interests };
}

/** Pairs who picked each other at a check-in; they are kept together where the seats allow. */
async function bondsIn(db: Db, guildId: string): Promise<Bonds> {
  return new Set((await mutualKeepPairs(db, guildId)).map(([a, b]) => bondKey(a, b)));
}

const INTRODUCTION = '**Your pod is open.** Say hello with a voice note: who are you, and what made you want to join?';
// When pod-mates recorded a hello as they signed up, the pod opens with those.
const INTRODUCTION_WITH_HELLOS =
  '**Your pod is open.** The voice notes just below are your pod-mates saying hello. Listen, then reply to someone with a voice note.';
// When staff have a daily prompt list, the pod's first prompt is posted straight after this.
const INTRODUCTION_WITH_PROMPT =
  '**Your pod is open.** Say hello with a voice note, then answer today’s prompt, just below. A new prompt arrives here every day.';
const INTRODUCTION_WITH_PROMPT_AND_HELLOS =
  '**Your pod is open.** Just below are today’s prompt and your pod-mates saying hello. Listen, then answer the prompt with a voice note. A new prompt arrives here every day.';
// Added for a pod that opens with seats still free.
const STILL_FILLING = ' Your pod is still filling, so more people will join as they sign up.';

/** What each member of a new pod is told first, by what follows it in their room. */
function introduction(hellos: boolean, prompts: boolean): string {
  if (prompts) return hellos ? INTRODUCTION_WITH_PROMPT_AND_HELLOS : INTRODUCTION_WITH_PROMPT;
  return hellos ? INTRODUCTION_WITH_HELLOS : INTRODUCTION;
}

/**
 * Match the people who are waiting into pods and open them. The first pods need the launch
 * number of people waiting. Full pods are formed first. Whoever is left over then starts a
 * pod of their own, if there are enough of them who can sit together: it opens with seats
 * free and fills as more people sign up, so nobody waits for a whole pod's worth of people.
 */
export async function openPods(guild: Guild, db: Db, settings: Settings, seed: number): Promise<OpenPodsResult> {
  const waiting = await waitingMembers(db, guild.id);
  const first = !(await hasLaunched(db, guild.id));
  // A pod never starts with more people than it has seats for.
  const startsAt = Math.min(settings.podStartsAt, settings.podSize);
  const needed = first ? settings.podsOpenAt : startsAt;
  if (waiting.length < needed) return { opened: [], waiting: waiting.length, needed, first };

  const candidates = waiting.flatMap((member) => toCandidate(member) ?? []);
  const bonds = await bondsIn(db, guild.id);
  const blocks = new Set((await blockedPairs(db, guild.id)).map(([a, b]) => bondKey(a, b)));
  // When staff close a pod, its members are not simply put back together: a new pod needs at
  // least one person from outside it.
  const closedFrom = await lastClosedPods(db, guild.id);
  const sameClosedPod = (pod: { members: Candidate[] }) => {
    const from = closedFrom.get(pod.members[0]?.id ?? 0);
    return from !== undefined && pod.members.every((member) => closedFrom.get(member.id) === from);
  };
  let order = candidates;
  let plan = matchPods(order, settings.podSize, seed, bonds, blocks);
  for (let attempt = 0; attempt < settings.podSize; attempt += 1) {
    const mover = plan.pods.find(sameClosedPod)?.members.at(-1);
    if (!mover) break;
    // One of them goes to the back of the line, so someone else can take that seat.
    order = [...order.filter((candidate) => candidate.id !== mover.id), mover];
    plan = matchPods(order, settings.podSize, seed, bonds, blocks);
  }
  const planned = plan.pods.filter((pod) => !sameClosedPod(pod));

  // Whoever is left starts a pod that fills as people sign up, for as long as some of them can sit together.
  const random = seeded(seed);
  const placed = new Set(planned.flatMap((pod) => pod.members.map((member) => member.id)));
  const startFrom = (left: Candidate[]): PlannedPod | null => {
    let line = left;
    for (let attempt = 0; attempt <= settings.podSize; attempt += 1) {
      const starter = matchStarter(line, settings.podSize, startsAt, random, blocks);
      if (!starter || !sameClosedPod(starter)) return starter;
      // The members of a closed pod are not simply put back together here either: one of them
      // goes to the back of the line, so that someone from outside can take that seat.
      const mover = starter.members.at(-1) as Candidate;
      line = [...line.filter((candidate) => candidate.id !== mover.id), mover];
    }
    return null;
  };
  for (;;) {
    const starter = startFrom(candidates.filter((candidate) => !placed.has(candidate.id)));
    if (!starter) break;
    planned.push(starter);
    for (const member of starter.members) placed.add(member.id);
  }

  const names = podNumbers(planned.length, await usedPodNames(db, guild.id), seeded(seed));
  const opened = await db.transaction((tx) => createPods(tx, guild.id, planned, names, settings.podSize));
  // The host, if there is one, is in each new pod from the start, so they are on its first card.
  await seatHost(
    guild,
    db,
    opened.map((pod) => pod.podId),
  );

  const prompts = (await dailyPrompts(db, guild.id)).length > 0;
  for (const pod of opened) {
    await refreshPodCards(guild, db, pod.podId, settings.noteCapSeconds);
    const roster = await podRoster(db, pod.podId);
    const filling = pod.memberIds.length < pod.size ? STILL_FILLING : '';
    for (const mate of roster) {
      // The host's room has just told them which pod this is.
      if (mate.host) continue;
      // What they are about to hear: the hellos of the others, if any of them recorded one.
      const hellos = roster.some((other) => other.memberId !== mate.memberId && other.hasHello);
      const room = await fetchRoom(guild, mate.roomChannelId);
      await room
        ?.send(pinging(mate.userId, introduction(hellos, prompts) + filling))
        .catch((error) => console.error(`Pod ${pod.podId}: could not post the introduction:`, error));
    }
  }
  // Each new pod starts at the top of the daily prompt list, the moment it opens.
  await sendOpeningPrompts(
    guild,
    db,
    opened.map((pod) => pod.podId),
    new Date(),
  );
  // Anyone still waiting sees the new count.
  await refreshWaitingRooms(guild, db);
  return { opened, waiting: candidates.length - planned.reduce((sum, pod) => sum + pod.members.length, 0), first };
}

/**
 * Play each member's hello to the rest of their new pod, so it opens with everyone having
 * spoken. Done after the pods are open and the seats are settled, because it can take a while.
 */
export async function shareHellos(guild: Guild, db: Db, opened: CreatedPod[]): Promise<void> {
  const { settings } = await getGuildSettings(db, guild.id);
  for (const pod of opened) {
    let shared = 0;
    for (const mate of await podRoster(db, pod.podId)) {
      if (!mate.hasHello) continue;
      const done = await shareHello(guild, db, pod.podId, mate.memberId).catch((error) => {
        console.error(`Pod ${pod.podId}: could not share a hello:`, error);
        return false;
      });
      if (done) shared += 1;
    }
    // Each hello is that member's first note, which the pod card shows.
    if (shared > 0) await refreshPodCards(guild, db, pod.podId, settings.noteCapSeconds);
  }
}

/** A short line per new pod for the staff channel. */
export function describeOpened(pods: CreatedPod[]): string {
  return pods
    .map((pod) => {
      const members =
        pod.memberIds.length < pod.size ? `${pod.memberIds.length} of ${pod.size} members, still filling` : `${pod.memberIds.length} members`;
      return `${podTitle(pod.name)}: ${RECIPE_LABELS[pod.genderRecipe]}, ${pod.ageRecipe} age, ${members}`;
    })
    .join('\n');
}

/** What a newcomer is told once they have been played the pod's earlier notes and the pod has been played their hello. */
function welcome(heard: number, saidHello: boolean): string {
  return [
    '**Welcome to your pod.**',
    saidHello ? 'Your pod has just heard your hello.' : 'You are joining a pod that is already talking.',
    ...(heard > 0 ? ['The voice notes above are what it said before you joined.'] : []),
    saidHello ? 'Listen, then reply to someone with a voice note.' : 'Say hello with a voice note: who are you, and what made you want to join?',
  ].join(' ');
}

/** Someone who has just taken a seat in a pod that was already open. */
export interface Newcomer {
  podId: number;
  memberId: number;
}

/**
 * Give freed seats to people in the waiting room. Each seat goes to the best fit who suits the
 * pod's kind and has no block with anyone in it. Returns who was seated; they are welcomed
 * afterwards, with `welcomeNewcomers`.
 */
export async function fillOpenSeats(guild: Guild, db: Db, settings: Settings): Promise<Newcomer[]> {
  const seated: Newcomer[] = [];
  const bonds = await bondsIn(db, guild.id);
  for (const pod of await podsWithSpace(db, guild.id)) {
    for (let seat = 0; seat < pod.free; seat += 1) {
      const waiting = (await waitingMembers(db, guild.id)).flatMap((member) => toCandidate(member) ?? []);
      // Nobody is seated beside someone they have blocked, or who has blocked them.
      const blocked = new Set<number>();
      for (const member of pod.members) {
        for (const other of await blockedWith(db, member.id)) blocked.add(other);
      }
      // Nor is anyone put back in a pod that staff removed them from.
      for (const removedId of pod.removed) blocked.add(removedId);
      const newcomer = pickReplacement(pod, waiting, blocked, bonds, pod.free - seat - 1);
      if (!newcomer) break;
      await seatMember(db, pod.podId, newcomer.id);
      pod.members.push(newcomer);
      seated.push({ podId: pod.podId, memberId: newcomer.id });

      await refreshPodCards(guild, db, pod.podId, settings.noteCapSeconds);
      const roster = await podRoster(db, pod.podId);
      const name = roster.find((mate) => mate.memberId === newcomer.id)?.nickname;
      for (const mate of roster) {
        // The newcomer's own welcome comes after they have been played what the pod said before.
        if (mate.memberId === newcomer.id) continue;
        const room = await fetchRoom(guild, mate.roomChannelId);
        await room?.send({ content: `**${name}** has joined your pod.`, allowedMentions: { parse: [] } }).catch(() => undefined);
      }
    }
  }
  return seated;
}

/**
 * Welcome the people who have just joined pods that were already open. Each is first played
 * the pod's recent voice notes, so they arrive in a conversation. Then the pod is played their
 * hello, and they are welcomed, with the pod's latest prompt to answer if it has had one. This
 * can take a while for a busy pod, so it is done after the seats are settled and does not
 * hold up anyone else's.
 */
export async function welcomeNewcomers(guild: Guild, db: Db, newcomers: Newcomer[]): Promise<void> {
  for (const { podId, memberId } of newcomers) {
    try {
      // They may have left again in the moment since.
      const mate = (await podRoster(db, podId)).find((seated) => seated.memberId === memberId);
      const room = mate && (await fetchRoom(guild, mate.roomChannelId));
      if (!mate || !room) continue;
      const heard = await replayEarlierNotes(guild, db, podId, mate);
      const saidHello = await shareHello(guild, db, podId, memberId);
      if (saidHello) {
        const { settings } = await getGuildSettings(db, guild.id);
        await refreshPodCards(guild, db, podId, settings.noteCapSeconds);
      }
      const prompt = await latestDailyPrompt(db, podId);
      const words = [
        welcome(heard, saidHello),
        ...(prompt ? [`**The pod’s latest prompt:** ${prompt.body}${exampleLine(prompt.example)}`] : []),
      ].join('\n');
      // The mention tells them the moment they have a pod.
      await room.send(pinging(mate.userId, words));
      // And, when voice notes are transcribed, a few lines at their front desk on what the pod has been talking about.
      await offerRecap(guild, db, podId, mate, new Date());
    } catch (error) {
      console.error(`Pod ${podId}: could not welcome a newcomer:`, error);
    }
  }
}

/**
 * Pods that have shrunk and together make exactly one full pod that the rules allow. A pod
 * that opened with seats free and has not filled yet is not one of them: it fills from sign-ups.
 */
async function findCombination(
  db: Db,
  short: PodWithSpace[],
  podSize: number,
): Promise<{ pods: PodWithSpace[]; genderRecipe: GenderRecipe } | null> {
  // Pairs are tried before threes, so as few pods as possible are disturbed.
  const groups: PodWithSpace[][] = [];
  for (let a = 0; a < short.length; a += 1) {
    for (let b = a + 1; b < short.length; b += 1) {
      groups.push([short[a] as PodWithSpace, short[b] as PodWithSpace]);
    }
  }
  for (let a = 0; a < short.length; a += 1) {
    for (let b = a + 1; b < short.length; b += 1) {
      for (let c = b + 1; c < short.length; c += 1) {
        groups.push([short[a] as PodWithSpace, short[b] as PodWithSpace, short[c] as PodWithSpace]);
      }
    }
  }
  for (const pods of groups) {
    const members = pods.flatMap((pod) => pod.members);
    if (members.length !== podSize) continue;
    const genderRecipe = combinedRecipe(members);
    // A pair who have blocked each other are never put in a pod together.
    if (!genderRecipe || (await anyBlockAmong(db, members.map((member) => member.id)))) continue;
    return { pods, genderRecipe };
  }
  return null;
}

/**
 * Combine pods that have lost members and now add up to exactly one full pod. The result is
 * a new pod with a new number; everyone keeps their room and their history. Pods with nobody
 * left are closed. Returns how many new pods were made.
 */
export async function combineShortPods(guild: Guild, db: Db, settings: Settings, seed: number): Promise<number> {
  let made = 0;
  for (;;) {
    const withSpace = await podsWithSpace(db, guild.id);
    for (const empty of withSpace.filter((pod) => pod.members.length === 0)) await closePod(db, guild.id, empty.podId);
    await clearHostRooms(guild, db);
    const found = await findCombination(
      db,
      withSpace.filter((pod) => pod.members.length > 0 && !pod.filling),
      settings.podSize,
    );
    if (!found) return made;

    const oldRosters = (await Promise.all(found.pods.map((pod) => podRoster(db, pod.podId)))).flat();
    const oldNames = await Promise.all(found.pods.map((pod) => podName(db, pod.podId)));
    const [name] = podNumbers(1, await usedPodNames(db, guild.id), seeded(seed + made));
    if (!name) return made;
    const ageRecipe = found.pods.every((pod) => pod.ageRecipe === 'narrow') ? 'narrow' : 'any';
    const podId = await db.transaction((tx) =>
      combinePods(
        tx,
        guild.id,
        found.pods.map((pod) => pod.podId),
        { name, genderRecipe: found.genderRecipe, ageRecipe, size: settings.podSize },
      ),
    );
    made += 1;
    // The host's rooms for the old pods go, and they get one for the new pod.
    await clearHostRooms(guild, db);
    await seatHost(guild, db, [podId]);

    // The old pods' cards go, and each room gets the new pod's name and card.
    for (const mate of oldRosters) {
      if (!mate.cardMessageId) continue;
      const room = await fetchRoom(guild, mate.roomChannelId);
      await room?.messages.delete(mate.cardMessageId).catch(() => undefined);
    }
    await refreshPodCards(guild, db, podId, settings.noteCapSeconds);
    for (const mate of await podRoster(db, podId)) {
      if (mate.host) continue;
      const room = await fetchRoom(guild, mate.roomChannelId);
      await room
        ?.send(pinging(mate.userId, '**Your pod has joined with another.** Say hello to your new pod-mates with a voice note.'))
        .catch(() => undefined);
    }
    await notifyStaff(
      guild,
      db,
      `Pods ${oldNames.join(' and ')} were combined into ${podTitle(name)}.`,
    );
  }
}
