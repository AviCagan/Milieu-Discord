import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/client.js';
import { addReport, counts, memberByUser, openSeat, reportHistory } from '../src/db/store.js';
import { runHabitSweep } from '../src/habit.js';
import { INTAKE_START, handleIntakeStart } from '../src/intake.js';
import { handleJoin, handleLeave } from '../src/members.js';
import { handleRoomMessage } from '../src/relay.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { allPosts, deskOf, lastPost, podCard, podRoomOf, pressIntake, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * Going quiet. A pod is for people who take part, so someone who says nothing for three days
 * is removed from the server, after being told twice that it is coming. Told in a pod of three
 * with one person waiting for a seat.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
const start = new Date();
const HOUR = 3_600_000;
const later = (hours: number) => new Date(start.getTime() + hours * HOUR);
const hello = { hello: true };

const idOf = async (userId: string) => (await memberByUser(db, server.id, userId))?.id ?? 0;
const podOf = async (userId: string) => (await openSeat(db, await idOf(userId)))?.podId;
/** A voice note from this person in their pod, at this many hours into the story. */
async function speak(userId: string, hours: number): Promise<void> {
  await handleRoomMessage(server.message(userId, await podRoomOf(stage, userId), { voiceSeconds: 8, at: later(hours) }), db);
}

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 3, podStartsAt: 3, notesInARow: 0 });
  for (const userId of ['a', 'b', 'c', 'd']) server.join(userId);
  await signUp(stage, 'a', { nickname: 'Amber', gender: 'woman' }, hello);
  await signUp(stage, 'b', { nickname: 'Blue', gender: 'woman' }, hello);
  await signUp(stage, 'c', { nickname: 'Coral', gender: 'woman' }, hello);
  await signUp(stage, 'd', { nickname: 'Dusty', gender: 'woman' }, hello);
  // Something on Coral's record, which must outlast her removal.
  await addReport(db, { reporterId: await idOf('a'), reportedId: await idOf('c'), podId: (await podOf('a')) ?? 0, noteId: null, details: '' });
});
after(() => db.close());

test('someone who goes quiet is told at their front desk after one day and after two that they will be removed', async () => {
  await speak('a', 25);
  await speak('b', 25);
  await runHabitSweep(guild, db, later(26));
  await speak('a', 49);
  await speak('b', 49);
  await runHabitSweep(guild, db, later(50));
  const desk = await deskOf(stage, 'c');
  assert.match(lastPost(desk), /^<@c> .*two days.*removed from the server/is);
  assert.doesNotMatch(allPosts(await deskOf(stage, 'a')), /removed from the server/, 'people who are talking are told nothing');
  assert.equal(await podOf('c'), await podOf('a'), 'she is still in her pod');
});

test('after three days without a voice note they are removed from the server, and the seat goes to someone waiting', async () => {
  const [room, desk] = [await podRoomOf(stage, 'c'), await deskOf(stage, 'c')];
  const pod = (await podOf('a')) ?? 0;
  await speak('a', 72);
  await speak('b', 72);
  await runHabitSweep(guild, db, later(73));
  // Discord then tells the bot she has left.
  await handleLeave(guild, 'c', db);

  assert.deepEqual(server.kicked, ['c']);
  assert.deepEqual([room.deleted, desk.deleted], [true, true]);
  const told = server.dms.find((dm) => dm.userId === 'c')?.content ?? '';
  assert.match(told, /^You have been removed from \*\*Test server\*\* after 3 days without a voice note in your pod.*we would like to know why.*reply to this message/s);

  // Her pod is told she has gone, and the person who was waiting has her seat.
  const mate = await podRoomOf(stage, 'a');
  assert.match(allPosts(mate), /\*\*Coral\*\* has gone quiet and is no longer in your pod\./);
  assert.equal(await podOf('d'), pod);
  assert.doesNotMatch(podCard(mate)?.content ?? '', /Coral/);
  assert.match(podCard(mate)?.content ?? '', /Dusty/);
  assert.match(allPosts(stage.staff), /\*\*Coral\*\* was removed from the server after 3 days without a voice note in Pod 5\d\d\./);
  assert.deepEqual(await counts(db, server.id), { signedUp: 3, waiting: 0, seated: 3, pods: 1 });
  assert.deepEqual(server.rolesOf('a'), [], 'nobody is marked inactive: there is no waiting room to come back from');
});

test('someone who was removed can come back, and signs up again from the start with their record intact', async () => {
  await handleJoin(server.join('c'), db);
  const member = await memberByUser(db, server.id, 'c');
  assert.deepEqual([member?.signedUp, member?.nickname, member?.hello, member?.roomChannelId], [false, null, null, null]);
  assert.equal(server.named('waiting-room').length, 0, 'coming back does not hand them their old place');
  assert.equal((await pressIntake(stage, 'c', INTAKE_START, handleIntakeStart)).told, 'Join a pod');
  assert.equal((await reportHistory(db, member?.id ?? 0)).reports, 1, 'what staff knew about them is still on record');
});
