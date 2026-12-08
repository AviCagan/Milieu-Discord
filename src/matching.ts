import { seeded, shuffle } from './random.js';
import type { Gender } from './settings.js';

export interface Candidate {
  id: number;
  gender: Gender;
  ageBand: number;
  interests: string[];
}

export type GenderRecipe = 'men' | 'women' | 'other' | 'mixed';
export type AgeRecipe = 'narrow' | 'any';

export interface PlannedPod {
  genderRecipe: GenderRecipe;
  ageRecipe: AgeRecipe;
  members: Candidate[];
}

export interface MatchResult {
  pods: PlannedPod[];
  /** Everyone not placed this round, in sign-up order. */
  waiting: Candidate[];
}

const SINGLE_RECIPE: Record<Gender, GenderRecipe> = { man: 'men', woman: 'women', other: 'other' };

// How hard a "narrow" pod pulls towards one age band, against shared interests.
const AGE_WEIGHT = 10;
// How hard two people who picked each other are pulled into the same pod. It outweighs fit.
const BOND_WEIGHT = 100;

/** Pairs who each said they would like to stay with the other, each held as a `bondKey`. */
export type Bonds = ReadonlySet<string>;
const NO_BONDS: Bonds = new Set();
export const bondKey = (a: number, b: number): string => (a < b ? `${a}:${b}` : `${b}:${a}`);
const ATTEMPTS = 200;
const ATTEMPTS_TO_POLISH = 5;
const MAX_POLISH_PASSES = 50;

/**
 * Whether a mixed pod of these counts is allowed: at least two genders, nobody the only man
 * among women or the only woman among men, and men and women within two of each other.
 */
export function mixedCountsOk(men: number, women: number, other: number): boolean {
  if ([men, women, other].filter((count) => count > 0).length < 2) return false;
  if (men === 1 && women >= 2) return false;
  if (women === 1 && men >= 2) return false;
  if (men > 0 && women > 0 && Math.abs(men - women) > 2) return false;
  return true;
}

function count(members: Candidate[], gender: Gender): number {
  return members.filter((member) => member.gender === gender).length;
}

interface Draft {
  genderRecipe: GenderRecipe;
  ageRecipe: AgeRecipe;
  members: Candidate[];
}

/**
 * Deal `counts` of men, women and others round-robin into `pods` equal pods, so each gender
 * is spread as evenly as it can be. Returns each pod's [men, women, other].
 */
function dealCounts(counts: [number, number, number], pods: number): [number, number, number][] {
  const split = Array.from({ length: pods }, (): [number, number, number] => [0, 0, 0]);
  let next = 0;
  counts.forEach((amount, gender) => {
    for (let dealt = 0; dealt < amount; dealt += 1) {
      (split[next % pods] as [number, number, number])[gender as 0 | 1 | 2] += 1;
      next += 1;
    }
  });
  return split;
}

/** Whether two people in this group have a block between them. */
function hasBlockedPair(members: Candidate[], blocks: Bonds): boolean {
  if (blocks.size === 0) return false;
  for (let i = 0; i < members.length; i += 1) {
    for (let j = i + 1; j < members.length; j += 1) {
      if (blocks.has(bondKey((members[i] as Candidate).id, (members[j] as Candidate).id))) return true;
    }
  }
  return false;
}

