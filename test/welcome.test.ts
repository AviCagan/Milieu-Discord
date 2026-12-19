import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ButtonInteraction, ModalSubmitInteraction } from 'discord.js';
import type { Db } from '../src/db/client.js';
import { memberByUser, openSeat, podName, podRoster } from '../src/db/store.js';
import { buildExport } from '../src/export.js';
import { runOneTimeTasks } from '../src/oneTime.js';
import { WELCOME_ANSWER, askWaitingMembers, handleWelcomeForm, handleWelcomeStart } from '../src/welcome.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { allPosts, deskOf, lastPost, podRoomOf, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * The welcome questions, and a change made once at start-up. After signing up, people find three
 * written questions at their front desk about what they want from the pilot: something to do
 * while they wait for a pod. Only staff read the answers.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;

const idOf = async (userId: string) => (await memberByUser(db, server.id, userId))?.id ?? 0;
const podOf = async (userId: string) => (await openSeat(db, await idOf(userId)))?.podId;

/** Press "Answer" at this person's front desk, or someone else's. Returns the form's title or what they were told. */
async function pressAnswer(userId: string, deskOwner = userId): Promise<string> {
  let told = '';
  await handleWelcomeStart(
    {
      customId: WELCOME_ANSWER,
      channelId: (await deskOf(stage, deskOwner)).id,
      user: { id: userId },
      reply: async (message: { content: string }) => void (told = message.content),
      showModal: async (modal: { toJSON: () => { title: string; components: unknown[] } }) => void (told = `${modal.toJSON().title} (${modal.toJSON().components.length} boxes)`),
    } as unknown as ButtonInteraction<'cached'>,
    db,
  );
  return told;
}

/** Send in the form with these answers, by question key. Returns what they were told. */
async function answer(userId: string, answers: Record<string, string>): Promise<string> {
  let told = '';
  const say = async (message: string | { content: string }) => void (told = typeof message === 'string' ? message : message.content);
  await handleWelcomeForm(
    {
      channelId: (await deskOf(stage, userId)).id,
      user: { id: userId },
      guildId: server.id,
      guild,
      fields: { getTextInputValue: (key: string) => answers[key] ?? '' },
      reply: say,
      deferReply: async () => undefined,
      editReply: say,
    } as unknown as ModalSubmitInteraction<'cached'>,
    db,
  );
  return told;
}

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 3, podStartsAt: 3, refillSeats: 0 });
  for (const userId of ['a', 'b', 'c', 'd', 'e']) server.join(userId);
});
after(() => db.close());

test('someone who signs up finds three questions at their front desk, which only staff will read', async () => {
  await signUp(stage, 'a', { nickname: 'Amber', gender: 'woman' });
  const desk = await deskOf(stage, 'a');
  assert.equal(
    lastPost(desk),
    '<@a> **Three quick questions**, something to do while you wait for your pod. Only staff read your answers; your pod never sees them.\n' +
      '1. What are you hoping to get out of this?\n2. What would keep you coming back to your pod?\n3. How did you hear about us?\n' +
      'Press **Answer** to write your answers. Skip any you like.',
  );
  assert.deepEqual(desk.visible.at(-1)?.buttons, ['Answer']);
  assert.equal(await pressAnswer('a'), 'Three quick questions (3 boxes)');
  assert.match(await pressAnswer('b', 'a'), /Only the member this front desk belongs to/);
});

