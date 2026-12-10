import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/client.js';
import {
  closePod,
  counts,
  hostSeats,
  memberByUser,
  openSeat,
  podActivity,
  podName,
  podRoster,
  podsWithSpace,
  saveSettings,
} from '../src/db/store.js';
import { startHosting } from '../src/host.js';
import { handleLeave, resetPodRoom } from '../src/members.js';
import { settlePods } from '../src/placement.js';
import { addToPromptList } from '../src/promptList.js';
import { nextPromptTime, sendDailyPrompts } from '../src/prompts.js';
import { DEFAULT_SETTINGS } from '../src/settings.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { allPosts, lastPost, podCard, podRoomOf, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * Pods that open with seats free, in pods of three with a launch number of five. Once the
 * first pods are open, two people waiting are enough to start a pod. It opens straight away
 * and fills as more people sign up, so pods keep opening and nobody waits for a full pod's
 * worth of people.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;

const WOMEN: Record<string, string> = {
  a: 'Amber Fox',
  b: 'Blue Heron',
  c: 'Coral Finch',
  d: 'Dusty Owl',
  e: 'Ember Wolf',
  f: 'Fern Otter',
  g: 'Gold Wren',
  h: 'Hazel Moth',
  i: 'Ivory Lark',
  j: 'Jade Swift',
  k: 'Kelp Otter',
  n: 'Nettle Hare',
  o: 'Olive Crane',
  p: 'Pearl Stoat',
  q: 'Quartz Dove',
  r: 'Rowan Seal',
};
const MEN: Record<string, string> = { m1: 'Marsh Tern', m2: 'Moss Badger' };

const idOf = async (userId: string) => (await memberByUser(db, server.id, userId))?.id ?? 0;
const podOf = async (userId: string) => (await openSeat(db, await idOf(userId)))?.podId;
const join = (userId: string) =>
  signUp(stage, userId, MEN[userId] ? { nickname: MEN[userId], gender: 'man' } : { nickname: WOMEN[userId] ?? userId, gender: 'woman' });
/** The members of a pod, without the host. */
const membersOf = async (podId: number) => (await podRoster(db, podId)).filter((mate) => !mate.host).map((mate) => mate.nickname).sort();
const spaces = async () => (await podsWithSpace(db, server.id)).map((pod) => ({ pod: pod.podId, free: pod.free, filling: pod.filling }));

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 5, notesInARow: 0 });
  for (const userId of [...Object.keys(WOMEN), ...Object.keys(MEN)]) server.join(userId);
  server.join('nuri', { admin: true });
});
after(() => db.close());

test('at launch, the people left over after the full pods start a pod of their own, with a seat free', async () => {
  for (const userId of ['a', 'b', 'c', 'd']) await join(userId);
  assert.deepEqual(await counts(db, server.id), { signedUp: 4, waiting: 4, seated: 0, pods: 0 }, 'nothing opens before the launch number');

  await join('e');
  assert.deepEqual(await counts(db, server.id), { signedUp: 5, waiting: 0, seated: 5, pods: 2 });
  const pods = [...new Set(await Promise.all(['a', 'b', 'c', 'd', 'e'].map(podOf)))] as number[];
  const sizes = await Promise.all(pods.map(async (podId) => (await membersOf(podId)).length));
  assert.deepEqual([...sizes].sort(), [2, 3], 'one full pod, and one with the two people left over');

  const starter = pods[sizes.indexOf(2)] as number;
  const full = pods[sizes.indexOf(3)] as number;
  assert.deepEqual(await spaces(), [{ pod: starter, free: 1, filling: true }]);
  assert.match(allPosts(stage.staff), /\*\*The first pods are open\.\*\* 5 people placed, 0 still waiting\./);
  assert.match(allPosts(stage.staff), new RegExp(`Pod ${await podName(db, full)}: female, (narrow|any) age, 3 members`));
  assert.match(allPosts(stage.staff), new RegExp(`Pod ${await podName(db, starter)}: female, (narrow|any) age, 2 of 3 members, still filling`));

  for (const mate of await podRoster(db, starter)) {
    const room = server.room(mate.roomChannelId);
    assert.equal(room.name, 'your-pod');
    assert.ok(podCard(room)?.pinned);
    assert.match(lastPost(room), /\*\*Your pod is open\.\*\* .* Your pod is still filling, so more people will join as they sign up\./);
  }
  const [first] = await podRoster(db, full);
  assert.doesNotMatch(allPosts(server.room(first?.roomChannelId)), /still filling/);

  const digest = (await podActivity(db, server.id, new Date())).map((pod) => [pod.podId, pod.seated, pod.size, pod.filling]);
  assert.deepEqual(digest.sort(), [[full, 3, 3, false], [starter, 2, 3, true]].sort());
});