/** One randomised try at forming `podCount` pods. It returns as many valid pods as it managed. */
function draftPods(pool: Candidate[], podCount: number, size: number, random: () => number): Draft[] {
  const left: Record<Gender, Candidate[]> = {
    man: shuffle(pool.filter((c) => c.gender === 'man'), random),
    woman: shuffle(pool.filter((c) => c.gender === 'woman'), random),
    other: shuffle(pool.filter((c) => c.gender === 'other'), random),
  };

  // Half the pods single-gender and half mixed; chance decides the odd one.
  const singles = Math.floor(podCount / 2) + (podCount % 2 === 1 && random() < 0.5 ? 1 : 0);

  const takeSingle = (): Draft | null => {
    const eligible = (Object.keys(left) as Gender[]).filter((gender) => left[gender].length >= size);
    if (eligible.length === 0) return null;
    // A gender with more people waiting is proportionally more likely to get the pod.
    const total = eligible.reduce((sum, gender) => sum + left[gender].length, 0);
    let pick = random() * total;
    let chosen = eligible[0] as Gender;
    for (const gender of eligible) {
      pick -= left[gender].length;
      if (pick < 0) {
        chosen = gender;
        break;
      }
    }
    return { genderRecipe: SINGLE_RECIPE[chosen], ageRecipe: 'any', members: left[chosen].splice(0, size) };
  };

  /**
   * Form up to `wanted` mixed pods at once, so the men, women and others left over are shared
   * out evenly instead of the first pod taking the best split. Returns fewer pods if it must.
   */
  const dealMixed = (wanted: number): Draft[] => {
    for (let pods = wanted; pods >= 1; pods -= 1) {
      const seats = pods * size;
      const maxOthers = Math.min(left.other.length, seats);
      // Seat as many "other" members as possible; step down only if that split cannot be balanced.
      const otherOptions = [...new Set([maxOthers, maxOthers - 1, maxOthers - 2, maxOthers - 3, 0])].filter((o) => o >= 0);
      for (const others of otherOptions) {
        const rest = seats - others;
        const low = Math.max(0, rest - left.woman.length);
        const high = Math.min(left.man.length, rest);
        if (low > high) continue;
        // Men counts to try: an even split with women first, then the extremes.
        const half = Math.round(rest / 2);
        const menOptions = [...new Set([half, half - 1, half + 1, half - 2, half + 2, low, high])].filter(
          (m) => m >= low && m <= high,
        );
        for (const men of menOptions) {
          const split = dealCounts([men, rest - men, others], pods);
          if (!split.every(([m, w, o]) => mixedCountsOk(m, w, o))) continue;
          return split.map(([m, w, o]) => ({
            genderRecipe: 'mixed' as const,
            ageRecipe: 'any' as const,
            members: [...left.man.splice(0, m), ...left.woman.splice(0, w), ...left.other.splice(0, o)],
          }));
        }
      }
    }
    return [];
  };

  const singlePods: Draft[] = [];
  for (let i = 0; i < singles; i += 1) {
    const pod = takeSingle();
    if (pod) singlePods.push(pod);
  }
  const pods: Draft[] = [...singlePods, ...dealMixed(podCount - singlePods.length)];
  // If the mixed pods could not all be formed, any gender with a full pod left gets one.
  while (pods.length < podCount) {
    const pod = takeSingle();
    if (!pod) break;
    pods.push(pod);
  }

  // Within the single pods and within the mixed pods, half are "narrow age" and half "any age".
  for (const group of [pods.filter((p) => p.genderRecipe !== 'mixed'), pods.filter((p) => p.genderRecipe === 'mixed')]) {
    const offset = random() < 0.5 ? 0 : 1;
    shuffle(group, random).forEach((pod, index) => {
      pod.ageRecipe = (index + offset) % 2 === 0 ? 'narrow' : 'any';
    });
  }
  return pods;
}

function sharedInterests(a: Candidate, b: Candidate): number {
  return a.interests.filter((interest) => b.interests.includes(interest)).length;
}

/**
 * Higher is better: shared interests between pod-mates, pairs who picked each other being
 * together, and for narrow pods, a tight age range.
 */
export function podScore(pod: { ageRecipe: AgeRecipe; members: Candidate[] }, bonds: Bonds = NO_BONDS): number {
  let score = 0;
  for (let i = 0; i < pod.members.length; i += 1) {
    for (let j = i + 1; j < pod.members.length; j += 1) {
      const [a, b] = [pod.members[i] as Candidate, pod.members[j] as Candidate];
      score += sharedInterests(a, b);
      if (bonds.has(bondKey(a.id, b.id))) score += BOND_WEIGHT;
    }
  }
  if (pod.ageRecipe === 'narrow') {
    const bands = pod.members.map((member) => member.ageBand);
    score -= AGE_WEIGHT * (Math.max(...bands) - Math.min(...bands));
  }
  return score;
}

