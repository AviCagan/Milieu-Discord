import 'dotenv/config';

export interface Config {
  token: string;
  databaseUrl: string;
  /** Path to the database's CA certificate, when the host needs one to verify TLS. */
  databaseCaFile: string | null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const token = env.DISCORD_TOKEN;
  if (!token) {
    throw new Error('DISCORD_TOKEN is not set. Copy .env.example to .env and add the bot token.');
  }
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is not set. Add the Postgres connection string to .env.');
  }
  return { token, databaseUrl, databaseCaFile: env.DATABASE_CA_FILE || null };
}
