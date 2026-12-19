import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { getGuildSettings } from './db/store.js';
import { combineShortPods, describeOpened, fillOpenSeats, openPods, shareHellos, welcomeNewcomers } from './pods.js';
import { serialQueue } from './queue.js';
import { notifyStaff } from './staff.js';
import { refreshWaitingRooms } from './waiting.js';

// Seats are handed out one change at a time in each server, so two sign-ups that arrive
// together cannot both be given the same free seat.
export const oneAtATime = serialQueue();

/**
 * Put everyone where they belong after anything changes who is seated or waiting.
 * In order: a free seat goes to someone in the waiting room, if staff have that turned on; the first pods open once the
 * launch number of people are waiting, and after that people waiting start new pods; pods
 * that have shrunk and add up to exactly one full pod are combined; and every waiting room
 * is brought up to date. Anyone who joined a pod that was already open is then welcomed.
 */
export async function settlePods(guild: Guild, db: Db, seed: number = Date.now()): Promise<void> {
  const { opened, newcomers } = await oneAtATime(guild.id, async () => {
    const { settings } = await getGuildSettings(db, guild.id);
    // Unless staff have turned it on, nobody is put into a pod that is already running: people
    // waiting start a new pod together, so nobody arrives alone in a conversation already going.
    const seated = settings.refillSeats ? await fillOpenSeats(guild, db, settings) : [];
    const { opened, waiting, first } = await openPods(guild, db, settings, seed);
    if (opened.length > 0) {
      const heading = first
        ? `**The first pods are open.** ${opened.reduce((sum, pod) => sum + pod.memberIds.length, 0)} people placed, ${waiting} still waiting.`
        : 'Opened from the waiting room:';
      await notifyStaff(guild, db, `${heading}\n${describeOpened(opened)}`);
    }
    await combineShortPods(guild, db, settings, seed);
    await refreshWaitingRooms(guild, db);
    return { opened, newcomers: seated };
  });
  // Playing hellos to a new pod, and a newcomer what their pod said before, can take a while,
  // so both wait until the seats are settled and the next change can go ahead.
  await shareHellos(guild, db, opened);
  await welcomeNewcomers(guild, db, newcomers);
}
