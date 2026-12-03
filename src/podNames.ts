export interface PodIdentity {
  podName: string;
  avatarUrl: string;
}

// Stand-ins for the test. In the pilot, members pick their own pod name and avatar at intake.
const TEST_NAMES = [
  'Quiet Maple',
  'Blue Heron',
  'Amber Fox',
  'Silver Pine',
  'Coral Finch',
  'Misty Otter',
  'Golden Wren',
  'Jade River',
] as const;

// Discord's own default avatars: public, so a webhook can use them without us hosting images.
const DEFAULT_AVATAR_COUNT = 6;

export function testIdentities(count: number): PodIdentity[] {
  if (count > TEST_NAMES.length) {
    throw new Error(`The test supports at most ${TEST_NAMES.length} members.`);
  }
  return TEST_NAMES.slice(0, count).map((podName, index) => ({
    podName,
    avatarUrl: `https://cdn.discordapp.com/embed/avatars/${index % DEFAULT_AVATAR_COUNT}.png`,
  }));
}
