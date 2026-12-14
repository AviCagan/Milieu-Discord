import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { recapState, wantRecap } from './db/store.js';
import { tellAtDesk } from './notify.js';

/**
 * Transcripts and recaps. When staff run a transcriber, it writes out what is said in each
 * voice note and, from those, a short recap of what each pod has been talking about. Someone
 * who joins a pod is shown its recap at their front desk, so they know what they are walking
 * into before they listen. The transcriber is a separate program that talks to the bot through
 * the API in `api.ts`; with no token set for it, none of this happens.
 */

let on = Boolean(process.env.TRANSCRIPT_API_TOKEN);

/** Whether voice notes are being transcribed. */
export const transcriptsOn = (): boolean => on;

/** Turn transcribing on or off, for the bot at start-up and for tests. */
export function setTranscripts(enabled: boolean): void {
  on = enabled;
}

/** Said in the sign-up message and on the pod card while transcribing is on, so nobody is transcribed unawares. */
export const TRANSCRIPT_NOTICE =
  'Voice notes are transcribed automatically on the organisers’ own computer and kept, so that someone who joins a pod later can read a short recap of what it has been talking about. ' +
  'The recaps are written by an AI, Anthropic’s Claude.';

/** A recap is written afresh once this many more notes have been transcribed, so one is usually ready. */
export const RECAP_EVERY = 10;
// A newcomer is shown the recap on hand unless more than this many notes have come in since it was written.
const STALE_AFTER = 3;

/** A recap as a newcomer reads it. */
export const recapMessage = (recap: string) =>
  `**What your pod has been talking about.** ${recap}\nThis is a summary of the pod’s voice notes. The notes themselves are in your pod room.`;

/**
 * Show someone who has just joined a pod what it has been talking about. If the recap on hand
 * is up to date they are shown it now; if not, a new one is asked for and they are shown it
 * when it arrives, usually a minute or two later. A pod with nothing transcribed has no recap.
 */
export async function offerRecap(
  guild: Guild,
  db: Db,
  podId: number,
  newcomer: { memberId: number; deskChannelId: string | null },
  now: Date,
): Promise<'shown' | 'asked' | 'none'> {
  if (!on) return 'none';
  const { recap, newer, transcribed } = await recapState(db, podId);
  if (transcribed === 0) return 'none';
  if (recap !== null && newer <= STALE_AFTER) {
    await tellAtDesk(guild, db, newcomer.deskChannelId, recapMessage(recap));
    return 'shown';
  }
  await wantRecap(db, podId, newcomer.memberId, now);
  return 'asked';
}

/** A note in this pod has been transcribed: once enough have piled up since the last recap, a new one is asked for. */
export async function transcriptSaved(db: Db, podId: number, now: Date): Promise<void> {
  const { newer } = await recapState(db, podId);
  if (newer >= RECAP_EVERY) await wantRecap(db, podId, null, now);
}

/** A recap has arrived: show it to the newcomers who were waiting for it. */
export async function deliverRecap(guild: Guild, db: Db, desks: string[], recap: string): Promise<void> {
  for (const deskId of desks) await tellAtDesk(guild, db, deskId, recapMessage(recap));
}
