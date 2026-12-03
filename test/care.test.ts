import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { MessageReaction, ModalSubmitInteraction, User } from 'discord.js';
import { CHECKIN_FORM_PREFIX, EXIT_FORM, handleSurveyForm, postDueCheckins, postExitSurvey } from '../src/checkins.js';
import type { Db } from '../src/db/client.js';
import {
  closePod,
  counts,
  getGuildSettings,
  latestCheckins,
  memberByUser,
  waitingMembers,
} from '../src/db/store.js';
import { DESK_REPORT, handleReportForm, handleReportStart } from '../src/desk.js';
import { resetPodRoom } from '../src/members.js';
import { openPods } from '../src/pods.js';
import { handleRoomMessage } from '../src/relay.js';
import { BLOCK_EMOJI, REPORT_EMOJI, handleSafetyReaction } from '../src/safety.js';
import { buildDigest } from '../src/staff.js';
import { testDb } from './helpers/db.js';
import { FakeServer, type FakeRoom } from './helpers/discord.js';
import { allPosts, deskOf, heard, lastPost, podCard, podRoomOf, press, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * A third story, in one pod of three: the front desk, check-ins, the exit survey, report,
 * block and closing the pod.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
let podId: number;
const NAMES: Record<string, string> = { a: 'Amber Fox', b: 'Blue Heron', c: 'Coral Finch', z: 'Zinc Lynx' };
const DAY = 24 * 3_600_000;

async function speak(userId: string): Promise<void> {
  await handleRoomMessage(server.message(userId, await podRoomOf(stage, userId), { voiceSeconds: 10 }), db);
}

/** Submit a form from this person's front desk. Returns what they were told. */
async function submit(
  userId: string,
  customId: string,
  fields: Record<string, unknown>,
  handler: (interaction: ModalSubmitInteraction<'cached'>, db: Db) => Promise<void>,
): Promise<string> {
  const desk = await deskOf(stage, userId);
  let told = '';
  const say = async (message: { content: string }) => void (told = message.content);
  await handler(
    {
      customId,
      channelId: desk.id,
      user: { id: userId },
      guildId: server.id,
      guild,
      fields,
      isFromMessage: () => true,
      update: say,
      reply: say,
    } as unknown as ModalSubmitInteraction<'cached'>,
    db,
  );
  return told;
}

const answer = (userId: string, customId: string, value: string) =>
  submit(userId, customId, { getRadioGroup: () => value }, handleSurveyForm);

async function react(userId: string, room: FakeRoom, messageId: string, emoji: string): Promise<boolean> {
  return handleSafetyReaction(
    { emoji: { id: null, name: emoji }, message: { id: messageId, channelId: room.id } } as unknown as MessageReaction,
    { id: userId } as User,
    guild,
    db,
  );
}

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 3 });
  for (const userId of Object.keys(NAMES)) server.join(userId);
  for (const userId of ['a', 'b', 'c']) await signUp(stage, userId, { nickname: NAMES[userId] ?? userId, gender: 'man' });
  const { settings } = await getGuildSettings(db, server.id);
  podId = (await openPods(guild, db, settings, 1)).opened[0]?.podId ?? 0;
  await signUp(stage, 'z', { nickname: 'Zinc Lynx', gender: 'man' }); // on the waiting list
});
after(() => db.close());

test('the front desk offers a way to report a member, and the pod card points to it', async () => {
  const desk = await deskOf(stage, 'a');
  assert.match(allPosts(desk), /Front desk.*just you and the bot/s);
  assert.doesNotMatch(allPosts(desk), /call/i, 'calls are not offered');
  assert.match(podCard(await podRoomOf(stage, 'a'))?.content ?? '', new RegExp(`${REPORT_EMOJI} to report.*${BLOCK_EMOJI} to stop hearing.*front desk`, 's'));
});

test('a report from the front desk reaches staff with the words, and only for a current pod-mate', async () => {
  const desk = await deskOf(stage, 'a');
  assert.match((await press(stage, 'z', DESK_REPORT, handleReportStart)).told, /not in a pod yet/);

  const blue = await memberByUser(db, server.id, 'b');
  const report = (who: number | undefined) => ({
    getStringSelectValues: () => [String(who)],
    getTextInputValue: () => 'Kept talking over everyone.\nIt felt hostile.',
  });
  assert.match(await submit('a', 'desk:report-form', report(blue?.id), handleReportForm), /Staff have your report/);
  assert.match(lastPost(stage.staff), /Report\*\* in pod \d+ \([A-Za-z ]+\): \*\*Amber Fox\*\* reported \*\*Blue Heron\*\*\.\n> Kept talking over everyone\.\n> It felt hostile\./);
  assert.equal((await db.query('select id from member_reports')).length, 1);
  assert.doesNotMatch(allPosts(await podRoomOf(stage, 'b')), /reported|Kept talking/, 'the person reported is not told');
  assert.doesNotMatch(allPosts(await deskOf(stage, 'b')), /reported|Kept talking/);
  assert.doesNotMatch(allPosts(desk), /Kept talking/, 'and the words are not kept in the room');

  const outsider = await memberByUser(db, server.id, 'z');
  await submit('a', 'desk:report-form', report(outsider?.id), handleReportForm);
  const self = await memberByUser(db, server.id, 'a');
  await submit('a', 'desk:report-form', report(self?.id), handleReportForm);
  assert.equal((await db.query('select id from member_reports')).length, 1, 'nobody outside the pod, and not oneself');
});

