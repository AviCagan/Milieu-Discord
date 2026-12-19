/** The things staff can change from Discord with `/pilot set` and `/pilot interests`. */
export interface Settings {
  /** People per pod. */
  podSize: number;
  /** Sign-ups needed before the first pods open. */
  podsOpenAt: number;
  /**
   * Once the first pods are open, how many people must be waiting to start a new pod. A pod
   * started with fewer than `podSize` fills as more people sign up. Setting it to the pod size
   * means a pod only ever opens full.
   */
  podStartsAt: number;
  /**
   * 1: a free seat in a pod that is already running goes to someone waiting. 0: free seats are
   * left empty, and people waiting only ever start a new pod together.
   */
  refillSeats: number;
  /** Longest voice note the bot passes on, in seconds. */
  noteCapSeconds: number;
  /**
   * How many voice notes one person can send in a row. The next is held back until someone
   * else in the pod has spoken, or `cooldownMinutes` have passed since their last. 0 means no limit.
   */
  notesInARow: number;
  /** How long someone who has reached `notesInARow` waits, in minutes, if nobody else speaks. */
  cooldownMinutes: number;
  /**
   * Someone who has sent more than this many voice notes in their pod is never moved out of it
   * for going quiet: they have shown they take part. 0 means everyone can be moved out.
   */
  keepAfterNotes: number;
  /** Hour of the day, UTC, when every pod gets its next prompt from the daily list. */
  promptHourUtc: number;
  /** Hour of the day, UTC, when the daily digest is posted. */
  digestHourUtc: number;
  /** The interests offered on the sign-up form. */
  interests: string[];
  /** What a person is asked to say in the voice note that completes their sign-up. */
  helloPrompt: string;
  /** An example answer to it, shown with it. */
  helloExample: string;
}

export const DEFAULT_SETTINGS: Settings = {
  podSize: 6,
  podsOpenAt: 30,
  // A new pod opens only once a full pod's worth of people are waiting, and they start together.
  podStartsAt: 6,
  refillSeats: 0,
  noteCapSeconds: 60,
  notesInARow: 2,
  cooldownMinutes: 30,
  keepAfterNotes: 10,
  promptHourUtc: 15,
  digestHourUtc: 14,
  interests: [
    'Music',
    'Film and TV',
    'Books',
    'Gaming',
    'Sports',
    'Fitness',
    'Food and cooking',
    'Travel',
    'Outdoors',
    'Art and making',
    'Tech',
    'Pets',
  ],
  helloPrompt: 'Tell your pod your name, where you are from, and a food you love.',
  helloExample: 'Hi, I’m Margaret, I’m from Melbourne and I love pizza.',
};

export const AGE_BANDS = ['18-24', '25-34', '35-44', '45-54', '55-64', '65+'] as const;

export const GENDERS = ['man', 'woman', 'other'] as const;
export type Gender = (typeof GENDERS)[number];

const LIMITS = {
  podSize: { min: 2, max: 10 },
  podsOpenAt: { min: 2, max: 500 },
  podStartsAt: { min: 2, max: 10 },
  refillSeats: { min: 0, max: 1 },
  noteCapSeconds: { min: 5, max: 1200 },
  notesInARow: { min: 0, max: 20 },
  cooldownMinutes: { min: 1, max: 1440 },
  keepAfterNotes: { min: 0, max: 1000 },
  promptHourUtc: { min: 0, max: 23 },
  digestHourUtc: { min: 0, max: 23 },
} as const;

/** The settings that are a line of text. */
export const TEXT_SETTINGS = ['helloPrompt', 'helloExample'] as const;
export type TextSetting = (typeof TEXT_SETTINGS)[number];
export const MAX_TEXT_SETTING = 300;

export type NumberSetting = keyof typeof LIMITS;
// A Discord select menu holds at most 25 options.
const MAX_INTERESTS = 25;
const MAX_INTEREST_LENGTH = 50;

/** Returns why a value is not allowed, or null if it is fine. */
export function numberSettingProblem(key: NumberSetting, value: number): string | null {
  const { min, max } = LIMITS[key];
  if (!Number.isInteger(value) || value < min || value > max) {
    return `${key} must be a whole number from ${min} to ${max}.`;
  }
  return null;
}

/** Turn "Music, Books , books" into a clean list, or explain what is wrong with it. */
export function parseInterests(text: string): { interests: string[] } | { problem: string } {
  const seen = new Set<string>();
  const interests: string[] = [];
  for (const raw of text.split(',')) {
    const interest = raw.trim().replace(/\s+/g, ' ');
    if (!interest || seen.has(interest.toLowerCase())) continue;
    if (interest.length > MAX_INTEREST_LENGTH) {
      return { problem: `"${interest.slice(0, 20)}…" is longer than ${MAX_INTEREST_LENGTH} characters.` };
    }
    seen.add(interest.toLowerCase());
    interests.push(interest);
  }
  if (interests.length < 2) return { problem: 'Give at least two interests, separated by commas.' };
  if (interests.length > MAX_INTERESTS) return { problem: `Discord allows at most ${MAX_INTERESTS} choices.` };
  return { interests };
}

/** Defaults with the saved changes laid over them. Anything invalid in storage is ignored. */
export function mergeSettings(overrides: unknown): Settings {
  const settings: Settings = { ...DEFAULT_SETTINGS, interests: [...DEFAULT_SETTINGS.interests] };
  if (!overrides || typeof overrides !== 'object') return settings;
  const saved = overrides as Record<string, unknown>;

  for (const key of Object.keys(LIMITS) as NumberSetting[]) {
    const value = saved[key];
    if (typeof value === 'number' && numberSettingProblem(key, value) === null) settings[key] = value;
  }
  for (const key of TEXT_SETTINGS) {
    const value = saved[key];
    if (typeof value === 'string' && value.trim() && value.length <= MAX_TEXT_SETTING) settings[key] = value.trim();
  }
  if (Array.isArray(saved.interests) && saved.interests.every((item) => typeof item === 'string')) {
    const parsed = parseInterests(saved.interests.join(','));
    if ('interests' in parsed) settings.interests = parsed.interests;
  }
  return settings;
}
