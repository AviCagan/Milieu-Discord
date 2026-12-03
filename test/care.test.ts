import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ChannelType, PermissionFlagsBits, type MessageReaction, type ModalSubmitInteraction, type User } from 'discord.js';
import { CALL_HOURS_PREFIX, closeDueCalls, handleCallHours, handleCallRequest } from '../src/calls.js';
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
import { DESK_CALL, DESK_REPORT, handleReportForm, handleReportStart } from '../src/desk.js';
import { handleLeave, resetPodRoom } from '../src/members.js';
import { openPods } from '../src/pods.js';
import { handleRoomMessage } from '../src/relay.js';
import { BLOCK_EMOJI, REPORT_EMOJI, handleSafetyReaction } from '../src/safety.js';
import { buildDigest } from '../src/staff.js';
import { testDb } from './helpers/db.js';
import { FakeServer, type FakeRoom } from './helpers/discord.js';
import { allPosts, deskOf, heard, lastPost, podCard, podRoomOf, press, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * A third story, in one pod of three: the front desk, calls, check-ins, the exit survey,
 * report, block and closing the pod.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
let podId: number;
const NAMES: Record<string, string> = { a: 'Amber Fox', b: 'Blue Heron', c: 'Coral Finch', z: 'Zinc Lynx' };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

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
  for (const userId of ['a', 'b', 'c']) await signUp(stage, userId, { podName: NAMES[userId] ?? userId, gender: 'man' });
  const { settings } = await getGuildSettings(db, server.id);
  podId = (await openPods(guild, db, settings, 1)).opened[0]?.podId ?? 0;
  await signUp(stage, 'z', { podName: 'Zinc Lynx', gender: 'man' }); // on the waiting list
});
after(() => db.close());

test('the front desk offers a call and a report, and the pod card points to it', async () => {
  const desk = await deskOf(stage, 'a');
  assert.match(allPosts(desk), /Front desk.*just you and the bot/s);
  assert.match(podCard(await podRoomOf(stage, 'a'))?.content ?? '', new RegExp(`${REPORT_EMOJI} to report.*${BLOCK_EMOJI} to stop hearing.*front desk`, 's'));
});

test('a call needs a pod: someone on the waiting list is told so', async () => {
  assert.match((await press(stage, 'z', DESK_CALL, handleCallRequest)).told, /once you are in a pod/);
  assert.equal(server.named('pod-call').length, 0);
});

test('requesting a call asks for one, two or three hours, with a note about being seen', async () => {
  const asked = await press(stage, 'a', DESK_CALL, handleCallRequest);
  assert.match(asked.told, /How long should the call stay open\?.*see your Discord account/s);
  assert.equal(asked.components, 1);
  assert.match((await press(stage, 'a', `${CALL_HOURS_PREFIX}9`, (i, d) => handleCallHours(i, d, new Date()))).told, /once you are in a pod/);
  assert.equal(server.named('pod-call').length, 0, 'only one, two or three hours are accepted');
});

const opened = new Date();

test('a call opens a voice channel only the pod can join, and tells every pod-mate', async () => {
  const told = await press(stage, 'a', `${CALL_HOURS_PREFIX}2`, (i, d) => handleCallHours(i, d, opened));
  const [call] = server.named('pod-call');
  assert.ok(call);
  assert.match(told.told, new RegExp(`Your pod call is open: <#${call.id}>`));
  assert.equal(call.type, ChannelType.GuildVoice);

  const overwrites = call.overwrites as { id: string; allow: unknown[]; deny: unknown[] }[];
  assert.ok(overwrites[0]?.deny.includes('Connect'), 'everyone else is kept out');
  const invited = overwrites.slice(2);
  assert.deepEqual(invited.map((entry) => entry.id).sort(), ['a', 'b', 'c']);
  assert.ok(invited.every((entry) => entry.allow.includes(PermissionFlagsBits.Speak)));
  assert.ok(invited.every((entry) => entry.deny.includes(PermissionFlagsBits.Stream)), 'voice only: no video or screen share');

  for (const mate of ['a', 'b', 'c']) {
    assert.match(lastPost(await podRoomOf(stage, mate)), new RegExp(`Amber Fox\\*\\* opened a pod call for 2 hours: <#${call.id}>.*Joining is up to you`, 's'));
  }
  assert.match(lastPost(stage.staff), /Amber Fox\*\* opened a 2-hour call/);

  // A second request, from anyone in the pod, points to the call that is already open.
  assert.match((await press(stage, 'b', DESK_CALL, handleCallRequest)).told, new RegExp(`already has a call open: <#${call.id}>`));
  await press(stage, 'b', `${CALL_HOURS_PREFIX}1`, (i, d) => handleCallHours(i, d, new Date()));
  assert.equal(server.named('pod-call').length, 1);
});

test('the call closes by itself when its time is up, and not before', async () => {
  const [call] = server.named('pod-call');
  assert.ok(call);
  await closeDueCalls(guild, db, new Date(opened.getTime() + 2 * HOUR - 60_000));
  assert.equal(call.deleted, false);

  await closeDueCalls(guild, db, new Date(opened.getTime() + 2 * HOUR + 1000));
  assert.equal(call.deleted, true);
  assert.equal(lastPost(await podRoomOf(stage, 'c')), 'The pod call has ended.');

  // Once it has closed, a new call can be opened.
  await press(stage, 'c', `${CALL_HOURS_PREFIX}1`, (i, d) => handleCallHours(i, d, new Date()));
  assert.equal(server.named('pod-call').length, 1);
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
  assert.match(lastPost(stage.staff), /Report\*\* in pod \d+: \*\*Amber Fox\*\* reported \*\*Blue Heron\*\*\.\n> Kept talking over everyone\.\n> It felt hostile\./);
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
  assert.doesNotMatch(allPosts(await deskOf(stage, 'a')), /check-in/);

  const weekOne = new Date(Date.now() + 7 * DAY + HOUR);
  await postDueCheckins(guild, db, weekOne);
  for (const userId of ['a', 'b', 'c']) assert.match(lastPost(await deskOf(stage, userId)), /Week 1 check-in/);
  assert.doesNotMatch(allPosts(await deskOf(stage, 'z')), /check-in/, 'nobody on the waiting list is asked');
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
    new RegExp(`Report\\*\\* in pod ${podId}: \\*\\*Blue Heron\\*\\* flagged a note from \\*\\*Amber Fox\\*\\*.*/channels/${server.id}/${room.id}/${copy.id}`),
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

test('a call in progress ends when someone leaves the pod', async () => {
  const [call] = server.named('pod-call');
  assert.ok(call && !call.deleted);
  await handleLeave(guild, 'b', db);
  assert.equal(call.deleted, true);
  // The seat goes to the person who was waiting.
  assert.match(lastPost(await podRoomOf(stage, 'a')), /\*\*Zinc Lynx\*\* has joined your pod/);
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
  assert.match(allPosts(desk), /Your pod has been closed\..*waiting list for the next pod/s);
  const fresh = await podRoomOf(stage, 'a');
  assert.match(lastPost(fresh), /quiet until your pod opens/);
  assert.equal((await waitingMembers(db, server.id)).length, 3);
  assert.deepEqual(await counts(db, server.id), { signedUp: 3, waiting: 3, seated: 0, pods: 0 });

  // A note sent now is held back: nobody is in a pod.
  const note = server.message('a', fresh, { voiceSeconds: 5 });
  await handleRoomMessage(note, db);
  assert.equal(note.removed, true);
});