/**
 * Swap same-gender members between pods while any swap raises the total score.
 * A same-gender swap never changes a pod's gender make-up, so the pods stay valid.
 * A swap that would seat two people with a block between them is never kept.
 */
function polish(pods: Draft[], bonds: Bonds, blocks: Bonds): number {
  for (let pass = 0; pass < MAX_POLISH_PASSES; pass += 1) {
    let improved = false;
    for (let a = 0; a < pods.length; a += 1) {
      for (let b = a + 1; b < pods.length; b += 1) {
        const podA = pods[a] as Draft;
        const podB = pods[b] as Draft;
        for (let i = 0; i < podA.members.length; i += 1) {
          for (let j = 0; j < podB.members.length; j += 1) {
            const x = podA.members[i] as Candidate;
            const y = podB.members[j] as Candidate;
            if (x.gender !== y.gender) continue;
            const before = podScore(podA, bonds) + podScore(podB, bonds);
            podA.members[i] = y;
            podB.members[j] = x;
            const allowed = !hasBlockedPair(podA.members, blocks) && !hasBlockedPair(podB.members, blocks);
            if (allowed && podScore(podA, bonds) + podScore(podB, bonds) > before) {
              improved = true;
            } else {
              podA.members[i] = x;
              podB.members[j] = y;
            }
          }
        }
      }
    }
    if (!improved) break;
  }
  return pods.reduce((sum, pod) => sum + podScore(pod, bonds), 0);
}

