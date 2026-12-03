import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ButtonInteraction, ModalSubmitInteraction } from 'discord.js';
import type { Db } from '../src/db/client.js';
import {
  addPrompt,
  getGuildSettings,
  memberByUser,
  openSeat,
  podRoster,
  saveSettings,
  setStaffChannel,
} from '../src/db/store.js';
import { VOTE_PREFIX, handleVoteButton, runHabitSweep } from '../src/habit.js';
import { handleIntakeForm } from '../src/intake.js';
import { handleLeave, syncRooms } from '../src/members.js';
import { openPods } from '../src/pods.js';
import { latestVoiceNoteBy, sendDuePrompts } from '../src/prompts.js';
import { handleRoomMessage } from '../src/relay.js';
import { testDb } from './helpers/db.js';
import { FakeServer, type FakeRoom } from './helpers/discord.js';

/**
 * A second story: one pod of three, with two more people on the waiting list. It follows a
 * member going quiet through the nudges, the inactive mark, the vote and the replacement,
 * then prompts. Time is moved by hand: notes carry the time they were "sent".
 */

let db: Db;
const server = new FakeServer();
const guild = server.guild;
let staff: FakeRoom;
let start: Date;
let podId: number;

const NAMES: Record<string, string> = {
  a: 'Amber Fox',
  b: 'Blue Heron',
  c: 'Coral Finch',
  d: 'Dusty Owl',
  e: 'Ember Wolf',
};
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const later = (ms: number) => new Date(start.getTime() + ms);

const roomOf = async (userId: string) => server.room((await memberByUser(db, server.id, userId))?.roomChannelId);
const lastPost = (room: FakeRoom) => room.visible.at(-1)?.content ?? '';
/** Everything the bot has posted in a room that is still showing, as one text. */
const allPosts = (room: FakeRoom) => room.visible.map((post) => post.content).join('\n');
// Sorted, because the order of seats within a pod carries no meaning.
const podNames = async () => (await podRoster(db, podId)).map((mate) => mate.podName).sort();

async function signUp(userId: string): Promise<void> {
  const room = await roomOf(userId);
  const interaction = {
    channelId: room.id,
    user: { id: userId },
    guildId: server.id,
    guild,
    fields: {
      getCheckbox: () => true,
      getStringSelectValues: (id: string) => ({ gender: ['woman'], age: ['1'], interests: ['Music'] })[id] ?? [],
      getTextInputValue: () => NAMES[userId] ?? userId,
    },
    isFromMessage: () => true,
    update: async () => undefined,
    reply: async () => undefined,
    followUp: (message: { content: string }) => room.send(message),
  };
  await handleIntakeForm(interaction as unknown as ModalSubmitInteraction<'cached'>, db);
}

/** A voice note from this person, sent at the given moment. */
async function speak(userId: string, at: Date): Promise<void> {
  await handleRoomMessage(server.message(userId, await roomOf(userId), { voiceSeconds: 10, at }), db);
}

async function vote(userId: string, voteId: string, choice: 'keep' | 'replace'): Promise<string> {
  let reply = '';
  await handleVoteButton(
    {
      customId: `${VOTE_PREFIX}${voteId}:${choice}`,
      guildId: server.id,
      guild,
      user: { id: userId },
      reply: async (message: { content: string }) => void (reply = message.content),
    } as unknown as ButtonInteraction<'cached'>,
    db,
  );
  return reply;
}

before(async () => {
  db = await testDb();
  staff = server.addRoom();
  await setStaffChannel(db, server.id, staff.id);
  await saveSettings(db, server.id, { podSize: 3, podsOpenAt: 3 });
  for (const userId of Object.keys(NAMES)) server.join(userId);
  await syncRooms(guild, db);

  for (const userId of ['a', 'b', 'c']) await signUp(userId);
  const { settings } = await getGuildSettings(db, server.id);
  const opened = await openPods(guild, db, settings, 1);
  podId = opened.opened[0]?.podId ?? 0;
  start = new Date();
});
after(() => db.close());

test('people who sign up while every pod is full wait, and staff hear when a new pod is possible', async () => {
  await signUp('d');
  await signUp('e');
  assert.equal(await openSeat(db, (await memberByUser(db, server.id, 'd'))?.id ?? 0), undefined);
  assert.doesNotMatch(lastPost(staff), /enough for a new pod/, 'two waiting is not yet a pod of three');
});

