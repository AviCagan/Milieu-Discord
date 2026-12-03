/** The colours a member can pick. They are Discord's own default avatars, so nothing has to be hosted. */
export const AVATARS = ['Blue', 'Grey', 'Green', 'Orange', 'Red', 'Pink'] as const;

export function avatarUrl(index: number): string {
  return `https://cdn.discordapp.com/embed/avatars/${index % AVATARS.length}.png`;
}

const MIN_LENGTH = 3;
const MAX_LENGTH = 24;
// Discord refuses webhook names that contain these words.
const BLOCKED_WORDS = ['discord', 'clyde', 'everyone', 'here'];

/** Tidy a nickname typed on the sign-up form, or explain why it cannot be used. */
export function cleanNickname(raw: string): { nickname: string } | { problem: string } {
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
  if (BLOCKED_WORDS.some((word) => lower.includes(word))) {
    return { problem: 'That nickname contains a word Discord does not allow. Please pick another.' };
  }
  return { nickname };
}