/** The best of many randomised tries at forming `podCount` pods from this pool. */
function bestDraft(
  pool: Candidate[],
  podCount: number,
  size: number,
  random: () => number,
  bonds: Bonds,
  blocks: Bonds,
): Draft[] {
  // A pod that would seat two people with a block between them is not formed at all.
  const drafts = Array.from({ length: ATTEMPTS }, () =>
    draftPods(pool, podCount, size, random).filter((pod) => !hasBlockedPair(pod.members, blocks)),
  );
  const structure = (pods: Draft[]) => ({
    formed: pods.length,
    // How far from an even split of single and mixed pods.
    kindGap: Math.abs(pods.filter((pod) => pod.genderRecipe !== 'mixed').length - podCount / 2),
    imbalance: pods
      .filter((pod) => pod.genderRecipe === 'mixed')
      .reduce((sum, pod) => sum + Math.abs(count(pod.members, 'man') - count(pod.members, 'woman')), 0),
  });
  const ranked = drafts
    .map((pods) => ({ pods, ...structure(pods) }))
    .sort((x, y) => y.formed - x.formed || x.kindGap - y.kindGap || x.imbalance - y.imbalance);

  const top = ranked[0];
  if (!top) return [];
  // Among the tries that are equally good on structure, keep the one with the best fit after polishing.
  const finalists = ranked
    .filter((draft) => draft.formed === top.formed && draft.kindGap === top.kindGap && draft.imbalance === top.imbalance)
    .slice(0, ATTEMPTS_TO_POLISH);
  let best = finalists[0]?.pods ?? [];
  let bestScore = -Infinity;
  for (const finalist of finalists) {
    const score = polish(finalist.pods, bonds, blocks);
    if (score > bestScore) {
      best = finalist.pods;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Place waiting members into pods.
 *
 * - `candidates` must be in sign-up order. Whoever cannot be placed this round keeps waiting.
 * - Half the pods are single-gender and half mixed, chosen at random, as far as the sign-ups allow.
 * - A single-gender pod needs a full pod of that gender; if there are too few, they join mixed pods.
 * - Mixed pods are balanced (see `mixedCountsOk`).
 * - Half the pods of each kind aim for a narrow age range; the rest ignore age.
 * - Pairs in `bonds` are put in the same pod where the rules above allow it.
 * - Pairs in `blocks` are never put in the same pod.
 */
export function matchPods(
  candidates: Candidate[],
  podSize: number,
  seed: number,
  bonds: Bonds = NO_BONDS,
  blocks: Bonds = NO_BONDS,
): MatchResult {
  const podCount = Math.floor(candidates.length / podSize);
  if (podCount === 0) return { pods: [], waiting: [...candidates] };

  const random = seeded(seed);
  let pods: Draft[] = [];
  // Start with the earliest sign-ups. Only if they cannot fill every pod (for example, a lone
  // woman left among men) are later sign-ups brought in to take the place of someone who must wait.
  for (let window = podCount * podSize; window <= candidates.length; window += 1) {
    const draft = bestDraft(candidates.slice(0, window), podCount, podSize, random, bonds, blocks);
    if (draft.length > pods.length) pods = draft;
    if (pods.length === podCount) break;
  }

  const seated = new Set(pods.flatMap((pod) => pod.members.map((member) => member.id)));
  return { pods, waiting: candidates.filter((candidate) => !seated.has(candidate.id)) };
}

/**
 * Whether these counts can start a mixed pod that still has seats to fill: balanced, as any
 * mixed pod must be, and more than one man with one woman, who would be a pair and not a pod.
 */
function mixedStartOk(men: number, women: number, other: number): boolean {
  return mixedCountsOk(men, women, other) && !(men === 1 && women === 1 && other === 0);
}

/** Take up to `wanted` people from `pool`, earliest first, leaving out anyone with a block against someone already chosen. */
function takeUnblocked(pool: Candidate[], wanted: number, chosen: Candidate[], blocks: Bonds): number {
  let taken = 0;
  for (const candidate of pool) {
    if (taken === wanted) break;
    if (chosen.some((member) => blocks.has(bondKey(member.id, candidate.id)))) continue;
    chosen.push(candidate);
    taken += 1;
  }
  return taken;
}

/**
 * Start a pod with whoever is waiting, when they are too few, or the wrong mix, for a full
 * one. The pod opens with seats free and fills as more people sign up.
 *
 * - `waiting` must be in sign-up order. At least `startsAt` of them must be able to sit together.
 * - The group is either everyone of one gender, which makes a single-gender pod, or a balanced
 *   mix, which makes a mixed one. Whichever seats more people is chosen; chance settles a tie.
 * - Nobody is seated with someone they have a block with.
 *
 * Returns the pod to open, or null if nobody can be seated together yet.
 */
export function matchStarter(
  waiting: Candidate[],
  podSize: number,
  startsAt: number,
  random: () => number,
  blocks: Bonds = NO_BONDS,
): PlannedPod | null {
  const byGender: Record<Gender, Candidate[]> = {
    man: waiting.filter((candidate) => candidate.gender === 'man'),
    woman: waiting.filter((candidate) => candidate.gender === 'woman'),
    other: waiting.filter((candidate) => candidate.gender === 'other'),
  };
  const options: { genderRecipe: GenderRecipe; members: Candidate[] }[] = [];

  for (const gender of Object.keys(byGender) as Gender[]) {
    const members: Candidate[] = [];
    takeUnblocked(byGender[gender], podSize, members, blocks);
    options.push({ genderRecipe: SINGLE_RECIPE[gender], members });
  }

  // Every balanced mix the people waiting allow, the largest and most even first.
  const mixes: [number, number, number][] = [];
  for (let men = 0; men <= Math.min(byGender.man.length, podSize); men += 1) {
    for (let women = 0; men + women <= podSize && women <= byGender.woman.length; women += 1) {
      for (let other = 0; men + women + other <= podSize && other <= byGender.other.length; other += 1) {
        if (mixedStartOk(men, women, other)) mixes.push([men, women, other]);
      }
    }
  }
  mixes.sort((a, b) => b[0] + b[1] + b[2] - (a[0] + a[1] + a[2]) || Math.abs(a[0] - a[1]) - Math.abs(b[0] - b[1]));
  for (const [men, women, other] of mixes) {
    const members: Candidate[] = [];
    const seated =
      takeUnblocked(byGender.man, men, members, blocks) === men &&
      takeUnblocked(byGender.woman, women, members, blocks) === women &&
      takeUnblocked(byGender.other, other, members, blocks) === other;
    // A block can leave a mix short. The next one down is tried instead.
    if (!seated) continue;
    options.push({ genderRecipe: 'mixed', members });
    break;
  }

  const possible = options.filter((option) => option.members.length >= Math.max(startsAt, 2));
  const most = Math.max(0, ...possible.map((option) => option.members.length));
  const best = shuffle(
    possible.filter((option) => option.members.length === most),
    random,
  )[0];
  if (!best) return null;
  return { genderRecipe: best.genderRecipe, ageRecipe: random() < 0.5 ? 'narrow' : 'any', members: best.members };
}

/**
 * Whether a mixed pod of these members is balanced, or can still be made so with up to
 * `seats` more people drawn from `pool`.
 */
function mixReachable(members: Candidate[], pool: Candidate[], seats: number): boolean {
  const [men, women, other] = [count(members, 'man'), count(members, 'woman'), count(members, 'other')];
  const [moreMen, moreWomen, moreOther] = [count(pool, 'man'), count(pool, 'woman'), count(pool, 'other')];
  for (let m = 0; m <= Math.min(seats, moreMen); m += 1) {
    for (let w = 0; m + w <= seats && w <= moreWomen; w += 1) {
      for (let o = 0; m + w + o <= seats && o <= moreOther; o += 1) {
        if (mixedCountsOk(men + m, women + w, other + o)) return true;
      }
    }
  }
  return false;
}

/**
 * Choose who takes a freed seat. The newcomer must fit the pod's kind (the same gender for a
 * single-gender pod, a balanced mix for a mixed one), must not be in `excluded`, and is
 * otherwise the best fit by the same score the matcher uses, which favours someone who picked,
 * and was picked by, a member of the pod. `waiting` is in sign-up order, and ties go to the earliest.
 *
 * `freeAfter` is how many seats the pod will still have free. A mixed pod may pass through an
 * unbalanced moment, such as the first of two women joining three men, as long as the people
 * still waiting can balance it in those seats.
 */
export function pickReplacement(
  pod: { genderRecipe: GenderRecipe; ageRecipe: AgeRecipe; members: Candidate[] },
  waiting: Candidate[],
  excluded: ReadonlySet<number>,
  bonds: Bonds = NO_BONDS,
  freeAfter = 0,
): Candidate | null {
  let best: Candidate | null = null;
  let bestScore = -Infinity;
  for (const candidate of waiting) {
    if (excluded.has(candidate.id)) continue;
    const members = [...pod.members, candidate];
    if (pod.genderRecipe === 'mixed') {
      const others = waiting.filter((other) => other.id !== candidate.id && !excluded.has(other.id));
      if (!mixReachable(members, others, freeAfter)) continue;
    } else if (SINGLE_RECIPE[candidate.gender] !== pod.genderRecipe) {
      continue;
    }
    const score = podScore({ ageRecipe: pod.ageRecipe, members }, bonds);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

/**
 * What kind of pod a group would make if it were combined into one: single-gender if
 * everyone shares a gender, mixed if the mix is balanced, and null if it would break the
 * balance rule, in which case the pods must not be combined.
 */
export function combinedRecipe(members: { gender: Gender }[]): GenderRecipe | null {
  const men = members.filter((member) => member.gender === 'man').length;
  const women = members.filter((member) => member.gender === 'woman').length;
  const other = members.length - men - women;
  const first = members[0];
  if (first && members.every((member) => member.gender === first.gender)) return SINGLE_RECIPE[first.gender];
  return mixedCountsOk(men, women, other) ? 'mixed' : null;
}
