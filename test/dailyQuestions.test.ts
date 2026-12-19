import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/client.js';
import { addDailyPrompts, dailyPrompts, memberByUser, openSeat } from '../src/db/store.js';
import { DAILY_QUESTIONS_19_DEC, runOneTimeTasks } from '../src/oneTime.js';
import { promptTime, sendDailyPrompts } from '../src/prompts.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { lastPost, podRoomOf, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * The 15 daily questions staff asked for on 19 December. The bot loads them once, when it next
 * starts: they go to the top of the prompt list, pod 522 is sent the first straight away, and
 * from then on every pod gets the next one at the daily hour.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
const TASK = 'daily-questions-19-dec';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const start = new Date();
const PROMPT_HOUR = start.getUTCHours();
const promptDay = (days: number) => new Date(promptTime(start, PROMPT_HOUR).getTime() + days * DAY);

const podOf = async (userId: string) => (await openSeat(db, (await memberByUser(db, server.id, userId))?.id ?? 0))?.podId ?? 0;
// The question that was on the list already keeps the wording it had.
const loaded = DAILY_QUESTIONS_19_DEC.map((body) => (body === 'What’s your go-to comfort meal?' ? "What's your go-to comfort meal?" : body));
const list = async () => (await dailyPrompts(db, server.id)).map((prompt) => prompt.body);
const prompted = async (userId: string) =>
  (await podRoomOf(stage, userId)).visible.flatMap((post) => post.content.match(/\*\*Today’s prompt:\*\* (.*)/)?.[1] ?? []);

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 3, podStartsAt: 3, promptHourUtc: PROMPT_HOUR });
  for (const userId of ['a', 'b', 'c', 'd', 'e', 'f']) server.join(userId);
  // The list as staff had it, with one of the new questions already on it, typed with a straight quote.
  await addDailyPrompts(db, server.id, [{ body: 'An old prompt', example: null }, { body: "What's your go-to comfort meal?", example: null }], null, 'admin');
  // Two pods, each sent the old first prompt when it opened. One is pod 522.
  for (const [userId, nickname] of Object.entries({ a: 'Amber', b: 'Blue', c: 'Coral', d: 'Dusty', e: 'Ember', f: 'Fern' })) {
    await signUp(stage, userId, { nickname, gender: 'woman' });
  }
  await db.query("update pods set name = case when id = $1 then '522' else 'other-' || id end where guild_id = $2", [await podOf('a'), server.id]);
});
after(() => db.close());

test('the questions go to the top of the list once, and pod 522 gets the first straight away', async () => {
  assert.deepEqual(await prompted('a'), ['An old prompt']);
  assert.deepEqual(await runOneTimeTasks(guild, db, new Date(), [TASK]), [TASK]);

  // In order at the top, with the old list after them, and the one already there moved up, not added twice.
  const questions = loaded;
  assert.equal(questions.length, 15);
  assert.notDeepEqual(loaded, DAILY_QUESTIONS_19_DEC);
  assert.deepEqual(await list(), [...questions, 'An old prompt']);
  assert.match(
    lastPost(stage.staff),
    /^\*\*Loaded the 15 daily questions\*\* as prompts 1 to 15, ahead of the rest of the list\. 1 of them were on the list already and were moved up, not added twice\. Each pod gets the next one it has not had every day at <t:\d+:t>; a pod that opens later starts at question 1\.\nQuestion 1 went to Pod 522 just now and reached 3 rooms: “What’s the worst job you’ve ever had\?” The next one goes out <t:\d+:F>\.$/,
  );
  // Pod 522 has it, with each member mentioned; the other pod waits for the daily hour.
  for (const userId of ['a', 'b', 'c']) {
    assert.equal(lastPost(await podRoomOf(stage, userId)), `<@${userId}> **Today’s prompt:** What’s the worst job you’ve ever had?`);
  }
  assert.deepEqual(await prompted('d'), ['An old prompt']);
  assert.deepEqual(await runOneTimeTasks(guild, db, new Date(), [TASK]), [], 'never loaded twice');

  // Nothing more today, even at the next look.
  await sendDailyPrompts(guild, db, new Date());
  assert.deepEqual(await prompted('a'), ['An old prompt', questions[0]]);
});

test('from the next day each pod gets the next question at the daily hour, one a day', async () => {
  const questions = loaded;
  await sendDailyPrompts(guild, db, promptDay(1));
  assert.deepEqual(await prompted('a'), ['An old prompt', questions[0], questions[1]]);
  assert.deepEqual(await prompted('d'), ['An old prompt', questions[0]]);
  for (let day = 2; day <= 14; day += 1) await sendDailyPrompts(guild, db, promptDay(day));
  // Pod 522 has had all 15 by day 14, its question 15; the other pod is a day behind.
  assert.deepEqual(await prompted('a'), ['An old prompt', ...questions]);
  assert.deepEqual(await prompted('d'), ['An old prompt', ...questions.slice(0, 14)]);
});

test('without pod 522 open, the questions are still loaded and staff are told nothing was sent', async () => {
  await db.query(`delete from one_time_tasks where name = '${TASK}'`);
  await db.query("update pods set name = 'renamed' where name = '522'");
  assert.deepEqual(await runOneTimeTasks(guild, db, new Date(), [TASK]), [TASK]);
  assert.deepEqual(await list(), [...loaded, 'An old prompt'], 'nothing added twice');
  assert.match(lastPost(stage.staff), /15 of them were on the list already .*\nPod 522 is not open, so nothing was sent straight away\.$/s);
});
