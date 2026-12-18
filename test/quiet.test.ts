import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ButtonInteraction } from 'discord.js';
import type { Db } from '../src/db/client.js';
import { counts, memberByUser, openSeat, saveSettings } from '../src/db/store.js';
import { handleBack, runHabitSweep } from '../src/habit.js';
import { handleRoomMessage } from '../src/relay.js';
import { BACK_BUTTON } from '../src/waiting.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { allPosts, deskOf, lastPost, podCard, podRoomOf, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * Going quiet. Someone who says nothing in their pod for five days is moved out of it, and their
 * seat goes to someone waiting. Nobody is removed from the server for it. They come back with
 * one button, from their front desk or their waiting room, and are placed in a pod that has room.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
const start = new Date();
const HOUR = 3_600_000;
const later = (hours: number) => new Date(start.getTime() + hours * HOUR);

const idOf = async (userId: string) => (await memberByUser(db, server.id, userId))?.id ?? 0;
const podOf = async (userId: string) => (await openSeat(db, await idOf(userId)))?.podId;
async function speak(userId: string, hours: number): Promise<void> {
  await handleRoomMessage(server.message(userId, await podRoomOf(stage, userId), { voiceSeconds: 8, at: later(hours) }), db);
}
/** Press "I'm back" in one of this person's channels. Returns what they were told. */
async function back(userId: string, channelId: string): Promise<string> {
  let told = '';
  const say = async (message: string | { content: string }) => void (told = typeof message === 'string' ? message : message.content);
  await handleBack(
    { customId: BACK_BUTTON, channelId, guildId: server.id, guild, user: { id: userId }, reply: say, deferReply: async () => undefined, editReply: say } as unknown as ButtonInteraction<'cached'>,
    db,
  );
  return told;
}

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 3, podStartsAt: 3, notesInARow: 0 });
  for (const userId of ['a', 'b', 'c', 'd', 'e', 'f']) server.join(userId);
  for (const [userId, nickname] of [['a', 'Amber'], ['b', 'Blue'], ['c', 'Coral'], ['d', 'Dusty']] as const) {
    await signUp(stage, userId, { nickname, gender: 'woman' });
  }
});
after(() => db.close());

test('after five days without a voice note someone is moved out of their pod, and nobody is removed from the server', async () => {
  const pod = (await podOf('a')) ?? 0;
  const [room, desk] = [await podRoomOf(stage, 'c'), await deskOf(stage, 'c')];
  for (const hours of [47, 95]) {
    await speak('a', hours);
    await speak('b', hours);
    await runHabitSweep(guild, db, later(hours + 1));
  }
  assert.equal(await podOf('c'), pod, 'still in the pod after four days');
  await speak('a', 119);
  await speak('b', 119);
  await runHabitSweep(guild, db, later(121));

  assert.deepEqual(server.kicked, []);
  assert.ok(server.people.has('c'));
  assert.equal(await podOf('c'), undefined);
  assert.equal(room.deleted, true, 'the pod room and its notes go');
  assert.equal(desk.deleted, false);
  assert.match(lastPost(desk), /moved out of your pod after 5 days without a voice note.*press \*\*I’m back\*\*/s);
  assert.deepEqual(desk.visible.at(-1)?.buttons, ['I’m back']);
  assert.equal((await podRoomOf(stage, 'c')).name, 'waiting-room');
  assert.deepEqual(server.rolesOf('c'), ['inactive']);

  // The seat goes to the person who was waiting, and the pod is told.
  assert.equal(await podOf('d'), pod);
  assert.match(allPosts(await podRoomOf(stage, 'a')), /\*\*Coral\*\* has gone quiet and is no longer in your pod\./);
  assert.doesNotMatch(podCard(await podRoomOf(stage, 'a'))?.content ?? '', /Coral/);
  assert.match(allPosts(stage.staff), /\*\*Coral\*\* was moved from Pod 5\d\d to the waiting room as inactive\./);
  assert.doesNotMatch(allPosts(stage.staff), /removed from the server/);
  assert.deepEqual(await counts(db, server.id), { signedUp: 4, waiting: 0, seated: 3, pods: 1 }, 'they are not counted as waiting');
});

test('they come back with the button at their front desk, and join a pod that has room', async () => {
  // Two more people sign up: with Coral, enough for a new pod, but not while she is marked inactive.
  await signUp(stage, 'e', { nickname: 'Ember', gender: 'woman' });
  await signUp(stage, 'f', { nickname: 'Fern', gender: 'woman' });
  assert.equal(await podOf('e'), undefined);

  assert.match(await back('a', (await deskOf(stage, 'c')).id), /Only the member this room belongs to/);
  assert.match(await back('c', (await deskOf(stage, 'c')).id), /Welcome back/);
  assert.deepEqual(server.rolesOf('c'), []);
  const pod = (await podOf('c')) ?? 0;
  assert.ok(pod > 0);
  assert.equal(await podOf('e'), pod);
  assert.equal(await podOf('f'), pod);
  assert.match(allPosts(stage.staff), /\*\*Coral\*\* is back and waiting for a pod\./);
  assert.match(await back('c', (await deskOf(stage, 'c')).id), /already on the waiting list/, 'the button does nothing a second time');
});

test('someone who has sent more than 10 voice notes in their pod is never moved out for going quiet', async () => {
  const pod = (await podOf('c')) ?? 0;
  // Ember has sent 11 notes in this pod, and Fern exactly 10.
  for (let note = 0; note < 11; note += 1) await speak('e', 130 + note / 60);
  for (let note = 0; note < 10; note += 1) await speak('f', 130 + note / 60);
  const [emberDesk, emberRoom] = [await deskOf(stage, 'e'), await podRoomOf(stage, 'e')];

  // Then both go quiet for a week, while Coral keeps talking.
  for (const hours of [180, 230, 270, 300]) {
    await speak('c', hours);
    await runHabitSweep(guild, db, later(hours + 1));
  }
  assert.equal(await podOf('e'), pod, 'Ember stays in her pod');
  assert.equal(emberRoom.deleted, false);
  assert.deepEqual(server.rolesOf('e'), []);
  assert.equal(await podOf('f'), undefined, 'Fern, with 10, is moved out like anyone else');
  assert.match(allPosts(stage.staff), /\*\*Fern\*\* was moved from Pod 5\d\d to the waiting room as inactive\./);
  assert.doesNotMatch(allPosts(stage.staff), /\*\*Ember\*\* was moved/);

  // She gets the gentle first nudge, never the one that says she will be moved out.
  assert.match(allPosts(emberDesk), /couple of days/);
  assert.doesNotMatch(allPosts(emberDesk), /moved out/);
});

test('staff can change the number, or turn it off so that anyone quiet for five days is moved out', async () => {
  await saveSettings(db, server.id, { keepAfterNotes: 0 });
  await speak('c', 320);
  await runHabitSweep(guild, db, later(321));
  assert.equal(await podOf('e'), undefined);
  assert.match(allPosts(stage.staff), /\*\*Ember\*\* was moved from Pod 5\d\d to the waiting room as inactive\./);
});
