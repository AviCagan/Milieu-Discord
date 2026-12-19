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
  saveSettings,
  wipeGuild,
} from '../src/db/store.js';
import { handleLeave } from '../src/members.js';
import { settlePods } from '../src/placement.js';
import { addToPromptList, MAX_PROMPT_LENGTH, parsePrompt, parsePromptLines, renderPromptList } from '../src/promptList.js';
import { nextPromptTime, promptTime, promptWindow, sendDailyPrompts } from '../src/prompts.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { allPosts, lastPost, podRoomOf, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * The daily prompt list, in pods of three. Staff keep one ordered list. Once a day, at the
 * hour staff have set, every pod gets the first prompt on it that the pod has not had, so a
 * pod that opens a day later is a day behind. Staff add to the list and reorder it while pods
 * are part-way through. Time is moved by hand: each pass is told what time it is.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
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
// The day's prompt goes out at the hour this story starts in, so today's has just gone.
const start = new Date();
const PROMPT_HOUR = start.getUTCHours();
/** The time the prompts go out, this many days from now. Day 0 is today's, which pods opening now have missed. */
const promptDay = (days: number) => new Date(promptTime(start, PROMPT_HOUR).getTime() + days * DAY);

const idOf = async (userId: string) => (await memberByUser(db, server.id, userId))?.id ?? 0;
const podOf = async (userId: string) => (await openSeat(db, await idOf(userId)))?.podId;
const join = (userId: string) => signUp(stage, userId, { nickname: NAMES[userId] ?? userId, gender: 'woman' });
const list = async () => (await dailyPrompts(db, server.id)).map((prompt) => prompt.body);
const add = (bodies: string[], position: number | null = null, now: Date = new Date()) =>
  addToPromptList(db, server.id, bodies, position, 'admin', now);
/** The prompts from the list that have arrived in this person's room, oldest first. */
const prompted = async (userId: string) =>
  (await podRoomOf(stage, userId)).visible.flatMap((post) => post.content.match(/\*\*Today’s prompt:\*\* (.*)/)?.[1] ?? []);

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 3, podStartsAt: 3, promptHourUtc: PROMPT_HOUR });
  for (const userId of Object.keys(NAMES)) server.join(userId);
});
after(() => db.close());

test('the day’s prompt time is today at the set hour, or yesterday’s if that has not come yet', () => {
  const noon = new Date('2026-12-10T12:00:00Z');
  assert.equal(promptTime(noon, 10).toISOString(), '2026-12-10T10:00:00.000Z');
  assert.equal(promptTime(noon, 12).toISOString(), '2026-12-10T12:00:00.000Z');
  assert.equal(promptTime(noon, 15).toISOString(), '2026-12-09T15:00:00.000Z');
  assert.equal(nextPromptTime(noon, 15).toISOString(), '2026-12-10T15:00:00.000Z');
  assert.equal(nextPromptTime(noon, 10).toISOString(), '2026-12-11T10:00:00.000Z');
});

