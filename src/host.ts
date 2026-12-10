import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import {
  addHostSeat,
  endHostSeats,
  ensureMember,
  getGuildSettings,
  hostSeats,
  makeHost,
  memberByUser,
  podName,
  podRoster,
  podsWithoutHost,
  retireHostRooms,
  setHostRoom,
  setHostUser,
  unavailableNicknames,
  type Member,
} from './db/store.js';
import { replayEarlierNotes } from './history.js';
import { AVATAR_COUNT, cleanName, pickOffers } from './nicknames.js';
import { pinging } from './notify.js';
import { refreshPodCards } from './podCard.js';
import { podTitle } from './podNames.js';
import { createHostRoom, deleteRoom, fetchRoom } from './rooms.js';
import { forgetWebhook } from './webhooks.js';

/**
 * The host: one member of staff who sits in every pod to get people talking. To the pod they
 * are an ordinary pod-mate, with a nickname and a picture and no sign that they are staff.
 * Their seat is an extra one, so a pod has its full number of members besides them. They have
 * a room of their own for each pod, where they hear that pod and record voice notes for it.
 *
 * Seats change one at a time in each server (see `placement.ts`), so everything here that
 * seats or unseats the host is called from inside that queue.
 */

/** The host's record, named, pictured and still in the server. Undefined when there is no host to seat. */
async function readyHost(guild: Guild, db: Db): Promise<Member | undefined> {
  const { hostUserId } = await getGuildSettings(db, guild.id);
  if (!hostUserId) return undefined;
  const account = await guild.members.fetch(hostUserId).catch(() => null);
  if (!account) return undefined;
  const member = await ensureMember(db, guild.id, hostUserId);
  if (member.host && member.nickname !== null && member.avatar !== null) return member;

  // A new record, the first time or after a reset: a nickname nobody has, which is not their own name, and a picture.
  const ownNames = [account.user?.username, account.user?.globalName, account.nickname, account.displayName].filter(
    (own): own is string => typeof own === 'string' && own.length > 0,
  );
  for (const nickname of pickOffers(await unavailableNicknames(db, guild.id), ownNames, Math.random)) {
    if (await makeHost(db, member, nickname, Math.floor(Math.random() * AVATAR_COUNT))) {
      return memberByUser(db, guild.id, hostUserId);
    }
  }
  console.error('No nickname is free for the host, so they were not seated.');
  return undefined;
}

const welcome = (pod: string, nickname: string | null) =>
  `**You are in ${pod} as ${nickname}.** Record your voice notes for this pod here, and the pod hears them under that name. ` +
  'What its members say arrives here. They see you as one more pod-mate.';

/**
 * Seat the host in each of these pods they are not in yet, with a new room for each. Nothing
 * is said to the pod: use this for a pod that is just opening, before its cards are posted.
 * Returns the pods they joined.
 */
export async function seatHost(guild: Guild, db: Db, podIds: number[]): Promise<number[]> {
  if (podIds.length === 0) return [];
  const host = await readyHost(guild, db);
  if (!host) return [];
  const seated = new Set((await hostSeats(db, guild.id)).map((seat) => seat.podId));
  const joined: number[] = [];
  for (const podId of podIds) {
    if (seated.has(podId)) continue;
    try {
      const name = await podName(db, podId);
      const room = await createHostRoom(guild, host.userId, name, podTitle(name));
      await addHostSeat(db, podId, host.id, room.id);
      // The mention tells the host there is a new pod to say hello to.
      await room.send(pinging(host.userId, welcome(podTitle(name), host.nickname))).catch(() => undefined);
      joined.push(podId);
    } catch (error) {
      // A pod must open whether or not the host could be seated in it. The next start tries again.
      console.error(`Could not seat the host in pod ${podId}:`, error);
    }
  }
  return joined;
}

/** Seat the host in pods that are already talking, and tell each pod someone has joined, as for any newcomer. */
async function joinOpenPods(guild: Guild, db: Db, podIds: number[]): Promise<number[]> {
  const joined = await seatHost(guild, db, podIds);
  const { settings } = await getGuildSettings(db, guild.id);
  for (const podId of joined) {
    await refreshPodCards(guild, db, podId, settings.noteCapSeconds);
    const roster = await podRoster(db, podId);
    const host = roster.find((mate) => mate.host);
    for (const mate of roster) {
      if (mate.host) continue;
      const room = await fetchRoom(guild, mate.roomChannelId);
      await room?.send({ content: `**${host?.nickname}** has joined your pod.`, allowedMentions: { parse: [] } }).catch(() => undefined);
    }
  }
  return joined;
}

