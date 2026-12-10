import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/client.js';
import { addBlock, memberByUser, noteSender, openSeat, otherCopies } from '../src/db/store.js';
import { EARLIER_NOTES } from '../src/history.js';
import { catchHostUp, startHosting } from '../src/host.js';
import { handleLeave } from '../src/members.js';
import { addToPromptList } from '../src/promptList.js';
import { nextPromptTime, sendDailyPrompts } from '../src/prompts.js';
import { DEFAULT_SETTINGS } from '../src/settings.js';
import { handleRoomMessage } from '../src/relay.js';
import { testDb } from './helpers/db.js';
import { FakeServer, type FakeRoom } from './helpers/discord.js';
import { allPosts, heard, lastPost, podCard, podRoomOf, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * Joining a pod that is already talking, in pods of four that start with two. The newcomer
 * is played the pod's recent voice notes before they are welcomed, so they arrive in a
 * conversation and not an empty room.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;

const NAMES: Record<string, string> = {
  a: 'Amber Fox',
  b: 'Blue Heron',
  c: 'Coral Finch',
  d: 'Dusty Owl',
  e: 'Ember Wolf',
};

const idOf = async (userId: string) => (await memberByUser(db, server.id, userId))?.id ?? 0;
const podOf = async (userId: string) => (await openSeat(db, await idOf(userId)))?.podId;
const join = (userId: string) => signUp(stage, userId, { nickname: NAMES[userId] ?? userId, gender: 'woman' });
/** A voice note from this person in their pod room. Returns the message they posted. */
async function speak(userId: string) {
  const message = server.message(userId, await podRoomOf(stage, userId), { voiceSeconds: 8 });
  await handleRoomMessage(message, db);
  return message;
}
/** Whose voices are in a room, in the order they arrived. */
const voices = (room: FakeRoom) => room.visible.flatMap((post) => (post.via ? [post.via.username] : []));

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 4, podsOpenAt: 2, notesInARow: 0 });
  for (const userId of Object.keys(NAMES)) server.join(userId);
  server.join('nuri', { admin: true });
  await addToPromptList(db, server.id, ['What made you smile today?'], null, 'admin', new Date());
  await join('a');
  await join('b');
});
after(() => db.close());

test('someone who joins a pod that is already talking is played what it said, in order, and then welcomed', async () => {
  await speak('a');
  await speak('b');
  await speak('a');
  // The pod has also had a prompt from the daily list.
  await sendDailyPrompts(guild, db, nextPromptTime(new Date(), DEFAULT_SETTINGS.promptHourUtc));
  const before = heard(await podRoomOf(stage, 'a'));

  await join('c');
  assert.equal(await podOf('c'), await podOf('a'));
  const room = await podRoomOf(stage, 'c');
  assert.deepEqual(voices(room), ['Amber Fox', 'Blue Heron', 'Amber Fox']);
  assert.ok(room.visible.filter((post) => post.via).every((post) => post.via?.voiceNote), 'they arrive as voice notes');

  // Top to bottom: the pod card, a line saying what follows, the notes, then the welcome.
  const posts = room.visible.map((post) => (post.via ? 'note' : post.content));
  const heading = posts.findIndex((post) => post.startsWith('**Earlier in your pod.**'));
  assert.ok(heading > posts.findIndex((post) => post.startsWith('**Your pod**')));
  assert.deepEqual(posts.slice(heading + 1, heading + 4), ['note', 'note', 'note']);
  assert.equal(
    lastPost(room),
    '<@c> **Welcome to your pod.** You are joining a pod that is already talking. The voice notes above are what it said before you joined. ' +
      'Say hello with a voice note: who are you, and what made you want to join?\n**The pod’s latest prompt:** What made you smile today?',
  );

  // The people already there are told someone joined, and are not played anything again.
  const mate = await podRoomOf(stage, 'a');
  assert.equal(lastPost(mate), '**Coral Finch** has joined your pod.');
  assert.equal(heard(mate), before);
  assert.match(podCard(mate)?.content ?? '', /Someone who joins later hears the pod’s recent notes too\./);
});

test('a note played to a newcomer is a copy like any other, so a reaction, a mute or a report works on it', async () => {
  const room = await podRoomOf(stage, 'c');
  const [first] = room.visible.filter((post) => post.via);
  assert.ok(first);
  assert.equal((await noteSender(db, first.id))?.nickname, 'Amber Fox');
  // The sender's own message, and the copy Blue Heron heard at the time.
  assert.equal((await otherCopies(db, first.id)).length, 2);
});

test('a newcomer is played the latest notes only, and the pod carries on as usual from there', async () => {
  const sent = [];
  for (let note = 0; note < EARLIER_NOTES + 5; note += 1) sent.push(await speak(note % 2 === 0 ? 'a' : 'b'));
  // The senders' own messages for the last two notes have gone from Discord. Each is taken from a copy someone else heard.
  const [roomA, roomB] = [await podRoomOf(stage, 'a'), await podRoomOf(stage, 'b')];
  assert.ok(roomA.fromPeople.delete(sent.at(-1)?.id ?? '') && roomB.fromPeople.delete(sent.at(-2)?.id ?? ''));

  await join('d');
  const room = await podRoomOf(stage, 'd');
  assert.equal(heard(room), EARLIER_NOTES);
  const played = await db.query<{ note_id: number }>('select note_id from note_copies where channel_id = $1 order by note_id', [room.id]);
  const [{ latest } = { latest: 0 }] = await db.query<{ latest: number }>('select max(id)::int as latest from notes');
  assert.deepEqual(
    played.map((row) => row.note_id),
    Array.from({ length: EARLIER_NOTES }, (_, index) => latest - EARLIER_NOTES + 1 + index),
    'the most recent ones, oldest first',
  );

  // From here they hear the pod live, each note once.
  await speak('c');
  assert.equal(heard(room), EARLIER_NOTES + 1);
  assert.equal(voices(room).at(-1), 'Coral Finch');
});

test('a newcomer is not played the notes of people who have left the pod', async () => {
  await handleLeave(guild, 'b', db);
  await join('e');
  assert.equal(await podOf('e'), await podOf('a'));
  const room = await podRoomOf(stage, 'e');
  assert.ok(heard(room) > 0);
  assert.ok(!voices(room).includes('Blue Heron'));
  assert.ok(voices(room).includes('Amber Fox') && voices(room).includes('Coral Finch'));
  assert.match(lastPost(room), /^<@e> \*\*Welcome to your pod\.\*\*/);
});

test('a host put into a pod that is already talking is played what it said, apart from anyone who has muted them', async () => {
  const started = await startHosting(guild, db, 'nuri');
  assert.ok(started && started.joined.length === 1);
  const hostId = await idOf('nuri');
  await addBlock(db, await idOf('c'), hostId);
  await catchHostUp(guild, db, started.joined);

  const seat = (await db.query<{ room_channel_id: string }>('select room_channel_id from seats where member_id = $1 and left_at is null', [hostId]))[0];
  const room = server.room(seat?.room_channel_id);
  assert.match(allPosts(room), /\*\*Earlier in your pod\.\*\*/);
  assert.ok(heard(room) > 0 && heard(room) <= EARLIER_NOTES);
  assert.ok(!voices(room).includes('Coral Finch'), 'someone who has muted the host is not played to them');
  assert.ok(voices(room).includes('Amber Fox'));
});