test('staff build the list: several at once, one at a chosen place, moved, reworded and removed', async () => {
  const other = 'another-server';
  const told = await addToPromptList(db, other, parsePromptLines('1. First\n\n- Second | Mine was a quiet one.\n  3) Third  \nFourth'), null, 'admin', new Date());
  assert.match(told, /^Added 4 prompts, as 1 to 4\./);
  assert.match(
    told,
    /\*\*1\.\*\* First\n\*\*2\.\*\* Second · e\.g\. “Mine was a quiet one\.”\n\*\*3\.\*\* Third\n\*\*4\.\*\* Fourth/,
    'the answer shows the list as it now stands, with any example',
  );
  assert.deepEqual(parsePrompt('A food you love? | I could eat pizza every day.'), { body: 'A food you love?', example: 'I could eat pizza every day.' });
  assert.deepEqual(parsePrompt('  Just the prompt  '), { body: 'Just the prompt', example: null });
  const bodies = async () => (await dailyPrompts(db, other)).map((prompt) => `${prompt.position} ${prompt.body}`);

  assert.match(await addToPromptList(db, other, [{ body: 'Opener', example: 'Like this.' }], 1, 'admin', new Date()), /^Added as prompt 1: “Opener”/);
  assert.match(await addToPromptList(db, other, ['Closer'], 99, 'admin', new Date()), /^Added as prompt 6: /, 'a place past the end means the end');
  assert.deepEqual(await bodies(), ['1 Opener', '2 First', '3 Second', '4 Third', '5 Fourth', '6 Closer']);

  assert.equal((await moveDailyPrompt(db, other, 6, 2))?.body, 'Closer');
  assert.deepEqual(await bodies(), ['1 Opener', '2 Closer', '3 First', '4 Second', '5 Third', '6 Fourth']);
  assert.equal((await moveDailyPrompt(db, other, 1, 4))?.position, 4);
  assert.deepEqual(await bodies(), ['1 Closer', '2 First', '3 Second', '4 Opener', '5 Third', '6 Fourth']);
  assert.equal(await moveDailyPrompt(db, other, 9, 1), undefined, 'there is no ninth prompt');

  assert.equal((await editDailyPrompt(db, other, 2, 'First, reworded'))?.body, 'First');
  // Rewording keeps the example unless a new one is given.
  await editDailyPrompt(db, other, 3, 'Second, reworded');
  await editDailyPrompt(db, other, 4, 'Opener', 'Or like this.');
  assert.deepEqual((await dailyPrompts(db, other)).slice(2, 4).map((prompt) => prompt.example), ['Mine was a quiet one.', 'Or like this.']);
  assert.equal((await removeDailyPrompt(db, other, 3, new Date()))?.body, 'Second, reworded');
  assert.equal(await removeDailyPrompt(db, other, 9, new Date()), undefined);
  assert.deepEqual(await bodies(), ['1 Closer', '2 First, reworded', '3 Opener', '4 Third', '5 Fourth'], 'the numbers close up');

  assert.match(await addToPromptList(db, other, [], null, 'admin', new Date()), /Nothing was added/);
  assert.match(await addToPromptList(db, other, ['ok', 'x'.repeat(MAX_PROMPT_LENGTH + 1)], null, 'admin', new Date()), /Line 2 is longer/);
  assert.equal((await dailyPrompts(db, other)).length, 5, 'a list with one prompt too long adds none of them');
  assert.deepEqual(await list(), [], "another server's list is its own");
  assert.match(renderPromptList([], [], new Date(), 10), /The daily prompt list is empty/);
});

test('a pod gets the first prompt on the list the moment it opens, and people who are waiting get none', async () => {
  await add(['One | Mine was the first coffee.', 'Two', 'Three']);
  for (const userId of ['a', 'b', 'c']) await join(userId);
  podA = (await podOf('a')) ?? 0;
  for (const userId of ['a', 'b', 'c']) {
    const room = await podRoomOf(stage, userId);
    assert.match(allPosts(room), new RegExp(`<@${userId}> \\*\\*Your pod is open\\.\\*\\* Say hello with a voice note, then answer today’s prompt, just below\\. A new prompt arrives here every day\\.`));
    // The opening message has already mentioned them, so the prompt under it does not. The example sits under the prompt.
    assert.equal(lastPost(room), '**Today’s prompt:** One\nFor example: “Mine was the first coffee.”');
  }
  await join('d');
  assert.deepEqual(await prompted('d'), [], 'Dusty Owl is waiting, not in a pod');
});