test('their answers are kept, staff see them, and the waiting room stops pointing at the questions', async () => {
  assert.match(lastPost(await podRoomOf(stage, 'a')), /three quick questions for you at your front desk/);
  assert.match(await answer('a', {}), /Nothing was written, so nothing was saved/);
  const told = await answer('a', { hoping_for: 'To feel less alone in the evenings.\nAnd to laugh a bit.', heard_about_us: 'A friend on Reddit' });
  assert.match(told, /^Thank you\./);
  assert.equal(
    lastPost(stage.staff),
    '**Amber** answered the welcome questions:\n**What are you hoping to get out of this?**\n> To feel less alone in the evenings.\n> And to laugh a bit.\n' +
      '**How did you hear about us?**\n> A friend on Reddit',
  );
  assert.doesNotMatch(lastPost(await podRoomOf(stage, 'a')), /three quick questions/);
  assert.equal((await memberByUser(db, server.id, 'a'))?.welcomeAnswered, true);

  // Answering again replaces what they said. The answers are in the members spreadsheet.
  await answer('a', { hoping_for: 'Company.' });
  const { members } = await buildExport(db, server.id);
  const [header, row] = members.trim().split('\r\n');
  assert.ok(header?.endsWith('hoping_for,keep_coming_back,heard_about_us'));
  assert.ok(row?.endsWith('Company.,,A friend on Reddit'));
});

test('people already waiting who were never asked are asked once, and nobody is asked twice', async () => {
  // As if they signed up before the questions existed.
  await signUp(stage, 'b', { nickname: 'Blue', gender: 'woman' });
  await db.query("update members set welcome_asked_at = null where user_id = 'b'");
  const posts = (await deskOf(stage, 'b')).visible.length;
  assert.equal(await askWaitingMembers(guild, db), 1, 'Blue, and not Amber, who has answered');
  assert.equal((await deskOf(stage, 'b')).visible.length, posts + 1);
  assert.equal(await askWaitingMembers(guild, db), 0);
});

test('a regroup asked for once runs by itself at start-up, keeping pod 522, and never again', async () => {
  await signUp(stage, 'c', { nickname: 'Coral', gender: 'woman' });
  const pod = (await podOf('a')) ?? 0;
  assert.ok(pod > 0);
  // Without a pod 522 open, nothing is changed and staff are told.
  assert.deepEqual(await runOneTimeTasks(guild, db, new Date(), ['regroup-keep-522']), ['regroup-keep-522']);
  assert.match(lastPost(stage.staff), /^The regroup that was asked for did not run\. There is no open pod 522\. .* Run `\/pilot regroup` to do it yourself\./);
  assert.equal(await podOf('a'), pod);
  assert.deepEqual(await runOneTimeTasks(guild, db, new Date(), ['regroup-keep-522']), [], 'it is not tried again');
});

test('when pod 522 is open, it is kept and every other pod is closed', async () => {
  const other = (await podOf('a')) ?? 0;
  // Pod 522 and its members, made as the live server has it.
  await signUp(stage, 'd', { nickname: 'Dusty', gender: 'woman' });
  await signUp(stage, 'e', { nickname: 'Ember', gender: 'woman' });
  const [{ id: keptPod } = { id: 0 }] = await db.query<{ id: number }>(
    "insert into pods (guild_id, gender_recipe, age_recipe, size, name, filled_at) values ($1, 'women', 'any', 3, '522', now()) returning id",
    [server.id],
  );
  for (const userId of ['d', 'e']) await db.query('insert into seats (pod_id, member_id) values ($1, $2)', [keptPod, await idOf(userId)]);
  await db.query("delete from one_time_tasks where name = 'regroup-keep-522'");

  assert.deepEqual(await runOneTimeTasks(guild, db, new Date(), ['regroup-keep-522']), ['regroup-keep-522']);
  assert.match(lastPost(stage.staff), /^\*\*Regrouped, as asked\.\*\*\n\*\*Pod 522 stays as it is\*\*, with \*\*Dusty\*\*, \*\*Ember\*\*\./);
  assert.equal(await podName(db, keptPod), '522');
  assert.deepEqual((await podRoster(db, keptPod)).map((mate) => mate.nickname).sort(), ['Dusty', 'Ember']);
  for (const userId of ['a', 'b', 'c']) {
    assert.equal(await podOf(userId), undefined, `${userId} is back in a waiting room`);
    assert.match(allPosts(await deskOf(stage, userId)), /We are regrouping the pods/);
  }
  assert.ok(other !== keptPod);
});