test('a check-in goes to each front desk once the pod enters a new week, and only once', async () => {
  await postDueCheckins(guild, db, new Date(Date.now() + 6 * DAY));
  assert.doesNotMatch(allPosts(await deskOf(stage, 'a')), /Week \d+ check-in/);

  const weekOne = new Date(Date.now() + 7 * DAY + 3_600_000);
  await postDueCheckins(guild, db, weekOne);
  for (const userId of ['a', 'b', 'c']) assert.match(lastPost(await deskOf(stage, userId)), /Week 1 check-in/);
  assert.doesNotMatch(allPosts(await deskOf(stage, 'z')), /Week \d+ check-in/, 'nobody on the waiting list is asked');
  const posts = (await deskOf(stage, 'a')).visible.length;
  await postDueCheckins(guild, db, weekOne);
  assert.equal((await deskOf(stage, 'a')).visible.length, posts);
});

test('check-in answers are saved against the pod and shown to staff as averages', async () => {
  assert.match(await answer('a', `${CHECKIN_FORM_PREFIX}1`, '5'), /answers are saved/);
  await answer('b', `${CHECKIN_FORM_PREFIX}1`, '2');
  await answer('b', `${CHECKIN_FORM_PREFIX}1`, '3'); // changing an answer replaces it

  const [summary] = await latestCheckins(db, server.id);
  assert.deepEqual(summary, {
    podId,
    week: 1,
    answered: 2,
    averages: { active: 4, comfortable: 4, connections: 4, enjoying: 4 },
  });
  assert.match(await buildDigest(db, server.id, new Date()), /Week 1 check-in, 2 answered: active 4\.0 · comfortable 4\.0/);
});

test('the exit survey reaches every seated member and stores their answers', async () => {
  assert.equal(await postExitSurvey(guild, db), 3);
  assert.match(lastPost(await deskOf(stage, 'c')), /One last survey/);
  await answer('c', EXIT_FORM, '1');
  const rows = await db.query<{ question: string; value: number; pod_id: number }>(
    "select question, value, pod_id from answers where survey = 'exit' order by question",
  );
  assert.deepEqual(
    rows.map((row) => [row.question, row.value, row.pod_id]),
    [
      ['closeness', 1, podId],
      ['disappointed', 1, podId],
      ['in_touch', 1, podId],
      ['lonely', 1, podId],
    ],
  );
});

test('flagging a note sends staff a link to it and thanks the member at their desk', async () => {
  await speak('a');
  const room = await podRoomOf(stage, 'b');
  const copy = room.visible.find((post) => post.via);
  assert.ok(copy);

  assert.equal(await react('b', room, copy.id, REPORT_EMOJI), true);
  assert.match(
    lastPost(stage.staff),
    new RegExp(`Report\\*\\* in pod ${podId} \\([A-Za-z ]+\\): \\*\\*Blue Heron\\*\\* flagged a note from \\*\\*Amber Fox\\*\\*.*/channels/${server.id}/${room.id}/${copy.id}`),
  );
  assert.match(lastPost(await deskOf(stage, 'b')), /Staff have been told/);
  assert.equal((await db.query('select id from reports')).length, 1);

  // Staff reacting in someone's room, or an ordinary emoji, reports nothing.
  assert.equal(await react('admin', room, copy.id, REPORT_EMOJI), true);
  assert.equal(await react('b', room, copy.id, '👍'), false);
  assert.equal((await db.query('select id from reports')).length, 1);
});

test('a block stops notes passing between two members in both directions, and only those two', async () => {
  const room = await podRoomOf(stage, 'c');
  const fromAmber = room.visible.find((post) => post.via?.username === 'Amber Fox');
  assert.ok(fromAmber);
  await react('c', room, fromAmber.id, BLOCK_EMOJI);
  assert.match(lastPost(await deskOf(stage, 'c')), /no longer hear \*\*Amber Fox\*\*/);
  assert.match(lastPost(stage.staff), /Block\*\* in pod.*Coral Finch\*\* blocked \*\*Amber Fox/);

  const count = async (userId: string) => heard(await podRoomOf(stage, userId));
  const before = { a: await count('a'), b: await count('b'), c: await count('c') };
  await speak('a');
  assert.equal(await count('c'), before.c, 'Coral Finch no longer hears Amber Fox');
  assert.equal(await count('b'), before.b + 1, 'Blue Heron still does');
  await speak('c');
  assert.equal(await count('a'), before.a, 'and Amber Fox no longer hears Coral Finch');
  assert.equal(await count('b'), before.b + 2);
});

test('closing a pod puts its members back on the waiting list with an empty pod room', async () => {
  const oldRoom = await podRoomOf(stage, 'a');
  const desk = await deskOf(stage, 'a');
  const members = await closePod(db, server.id, podId);
  assert.equal(members?.length, 3);
  assert.equal(await closePod(db, server.id, podId), undefined, 'it cannot be closed twice');
  for (const member of members ?? []) await resetPodRoom(guild, db, member.id, 'Your pod has been closed.');

  assert.equal(oldRoom.deleted, true);
  assert.equal(desk.deleted, false, 'the front desk stays');
  assert.match(allPosts(desk), /Your pod has been closed\./);
  const fresh = await podRoomOf(stage, 'a');
  assert.equal(fresh.name, 'waiting-room');
  // With no pod left open, the four who are waiting are enough to open pods again.
  assert.match(lastPost(fresh), /Waiting room.*\*\*4\*\* people have signed up\. Pods are about to open/s);
  // The three from the pod join Zinc Lynx, who was already waiting.
  assert.equal((await waitingMembers(db, server.id)).length, 4);
  assert.deepEqual(await counts(db, server.id), { signedUp: 4, waiting: 4, seated: 0, pods: 0 });

  // A note sent now is held back: nobody is in a pod.
  const note = server.message('a', fresh, { voiceSeconds: 5 });
  await handleRoomMessage(note, db);
  assert.equal(note.removed, true);
});
