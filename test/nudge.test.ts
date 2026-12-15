import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/client.js';
import { memberByUser, signUpReminders } from '../src/db/store.js';
import { NUDGES_PER_PASS, hourReminder, lastCall, nudgeUnfinishedSignUps, signUpNudge, welcomeReminder } from '../src/signUpNudge.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { lastPost, podRoomOf, setUp, signUp, submitForm, type Stage } from './helpers/scenario.js';

/**
 * A sixth story: people who join the server and do not finish signing up. They are sent a
 * direct message ten minutes after joining, another an hour after and another six hours after,
 * then a last one after two days, and after three days they are removed from the server.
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
const nothing = { welcomes: 0, hours: 0, sent: 0, lastCalls: 0, unreachable: 0, removed: 0 };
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
  assert.match(dmTo('veteran')[0] ?? '', /^Hi, welcome to \*\*Test server\*\*! To join a pod, press \*\*Get started\*\* in <#\d+>\. It takes about two minutes.*recorded on your phone\.$/);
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

test('six hours after joining comes the reminder that says how long they have', async () => {
  assert.deepEqual(await pass(on(91 * MINUTE)), { ...nothing, sent: 3 });
  assert.deepEqual(sentTo().slice(-3), ['veteran', 'half', 'early']);
  assert.equal(dmTo('early')[2], signUpNudge('Test server', stage.intake.id));
  assert.match(dmTo('early')[2] ?? '', /a little while ago.*within 3 days of joining is removed/s);
  assert.match(dmTo('half')[2] ?? '', /nearly there.*pick a picture and record a short voice note to say hello.*within 3 days/s);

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

test('after two days they get a last reminder, which says they will be removed the next day', async () => {
  assert.deepEqual(await pass(on(47 * HOUR)), nothing);
  assert.deepEqual(await pass(on(49 * HOUR)), { ...nothing, lastCalls: 4, unreachable: 1 });
  assert.deepEqual(await pass(on(49 * HOUR + 2 * MINUTE)), { ...nothing, lastCalls: 1 }, 'a few at a time');
  assert.equal(server.dms.at(-1)?.content, lastCall('Test server', stage.intake.id));
  assert.match(server.dms.at(-1)?.content ?? '', /^Last reminder from \*\*Test server\*\*: you have not signed up yet, and tomorrow you will be removed from the server\./);
  assert.deepEqual(await pass(on(55 * HOUR)), nothing, 'the last reminder is sent once');
});

test('after three days whoever has still not signed up is removed from the server, and nobody else', async () => {
  // One of them signs up in time, all the way through, and stays.
  await signUp(stage, 'half', { nickname: 'Hattie', gender: 'woman' }, { hello: true });
  // The bot is not able to remove one of them, as when their role is above its own.
  server.unkickable.add('early');
  assert.deepEqual(await pass(on(71 * HOUR)), nothing, 'not before the three days are up');

  assert.deepEqual(await pass(on(73 * HOUR)), { ...nothing, removed: 4 });
  assert.deepEqual([...server.kicked].sort(), ['closed', 'fresh', 'old', 'veteran']);
  for (const userId of ['half', 'done', 'quick', 'admin', 'listing-bot', 'early']) assert.ok(server.people.has(userId), `${userId} is still here`);
  assert.equal((await memberByUser(db, server.id, 'half'))?.signedUp, true);
  assert.equal(
    lastPost(stage.staff),
    'Removed 4 people from the server who had not signed up within 3 days. Some people who are due to be removed could not be. ' +
      'The bot cannot remove that person from the server. It needs the Kick Members permission and a role above theirs.',
  );

  // Once the bot is able to, the last of them goes too.
  server.unkickable.delete('early');
  assert.deepEqual(await pass(on(74 * HOUR)), { ...nothing, removed: 1 });
  assert.deepEqual(await pass(on(75 * HOUR)), nothing);
});

test('someone who stops before their hello is pointed at their room, and is removed in the end like anyone', async () => {
  server.join('partway', { at: on(80 * HOUR) });
  // They got as far as their rooms, and never recorded the hello.
  await signUp(stage, 'partway', { nickname: 'Pat', gender: 'woman' }, { stopBeforeHello: true });
  const room = await podRoomOf(stage, 'partway');
  assert.equal((await memberByUser(db, server.id, 'partway'))?.signedUp, false);

  assert.deepEqual(await pass(on(80 * HOUR + 11 * MINUTE)), { ...nothing, welcomes: 1 });
  assert.equal(dmTo('partway')[0], `Hi! You are one step from joining a pod in **Test server**: record a short voice note to say hello in <#${room.id}>, on your phone, and you are in.`);
  assert.deepEqual(await pass(on(81 * HOUR + 11 * MINUTE)), { ...nothing, hours: 1 });
  assert.match(dmTo('partway')[1] ?? '', new RegExp(`your hello is the last step\\. Record a short voice note in <#${room.id}>`));

  await pass(on(129 * HOUR));
  assert.deepEqual(await pass(on(153 * HOUR)), { ...nothing, removed: 1 });
  assert.equal(room.deleted, true);
  assert.ok(server.kicked.includes('partway'));
});

test('a backlog is worked through a few at a time, and waits if Discord says the bot is going too fast', async () => {
  const crowd = Array.from({ length: NUDGES_PER_PASS + 2 }, (_, index) => `crowd-${index}`);
  for (const [index, userId] of crowd.entries()) server.join(userId, { at: on(200 * HOUR + index * 1000) });
  const later = on(200 * HOUR + 15 * MINUTE);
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
