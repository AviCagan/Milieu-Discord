import 'dotenv/config';

export const RELAY_MODES = ['webhook-voice', 'bot-voice', 'forward', 'webhook-file'] as const;
export type RelayMode = (typeof RELAY_MODES)[number];

export function isRelayMode(value: string): value is RelayMode {
  return (RELAY_MODES as readonly string[]).includes(value);
}

export interface Config {
  token: string;
  noteCapSeconds: number;
  defaultMode: RelayMode;
  dataDir: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const token = env.DISCORD_TOKEN;
  if (!token) {
    throw new Error('DISCORD_TOKEN is not set. Copy .env.example to .env and add the bot token.');
  }

  const noteCapSeconds = Number(env.NOTE_CAP_SECONDS ?? 600);
  if (!Number.isFinite(noteCapSeconds) || noteCapSeconds <= 0) {
    throw new Error('NOTE_CAP_SECONDS must be a positive number of seconds.');
  }

  const defaultMode = env.RELAY_MODE ?? 'webhook-voice';
  if (!isRelayMode(defaultMode)) {
    throw new Error(`RELAY_MODE must be one of: ${RELAY_MODES.join(', ')}.`);
  }

  return { token, noteCapSeconds, defaultMode, dataDir: env.DATA_DIR ?? './data' };
}
