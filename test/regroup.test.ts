import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/client.js';
import { counts, memberByUser, openSeat, podName, podRoster, saveSettings } from '../src/db/store.js';
import { handleLeave } from '../src/members.js';
import { settlePods } from '../src/placement.js';
import { addToPromptList } from '../src/promptList.js';
import { REGROUPED, describeRegroup, planRegroup, regroupPods } from '../src/regroup.js';
import { handleRoomMessage } from '../src/relay.js';
import { DEFAULT_SETTINGS } from '../src/settings.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { allPosts, deskOf, heard, lastPost, podRoomOf, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * Regrouping, in pods of three. One pod is going well and is kept as it is. Every other pod is
 * closed and its members wait. Nobody is put into a pod that is already running: people waiting
 * start a new pod together once there are enough of them, and it starts at prompt 1.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
let kept: number;
let closing: number;
// Who is in which pod is chosen at random, so the story goes by who ended up where.
let keptMembers: string[];

const NAMES: Record<string, string> = { a: 'Amber', b: 'Blue', c: 'Coral', d: 'Dusty', e: 'Ember', f: 'Fern', g: 'Gold', h: 'Hazel' };
const idOf = async (userId: string) => (await memberByUser(db, server.id, userId))?.id ?? 0;
const podOf = async (userId: string) => (await openSeat(db, await idOf(userId)))?.podId;
const join = (userId: string) => signUp(stage, userId, { nickname: NAMES[userId] ?? userId, gender: 'woman' });

before(async () => {
  db = await testDb();
  // As the pilot now runs: a new pod only once a full pod's worth are waiting, and free seats left empty.
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 6, podStartsAt: 3, refillSeats: 0, notesInARow: 0 });
  for (const userId of Object.keys(NAMES)) server.join(userId);
  for (const userId of ['a', 'b', 'c', 'd', 'e', 'f']) await join(userId);
  kept = (await podOf('a')) ?? 0;
  closing = [...new Set(await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map(podOf)))].find((pod) => pod !== kept) ?? 0;
  assert.ok(kept && closing);
  keptMembers = (await podRoster(db, kept)).map((mate) => mate.userId);
  await handleRoomMessage(server.message('a', await podRoomOf(stage, 'a'), { voiceSeconds: 8 }), db);
});
after(() => db.close());

test('the bot now waits for a full pod of people, and leaves free seats empty, unless staff change that', () => {
  assert.equal(DEFAULT_SETTINGS.podStartsAt, DEFAULT_SETTINGS.podSize);
  assert.equal(DEFAULT_SETTINGS.refillSeats, 0);
});

test('staff see what regrouping would do before anything is changed, and a wrong pod number stops it', async () => {
  const keep = await podName(db, kept);
  const plan = await planRegroup(db, server.id, [keep]);
  const told = describeRegroup(plan);
  assert.match(told, new RegExp(`^\\*\\*Pod ${keep} stays as it is\\*\\*, with `));
  assert.match(told, new RegExp(`\\*\\*Closed, with their members moved to waiting rooms \\(3 people\\):\\*\\*\\n- Pod ${await podName(db, closing)}: `));
  assert.match(told, /Nobody signs up again and nobody is removed from the server\./);

  const wrong = await regroupPods(guild, db, ['999']);
  assert.match(describeRegroup(wrong), /There is no open pod 999\. .* Nothing was changed\./);
  assert.deepEqual(await counts(db, server.id), { signedUp: 6, waiting: 0, seated: 6, pods: 2 });
});

test('regrouping keeps the named pod exactly as it is, and moves everyone else to waiting rooms', async () => {
  const keptRoom = await podRoomOf(stage, keptMembers[1] as string);
  const before = heard(keptRoom);
  const closingMembers = (await podRoster(db, closing)).map((mate) => mate.userId);
  const closingRooms = await Promise.all(closingMembers.map((userId) => podRoomOf(stage, userId)));

  await regroupPods(guild, db, [await podName(db, kept)]);
  await settlePods(guild, db);

  assert.deepEqual(await Promise.all(keptMembers.map(podOf)), [kept, kept, kept]);
  assert.deepEqual([keptRoom.deleted, heard(keptRoom)], [false, before]);
  assert.ok(closingRooms.every((room) => room.deleted), 'the closed pod’s rooms go');
  for (const userId of closingMembers) {
    assert.equal(await podOf(userId), undefined);
    assert.equal((await podRoomOf(stage, userId)).name, 'waiting-room');
    assert.match(allPosts(await deskOf(stage, userId)), new RegExp(REGROUPED.slice(0, 40)));
    assert.match(lastPost(await podRoomOf(stage, userId)), /You will be placed in a new pod as soon as there are enough people waiting to start one together\./);
  }
  // Three people from the same closed pod are not simply put back together.
  assert.deepEqual(await counts(db, server.id), { signedUp: 6, waiting: 3, seated: 3, pods: 1 });
  assert.equal(server.kicked.length, 0);
});

test('a free seat in a running pod is left empty: people waiting start a new pod together', async () => {
  const leaving = keptMembers[2] as string;
  await handleLeave(guild, leaving, db);
  assert.deepEqual((await podRoster(db, kept)).map((mate) => mate.userId).sort(), keptMembers.slice(0, 2).sort());
  assert.deepEqual(await counts(db, server.id), { signedUp: 5, waiting: 3, seated: 2, pods: 1 }, 'nobody is dropped into it');

  await addToPromptList(db, server.id, ['What made you smile today?', 'Two'], null, 'admin', new Date());
  // A newcomer makes it possible to start a pod that is not simply the closed one again.
  await join('g');
  const pod = (await podOf('g')) ?? 0;
  assert.ok(pod > 0 && pod !== kept);
  assert.equal((await podRoster(db, pod)).length, 3);
  const room = await podRoomOf(stage, 'g');
  assert.equal(lastPost(room), '**Today’s prompt:** What made you smile today?', 'the new pod starts at prompt 1');
  assert.deepEqual(await counts(db, server.id), { signedUp: 6, waiting: 1, seated: 5, pods: 2 });
});

test('with refilling turned on, someone waiting takes a free seat as before', async () => {
  await saveSettings(db, server.id, { refillSeats: 1 });
  const waiting = ['a', 'b', 'c', 'd', 'e', 'f'].filter((userId) => !keptMembers.includes(userId));
  const stillWaiting = (await Promise.all(waiting.map(async (userId) => ((await podOf(userId)) === undefined ? userId : null)))).filter(Boolean);
  assert.equal(stillWaiting.length, 1);
  await settlePods(guild, db);
  assert.equal(await podOf(stillWaiting[0] as string), kept);
});