test('the next person to sign up takes the free seat, and the pod is then full', async () => {
  const [open] = await spaces();
  assert.ok(open);
  await join('f');
  assert.equal(await podOf('f'), open.pod);
  assert.match(lastPost(await podRoomOf(stage, 'f')), /\*\*Welcome to your pod\.\*\* You are joining a pod that is already talking/);
  assert.doesNotMatch(allPosts(await podRoomOf(stage, 'f')), /Earlier in your pod/, 'nothing has been said yet, so there is nothing to play');
  const mate = (await podRoster(db, open.pod)).find((seated) => seated.nickname !== 'Fern Otter');
  assert.equal(lastPost(server.room(mate?.roomChannelId)), '**Fern Otter** has joined your pod.');
  assert.deepEqual(await spaces(), []);
  assert.ok((await podActivity(db, server.id, new Date())).every((pod) => !pod.filling), 'a pod that has filled is no longer filling');
  assert.deepEqual(await counts(db, server.id), { signedUp: 6, waiting: 0, seated: 6, pods: 2 });
});

test('one person waits, and a second starts a pod with them: with the host, and a prompt when the next ones go out', async () => {
  await addToPromptList(db, server.id, ['What made you smile today?'], null, 'admin', new Date());
  await startHosting(guild, db, 'nuri');
  const host = (await memberByUser(db, server.id, 'nuri'))?.nickname ?? '';

  await join('g');
  assert.equal(await podOf('g'), undefined);
  assert.equal((await podRoomOf(stage, 'g')).name, 'waiting-room');
  assert.deepEqual(await counts(db, server.id), { signedUp: 7, waiting: 1, seated: 6, pods: 2 });

  await join('h');
  const pod = (await podOf('g')) ?? 0;
  assert.equal(await podOf('h'), pod);
  assert.deepEqual(await membersOf(pod), ['Gold Wren', 'Hazel Moth']);
  assert.deepEqual(await spaces(), [{ pod, free: 1, filling: true }]);
  assert.match(lastPost(stage.staff), new RegExp(`Opened from the waiting room:\\nPod ${await podName(db, pod)}: female, (narrow|any) age, 2 of 3 members, still filling`));

  const room = await podRoomOf(stage, 'g');
  assert.match(
    lastPost(room),
    /^<@g> \*\*Your pod is open\.\*\* Say hello with a voice note: .* A new prompt arrives here every day\. Your pod is still filling/,
  );
  await sendDailyPrompts(guild, db, nextPromptTime(new Date(), DEFAULT_SETTINGS.promptHourUtc));
  assert.equal(lastPost(room), '<@g> **Today’s prompt:** What made you smile today?');
  assert.match(podCard(room)?.content ?? '', new RegExp(`\\*\\*${host}\\*\\*`), 'the host is in a pod that is still filling too');
  assert.equal((await hostSeats(db, server.id)).length, 3);
});

