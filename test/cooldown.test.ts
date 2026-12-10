import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/client.js';
import { hostSeats, saveSettings } from '../src/db/store.js';
import { startHosting } from '../src/host.js';
import { handleRoomMessage } from '../src/relay.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { heard, lastPost, podRoomOf, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * Nobody fills a pod on their own. After two voice notes in a row from one person, the next is
 * held back until someone else has spoken or half an hour has passed. Told in a pod of two that
 * a third person joins.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
const MINUTE = 60_000;
const start = Date.now();

/** A voice note from this person in their pod room, at this many minutes into the story. Returns whether it was removed. */
async function speak(userId: string, minutes = 0): Promise<boolean> {
  const note = server.message(userId, await podRoomOf(stage, userId), { voiceSeconds: 50, at: new Date(start + minutes * MINUTE) });
  await handleRoomMessage(note, db);
  return note.removed;
}
const hello = { hello: true };

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 2 });
  for (const userId of ['a', 'b', 'c']) server.join(userId);
  server.join('nuri', { admin: true });
  await signUp(stage, 'a', { nickname: 'Amber', gender: 'woman' }, hello);
  await signUp(stage, 'b', { nickname: 'Blue', gender: 'woman' }, hello);
});
after(() => db.close());

test('a third voice note in a row is held back, and the sender is told why and for how long', async () => {
  const mate = await podRoomOf(stage, 'b');
  const before = heard(mate);
  assert.deepEqual([await speak('a', 1), await speak('a', 2)], [false, false]);
  assert.equal(heard(mate), before + 2);

  assert.equal(await speak('a', 3), true);
  assert.equal(heard(mate), before + 2, 'it is not passed on');
  assert.equal(
    lastPost(await podRoomOf(stage, 'a')),
    'That is 2 voice notes in a row from you, so this one was not passed on. Give your pod a chance to reply: ' +
      'you can send another once someone else has spoken, or in 29 minutes.',
  );
});

test('once someone else has spoken, or half an hour has passed, they can speak again', async () => {
  assert.equal(await speak('b', 4), false);
  assert.deepEqual([await speak('a', 5), await speak('a', 6), await speak('a', 7)], [false, false, true]);

  // Nobody replies. Half an hour after their last note they can send one more, and then wait again.
  assert.equal(await speak('a', 35), true, 'not yet: 29 minutes since the last');
  assert.equal(await speak('a', 36), false);
  assert.equal(await speak('a', 37), true);
  assert.match(lastPost(await podRoomOf(stage, 'a')), /That is 3 voice notes in a row from you.* or in 29 minutes\./);
});

test('a hello does not count against the person who has just joined', async () => {
  await signUp(stage, 'c', { nickname: 'Coral', gender: 'woman' }, hello);
  const mate = await podRoomOf(stage, 'a');
  const before = heard(mate);
  // Their hello was played for them. They still have two notes of their own before they must wait.
  assert.deepEqual([await speak('c', 40), await speak('c', 41), await speak('c', 42)], [false, false, true]);
  assert.equal(heard(mate), before + 2);
});

test('the host, who is there to get a pod going, is not held back', async () => {
  await startHosting(guild, db, 'nuri');
  const [seat] = await hostSeats(db, server.id);
  const room = server.room(seat?.roomChannelId);
  const mate = await podRoomOf(stage, 'a');
  const before = heard(mate);
  for (const minute of [50, 51, 52, 53]) {
    const note = server.message('nuri', room, { voiceSeconds: 20, at: new Date(start + minute * MINUTE) });
    await handleRoomMessage(note, db);
    assert.equal(note.removed, false);
  }
  assert.equal(heard(mate), before + 4);
});

test('staff can change the limit and the wait, or turn the limit off', async () => {
  await saveSettings(db, server.id, { notesInARow: 1, cooldownMinutes: 5 });
  assert.deepEqual([await speak('b', 60), await speak('b', 61)], [false, true]);
  assert.match(lastPost(await podRoomOf(stage, 'b')), /That is 1 voice notes in a row from you.* or in 4 minutes\./);
  assert.equal(await speak('b', 66), false);

  await saveSettings(db, server.id, { notesInARow: 0 });
  assert.deepEqual([await speak('b', 67), await speak('b', 68), await speak('b', 69)], [false, false, false]);
});
