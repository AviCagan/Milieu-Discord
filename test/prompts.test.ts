import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/client.js';
import {
  claimDailyPrompt,
  dailyPrompts,
  editDailyPrompt,
  memberByUser,
  moveDailyPrompt,
  nextDailyPrompt,
  openSeat,
  podName,
  promptProgress,
  removeDailyPrompt,
  wipeGuild,
} from '../src/db/store.js';
import { handleLeave } from '../src/members.js';
import { settlePods } from '../src/placement.js';
import { addToPromptList, MAX_PROMPT_LENGTH, parsePromptLines, renderPromptList } from '../src/promptList.js';
import { sendDailyPrompts } from '../src/prompts.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { allPosts, lastPost, podRoomOf, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * The daily prompt list, in pods of three. Staff keep one ordered list. A pod gets the first
 * prompt on it when it opens and the next one every day after, so a pod that opens a day
 * later is a day behind. Staff add to the list and reorder it while pods are part-way through.
 * Time is moved by hand: each pass is told what time it is.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
let start: Date;
let podA: number;
let podB: number;

const NAMES: Record<string, string> = {
  a: 'Amber Fox',
  b: 'Blue Heron',
  c: 'Coral Finch',
  d: 'Dusty Owl',
  e: 'Ember Wolf',
  f: 'Fern Otter',
};
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const later = (ms: number) => new Date(start.getTime() + ms);

const idOf = async (userId: string) => (await memberByUser(db, server.id, userId))?.id ?? 0;
const podOf = async (userId: string) => (await openSeat(db, await idOf(userId)))?.podId;
const join = (userId: string) => signUp(stage, userId, { nickname: NAMES[userId] ?? userId, gender: 'woman' });
const list = async () => (await dailyPrompts(db, server.id)).map((prompt) => prompt.body);
const add = (bodies: string[], position: number | null = null, now: Date = new Date()) =>
  addToPromptList(db, server.id, bodies, position, 'admin', now);
/** The prompts from the list that have arrived in this person's room, oldest first. */
const prompted = async (userId: string) =>
  (await podRoomOf(stage, userId)).visible.flatMap((post) => post.content.match(/\*\*Today’s prompt:\*\* (.*)$/)?.[1] ?? []);

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 3, podStartsAt: 3 });
  for (const userId of Object.keys(NAMES)) server.join(userId);
});
after(() => db.close());

test('staff build the list: several at once, one at a chosen place, moved, reworded and removed', async () => {
  const other = 'another-server';
  const told = await addToPromptList(db, other, parsePromptLines('1. First\n\n- Second\n  3) Third  \nFourth'), null, 'admin', new Date());
  assert.match(told, /^Added 4 prompts, as 1 to 4\./);
  assert.match(told, /\*\*1\.\*\* First\n\*\*2\.\*\* Second\n\*\*3\.\*\* Third\n\*\*4\.\*\* Fourth/, 'the answer shows the list as it now stands');
  const bodies = async () => (await dailyPrompts(db, other)).map((prompt) => `${prompt.position} ${prompt.body}`);

  assert.match(await addToPromptList(db, other, ['Opener'], 1, 'admin', new Date()), /^Added as prompt 1: “Opener”/);
  assert.match(await addToPromptList(db, other, ['Closer'], 99, 'admin', new Date()), /^Added as prompt 6: /, 'a place past the end means the end');
  assert.deepEqual(await bodies(), ['1 Opener', '2 First', '3 Second', '4 Third', '5 Fourth', '6 Closer']);

  assert.equal((await moveDailyPrompt(db, other, 6, 2))?.body, 'Closer');
  assert.deepEqual(await bodies(), ['1 Opener', '2 Closer', '3 First', '4 Second', '5 Third', '6 Fourth']);
  assert.equal((await moveDailyPrompt(db, other, 1, 4))?.position, 4);
  assert.deepEqual(await bodies(), ['1 Closer', '2 First', '3 Second', '4 Opener', '5 Third', '6 Fourth']);
  assert.equal(await moveDailyPrompt(db, other, 9, 1), undefined, 'there is no ninth prompt');

  assert.equal((await editDailyPrompt(db, other, 2, 'First, reworded'))?.body, 'First');
  assert.equal((await removeDailyPrompt(db, other, 3, new Date()))?.body, 'Second');
  assert.equal(await removeDailyPrompt(db, other, 9, new Date()), undefined);
  assert.deepEqual(await bodies(), ['1 Closer', '2 First, reworded', '3 Opener', '4 Third', '5 Fourth'], 'the numbers close up');

  assert.match(await addToPromptList(db, other, [], null, 'admin', new Date()), /Nothing was added/);
  assert.match(await addToPromptList(db, other, ['ok', 'x'.repeat(MAX_PROMPT_LENGTH + 1)], null, 'admin', new Date()), /Line 2 is longer/);
  assert.equal((await dailyPrompts(db, other)).length, 5, 'a list with one prompt too long adds none of them');
  assert.deepEqual(await list(), [], "another server's list is its own");
  assert.match(renderPromptList([], [], new Date()), /The daily prompt list is empty/);
});