test('a quiet member is nudged privately at two days and again at three, once each', async () => {
  await runHabitSweep(guild, db, later(47 * HOUR));
  assert.doesNotMatch(lastPost(await roomOf('c')), /couple of days/);

  await speak('a', later(47 * HOUR));
  await speak('b', later(47 * HOUR));
  await runHabitSweep(guild, db, later(49 * HOUR));
  const room = await roomOf('c');
  assert.match(lastPost(room), /couple of days/);
  assert.doesNotMatch(lastPost(await roomOf('a')), /couple of days/, 'someone who spoke is not nudged');

  const posts = room.visible.length;
  await runHabitSweep(guild, db, later(50 * HOUR));
  assert.equal(room.visible.length, posts, 'the same nudge is not sent twice');

  await speak('a', later(72 * HOUR));
  await speak('b', later(72 * HOUR));
  await runHabitSweep(guild, db, later(73 * HOUR));
  assert.match(lastPost(room), /three days/i);
});

let voteId = '';

test('after a week of silence the member shows as inactive and the rest of the pod is asked to vote', async () => {
  await speak('a', later(7 * DAY));
  await speak('b', later(7 * DAY));
  await runHabitSweep(guild, db, later(7 * DAY + HOUR));

  const card = (await roomOf('a')).visible.find((post) => post.content.startsWith('**Your pod**'));
  assert.match(card?.content ?? '', /\*\*Coral Finch\*\* · no notes yet · \*\*inactive\*\*/);
  assert.match(staff.visible.map((post) => post.content).join('\n'), /Coral Finch\*\* is inactive/);

  for (const voter of ['a', 'b']) {
    assert.match(allPosts(await roomOf(voter)), /Coral Finch\*\* has not sent a voice note for a week.*everyone.*Replace/s);
  }
  assert.doesNotMatch(allPosts(await roomOf('c')), /seat go to someone new/, 'the member being voted on is not asked');

  const [row] = await db.query<{ id: number }>('select id from votes where outcome is null');
  voteId = String(row?.id);
  await runHabitSweep(guild, db, later(7 * DAY + 2 * HOUR));
  const votes = await db.query('select id from votes');
  assert.equal(votes.length, 1, 'a second sweep does not open a second vote');
});

test('the seat changes only when every pod-mate votes Replace', async () => {
  assert.match(await vote('a', voteId, 'replace'), /recorded: \*\*Replace\*\*/);
  assert.deepEqual(await podNames(), ['Amber Fox', 'Blue Heron', 'Coral Finch']);
  await vote('b', voteId, 'keep');
  assert.deepEqual(await podNames(), ['Amber Fox', 'Blue Heron', 'Coral Finch'], 'one Keep is enough to keep the seat');
  assert.match(await vote('c', voteId, 'replace'), /not yours to cast/, 'the member being voted on has no vote');

  const oldRoom = await roomOf('c');
  await vote('b', voteId, 'replace');
  assert.deepEqual(await podNames(), ['Amber Fox', 'Blue Heron', 'Dusty Owl'], 'the first person waiting takes the seat');
  assert.match(await vote('a', voteId, 'keep'), /vote is over/);

  // The replaced member has a fresh room and is back on the waiting list.
  assert.equal(oldRoom.deleted, true);
  const fresh = (await roomOf('c')).visible.map((post) => post.content).join('\n');
  assert.match(fresh, /gave your seat to someone new/);
  assert.match(fresh, /waiting list for the next pod/);

  // The newcomer sees the pod and is asked to say hello; the others are told who joined.
  const newcomer = await roomOf('d');
  assert.ok(newcomer.visible.some((post) => post.content.startsWith('**Your pod**') && /Dusty Owl\*\* \(you\)/.test(post.content)));
  assert.match(lastPost(newcomer), /joining a pod that is already talking/);
  assert.match(lastPost(await roomOf('a')), /\*\*Dusty Owl\*\* has joined your pod/);
  assert.ok((await roomOf('a')).visible.some((post) => /seat will go to someone new/.test(post.content)));
  assert.match(staff.visible.map((post) => post.content).join('\n'), /voted to replace \*\*Coral Finch\*\*/);
});

test('someone voted out of a pod is not put back into it when another seat frees', async () => {
  await handleLeave(guild, 'a', db);
  assert.deepEqual(await podNames(), ['Blue Heron', 'Dusty Owl', 'Ember Wolf']);
  assert.equal(await openSeat(db, (await memberByUser(db, server.id, 'c'))?.id ?? 0), undefined);
});

