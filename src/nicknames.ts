import { fileURLToPath } from 'node:url';
import { shuffle } from './random.js';

/**
 * A member's profile picture is one of these pictures on one of these colours. The images are
 * drawn by `scripts/make-avatars.py`, which lists the same names in the same order, and are
 * kept in `assets/avatars` as, for example, `sun-blue.png`.
 */
export const PICTURES = [
  'Sun', 'Moon', 'Star', 'Heart', 'Cloud', 'Umbrella', 'Snowflake', 'Flower', 'Clover', 'Music',
  'Anchor', 'Bolt', 'Horse', 'Flag', 'Plane', 'Gear', 'Crown', 'Castle', 'Diamond', 'Sparkle',
] as const;
export const COLOURS = ['Blue', 'Grey', 'Green', 'Orange', 'Red', 'Pink'] as const;

/** An emoji for each picture, in the same order, shown on the button that chooses it. */
export const PICTURE_EMOJI = [
  '☀️', '🌙', '⭐', '❤️', '☁️', '☂️', '❄️', '🌸', '☘️', '🎵',
  '⚓', '⚡', '🐴', '🚩', '✈️', '⚙️', '👑', '🏰', '💎', '✨',
] as const;

/** How many different profile pictures there are. A member's is stored as one number below this. */
export const AVATAR_COUNT = PICTURES.length * COLOURS.length;

export const avatarOf = (picture: number, colour: number): number => picture * COLOURS.length + colour;

/** Which picture and which colour an avatar number stands for. */
export function avatarParts(avatar: number): { picture: number; colour: number } {
  const index = ((avatar % AVATAR_COUNT) + AVATAR_COUNT) % AVATAR_COUNT;
  return { picture: Math.floor(index / COLOURS.length), colour: index % COLOURS.length };
}

/** "Sun on Blue", for telling a member what they have picked. */
export function avatarName(avatar: number): string {
  const { picture, colour } = avatarParts(avatar);
  return `${PICTURES[picture]} on ${COLOURS[colour]}`;
}

// Discord fetches a voice note's picture from a public web address, so the images are served
// straight from the public repository. Set AVATAR_BASE_URL to serve them from somewhere else.
const AVATAR_BASE_URL = (
  process.env.AVATAR_BASE_URL || 'https://raw.githubusercontent.com/AviCagan/milieu-discord/main/assets/avatars'
).replace(/\/+$/, '');

export function avatarUrl(avatar: number): string {
  const { picture, colour } = avatarParts(avatar);
  return `${AVATAR_BASE_URL}/${PICTURES[picture]?.toLowerCase()}-${COLOURS[colour]?.toLowerCase()}.png`;
}

/** The image that shows every picture, for the sign-up step where one is chosen. */
export const AVATAR_SHEET = fileURLToPath(new URL('../assets/avatars/sheet.png', import.meta.url));

/** The image that shows one picture in every colour, for the step where the colour is chosen. */
export function avatarStrip(picture: number): string {
  const name = PICTURES[picture] ?? PICTURES[0];
  return fileURLToPath(new URL(`../assets/avatars/strip-${name.toLowerCase()}.png`, import.meta.url));
}

const MIN_LENGTH = 3;
const MAX_LENGTH = 24;
// Discord refuses webhook names that contain the first two words, or that are exactly one of the others.
const DISCORD_REFUSES_ANYWHERE = ['discord', 'clyde'];
const DISCORD_REFUSES_AS_NAME = ['everyone', 'here'];

/**
 * Words that are refused wherever they appear in a nickname, even split across its two words,
 * stretched out ("fuuuck") or written with digits for letters ("sh1t").
 */
const REFUSED_ANYWHERE = [
  'fuck', 'shit', 'bitch', 'cunt', 'twat', 'whore', 'slut', 'pussy', 'dildo', 'wanker', 'penis', 'vagina', 'porn',
  'jizz', 'blowjob', 'handjob', 'cumshot', 'dickhead', 'asshole', 'arsehole', 'bastard', 'bollock', 'sexy', 'milf',
  'hitler', 'kkk', 'faggot', 'retard', 'tranny', 'wetback', 'beaner', 'pervert', 'pedophile', 'paedophile', 'molest',
  'incest', 'suicide', 'terrorist',
].map((word) => new RegExp([...word].map((letter) => `${letter}+`).join('')));
// The n-word needs its doubled letter, or "Niger" and "Nigeria" would be refused with it.
REFUSED_ANYWHERE.push(/n+i+g{2,}(e+r+|a+)/);

