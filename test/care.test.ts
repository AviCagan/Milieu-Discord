import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { MessageReaction, ModalSubmitInteraction, User } from 'discord.js';
import { EXIT_FORM, CHECKIN_FORM_PREFIX, handleSurveyForm, postDueCheckins, postExitSurvey } from '../src/checkins.js';
import type { Db } from '../src/db/client.js';
import {
  closePod,
  counts,
  getGuildSettings,
  latestCheckins,
  memberByUser,
  saveSettings,
  setStaffChannel,
  waitingMembers,
} from '../src/db/store.js';
import { handleIntakeForm } from '../src/intake.js';
import { freshRoom, syncRooms } from '../src/members.js';
import { openPods } from '../src/pods.js';
import { handleRoomMessage } from '../src/relay.js';
import { BLOCK_EMOJI, REPORT_EMOJI, handleSafetyReaction } from '../src/safety.js';
import { buildDigest } from '../src/staff.js';
import { testDb } from './helpers/db.js';
import { FakeServer, type FakeRoom } from './helpers/discord.js';

/** A third story, in one pod of three: check-ins, the exit survey, report, block and closing the pod. */

let db: Db;
const server = new FakeServer();
const guild = server.guild;
let staff: FakeRoom;
let podId: number;
const NAMES: Record<string, string> = { a: 'Amber Fox', b: 'Blue Heron', c: 'Coral Finch' };
const DAY = 24 * 3_600_000;

const roomOf = async (userId: string) => server.room((await memberByUser(db, server.id, userId))?.roomChannelId);
const lastPost = (room: FakeRoom) => room.visible.at(-1)?.content ?? '';
const heard = async (userId: string) => (await roomOf(userId)).visible.filter((post) => post.via).length;

async function speak(userId: string): Promise<void> {
  await handleRoomMessage(server.message(userId, await roomOf(userId), { voiceSeconds: 10 }), db);
}

/** Submit a survey form from this person's room, giving every question the same answer. */
async function answer(userId: string, customId: string, value: string): Promise<string> {
  const room = await roomOf(userId);
  let shown = '';
  await handleSurveyForm(
    {
      customId,
      channelId: room.id,
      user: { id: userId },
      guildId: server.id,
      guild,
      fields: { getRadioGroup: () => value },
      isFromMessage: () => true,
      update: async (message: { content: string }) => void (shown = message.content),
      reply: async (message: { content: string }) => void (shown = message.content),
    } as unknown as ModalSubmitInteraction<'cached'>,
    db,
  );
  return shown;
}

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
  staff = server.addRoom();
  await setStaffChannel(db, server.id, staff.id);
  await saveSettings(db, server.id, { podSize: 3, podsOpenAt: 3 });
  for (const userId of Object.keys(NAMES)) server.join(userId);
  await syncRooms(guild, db);
  for (const userId of Object.keys(NAMES)) {
    const room = await roomOf(userId);
    await handleIntakeForm(
      {
        channelId: room.id,
        user: { id: userId },
        guildId: server.id,
        guild,
        fields: {
          getCheckbox: () => true,
          getStringSelectValues: (id: string) => ({ gender: ['man'], age: ['2'], interests: ['Music'] })[id] ?? [],
          getTextInputValue: () => NAMES[userId] ?? userId,
        },
        isFromMessage: () => true,
        update: async () => undefined,
        reply: async () => undefined,
        followUp: (message: { content: string }) => room.send(message),
      } as unknown as ModalSubmitInteraction<'cached'>,
      db,
    );
  }
  const { settings } = await getGuildSettings(db, server.id);
  podId = (await openPods(guild, db, settings, 1)).opened[0]?.podId ?? 0;
});
after(() => db.close());

test('the pod card tells members how to report and block', async () => {
  const card = (await roomOf('a')).visible.find((post) => post.content.startsWith('**Your pod**'));
  assert.match(card?.content ?? '', new RegExp(`${REPORT_EMOJI} to report.*${BLOCK_EMOJI} to stop hearing`));
});