/**
 * Play the host what each of these pods said lately, in their room for it. For pods that were
 * already talking when the host joined them. It can take a while, so it is done outside the
 * queue that seats people.
 */
export async function catchHostUp(guild: Guild, db: Db, podIds: number[]): Promise<void> {
  for (const podId of podIds) {
    const host = (await podRoster(db, podId)).find((mate) => mate.host);
    if (!host) continue;
    await replayEarlierNotes(guild, db, podId, host).catch((error) => console.error(`Pod ${podId}: could not catch the host up:`, error));
  }
}

/** Delete the host's rooms for pods that have closed, or that they are no longer in. */
export async function clearHostRooms(guild: Guild, db: Db): Promise<void> {
  for (const roomId of await retireHostRooms(db, guild.id)) {
    forgetWebhook(roomId);
    await deleteRoom(guild, roomId);
  }
}

/**
 * Give the person who hosts, or is about to, the name pods know them by. Members go by first
 * names, so a host who is to pass as one of them needs one too. Returns why the name cannot be
 * used, or null once it is theirs.
 */
export async function nameHost(guild: Guild, db: Db, userId: string, raw: string): Promise<string | null> {
  const account = await guild.members.fetch(userId).catch(() => null);
  const name = cleanName(raw, account?.user?.username ? [account.user.username] : []);
  if ('problem' in name) return name.problem;
  const member = await ensureMember(db, guild.id, userId);
  if (!(await makeHost(db, member, name.nickname, member.avatar ?? Math.floor(Math.random() * AVATAR_COUNT)))) {
    return `Someone here already goes by **${name.nickname}**.`;
  }
  // A host who is already in pods is renamed on each pod's card.
  const { settings } = await getGuildSettings(db, guild.id);
  for (const seat of await hostSeats(db, guild.id)) await refreshPodCards(guild, db, seat.podId, settings.noteCapSeconds);
  return null;
}

/**
 * Make this person the host and seat them in every open pod. Returns the nickname pods see,
 * how many pods they are now in and which they have just joined, or nothing if they could not
 * be made the host.
 */
export async function startHosting(
  guild: Guild,
  db: Db,
  userId: string,
): Promise<{ nickname: string; pods: number; joined: number[] } | undefined> {
  await setHostUser(db, guild.id, userId);
  const host = await readyHost(guild, db);
  if (!host?.nickname) {
    await setHostUser(db, guild.id, null);
    return undefined;
  }
  const joined = await joinOpenPods(guild, db, await podsWithoutHost(db, guild.id));
  return { nickname: host.nickname, pods: (await hostSeats(db, guild.id)).length, joined };
}

/**
 * Take the host out of every pod and delete their rooms. Each pod sees that the nickname is no
 * longer in it, as when any member goes. Returns the nickname and how many pods they left, or
 * nothing if there was no host.
 */
export async function stopHosting(guild: Guild, db: Db): Promise<{ nickname: string | null; pods: number } | undefined> {
  const { hostUserId, settings } = await getGuildSettings(db, guild.id);
  if (!hostUserId) return undefined;
  const host = await memberByUser(db, guild.id, hostUserId);
  const pods = await endHostSeats(db, guild.id, 'host stopped');
  await setHostUser(db, guild.id, null);
  await clearHostRooms(guild, db);
  for (const podId of pods) {
    await refreshPodCards(guild, db, podId, settings.noteCapSeconds);
    for (const mate of await podRoster(db, podId)) {
      const room = await fetchRoom(guild, mate.roomChannelId);
      await room
        ?.send({ content: `**${host?.nickname}** is no longer in your pod.`, allowedMentions: { parse: [] } })
        .catch(() => undefined);
    }
  }
  return { nickname: host?.nickname ?? null, pods: pods.length };
}

/**
 * Put the host's seats and rooms right, at start-up or after pods have changed: no room left
 * over from a closed pod, a room for every seat, and a seat in every open pod.
 */
export async function syncHost(guild: Guild, db: Db): Promise<void> {
  await clearHostRooms(guild, db);
  const host = await readyHost(guild, db);
  if (!host) return;
  const { settings } = await getGuildSettings(db, guild.id);
  for (const seat of await hostSeats(db, guild.id)) {
    if (await fetchRoom(guild, seat.roomChannelId)) continue;
    // The room went missing, so it is made again and the pod card posted in it.
    const room = await createHostRoom(guild, host.userId, seat.podName, podTitle(seat.podName));
    await setHostRoom(db, seat.seatId, room.id);
    await refreshPodCards(guild, db, seat.podId, settings.noteCapSeconds);
  }
  await joinOpenPods(guild, db, await podsWithoutHost(db, guild.id));
}