test('the next prompt comes at the daily hour, mentions each member, and a pod gets one a day however often the bot looks', async () => {
  // The pod had its first prompt on opening, so nothing more goes out today.
  await sendDailyPrompts(guild, db, new Date());
  await sendDailyPrompts(guild, db, new Date(promptDay(1).getTime() - HOUR));
  assert.deepEqual(await prompted('a'), ['One']);

  await sendDailyPrompts(guild, db, promptDay(1));
  for (const userId of ['a', 'b', 'c']) assert.equal(lastPost(await podRoomOf(stage, userId)), `<@${userId}> **Today’s prompt:** Two`);
  await sendDailyPrompts(guild, db, promptDay(1));
  await sendDailyPrompts(guild, db, new Date(promptDay(1).getTime() + 5 * HOUR));
  await sendDailyPrompts(guild, db, new Date(promptDay(2).getTime() - 60_000));
  assert.deepEqual(await prompted('a'), ['One', 'Two']);

  // A day the bot missed is not made up: the pod carries on with the next prompt, one a day.
  await sendDailyPrompts(guild, db, new Date(promptDay(3).getTime() + HOUR));
  assert.deepEqual(await prompted('a'), ['One', 'Two', 'Three']);
  // The first pod has now had the whole list, and staff are told so.
  assert.match(lastPost(stage.staff), new RegExp(`Pod ${await podName(db, podA)} has now had every prompt on the daily list\\. Add more with \`/pilot prompts add\``));
});

test('a pod that opens just before the daily hour is not sent a second prompt within 12 hours', () => {
  // A pod's first prompt went out two hours before the daily hour.
  const firstPrompt = new Date(promptDay(1).getTime() - 2 * HOUR);
  // At the hour, a prompt sent since 12 hours before counts, so this pod is not due another.
  assert.ok(firstPrompt.getTime() >= promptWindow(promptDay(1), PROMPT_HOUR).since.getTime());
  // The next day, it is.
  assert.ok(firstPrompt.getTime() < promptWindow(promptDay(2), PROMPT_HOUR).since.getTime());
});

test('a pod that opens later starts at the top of the list and stays behind the first', async () => {
  await join('e');
  await join('f');
  podB = (await podOf('d')) ?? 0;
  assert.notEqual(podB, podA);
  assert.deepEqual(await prompted('d'), ['One'], 'the second pod starts with the first prompt, as it opens');
  assert.deepEqual(await prompted('a'), ['One', 'Two', 'Three'], 'the first pod is not sent anything when another opens');

  const notices = stage.staff.visible.length;
  await sendDailyPrompts(guild, db, promptDay(4));
  assert.deepEqual(await prompted('e'), ['One', 'Two']);
  await sendDailyPrompts(guild, db, promptDay(5));
  await sendDailyPrompts(guild, db, promptDay(6));
  assert.deepEqual(await prompted('a'), ['One', 'Two', 'Three'], 'a pod that has had them all waits');
  assert.deepEqual(await prompted('e'), ['One', 'Two', 'Three']);
  assert.equal(stage.staff.visible.length, notices + 1, 'only the second pod finishing is news');
});

test('the list shows staff when the next prompts go out and how far each pod has got', async () => {
  await add(['Four', 'Five']);
  const midday = new Date(promptDay(6).getTime() + 3 * HOUR);
  // The first pod gets its prompt for the day; the second has not had one yet.
  await claimDailyPrompt(db, podA, (await dailyPrompts(db, server.id))[3]?.id ?? 0, midday, promptDay(6));
  await db.query("update pod_prompts set sent_at = sent_at - interval '2 days' where pod_id = $1 and sent_at >= $2", [podB, promptDay(6)]);
  const shown = renderPromptList(await dailyPrompts(db, server.id), await promptProgress(db, server.id), midday, PROMPT_HOUR);
  const next = Math.floor(promptDay(7).getTime() / 1000);
  assert.ok(shown.startsWith(`**Daily prompts.** Each pod gets one a day in this order, at ${PROMPT_HOUR}:00 UTC. The next go out <t:${next}:R>.\n**1.** One · e.g. “Mine was the first coffee.”\n`));
  assert.match(shown, new RegExp(`Pod ${await podName(db, podA)}: had 4 of 5 · next is 5(\\n|$)`));
  assert.match(shown, new RegExp(`Pod ${await podName(db, podB)}: had 3 of 5 · next is 4, with the next that go out`));
});

