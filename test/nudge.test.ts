import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/client.js';
import { memberByUser, signUpReminders } from '../src/db/store.js';
import { NUDGES_PER_PASS, lastCall, nudgeUnfinishedSignUps, signUpNudge } from '../src/signUpNudge.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { lastPost, podRoomOf, setUp, signUp, submitForm, type Stage } from './helpers/scenario.js';

/**
 * A sixth story: people who join the server and do not finish signing up. They get a reminder
 * by direct message after six hours and a last one after two days, and after three days they
 * are removed from the server.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
const start = new Date();
const HOUR = 3_600_000;
const hoursAgo = (hours: number) => new Date(start.getTime() - hours * HOUR);
const hoursOn = (hours: number) => new Date(start.getTime() + hours * HOUR);
const sentTo = () => server.dms.map((dm) => dm.userId);
const nothing = { sent: 0, lastCalls: 0, unreachable: 0, removed: 0 };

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
  // Someone who joined a month ago and never signed up, from before there was any deadline.
  server.join('veteran', { at: hoursAgo(30 * 24) });
  server.dmsClosed.add('closed');
  // One answered the form and stopped there; one finished signing up.
  await submitForm(stage, 'half', { nickname: 'Hattie', gender: 'woman' });
  await signUp(stage, 'done', { nickname: 'Amber Fox', gender: 'woman' });
});
after(() => db.close());

test('six hours after joining, anyone who has not finished signing up gets one kind direct message', async () => {
  const tally = await nudgeUnfinishedSignUps(guild, db, start);
  // Nobody is removed, however long ago they joined: the three days are not counted from before the rule came in.
  assert.deepEqual(tally, { sent: 3, lastCalls: 0, unreachable: 1, removed: 0 });
  // Whoever has waited longest is messaged first. The bot, the staff account, the person who
  // signed up and the one who joined five hours ago are all left alone.
  assert.deepEqual(sentTo(), ['veteran', 'half', 'late']);

  const [, toHalf, toLate] = server.dms;
  assert.equal(toLate?.content, signUpNudge('Test server', stage.intake.id, false));
  assert.match(
    toLate?.content ?? '',
    new RegExp(`^Hi! You joined \\*\\*Test server\\*\\* a little while ago.*Get started\\*\\* in <#${stage.intake.id}>.*within 3 days of joining is removed.*no problem at all`, 's'),
  );
  // Someone who answered the questions is told how close they are.
  assert.match(toHalf?.content ?? '', /nearly there.*pick a picture and record a short voice note to say hello.*carry on where you left off/s);

  assert.equal(
    lastPost(stage.staff),
    'Reminded 3 people by direct message to finish signing up. 1 person could not be reached, because their direct messages are closed.',
  );
});

test('nobody is sent the same reminder twice, including someone whose direct messages are closed', async () => {
  const staffPosts = stage.staff.visible.length;
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, hoursOn(0.5)), nothing);
  assert.deepEqual(sentTo(), ['veteran', 'half', 'late']);
  assert.equal(stage.staff.visible.length, staffPosts, 'and staff are not told when nothing was sent');
  assert.deepEqual([...(await signUpReminders(db, server.id)).keys()].sort(), ['closed', 'half', 'late', 'veteran']);

  // The person who joined five hours ago is reminded once their six hours are up.
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, hoursOn(2)), { ...nothing, sent: 1 });
  assert.deepEqual(sentTo(), ['veteran', 'half', 'late', 'early']);
  assert.equal(lastPost(stage.staff), 'Reminded 1 person by direct message to finish signing up.');
});

test('someone who signs up within six hours is never messaged', async () => {
  server.join('quick', { at: hoursOn(2) });
  await signUp(stage, 'quick', { nickname: 'Blue Heron', gender: 'woman' });
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, hoursOn(12)), nothing);
});

test('after two days they get a last reminder, which says they will be removed the next day', async () => {
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, hoursOn(47)), nothing);
  const before = server.dms.length;
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, hoursOn(49)), { ...nothing, lastCalls: 4, unreachable: 1 });
  assert.deepEqual(sentTo().slice(before).sort(), ['early', 'half', 'late', 'veteran']);
  assert.equal(server.dms.at(-1)?.content, lastCall('Test server', stage.intake.id));
  assert.match(server.dms.at(-1)?.content ?? '', /^Last reminder from \*\*Test server\*\*: you have not signed up yet, and tomorrow you will be removed from the server\./);
  assert.equal(
    lastPost(stage.staff),
    'Sent 4 people a last reminder: they are removed tomorrow if they have not signed up. 1 person could not be reached, because their direct messages are closed.',
  );
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, hoursOn(55)), nothing, 'the last reminder is sent once');
});

test('after three days whoever has still not signed up is removed from the server, and nobody else', async () => {
  // One of them signs up in time, all the way through, and stays.
  await signUp(stage, 'half', { nickname: 'Hattie', gender: 'woman' }, { hello: true });
  // The bot is not able to remove one of them, as when their role is above its own.
  server.unkickable.add('late');
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, hoursOn(71)), nothing, 'not before the three days are up');

  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, hoursOn(73)), { ...nothing, removed: 3 });
  assert.deepEqual([...server.kicked].sort(), ['closed', 'early', 'veteran']);
  for (const userId of ['half', 'done', 'quick', 'admin', 'listing-bot', 'late']) assert.ok(server.people.has(userId), `${userId} is still here`);
  assert.equal((await memberByUser(db, server.id, 'half'))?.signedUp, true);
  assert.equal(
    lastPost(stage.staff),
    'Removed 3 people from the server who had not signed up within 3 days. Some people who are due to be removed could not be. ' +
      'The bot cannot remove that person from the server. It needs the Kick Members permission and a role above theirs.',
  );

  // Once the bot is able to, the last of them goes too.
  server.unkickable.delete('late');
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, hoursOn(74)), { ...nothing, removed: 1 });
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, hoursOn(75)), nothing);
});

test('someone removed part-way through signing up has their rooms taken away, and can come back and start again', async () => {
  server.join('partway', { at: hoursOn(80) });
  // They got as far as their rooms, and never recorded the hello.
  await signUp(stage, 'partway', { nickname: 'Pat', gender: 'woman' }, { hello: false, stopBeforeHello: true });
  const room = await podRoomOf(stage, 'partway');
  assert.equal((await memberByUser(db, server.id, 'partway'))?.signedUp, false);

  await nudgeUnfinishedSignUps(guild, db, hoursOn(87));
  await nudgeUnfinishedSignUps(guild, db, hoursOn(129));
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, hoursOn(153)), { ...nothing, removed: 1 });
  assert.equal(room.deleted, true);
  assert.ok(server.kicked.includes('partway'));
});

test('a backlog is worked through a few at a time, and waits if Discord says the bot is going too fast', async () => {
  const crowd = Array.from({ length: NUDGES_PER_PASS + 2 }, (_, index) => `crowd-${index}`);
  for (const [index, userId] of crowd.entries()) server.join(userId, { at: hoursOn(200 + index / 100) });
  const later = hoursOn(212);
  const before = server.dms.length;

  server.dmsTooFast = true;
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, later), nothing);
  assert.equal(server.dms.length, before);
  assert.equal((await signUpReminders(db, server.id)).has('crowd-0'), false, 'nobody is marked as reminded when nothing was sent');

  server.dmsTooFast = false;
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, later), { ...nothing, sent: NUDGES_PER_PASS });
  assert.deepEqual(sentTo().slice(before), crowd.slice(0, NUDGES_PER_PASS), 'the longest-waiting first');
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, later), { ...nothing, sent: 2 });
  assert.deepEqual(await nudgeUnfinishedSignUps(guild, db, later), nothing);
});
