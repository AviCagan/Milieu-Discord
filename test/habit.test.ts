import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ButtonInteraction } from 'discord.js';
import type { Db } from '../src/db/client.js';
import {
  addBlock,
  addPrompt,
  counts,
  memberByUser,
  openSeat,
  podName,
  podRoster,
  removeBlocks,
  waitingMembers,
} from '../src/db/store.js';
import { handleBack, runHabitSweep } from '../src/habit.js';
import { handleLeave } from '../src/members.js';
import { avatarOf, avatarUrl } from '../src/nicknames.js';
import { settlePods } from '../src/placement.js';
import { latestVoiceNoteBy, sendDuePrompts } from '../src/prompts.js';
import { handleRoomMessage } from '../src/relay.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { allPosts, deskOf, heard, lastPost, podCard, podRoomOf, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * A second story, in pods of three: people who arrive after launch wait together, a member who
 * goes quiet is nudged and then moved to a waiting room as inactive, comes back, new pods form
 * by themselves, and two pods that have shrunk are combined. Then prompts. Time is moved by
 * hand: notes carry the time they were "sent".
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
let start: Date;
let firstPod: number;

const NAMES: Record<string, string> = {
  a: 'Amber Fox',
  b: 'Blue Heron',
  c: 'Coral Finch',
  d: 'Dusty Owl',
  e: 'Ember Wolf',
  f: 'Fern Otter',
  g: 'Gold Wren',
  h: 'Hazel Moth',
  i: 'Ivory Lark',
};
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const later = (ms: number) => new Date(start.getTime() + ms);

const idOf = async (userId: string) => (await memberByUser(db, server.id, userId))?.id ?? 0;
const podOf = async (userId: string) => (await openSeat(db, await idOf(userId)))?.podId;
// Sorted, because the order of seats within a pod carries no meaning.
const nicknames = async (podId: number) => (await podRoster(db, podId)).map((mate) => mate.nickname).sort();
const join = (userId: string) => signUp(stage, userId, { nickname: NAMES[userId] ?? userId, gender: 'woman' });

/** A voice note from this person, sent at the given moment. */
async function speak(userId: string, at: Date = new Date()): Promise<void> {
  await handleRoomMessage(server.message(userId, await podRoomOf(stage, userId), { voiceSeconds: 10, at }), db);
}

/** Press "I'm back" in this person's waiting room. Returns what they were told. */
async function back(userId: string): Promise<string> {
  let told = '';
  const say = async (message: string | { content: string }) => void (told = typeof message === 'string' ? message : message.content);
  await handleBack(
    {
      channelId: (await podRoomOf(stage, userId)).id,
      guildId: server.id,
      guild,
      user: { id: userId },
      reply: say,
      deferReply: async () => undefined,
      editReply: say,
    } as unknown as ButtonInteraction<'cached'>,
    db,
  );
  return told;
}

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 3, podStartsAt: 3, notesInARow: 0 });
  for (const userId of Object.keys(NAMES)) server.join(userId);
  // With a launch number of three, the third sign-up opens the first pod.
  for (const userId of ['a', 'b', 'c']) await join(userId);
  firstPod = (await podOf('a')) ?? 0;
  start = new Date();
});
after(() => db.close());

test('people who sign up once pods are open wait together, and see how many are waiting', async () => {
  await join('d');
  await join('e');
  assert.equal(await podOf('d'), undefined);
  const room = await podRoomOf(stage, 'd');
  assert.equal(room.name, 'waiting-room');
  assert.match(lastPost(room), /You will be placed in a pod soon, as a seat opens up or once enough people are waiting for a new one\./);
  assert.match(lastPost(await podRoomOf(stage, 'e')), /You will be placed in a pod soon/);
});