test('staff add to the list and reorder it part-way: each pod gets what it has not had, in the new order, and nothing twice', async () => {
  // Now: One, Two, Three, Four, Five. The first pod has had four of them, the second three.
  await add(['Fresh'], 1);
  await moveDailyPrompt(db, server.id, 6, 2);
  await editDailyPrompt(db, server.id, 3, 'One, reworded');
  await add(['Unwanted'], 3);
  await removeDailyPrompt(db, server.id, 3, new Date());
  assert.deepEqual(await list(), ['Fresh', 'Five', 'One, reworded', 'Two', 'Three', 'Four']);

  for (const day of [7, 8, 9, 10]) await sendDailyPrompts(guild, db, promptDay(day));
  assert.deepEqual(await prompted('b'), ['One', 'Two', 'Three', 'Fresh', 'Five']);
  assert.deepEqual(await prompted('f'), ['One', 'Two', 'Three', 'Fresh', 'Five', 'Four']);
  assert.doesNotMatch(allPosts(await podRoomOf(stage, 'b')), /reworded|Unwanted/, 'a reworded prompt is not sent again, and a removed one never is');
});

test('a pod that has run out gets a new prompt as soon as staff add one, if it has had none that day', async () => {
  const afternoon = new Date(promptDay(11).getTime() + 4 * HOUR);
  const told = await add(['Late'], null, afternoon);
  assert.match(told, /2 pods are due a prompt and get the next one within a minute\./);
  await sendDailyPrompts(guild, db, afternoon);
  for (const userId of ['a', 'd']) assert.equal(lastPost(await podRoomOf(stage, userId)), `<@${userId}> **Today’s prompt:** Late`);

  // One added later the same day waits for the next day's time.
  await add(['Later still'], null, afternoon);
  await sendDailyPrompts(guild, db, new Date(afternoon.getTime() + HOUR));
  assert.equal((await prompted('a')).at(-1), 'Late');
});

test('staff can move the hour the prompts go out', async () => {
  await saveSettings(db, server.id, { promptHourUtc: (PROMPT_HOUR + 6) % 24 });
  const newTime = (days: number) => new Date(promptDay(days).getTime() + 6 * HOUR);
  await sendDailyPrompts(guild, db, newTime(12));
  assert.equal((await prompted('a')).at(-1), 'Later still');

  // From then on nothing goes out at the old hour, and the day's prompt goes out at the new one.
  await add(['After the move'], null, newTime(12));
  await sendDailyPrompts(guild, db, promptDay(13));
  assert.equal((await prompted('a')).at(-1), 'Later still');
  await sendDailyPrompts(guild, db, newTime(13));
  assert.equal((await prompted('a')).at(-1), 'After the move');
  assert.equal((await prompted('d')).at(-1), 'After the move');
  await saveSettings(db, server.id, { promptHourUtc: PROMPT_HOUR });
});

test('pods that are combined carry on down the list without repeating what either has had', async () => {
  await add(['Only A has had this', 'Next for everyone']);
  const [onlyA] = (await dailyPrompts(db, server.id)).slice(-2);
  assert.ok(onlyA);
  // The first pod is a prompt ahead of the second when they are put together: it has had today's.
  const today = new Date(promptDay(14).getTime() + HOUR);
  assert.ok(await claimDailyPrompt(db, podA, onlyA.id, today, promptDay(14)));
  assert.equal(await claimDailyPrompt(db, podA, onlyA.id, promptDay(16), promptDay(16)), false, 'a pod cannot be given the same prompt twice');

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
  await sendDailyPrompts(guild, db, new Date(today.getTime() + HOUR));
  assert.deepEqual(await prompted('f'), before, 'the combined pod has had a prompt today, through one of its pods');
  await sendDailyPrompts(guild, db, promptDay(15));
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
