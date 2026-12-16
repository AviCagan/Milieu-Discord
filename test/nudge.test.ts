import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/client.js';
import { signUpReminders } from '../src/db/store.js';
import { NUDGES_PER_PASS, hourReminder, nudgeUnfinishedSignUps, signUpNudge, welcomeReminder } from '../src/signUpNudge.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { lastPost, setUp, signUp, submitForm, type Stage } from './helpers/scenario.js';

/**
 * A sixth story: people who join the server and do not finish signing up. They are sent a
 * direct message ten minutes after joining, another an hour after and a last one six hours
 * after. Nobody is removed from the server for not signing up.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
const start = new Date();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ago = (ms: number) => new Date(start.getTime() - ms);
const on = (ms: number) => new Date(start.getTime() + ms);
const sentTo = () => server.dms.map((dm) => dm.userId);
const dmTo = (userId: string) => server.dms.filter((dm) => dm.userId === userId).map((dm) => dm.content);
const nothing = { welcomes: 0, hours: 0, sent: 0, unreachable: 0 };
const pass = (at: Date) => nudgeUnfinishedSignUps(guild, db, at);

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 99, podStartsAt: 3, notesInARow: 0 });
  // People who were already here when the earlier reminders came in.
  server.join('veteran', { at: ago(30 * 24 * HOUR) });
  server.join('old', { at: ago(48 * HOUR) });
  server.join('closed', { at: ago(11 * HOUR) });
  server.join('done', { at: ago(9 * HOUR) });
  server.join('half', { at: ago(8 * HOUR) });
  server.join('early', { at: ago(5 * HOUR) });
  server.join('listing-bot', { bot: true, at: ago(10 * HOUR) });
  server.join('admin', { admin: true, at: ago(10 * HOUR) });
  server.dmsClosed.add('closed');
  // One answered the form and stopped there; one finished signing up.
  await submitForm(stage, 'half', { nickname: 'Hattie', gender: 'woman' });
  await signUp(stage, 'done', { nickname: 'Amber Fox', gender: 'woman' });
  // One had the six-hour reminder before the earlier ones existed.
  await db.query('insert into intake_nudges (guild_id, user_id, nudged_at, reached) values ($1, $2, $3, true)', [server.id, 'old', ago(40 * HOUR)]);
});
after(() => db.close());

test('everyone already here who has not signed up is welcomed and told how to sign up', async () => {
  assert.deepEqual(await pass(start), { ...nothing, welcomes: 4, unreachable: 1 });
  // Whoever has waited longest goes first. The bot, the staff account and the person who signed up are left alone.
  assert.deepEqual(sentTo(), ['veteran', 'old', 'half', 'early']);
  assert.equal(dmTo('veteran')[0], welcomeReminder('Test server', stage.intake.id));
  assert.match(dmTo('veteran')[0] ?? '', /^Hi, welcome to \*\*Test server\*\*! To join a pod, press \*\*Get started\*\* in <#\d+>\. It takes about two minutes.*a picture\.$/);
  assert.doesNotMatch(dmTo('veteran')[0] ?? '', /voice note|removed/);
  // Someone who answered the questions is told how close they are.
  assert.match(dmTo('half')[0] ?? '', /^Hi! You are nearly there in \*\*Test server\*\*: you answered the questions\. Press \*\*Get started\*\*/);
  assert.equal(
    lastPost(stage.staff),
    'Sign-up reminders sent by direct message: 4 welcomes (10 minutes after joining). 1 person could not be reached, because their direct messages are closed.',
  );
});

test('someone who joins now is welcomed ten minutes later, and nobody gets two messages close together', async () => {
  server.join('fresh', { at: start });
  assert.deepEqual(await pass(on(9 * MINUTE)), nothing);
  assert.deepEqual(await pass(on(10 * MINUTE)), { ...nothing, welcomes: 1 });
  assert.deepEqual(sentTo().slice(-1), ['fresh']);
  assert.deepEqual(await pass(on(20 * MINUTE)), nothing, 'the others were messaged under 45 minutes ago');
  assert.deepEqual(await pass(on(44 * MINUTE)), nothing);
});

