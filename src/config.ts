import 'dotenv/config';

export interface Config {
  token: string;
  databaseUrl: string;
  /** Path to the database's CA certificate, when the host needs one to verify TLS. */
  databaseCaFile: string | null;
  /** The secret the transcriber sends with each request. Without one, voice notes are not transcribed. */
  transcriptApiToken: string | null;
  /** The port the transcriber's API listens on. Hosts such as Railway say which to use. */
  port: number;
  /** Something set wrongly that the bot can run without. Staff are told, and the bot carries on. */
  warning: string | null;
}

/** A token shorter than this is too easy to guess to be let near members' voice notes. */
export const MIN_TOKEN_LENGTH = 32;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const token = env.DISCORD_TOKEN;
  if (!token) {
    throw new Error('DISCORD_TOKEN is not set. Copy .env.example to .env and add the bot token.');
  }
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is not set. Add the Postgres connection string to .env.');
  }
  // A token that is too short is not used. The bot is not stopped over it: pods matter more than transcripts.
  const given = env.TRANSCRIPT_API_TOKEN?.trim() || null;
  const tooShort = given !== null && given.length < MIN_TOKEN_LENGTH;
  return {
    token,
    databaseUrl,
    databaseCaFile: env.DATABASE_CA_FILE || null,
    transcriptApiToken: tooShort ? null : given,
    port: Number(env.PORT) || 8080,
    warning: tooShort
      ? `TRANSCRIPT_API_TOKEN is set but is shorter than ${MIN_TOKEN_LENGTH} characters, so voice notes are not being transcribed. Set a long random value.`
      : null,
  };
}