test('a check-in goes to each member once the pod enters a new week, and only once', async () => {
  await postDueCheckins(guild, db, new Date(Date.now() + 6 * DAY));
  assert.doesNotMatch(lastPost(await roomOf('a')), /check-in/);

  const weekOne = new Date(Date.now() + 7 * DAY + 3_600_000);
  await postDueCheckins(guild, db, weekOne);
  for (const userId of Object.keys(NAMES)) assert.match(lastPost(await roomOf(userId)), /Week 1 check-in/);
  const posts = (await roomOf('a')).visible.length;
  await postDueCheckins(guild, db, weekOne);
  assert.equal((await roomOf('a')).visible.length, posts);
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
  assert.match(lastPost(await roomOf('c')), /One last survey/);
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

test('a report sends staff a link to the note and thanks the member, without showing the pod', async () => {
  await speak('a');
  const room = await roomOf('b');
  const copy = room.visible.find((post) => post.via);
  assert.ok(copy);

  assert.equal(await react('b', room, copy.id, REPORT_EMOJI), true);
  assert.match(
    lastPost(staff),
    new RegExp(`Report\\*\\* in pod ${podId}: \\*\\*Blue Heron\\*\\* flagged a note from \\*\\*Amber Fox\\*\\*.*/channels/${server.id}/${room.id}/${copy.id}`),
  );
  assert.match(lastPost(room), /Staff have been told/);
  assert.equal((await db.query('select id from reports')).length, 1);

  // Staff reacting in someone's room, or an ordinary emoji, reports nothing.
  assert.equal(await react('admin', room, copy.id, REPORT_EMOJI), true);
  assert.equal(await react('b', room, copy.id, '👍'), false);
  assert.equal((await db.query('select id from reports')).length, 1);
});

test('a block stops notes passing between two members in both directions, and only those two', async () => {
  const room = await roomOf('c');
  const fromAmber = room.visible.find((post) => post.via?.username === 'Amber Fox');
  assert.ok(fromAmber);
  await react('c', room, fromAmber.id, BLOCK_EMOJI);
  assert.match(lastPost(room), /no longer hear \*\*Amber Fox\*\*/);
  assert.match(lastPost(staff), /Block\*\* in pod.*Coral Finch\*\* blocked \*\*Amber Fox/);

  const before = { a: await heard('a'), b: await heard('b'), c: await heard('c') };
  await speak('a');
  assert.equal(await heard('c'), before.c, 'Coral Finch no longer hears Amber Fox');
  assert.equal(await heard('b'), before.b + 1, 'Blue Heron still does');
  await speak('c');
  assert.equal(await heard('a'), before.a, 'and Amber Fox no longer hears Coral Finch');
  assert.equal(await heard('b'), before.b + 2);
});

test('closing a pod puts its members back on the waiting list in fresh rooms', async () => {
  const oldRoom = await roomOf('a');
  const members = await closePod(db, server.id, podId);
  assert.equal(members?.length, 3);
  assert.equal(await closePod(db, server.id, podId), undefined, 'it cannot be closed twice');
  for (const member of members ?? []) await freshRoom(guild, db, member, 'Your pod has been closed.');

  assert.equal(oldRoom.deleted, true);
  const fresh = await roomOf('a');
  assert.equal(fresh.visible[0]?.content, 'Your pod has been closed.');
  assert.match(lastPost(fresh), /waiting list for the next pod/);
  assert.equal((await waitingMembers(db, server.id)).length, 3);
  assert.deepEqual(await counts(db, server.id), { signedUp: 3, waiting: 3, seated: 0, pods: 0 });

  // A note sent now is held back: nobody is in a pod.
  const note = server.message('a', fresh, { voiceSeconds: 5 });
  await handleRoomMessage(note, db);
  assert.equal(note.removed, true);
});