test('a note from an inactive member cancels the vote about them', async () => {
  // Everyone but Blue Heron keeps talking for another week.
  const week2 = 14 * DAY + 2 * HOUR;
  await speak('d', later(week2));
  await speak('e', later(week2));
  await runHabitSweep(guild, db, later(week2 + HOUR));
  assert.match(allPosts(await roomOf('d')), /Blue Heron\*\* has not sent a voice note for a week/);

  await speak('b', later(week2 + 2 * HOUR));
  // The vote message itself is rewritten, wherever it now sits in the room.
  assert.match(allPosts(await roomOf('d')), /Blue Heron\*\* is back, so the vote is cancelled/);
  assert.doesNotMatch(allPosts(await roomOf('d')), /Blue Heron\*\* has not sent a voice note for a week/);
  const card = (await roomOf('d')).visible.find((post) => post.content.startsWith('**Your pod**'));
  assert.doesNotMatch(card?.content ?? '', /inactive/);
  assert.deepEqual(await podNames(), ['Blue Heron', 'Dusty Owl', 'Ember Wolf']);
});

test('a vote that runs out of time keeps the member, and the pod is not asked again for a week', async () => {
  const week3 = 21 * DAY + 4 * HOUR;
  await speak('b', later(week3));
  await speak('e', later(week3));
  await runHabitSweep(guild, db, later(week3 + HOUR)); // Dusty Owl last spoke a week ago
  assert.match(allPosts(await roomOf('b')), /Dusty Owl\*\* has not sent a voice note for a week/);

  await runHabitSweep(guild, db, later(week3 + 50 * HOUR));
  assert.match(allPosts(await roomOf('b')), /vote is over\. \*\*Dusty Owl\*\* keeps their seat/);
  assert.ok((await podNames()).includes('Dusty Owl'));

  const before = (await db.query('select id from votes')).length;
  await speak('b', later(week3 + 3 * DAY));
  await speak('e', later(week3 + 3 * DAY));
  await runHabitSweep(guild, db, later(week3 + 3 * DAY + HOUR));
  assert.equal((await db.query('select id from votes')).length, before, 'no new vote three days later');
});

test('a typed prompt reaches every seated member once, and nobody on the waiting list', async () => {
  const now = new Date();
  await addPrompt(db, { guildId: server.id, podId: null, body: 'What made you smile today?', voice: null, sendAt: now, createdBy: 'admin' });
  await sendDuePrompts(guild, db, now);
  for (const seated of ['b', 'd', 'e']) {
    assert.equal(lastPost(await roomOf(seated)), '**Prompt:** What made you smile today?');
  }
  assert.doesNotMatch(lastPost(await roomOf('c')), /Prompt/, 'Coral Finch is waiting, not in a pod');
  assert.match(lastPost(staff), /reached 3 room\(s\)/);

  const posts = (await roomOf('b')).visible.length;
  await sendDuePrompts(guild, db, new Date());
  assert.equal((await roomOf('b')).visible.length, posts, 'it is not sent a second time');
});

test('a prompt set for later waits for its time', async () => {
  const now = new Date();
  const inAnHour = new Date(now.getTime() + HOUR);
  await addPrompt(db, { guildId: server.id, podId, body: 'Later prompt', voice: null, sendAt: inAnHour, createdBy: 'admin' });
  await sendDuePrompts(guild, db, now);
  assert.doesNotMatch(lastPost(await roomOf('b')), /Later prompt/);
  await sendDuePrompts(guild, db, new Date(inAnHour.getTime() + 1000));
  assert.match(lastPost(await roomOf('b')), /Later prompt/);
});

test('a prompt recorded in the staff channel arrives in pods as a voice note', async () => {
  server.join('admin', { admin: true });
  server.message('admin', staff, { at: new Date(Date.now() - 5000) }); // a typed message, ignored
  const recording = server.message('admin', staff, { voiceSeconds: 15 });
  server.message('someone-else', staff, { voiceSeconds: 9, at: new Date(Date.now() + 5000) });
  assert.equal(latestVoiceNoteBy(staff.fromPeople.values(), 'admin')?.id, recording.id);
  assert.equal(latestVoiceNoteBy(staff.fromPeople.values(), 'nobody'), undefined);

  const now = new Date();
  await addPrompt(db, {
    guildId: server.id,
    podId: null,
    body: null,
    voice: { channelId: staff.id, messageId: recording.id },
    sendAt: now,
    createdBy: 'admin',
  });
  await sendDuePrompts(guild, db, now);
  const arrived = (await roomOf('e')).visible.at(-1);
  assert.deepEqual(arrived?.via, { username: 'Prompt', avatarURL: 'https://cdn.discordapp.com/embed/avatars/0.png', voiceNote: true });
});