test('a pod gets the first prompt on the list the moment it opens, and people who are waiting get none', async () => {
  await add(['One', 'Two', 'Three']);
  for (const userId of ['a', 'b', 'c']) await join(userId);
  podA = (await podOf('a')) ?? 0;
  start = new Date();

  for (const userId of ['a', 'b', 'c']) {
    const room = await podRoomOf(stage, userId);
    assert.match(allPosts(room), new RegExp(`<@${userId}> \\*\\*Your pod is open\\.\\*\\* Say hello with a voice note, then answer today’s prompt`));
    // The opening message has already mentioned them, so the prompt under it does not.
    assert.equal(lastPost(room), '**Today’s prompt:** One');
  }
  await join('d');
  assert.deepEqual(await prompted('d'), [], 'Dusty Owl is waiting, not in a pod');
});

test('the next prompt comes a day later, mentions each member, and is sent once', async () => {
  await sendDailyPrompts(guild, db, later(23 * HOUR));
  assert.deepEqual(await prompted('a'), ['One'], 'not before a day has passed');

  await sendDailyPrompts(guild, db, later(DAY));
  for (const userId of ['a', 'b', 'c']) {
    assert.equal(lastPost(await podRoomOf(stage, userId)), `<@${userId}> **Today’s prompt:** Two`);
  }
  await sendDailyPrompts(guild, db, later(DAY));
  await sendDailyPrompts(guild, db, later(DAY + HOUR));
  assert.deepEqual(await prompted('a'), ['One', 'Two']);
  assert.deepEqual(await prompted('d'), []);
});

test('a pod that opens a day later starts at the top of the list and stays a day behind', async () => {
  await join('e');
  await join('f');
  podB = (await podOf('d')) ?? 0;
  assert.notEqual(podB, podA);
  assert.deepEqual(await prompted('d'), ['One'], 'the second pod starts with the first prompt');
  assert.deepEqual(await prompted('a'), ['One', 'Two'], 'the first pod is not sent anything when another opens');

  await sendDailyPrompts(guild, db, later(2 * DAY));
  assert.deepEqual(await prompted('a'), ['One', 'Two', 'Three']);
  assert.deepEqual(await prompted('e'), ['One', 'Two']);

  // The first pod has now had the whole list, and staff are told so once.
  const told = new RegExp(`Pod ${await podName(db, podA)} has now had every prompt on the daily list\\. Add more with \`/pilot prompts add\``);
  assert.match(lastPost(stage.staff), told);
  const notices = stage.staff.visible.length;
  await sendDailyPrompts(guild, db, later(3 * DAY));
  assert.deepEqual(await prompted('a'), ['One', 'Two', 'Three'], 'a pod that has had them all waits');
  assert.deepEqual(await prompted('e'), ['One', 'Two', 'Three']);
  assert.equal(stage.staff.visible.length, notices + 1, 'only the second pod finishing is news');
});

