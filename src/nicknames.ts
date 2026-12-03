/** The colours a member can pick. They are Discord's own default avatars, so nothing has to be hosted. */
export const AVATARS = ['Blue', 'Grey', 'Green', 'Orange', 'Red', 'Pink'] as const;

export function avatarUrl(index: number): string {
  return `https://cdn.discordapp.com/embed/avatars/${index % AVATARS.length}.png`;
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