test('a man and a woman are not started as a pair: each waits for someone they can start a pod with', async () => {
  await join('i');
  assert.equal(await podOf('i'), await podOf('g'), 'the third woman fills the pod');
  assert.deepEqual(await spaces(), []);

  await join('m1');
  await join('j');
  assert.deepEqual([await podOf('m1'), await podOf('j')], [undefined, undefined]);
  assert.deepEqual(await counts(db, server.id), { signedUp: 11, waiting: 2, seated: 9, pods: 3 });

  await join('m2');
  const men = (await podOf('m1')) ?? 0;
  assert.equal(await podOf('m2'), men);
  assert.equal(await podOf('j'), undefined, 'the woman is not put in the men’s pod as the only woman');
  assert.match(lastPost(stage.staff), new RegExp(`Pod ${await podName(db, men)}: male, (narrow|any) age, 2 of 3 members, still filling`));

  await join('k');
  const women = (await podOf('j')) ?? 0;
  assert.equal(await podOf('k'), women);
  assert.notEqual(women, men);
  assert.deepEqual((await spaces()).map((pod) => pod.filling), [true, true]);
  assert.deepEqual(await counts(db, server.id), { signedUp: 13, waiting: 0, seated: 13, pods: 5 });
});

test('a pod that is still filling is left alone when pods are combined, and pods that have shrunk still combine', async () => {
  const first = (await podOf('a')) ?? (await podOf('b')) ?? 0;
  const firstMembers = await membersOf(first);
  const filling = (await podOf('j')) ?? 0;
  // The first full pod falls to one member. With the filling pod of two it would make a pod of three.
  const leavers = Object.entries(WOMEN).filter(([, nickname]) => firstMembers.includes(nickname)).map(([userId]) => userId);
  await handleLeave(guild, leavers[0] as string, db);
  await handleLeave(guild, leavers[1] as string, db);
  const stayed = leavers[2] as string;
  assert.equal(await podOf(stayed), first);
  assert.equal(await podOf('j'), filling, 'the filling pod is not combined away');
  assert.deepEqual(await membersOf(filling), ['Jade Swift', 'Kelp Otter']);

  // A second pod that was full falls to two. Two pods that have shrunk do combine.
  const second = (await podOf('g')) ?? 0;
  await handleLeave(guild, 'i', db);
  const combined = (await podOf(stayed)) ?? 0;
  assert.ok(combined !== first && combined !== second);
  assert.equal(await podOf('g'), combined);
  assert.equal((await membersOf(combined)).length, 3);
  assert.equal(await podOf('j'), filling);
});

test('with the starting number set to the pod size, a pod only opens when a full pod is waiting', async () => {
  await saveSettings(db, server.id, { podStartsAt: 3 });
  await join('n');
  assert.equal(await podOf('n'), await podOf('j'), 'a free seat is still taken straight away');
  await join('o');
  await join('p');
  assert.deepEqual([await podOf('o'), await podOf('p')], [undefined, undefined], 'two people waiting do not start a pod now');
  await join('q');
  const pod = (await podOf('o')) ?? 0;
  assert.deepEqual(await membersOf(pod), ['Olive Crane', 'Pearl Stoat', 'Quartz Dove']);
  assert.ok(!(await podActivity(db, server.id, new Date())).find((activity) => activity.podId === pod)?.filling);
  await saveSettings(db, server.id, { podStartsAt: 2 });
});

test('the members of a pod staff closed do not start a pod together: they wait for someone from outside it', async () => {
  const pod = (await podOf('o')) ?? 0;
  const members = (await closePod(db, server.id, pod)) ?? [];
  for (const member of members) await resetPodRoom(guild, db, member.id, 'Your pod has been closed.');
  await settlePods(guild, db, 5);
  assert.deepEqual([await podOf('o'), await podOf('p'), await podOf('q')], [undefined, undefined, undefined]);

  await join('r');
  const fresh = (await podOf('r')) ?? 0;
  assert.ok(fresh > 0, 'the newcomer and people from the closed pod make a new one');
  const together = await membersOf(fresh);
  assert.ok(together.includes('Rowan Seal') && together.length === 3);
  const waiting = (await Promise.all(['o', 'p', 'q'].map(podOf))).filter((seat) => seat === undefined).length;
  assert.equal(waiting, 1, 'one of the three keeps waiting, so the same three are not simply put back together');
});
