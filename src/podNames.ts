import { shuffle } from './random.js';

// Two short lists of warm, homely words. Every pairing reads as a place you would want to sit.
const FIRST = [
  'Amber', 'Calm', 'Cedar', 'Cosy', 'Dusky', 'Gentle', 'Golden', 'Hazel',
  'Honey', 'Maple', 'Mellow', 'Misty', 'Mossy', 'Quiet', 'Rosy', 'Snug',
  'Soft', 'Starlit', 'Sunny', 'Toasty', 'Velvet', 'Warm', 'Willow', 'Woolly',
] as const;
const SECOND = [
  'Attic', 'Blanket', 'Burrow', 'Cabin', 'Campfire', 'Cottage', 'Den', 'Fireside',
  'Garden', 'Greenhouse', 'Hammock', 'Harbour', 'Hearth', 'Kettle', 'Lantern', 'Lighthouse',
  'Loft', 'Meadow', 'Nook', 'Orchard', 'Porch', 'Teapot', 'Treehouse', 'Window Seat',
] as const;

/**
 * Pick `count` pod names that are not in use, such as "Warm Lantern". If every pairing
 * has been used, a number is added so a name is still never repeated.
 */
export function comfyNames(count: number, taken: Iterable<string>, random: () => number): string[] {
  const used = new Set([...taken].map((name) => name.toLowerCase()));
  const all = FIRST.flatMap((first) => SECOND.map((second) => `${first} ${second}`));
  const names: string[] = [];
  for (let round = 1; names.length < count; round += 1) {
    for (const base of shuffle(all, random)) {
      const name = round === 1 ? base : `${base} ${round}`;
      if (names.length < count && !used.has(name.toLowerCase())) {
        names.push(name);
        used.add(name.toLowerCase());
      }
    }
  }
  return names;
}

/** How a pod is named to its members: "Pod: Warm Lantern". */
export function podTitle(name: string): string {
  return `Pod: ${name}`;
}

/** The pod's name as a Discord channel name: "pod-warm-lantern". */
export function podChannelName(name: string): string {
  return `pod-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
}