test('the list shows staff how far each pod has got', async () => {
  await add(['Four', 'Five']);
  await claimDailyPrompt(db, podA, (await dailyPrompts(db, server.id))[3]?.id ?? 0, later(3 * DAY + HOUR), later(2 * DAY + HOUR));
  const shown = renderPromptList(await dailyPrompts(db, server.id), await promptProgress(db, server.id), later(4 * DAY));
  assert.match(shown, /^\*\*Daily prompts\.\*\* Each pod gets one a day in this order, starting when it opens\.\n\*\*1\.\*\* One\n/);
  const due = Math.floor(later(4 * DAY + HOUR).getTime() / 1000);
  assert.match(shown, new RegExp(`Pod ${await podName(db, podA)}: had 4 of 5 · next is 5, <t:${due}:R>`));
  assert.match(shown, new RegExp(`Pod ${await podName(db, podB)}: had 3 of 5 · next is 4, due now`));
});

test('staff add to the list and reorder it part-way: each pod gets what it has not had, in the new order, and nothing twice', async () => {
  // Now: One, Two, Three, Four, Five. The first pod has had four of them, the second three.
  await add(['Fresh'], 1);
  await moveDailyPrompt(db, server.id, 6, 2);
  await editDailyPrompt(db, server.id, 3, 'One, reworded');
  await add(['Unwanted'], 3);
  await removeDailyPrompt(db, server.id, 3, new Date());
  assert.deepEqual(await list(), ['Fresh', 'Five', 'One, reworded', 'Two', 'Three', 'Four']);

  await sendDailyPrompts(guild, db, later(5 * DAY));
  await sendDailyPrompts(guild, db, later(6 * DAY));
  await sendDailyPrompts(guild, db, later(7 * DAY));
  await sendDailyPrompts(guild, db, later(8 * DAY));
  assert.deepEqual(await prompted('b'), ['One', 'Two', 'Three', 'Fresh', 'Five']);
  assert.deepEqual(await prompted('f'), ['One', 'Two', 'Three', 'Fresh', 'Five', 'Four']);
  assert.doesNotMatch(allPosts(await podRoomOf(stage, 'b')), /reworded|Unwanted/, 'a reworded prompt is not sent again, and a removed one never is');
});

test('a pod that has run out gets a new prompt as soon as staff add one', async () => {
  const told = await add(['Late'], null, later(9 * DAY));
  assert.match(told, /2 pods are due a prompt and get the next one within a minute\./);
  await sendDailyPrompts(guild, db, later(9 * DAY));
  for (const userId of ['a', 'd']) assert.equal(lastPost(await podRoomOf(stage, userId)), `<@${userId}> **Today’s prompt:** Late`);
});

test('pods that are combined carry on down the list without repeating what either has had', async () => {
  await add(['Only A has had this', 'Next for everyone']);
  const [onlyA] = (await dailyPrompts(db, server.id)).slice(-2);
  assert.ok(onlyA);
  // The first pod is a prompt ahead of the second when they are put together.
  assert.ok(await claimDailyPrompt(db, podA, onlyA.id, later(10 * DAY), later(9 * DAY)));
  assert.equal(await claimDailyPrompt(db, podA, onlyA.id, later(12 * DAY), later(11 * DAY)), false, 'a pod cannot be given the same prompt twice');

  // The first pod falls to two members and the second to one, which together make one pod.
  await handleLeave(guild, 'a', db);
  await handleLeave(guild, 'd', db);
  await handleLeave(guild, 'e', db);
  await settlePods(guild, db, 3);
  const combined = (await podOf('f')) ?? 0;
  assert.equal(await podOf('b'), combined);
  assert.ok(combined !== podA && combined !== podB);
  assert.equal((await nextDailyPrompt(db, server.id, combined))?.body, 'Next for everyone');

  const before = await prompted('f');
  await sendDailyPrompts(guild, db, later(10 * DAY + HOUR));
  assert.deepEqual(await prompted('f'), before, 'the combined pod waits a day from the last prompt either pod had');
  await sendDailyPrompts(guild, db, later(11 * DAY));
  assert.deepEqual(await prompted('f'), [...before, 'Next for everyone']);
  assert.equal((await prompted('b')).at(-1), 'Next for everyone');
});

test('a reset keeps the list and forgets how far each pod had got', async () => {
  const kept = await list();
  await wipeGuild(db, server.id);
  assert.deepEqual(await list(), kept);
  assert.deepEqual(await promptProgress(db, server.id), []);
  assert.equal((await dailyPrompts(db, 'another-server')).length, 5);
});