test('a quiet member is nudged at their front desk after two days and again after four, once each', async () => {
  const firstNudge = /couple of days/;
  await runHabitSweep(guild, db, later(47 * HOUR));
  assert.doesNotMatch(allPosts(await deskOf(stage, 'c')), firstNudge);

  await speak('a', later(47 * HOUR));
  await speak('b', later(47 * HOUR));
  await runHabitSweep(guild, db, later(49 * HOUR));
  const desk = await deskOf(stage, 'c');
  assert.match(lastPost(desk), firstNudge);
  assert.doesNotMatch(allPosts(await deskOf(stage, 'a')), firstNudge, 'someone who spoke is not nudged');
  assert.doesNotMatch(allPosts(await podRoomOf(stage, 'c')), firstNudge, 'the pod room stays for voices');

  const posts = desk.visible.length;
  await runHabitSweep(guild, db, later(50 * HOUR));
  assert.equal(desk.visible.length, posts, 'the same nudge is not sent twice');

  await speak('a', later(96 * HOUR));
  await speak('b', later(96 * HOUR));
  await runHabitSweep(guild, db, later(97 * HOUR));
  // The second nudge says what happens tomorrow, and that there is a way back.
  assert.match(lastPost(desk), /4 days.*moved out/is);
  assert.doesNotMatch(lastPost(desk), /removed from the server/);
  assert.deepEqual(await nicknames(firstPod), ['Amber Fox', 'Blue Heron', 'Coral Finch'], 'nobody is moved before five days');
});

test('after five days of silence a member is moved to a waiting room, given the inactive role, and not removed from the server', async () => {
  const oldRoom = await podRoomOf(stage, 'c');
  const desk = await deskOf(stage, 'c');
  await speak('a', later(5 * DAY));
  await speak('b', later(5 * DAY));
  await runHabitSweep(guild, db, later(5 * DAY + HOUR));
  assert.deepEqual(server.kicked, []);

  // Their pod room and its notes go; a waiting room takes its place, with a way back.
  assert.equal(oldRoom.deleted, true);
  assert.equal(desk.deleted, false);
  const waitingRoom = await podRoomOf(stage, 'c');
  assert.equal(waitingRoom.name, 'waiting-room');
  assert.match(lastPost(waitingRoom), /moved here after 5 days without a voice note/);
  assert.deepEqual(waitingRoom.visible.at(-1)?.buttons, ['I’m back']);
  // Their front desk says so too, with the same button.
  assert.match(lastPost(desk), /^<@c> You have been moved out of your pod after 5 days without a voice note.*press \*\*I’m back\*\*/s);
  assert.deepEqual(desk.visible.at(-1)?.buttons, ['I’m back']);
  assert.deepEqual(server.rolesOf('c'), ['inactive']);
  assert.deepEqual(server.rolesOf('a'), []);

  assert.match(allPosts(await podRoomOf(stage, 'a')), /\*\*Coral Finch\*\* has gone quiet and is no longer in your pod/);
  assert.match(allPosts(stage.staff), /\*\*Coral Finch\*\* was moved from Pod 5\d\d to the waiting room as inactive/);
});

test('the freed seat goes to someone who was waiting, and the inactive member is not counted as waiting', async () => {
  assert.deepEqual(await nicknames(firstPod), ['Amber Fox', 'Blue Heron', 'Dusty Owl'], 'the first person waiting takes the seat');

  // The newcomer sees the pod and is asked to say hello; the others are told who joined.
  const newcomer = await podRoomOf(stage, 'd');
  assert.match(podCard(newcomer)?.content ?? '', /Dusty Owl\*\* \(you\)/);
  assert.match(lastPost(newcomer), /Welcome to your pod\.\*\* You are joining a pod that is already talking/);
  assert.equal(newcomer.name, (await podRoomOf(stage, 'a')).name, "the newcomer's room takes the pod's name");
  assert.doesNotMatch(allPosts(newcomer), /Waiting room/);
  assert.match(lastPost(await podRoomOf(stage, 'a')), /\*\*Dusty Owl\*\* has joined your pod/);
  assert.doesNotMatch(podCard(await podRoomOf(stage, 'a'))?.content ?? '', /Coral Finch/);

  assert.deepEqual((await waitingMembers(db, server.id)).map((member) => member.nickname), ['Ember Wolf']);
  assert.deepEqual(await counts(db, server.id), { signedUp: 5, waiting: 1, seated: 3, pods: 1 });
  assert.match(lastPost(await podRoomOf(stage, 'e')), /You will be placed in a pod soon/);
});

