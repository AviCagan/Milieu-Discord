import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/client.js';
import { nudgedToSignUp } from '../src/db/store.js';
import { NUDGES_PER_PASS, nudgeUnfinishedSignUps, signUpNudge } from '../src/signUpNudge.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { lastPost, setUp, signUp, submitForm, type Stage } from './helpers/scenario.js';

/** A sixth story: people who join the server and do not finish signing up get one reminder by direct message. */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
const start = new Date();
const HOUR = 3_600_000;
const hoursAgo = (hours: number) => new Date(start.getTime() - hours * HOUR);
const hoursOn = (hours: number) => new Date(start.getTime() + hours * HOUR);
const sentTo = () => server.dms.map((dm) => dm.userId);

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 99, podStartsAt: 3, notesInARow: 0 });
  server.join('early', { at: hoursAgo(5) });
  server.join('late', { at: hoursAgo(7) });
  server.join('half', { at: hoursAgo(8) });
  server.join('done', { at: hoursAgo(9) });
  server.join('listing-bot', { bot: true, at: hoursAgo(10) });
  server.join('admin', { admin: true, at: hoursAgo(10) });
  server.join('closed', { at: hoursAgo(11) });
  server.dmsClosed.add('closed');
  // One answered the form and stopped there; one finished signing up.
  await submitForm(stage, 'half', { nickname: 'Hattie', gender: 'woman' });
  await signUp(stage, 'done', { nickname: 'Amber Fox', gender: 'woman' });
});
after(() => db.close());

test('six hours after joining, anyone who has not finished signing up gets one kind direct message', async () => {
  const tally = await nudgeUnfinishedSignUps(guild, db, start);
  assert.deepEqual(tally, { sent: 2, unreachable: 1 });
  // Whoever has waited longest is messaged first. The bot, the staff account, the person who
  // signed up and the one who joined five hours ago are all left alone.
  assert.deepEqual(sentTo(), ['half', 'late']);

  const [toHalf, toLate] = server.dms;
  assert.equal(toLate?.content, signUpNudge('Test server', stage.intake.id, false));
  assert.match(toLate?.content ?? '', new RegExp(`^Hi! You joined \\*\\*Test server\\*\\* a little while ago.*Get started\\*\\* in <#${stage.intake.id}>.*no problem at all.*only reminder`, 's'));
  // Someone who answered the questions is told how close they are.
  assert.match(toHalf?.content ?? '', /nearly there.*pick a picture and record a short voice note to say hello.*carry on where you left off/s);

  assert.equal(
    lastPost(stage.staff),
    'Reminded 2 people by direct message to finish signing up. 1 could not be reached, because their direct messages are closed.',
  );
});

test('nobody is reminded twice, including someone whose direct messages are closed', async () => {
  const staffPosts = stage.staff.visible.length;
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, hoursOn(0.5)), { sent: 0, unreachable: 0 });
  assert.deepEqual(sentTo(), ['half', 'late']);
  assert.equal(stage.staff.visible.length, staffPosts, 'and staff are not told when nothing was sent');
  assert.deepEqual([...(await nudgedToSignUp(db, server.id))].sort(), ['closed', 'half', 'late']);

  // The person who joined five hours ago is reminded once their six hours are up.
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, hoursOn(2)), { sent: 1, unreachable: 0 });
  assert.deepEqual(sentTo(), ['half', 'late', 'early']);
  assert.equal(lastPost(stage.staff), 'Reminded 1 person by direct message to finish signing up.');
});

test('someone who signs up within six hours is never messaged', async () => {
  server.join('quick', { at: hoursOn(2) });
  await signUp(stage, 'quick', { nickname: 'Blue Heron', gender: 'woman' });
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, hoursOn(12)), { sent: 0, unreachable: 0 });
});

test('a backlog is worked through a few at a time, and waits if Discord says the bot is going too fast', async () => {
  const crowd = Array.from({ length: NUDGES_PER_PASS + 2 }, (_, index) => `crowd-${index}`);
  for (const [index, userId] of crowd.entries()) server.join(userId, { at: hoursOn(12 + index / 100) });
  const later = hoursOn(24);
  const before = server.dms.length;

  server.dmsTooFast = true;
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, later), { sent: 0, unreachable: 0 });
  assert.equal(server.dms.length, before);
  assert.equal((await nudgedToSignUp(db, server.id)).has('crowd-0'), false, 'nobody is marked as reminded when nothing was sent');

  server.dmsTooFast = false;
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, later), { sent: NUDGES_PER_PASS, unreachable: 0 });
  assert.deepEqual(sentTo().slice(before), crowd.slice(0, NUDGES_PER_PASS), 'the longest-waiting first');
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, later), { sent: 2, unreachable: 0 });
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, later), { sent: 0, unreachable: 0 });
});
