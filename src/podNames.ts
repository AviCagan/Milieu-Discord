import { shuffle } from './random.js';

/** Pods are told apart by a number from this range, such as "Pod 547". */
export const FIRST_POD_NUMBER = 520;
export const LAST_POD_NUMBER = 599;

/**
 * Pick `count` pod numbers at random that no open pod is using. A number comes back into use
 * once its pod has closed. If the whole range is in use, the numbers carry on above it.
 */
export function podNumbers(count: number, taken: Iterable<string>, random: () => number): string[] {
  const used = new Set(taken);
  const range = Array.from({ length: LAST_POD_NUMBER - FIRST_POD_NUMBER + 1 }, (_, index) => String(FIRST_POD_NUMBER + index));
  const numbers = shuffle(range, random).filter((number) => !used.has(number)).slice(0, count);
  for (let next = LAST_POD_NUMBER + 1; numbers.length < count; next += 1) {
    if (!used.has(String(next))) numbers.push(String(next));
  }
  return numbers;
}

/** How a pod is named to its members and to staff: "Pod 547". */
export function podTitle(name: string): string {
  return `Pod ${name}`;
}

/** The pod's name as a Discord channel name: "pod-547". */
export function podChannelName(name: string): string {
  return `pod-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
}