/**
 * Words that are refused only as a whole word, because they also sit inside ordinary ones:
 * "ass" in "bass", "cock" in "peacock", "rapist" in "therapist", "nazi" in "Ashkenazi".
 */
const REFUSED_AS_WORD = new Set([
  'ass', 'arse', 'cum', 'cock', 'dick', 'tit', 'tits', 'boob', 'boobs', 'sex', 'anal', 'anus', 'wank', 'horny', 'nude',
  'nudes', 'prick', 'piss', 'hoe', 'thot', 'perv', 'pedo', 'paedo', 'rape', 'rapist', 'nazi', 'nazis', 'nig', 'negro',
  'fag', 'fags', 'homo', 'dyke', 'spic', 'coon', 'chink', 'jap', 'paki', 'kike', 'gook', 'spaz', 'kys',
]);

// Digits that are commonly typed in place of letters.
const LOOKALIKES: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b' };

/** Lower case, without accents, with look-alike digits turned back into letters. */
function fold(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[0134578]/g, (digit) => LOOKALIKES[digit] ?? digit);
}

function isOffensive(nickname: string): boolean {
  const words = fold(nickname)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const squashed = words.join('');
  if (REFUSED_ANYWHERE.some((pattern) => pattern.test(squashed))) return true;
  // A plain "s" plural is checked too, and so is the nickname with its space taken out.
  return [...words, squashed].some((word) => REFUSED_AS_WORD.has(word) || REFUSED_AS_WORD.has(word.replace(/s$/, '')));
}

/** Just the letters of a name, lower case and without accents: "Avi_Cagan15" becomes "avicagan". */
function lettersOf(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}]/gu, '');
}

// A shared run of letters this long or longer counts as "the same name".
const MIN_SHARED = 4;

// A word shared with a Discord name counts from this length, so "Avi" from "Avi Cagan" is caught.
const MIN_SHARED_WORD = 3;

const wordsOf = (text: string): string[] =>
  text
    .split(/[^\p{L}\p{N}]+/u)
    .map(lettersOf)
    .filter((word) => word.length >= MIN_SHARED_WORD);

/** Whether a nickname is, contains, shares a word with, or is a piece of one of the person's own Discord names. */
function givesAwayAccount(nickname: string, ownNames: readonly string[]): boolean {
  const chosen = lettersOf(nickname);
  if (!chosen) return false;
  const chosenWords = wordsOf(nickname);
  return ownNames.some((name) => {
    const own = lettersOf(name);
    if (!own) return false;
    if (own === chosen) return true;
    if (wordsOf(name).some((word) => chosenWords.includes(word))) return true;
    const [shorter, longer] = own.length < chosen.length ? [own, chosen] : [chosen, own];
    return shorter.length >= MIN_SHARED && longer.includes(shorter);
  });
}

/**
 * Tidy a nickname typed on the sign-up form, or explain why it cannot be used. `ownNames` are
 * the person's Discord username and display names: a nickname must not lead back to them.
 */