test('an inactive member is passed over for a free seat until they press "I’m back"', async () => {
  await handleLeave(guild, 'a', db);
  assert.deepEqual(await nicknames(firstPod), ['Blue Heron', 'Dusty Owl', 'Ember Wolf'], 'the seat skips Coral Finch');

  assert.match(await back('c'), /Welcome back/);
  assert.deepEqual(server.rolesOf('c'), [], 'the inactive role is lifted');
  assert.match(allPosts(stage.staff), /\*\*Coral Finch\*\* is back and waiting for a pod/);
  const waitingRoom = await podRoomOf(stage, 'c');
  assert.match(lastPost(waitingRoom), /signed up as \*\*Coral Finch\*\*.*You will be placed in a pod soon/s);
  assert.deepEqual(waitingRoom.visible.at(-1)?.buttons, [], 'the button goes once it has been used');
  assert.match(await back('c'), /already on the waiting list/);
  assert.match(await back('d'), /already on the waiting list/, 'someone in a pod has nothing to come back from');
});

test('someone who came back can take a seat in the pod they were moved out of', async () => {
  await handleLeave(guild, 'b', db);
  assert.deepEqual(await nicknames(firstPod), ['Coral Finch', 'Dusty Owl', 'Ember Wolf']);
  const room = await podRoomOf(stage, 'c');
  assert.equal(room.name, (await podRoomOf(stage, 'd')).name);
  assert.equal(heard(room), 0, 'the notes from their first time in the pod are not brought back');
});

let secondPod = 0;

test('once pods are open, a full waiting room becomes a new pod by itself', async () => {
  await join('f');
  await join('g');
  assert.equal(await podOf('g'), undefined);
  assert.match(lastPost(await podRoomOf(stage, 'f')), /You will be placed in a pod soon/);

  await join('h');
  secondPod = (await podOf('h')) ?? 0;
  assert.notEqual(secondPod, firstPod);
  assert.deepEqual(await nicknames(secondPod), ['Fern Otter', 'Gold Wren', 'Hazel Moth']);
  const room = await podRoomOf(stage, 'f');
  assert.deepEqual([room.name, room.topic], ['your-pod', `Pod ${await podName(db, secondPod)}`]);
  assert.match(lastPost(room), /\*\*Your pod is open\.\*\*/);
  assert.ok(podCard(room)?.pinned);
  assert.match(
    allPosts(stage.staff),
    new RegExp(`Opened from the waiting room:\\nPod ${await podName(db, secondPod)}: female, (narrow|any) age, 3 members`),
  );
  assert.deepEqual(await counts(db, server.id), { signedUp: 6, waiting: 0, seated: 6, pods: 2 });
});

test('two pods that have shrunk and together make one full pod are combined under a new name', async () => {
  await speak('c');
  await speak('g');
  const kept = heard(await podRoomOf(stage, 'h'));
  assert.equal(kept, 1);

  // The first pod falls to one member and the second to two. A block between two of them holds the pods apart.
  await handleLeave(guild, 'd', db);
  await handleLeave(guild, 'e', db);
  await addBlock(db, await idOf('c'), await idOf('g'));
  await handleLeave(guild, 'f', db);
  assert.deepEqual([await podOf('c'), await podOf('g')], [firstPod, secondPod], 'members who have blocked each other are not combined');

  await removeBlocks(db, await idOf('c'), await idOf('g'));
  const oldNumbers = [await podName(db, firstPod), await podName(db, secondPod)];
  await settlePods(guild, db, 7);

  const combined = (await podOf('c')) ?? 0;
  assert.ok(combined !== firstPod && combined !== secondPod, 'the combined pod is a new pod');
  assert.deepEqual(await nicknames(combined), ['Coral Finch', 'Gold Wren', 'Hazel Moth']);
  assert.deepEqual(await counts(db, server.id), { signedUp: 3, waiting: 0, seated: 3, pods: 1 });

  const name = await podName(db, combined);
  for (const userId of ['c', 'g', 'h']) {
    const room = await podRoomOf(stage, userId);
    assert.deepEqual([room.name, room.topic], ['your-pod', `Pod ${name}`], "the room's description takes the new number");
    assert.match(lastPost(room), /\*\*Your pod has joined with another\.\*\* Say hello to your new pod-mates/);
    const cards = room.visible.filter((post) => post.pinned && post.content.startsWith('**Your pod**'));
    assert.equal(cards.length, 1, 'the old pod card is replaced by the new one');
    // The order of names on a card carries no meaning.
    for (const mate of ['Coral Finch', 'Gold Wren', 'Hazel Moth']) assert.match(cards[0]?.content ?? '', new RegExp(mate));
  }
  assert.equal(heard(await podRoomOf(stage, 'h')), kept, 'everyone keeps their room and what they had heard');
  assert.ok(!oldNumbers.includes(name), 'the combined pod has a number of its own');
  assert.match(allPosts(stage.staff), new RegExp(`Pods ${oldNumbers[0]} and ${oldNumbers[1]} were combined into Pod ${name}\\.`));

  // Notes now pass between people who started in different pods.
  await speak('c');
  assert.equal(heard(await podRoomOf(stage, 'h')), kept + 1);
  assert.equal(heard(await podRoomOf(stage, 'g')), 1);
});

