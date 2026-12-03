/** The colours a member can pick. They are Discord's own default avatars, so nothing has to be hosted. */
export const AVATARS = ['Blue', 'Grey', 'Green', 'Orange', 'Red', 'Pink'] as const;

export function avatarUrl(index: number): string {
  return `https://cdn.discordapp.com/embed/avatars/${index % AVATARS.length}.png`;
}

const MIN_LENGTH = 3;
const MAX_LENGTH = 24;
// Discord refuses webhook names that contain these words.
const BLOCKED_WORDS = ['discord', 'clyde', 'everyone', 'here'];

/** Tidy a pod name typed on the sign-up form, or explain why it cannot be used. */
export function cleanPodName(raw: string): { podName: string } | { problem: string } {
  const podName = raw.trim().replace(/\s+/g, ' ');
  if (podName.length < MIN_LENGTH || podName.length > MAX_LENGTH) {
    return { problem: `A pod name needs ${MIN_LENGTH} to ${MAX_LENGTH} characters.` };
  }
  if (!/^[\p{L}\p{N}' -]+$/u.test(podName)) {
    return { problem: 'A pod name can use letters, numbers, spaces, hyphens and apostrophes only.' };
  }
  if (podName.split(' ').length > 2) {
    return { problem: 'A pod name is one or two words.' };
  }
  const lower = podName.toLowerCase();
  if (BLOCKED_WORDS.some((word) => lower.includes(word))) {
    return { problem: 'That pod name contains a word Discord does not allow. Please pick another.' };
  }
  return { podName };
}