export function cleanNickname(raw: string, ownNames: readonly string[] = []): { nickname: string } | { problem: string } {
  const nickname = raw.trim().replace(/\s+/g, ' ');
  if (nickname.length < MIN_LENGTH || nickname.length > MAX_LENGTH) {
    return { problem: `A nickname needs ${MIN_LENGTH} to ${MAX_LENGTH} characters.` };
  }
  if (!/^[\p{L}\p{N}' -]+$/u.test(nickname)) {
    return { problem: 'A nickname can use letters, numbers, spaces, hyphens and apostrophes only.' };
  }
  if (nickname.split(' ').length > 2) {
    return { problem: 'A nickname is one or two words.' };
  }
  const lower = nickname.toLowerCase();
  if (DISCORD_REFUSES_ANYWHERE.some((word) => lower.includes(word)) || DISCORD_REFUSES_AS_NAME.includes(lower)) {
    return { problem: 'That nickname contains a word Discord does not allow. Please pick another.' };
  }
  if (isOffensive(nickname)) {
    return { problem: 'That nickname is not allowed here. Please pick another.' };
  }
  if (givesAwayAccount(nickname, ownNames)) {
    return { problem: 'Please pick a nickname that is not your Discord name, so your pod cannot find your profile.' };
  }
  return { nickname };
}

const MIN_NAME_LETTERS = 2;
const MAX_NAME_LENGTH = 20;

/**
 * Tidy the name a person types when they sign up: their first name, or a nickname they go by.
 * It is letters only, in one or two words, and nothing offensive. It may not be the person's
 * Discord username, which is what someone would search for to find their account; a first name
 * that only appears in their display name is fine. Returns the name, or why it cannot be used.
 */
export function cleanName(raw: string, usernames: readonly string[] = []): { nickname: string } | { problem: string } {
  const nickname = raw.trim().replace(/\s+/g, ' ');
  if (!/^[\p{L}' -]+$/u.test(nickname)) {
    return { problem: 'A name can use letters, spaces, hyphens and apostrophes only.' };
  }
  const letters = lettersOf(nickname);
  if (letters.length < MIN_NAME_LETTERS || nickname.length > MAX_NAME_LENGTH) {
    return { problem: `A name needs at least ${MIN_NAME_LETTERS} letters, and no more than ${MAX_NAME_LENGTH} characters.` };
  }
  if (nickname.split(' ').length > 2) {
    return { problem: 'A name is one or two words.' };
  }
  const lower = nickname.toLowerCase();
  if (DISCORD_REFUSES_ANYWHERE.some((word) => lower.includes(word)) || DISCORD_REFUSES_AS_NAME.includes(lower)) {
    return { problem: 'That name contains a word Discord does not allow. Please use another.' };
  }
  if (isOffensive(nickname)) {
    return { problem: 'That name is not allowed here. Please use your first name or a nickname you go by.' };
  }
  if (usernames.some((username) => lettersOf(username) === letters)) {
    return { problem: 'That is your Discord username, which would let your pod find your account. Use your first name or a nickname instead.' };
  }
  return { nickname };
}

// Nicknames are made from one word of each list, such as "Amber Fox". Pod names use places
// ("Warm Lantern"), so a nickname is never mistaken for a pod.
const NICKNAME_FIRST = [
  'Amber', 'Azure', 'Blue', 'Bright', 'Calm', 'Clever', 'Coral', 'Cosy', 'Crimson', 'Dusty',
  'Ember', 'Gentle', 'Golden', 'Hazel', 'Indigo', 'Ivory', 'Jade', 'Jolly', 'Kind', 'Lilac',
  'Lucky', 'Mellow', 'Merry', 'Misty', 'Mossy', 'Olive', 'Opal', 'Peach', 'Pearl', 'Plum',
  'Quiet', 'Rosy', 'Ruby', 'Rusty', 'Sage', 'Sandy', 'Scarlet', 'Silver', 'Snowy', 'Soft',
  'Sunny', 'Teal', 'Velvet', 'Violet', 'Warm', 'Winter', 'Woolly', 'Zesty',
] as const;
const NICKNAME_SECOND = [
  'Badger', 'Beetle', 'Birch', 'Bison', 'Cedar', 'Clover', 'Crane', 'Daisy', 'Deer', 'Dove',
  'Falcon', 'Fawn', 'Fern', 'Finch', 'Fox', 'Gecko', 'Goose', 'Hare', 'Hawk', 'Hedgehog',
  'Heron', 'Ibis', 'Ivy', 'Jay', 'Juniper', 'Koala', 'Lark', 'Lemur', 'Lotus', 'Lynx',
  'Magpie', 'Maple', 'Marten', 'Mole', 'Moth', 'Newt', 'Osprey', 'Otter', 'Owl', 'Panda',
  'Pika', 'Plover', 'Poppy', 'Puffin', 'Quail', 'Rabbit', 'Raven', 'Robin', 'Rowan', 'Seal',
  'Sparrow', 'Squirrel', 'Stoat', 'Swan', 'Tern', 'Thistle', 'Toad', 'Tulip', 'Turtle', 'Vole',
  'Walrus', 'Whale', 'Willow', 'Wolf', 'Wren',
] as const;

/** Every nickname the bot can offer. */
export const ALL_NICKNAMES: readonly string[] = NICKNAME_FIRST.flatMap((first) =>
  NICKNAME_SECOND.map((second) => `${first} ${second}`),
);

/** How many nicknames a person is shown at a time. */
export const OFFER_SIZE = 5;

/**
 * Choose nicknames to offer one person. None is in `unavailable` (taken, or on offer to
 * someone else), whatever its capitals, and none could lead back to `ownNames`, the person's
 * own Discord names. Fewer than asked for come back only if the names have run out.
 */
export function pickOffers(
  unavailable: Iterable<string>,
  ownNames: readonly string[],
  random: () => number,
  count: number = OFFER_SIZE,
): string[] {
  const gone = new Set([...unavailable].map((name) => name.toLowerCase()));
  const free = ALL_NICKNAMES.filter((name) => !gone.has(name.toLowerCase()) && 'nickname' in cleanNickname(name, ownNames));
  return shuffle([...free], random).slice(0, count);
}
