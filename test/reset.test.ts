import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ChannelType } from 'discord.js';
import type { Db } from '../src/db/client.js';
import { counts, getGuildSettings, hasLaunched, memberByUser, saveSettings } from '../src/db/store.js';
import { runHabitSweep } from '../src/habit.js';
import { handleRoomMessage } from '../src/relay.js';
import { resetPilot } from '../src/reset.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { allPosts, deskOf, lastPost, podRoomOf, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * A dry run with a few people, then `/pilot reset`: the server goes back to the moment after
 * setup, ready for real sign-ups.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 3, podStartsAt: 3, notesInARow: 0 });
  // A setting staff changed, which must survive the reset. The sign-up helper picks Music and Books.
  await saveSettings(db, server.id, { interests: ['Music', 'Books', 'Chess'] });
  for (const userId of ['a', 'b', 'c', 'd']) server.join(userId);
  for (const [userId, nickname] of [['a', 'Amber Fox'], ['b', 'Blue Heron'], ['c', 'Coral Finch'], ['d', 'Dusty Owl']] as const) {
    await signUp(stage, userId, { nickname, gender: 'woman' });
  }
  await handleRoomMessage(server.message('a', await podRoomOf(stage, 'a'), { voiceSeconds: 10 }), db);
  // Coral Finch goes quiet for five days. The bot is not able to remove her from the server, so she
  // is moved to a waiting room with the inactive role, which leaves a role for the reset to clear too.
  server.unkickable.add('c');
  const later = new Date(Date.now() + 5 * 24 * 3_600_000 + 3_600_000);
  await handleRoomMessage(server.message('a', await podRoomOf(stage, 'a'), { voiceSeconds: 10, at: later }), db);
  await handleRoomMessage(server.message('b', await podRoomOf(stage, 'b'), { voiceSeconds: 10, at: later }), db);
  await runHabitSweep(guild, db, later);
});
after(() => db.close());

test('a reset clears every member room, pod and sign-up, and leaves the server ready for sign-ups', async () => {
  assert.deepEqual(await counts(db, server.id), { signedUp: 4, waiting: 0, seated: 3, pods: 1 });
  assert.deepEqual(server.rolesOf('c'), ['inactive']);
  // Things the bot did not make: staff's own channel, and a leftover rule from the first phone test.
  const general = server.addRoom();
  general.name = 'general';
  server.automodRules.add('Pods: voice notes only');
  server.automodRules.add('Staff rule');
  const rules = await stage.intake.send('Rule 1: be kind.');
  const oldReports = stage.reports;
  const oldRooms = [await podRoomOf(stage, 'a'), await deskOf(stage, 'a'), await podRoomOf(stage, 'c'), await deskOf(stage, 'd')];

  const result = await resetPilot(guild, db);

  assert.ok(oldRooms.every((room) => room.deleted), 'pod rooms, waiting rooms and front desks all go');
  assert.equal(server.named('waiting-room').length + server.named('front-desk').length, 0);
  assert.equal(server.categories.length, 0, 'and so do the categories that held them');
  assert.equal(result.forgotten, 4);
  // Four people with two rooms each, the reports channel and one category.
  assert.equal(result.deleted, 10);
  assert.deepEqual(await counts(db, server.id), { signedUp: 0, waiting: 0, seated: 0, pods: 0 });
  assert.equal(await hasLaunched(db, server.id), false);
  assert.equal(await memberByUser(db, server.id, 'a'), undefined);
  assert.deepEqual(server.rolesOf('c'), [], 'nobody is left marked inactive');

  // The shared channels are kept as staff left them, and the staff channel is untouched.
  assert.equal(stage.intake.deleted, false);
  assert.equal(stage.about.deleted, false);
  assert.equal(stage.staff.deleted, false);
  assert.ok(stage.intake.visible.some((post) => post.id === rules.id));
  assert.ok(stage.intake.visible.some((post) => /Get started/.test(post.content)));
  assert.equal(result.frontCreated, false);

  // The reports channel is made afresh, so the dry run's reports are gone.
  assert.equal(oldReports.deleted, true);
  const reports = server.room(result.reportsId);
  assert.notEqual(reports.id, oldReports.id);
  assert.match(allPosts(reports), /^\*\*Reports\.\*\*/);
  const saved = await getGuildSettings(db, server.id);
  assert.equal(saved.reportsChannelId, reports.id);
  assert.deepEqual([...server.roles.values()], ['inactive'], 'the inactive role is made again, held by nobody');

  // Settings survive, the old test rule goes, and what the bot did not make is listed, not deleted.
  assert.deepEqual([saved.settings.podSize, saved.settings.podsOpenAt, saved.settings.interests], [3, 3, ['Music', 'Books', 'Chess']]);
  assert.deepEqual([...server.automodRules], ['Staff rule']);
  assert.equal(general.deleted, false);
  assert.deepEqual(result.leftAlone, ['general']);
});

test('after a reset the same people sign up afresh, and the launch number applies again', async () => {
  assert.match(await signUp(stage, 'a', { nickname: 'Amber Fox', gender: 'woman' }), /You are in as \*\*Amber Fox\*\*/);
  await signUp(stage, 'b', { nickname: 'Blue Heron', gender: 'woman' });
  const room = await podRoomOf(stage, 'a');
  assert.equal(room.name, 'waiting-room');
  assert.match(lastPost(room), /Pods will start soon, once we have enough people\./);
  assert.equal(server.categories.filter((category) => category.type === ChannelType.GuildCategory).length, 1);

  await signUp(stage, 'c', { nickname: 'Coral Finch', gender: 'woman' });
  assert.deepEqual(await counts(db, server.id), { signedUp: 3, waiting: 0, seated: 3, pods: 1 });
  const [pod] = await db.query<{ name: string }>('select name from pods where guild_id = $1', [server.id]);
  assert.match(lastPost(stage.staff), new RegExp(`The first pods are open\\.\\*\\* 3 people placed, 0 still waiting\\.\\nPod ${pod?.name}: `));
});