test('an hour after joining comes a nudge, unless they have had the six-hour reminder already', async () => {
  // Those who joined over an hour ago get it 45 minutes after their welcome. "old" had the six-hour one, long ago.
  assert.deepEqual(await pass(on(46 * MINUTE)), { ...nothing, hours: 3 });
  assert.deepEqual(sentTo().slice(-3), ['veteran', 'half', 'early']);
  assert.equal(dmTo('veteran')[1], hourReminder('Test server', stage.intake.id));
  assert.match(dmTo('veteran')[1] ?? '', /^Just a nudge from \*\*Test server\*\*: people are waiting to meet you in a pod\./);
  assert.equal(dmTo('old').length, 1, 'only the welcome');
  assert.equal(lastPost(stage.staff), 'Sign-up reminders sent by direct message: 3 at 1 hour.');

  assert.deepEqual(await pass(on(58 * MINUTE)), nothing);
  assert.deepEqual(await pass(on(60 * MINUTE)), { ...nothing, hours: 1 });
  assert.deepEqual(sentTo().slice(-1), ['fresh']);
});

test('six hours after joining comes the last reminder', async () => {
  assert.deepEqual(await pass(on(91 * MINUTE)), { ...nothing, sent: 3 });
  assert.deepEqual(sentTo().slice(-3), ['veteran', 'half', 'early']);
  assert.equal(dmTo('early')[2], signUpNudge('Test server', stage.intake.id));
  assert.match(dmTo('early')[2] ?? '', /a little while ago.*This is the last reminder you will get\./s);
  assert.match(dmTo('half')[2] ?? '', /nearly there.*All that is left is to pick a picture/s);

  assert.deepEqual(await pass(on(5 * HOUR + 58 * MINUTE)), nothing);
  assert.deepEqual(await pass(on(6 * HOUR)), { ...nothing, sent: 1 });
  assert.deepEqual(dmTo('fresh').length, 3);
  assert.deepEqual(await pass(on(12 * HOUR)), nothing, 'each reminder is sent once');
});

test('someone who signs up within ten minutes is never messaged', async () => {
  server.join('quick', { at: on(13 * HOUR) });
  await signUp(stage, 'quick', { nickname: 'Blue Heron', gender: 'woman' });
  assert.deepEqual(await pass(on(14 * HOUR)), nothing);
  assert.equal(dmTo('quick').length, 0);
});

test('nobody is removed from the server for not signing up, however long it has been', async () => {
  assert.deepEqual(await pass(on(30 * 24 * HOUR)), nothing, 'and nothing more is sent after the last reminder');
  assert.deepEqual(server.kicked, []);
  for (const userId of ['veteran', 'old', 'closed', 'half', 'early', 'fresh']) assert.ok(server.people.has(userId), `${userId} is still here`);
});

test('a backlog is worked through a few at a time, and waits if Discord says the bot is going too fast', async () => {
  const crowd = Array.from({ length: NUDGES_PER_PASS + 2 }, (_, index) => `crowd-${index}`);
  for (const [index, userId] of crowd.entries()) server.join(userId, { at: on(800 * HOUR + index * 1000) });
  const later = on(800 * HOUR + 15 * MINUTE);
  const before = server.dms.length;

  server.dmsTooFast = true;
  assert.deepEqual(await pass(later), nothing);
  assert.equal(server.dms.length, before);
  assert.equal((await signUpReminders(db, server.id)).has('crowd-0'), false, 'nobody is marked as reminded when nothing was sent');

  server.dmsTooFast = false;
  assert.deepEqual(await pass(later), { ...nothing, welcomes: NUDGES_PER_PASS });
  assert.deepEqual(sentTo().slice(before), crowd.slice(0, NUDGES_PER_PASS), 'the longest-waiting first');
  assert.deepEqual(await pass(later), { ...nothing, welcomes: 2 });
  assert.deepEqual(await pass(later), nothing);
});