test('a typed prompt reaches every pod room once, and nobody in a waiting room', async () => {
  await join('i');
  const now = new Date();
  await addPrompt(db, { guildId: server.id, podId: null, body: 'What made you smile today?', voice: null, sendAt: now, createdBy: 'admin' });
  await sendDuePrompts(guild, db, now);
  for (const seated of ['c', 'g', 'h']) {
    assert.equal(lastPost(await podRoomOf(stage, seated)), '**Prompt:** What made you smile today?');
  }
  assert.doesNotMatch(allPosts(await podRoomOf(stage, 'i')), /Prompt/, 'Ivory Lark is waiting, not in a pod');
  assert.match(lastPost(stage.staff), /reached 3 room\(s\)/);

  const posts = (await podRoomOf(stage, 'c')).visible.length;
  await sendDuePrompts(guild, db, new Date());
  assert.equal((await podRoomOf(stage, 'c')).visible.length, posts, 'it is not sent a second time');
});

test('a prompt set for later waits for its time', async () => {
  const now = new Date();
  const inAnHour = new Date(now.getTime() + HOUR);
  const podId = (await podOf('c')) ?? 0;
  await addPrompt(db, { guildId: server.id, podId, body: 'Later prompt', voice: null, sendAt: inAnHour, createdBy: 'admin' });
  await sendDuePrompts(guild, db, now);
  assert.doesNotMatch(lastPost(await podRoomOf(stage, 'c')), /Later prompt/);
  await sendDuePrompts(guild, db, new Date(inAnHour.getTime() + 1000));
  assert.match(lastPost(await podRoomOf(stage, 'c')), /Later prompt/);
});

test('a prompt recorded in the staff channel arrives in pods as a voice note', async () => {
  server.join('admin', { admin: true });
  server.message('admin', stage.staff, { at: new Date(Date.now() - 5000) }); // a typed message, ignored
  const recording = server.message('admin', stage.staff, { voiceSeconds: 15 });
  server.message('someone-else', stage.staff, { voiceSeconds: 9, at: new Date(Date.now() + 5000) });
  assert.equal(latestVoiceNoteBy(stage.staff.fromPeople.values(), 'admin')?.id, recording.id);
  assert.equal(latestVoiceNoteBy(stage.staff.fromPeople.values(), 'nobody'), undefined);

  const now = new Date();
  await addPrompt(db, {
    guildId: server.id,
    podId: null,
    body: null,
    voice: { channelId: stage.staff.id, messageId: recording.id },
    sendAt: now,
    createdBy: 'admin',
  });
  await sendDuePrompts(guild, db, now);
  const arrived = (await podRoomOf(stage, 'h')).visible.at(-1);
  assert.deepEqual(arrived?.via, { username: 'Prompt', avatarURL: avatarUrl(avatarOf(19, 1)), voiceNote: true });
});
