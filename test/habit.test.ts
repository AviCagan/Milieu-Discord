import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ButtonInteraction } from 'discord.js';
import type { Db } from '../src/db/client.js';
import { addPrompt, getGuildSettings, memberByUser, openSeat, podRoster } from '../src/db/store.js';
import { VOTE_PREFIX, handleVoteButton, runHabitSweep } from '../src/habit.js';
import { handleLeave } from '../src/members.js';
import { openPods } from '../src/pods.js';
import { latestVoiceNoteBy, sendDuePrompts } from '../src/prompts.js';
import { handleRoomMessage } from '../src/relay.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { allPosts, deskOf, lastPost, podCard, podRoomOf, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * A second story: one pod of three, with two more people on the waiting list. It follows a
 * member going quiet through the nudges, the inactive mark, the vote and the replacement,
 * then prompts. Time is moved by hand: notes carry the time they were "sent".
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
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

// Sorted, because the order of seats within a pod carries no meaning.
const nicknames = async () => (await podRoster(db, podId)).map((mate) => mate.nickname).sort();
const join = (userId: string) => signUp(stage, userId, { nickname: NAMES[userId] ?? userId, gender: 'woman' });

/** A voice note from this person, sent at the given moment. */
async function speak(userId: string, at: Date): Promise<void> {
  await handleRoomMessage(server.message(userId, await podRoomOf(stage, userId), { voiceSeconds: 10, at }), db);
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
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 3 });
  for (const userId of Object.keys(NAMES)) server.join(userId);
  for (const userId of ['a', 'b', 'c']) await join(userId);
  const { settings } = await getGuildSettings(db, server.id);
  podId = (await openPods(guild, db, settings, 1)).opened[0]?.podId ?? 0;
  start = new Date();
});
after(() => db.close());

test('people who sign up while every pod is full wait', async () => {
  await join('d');
  await join('e');
  assert.equal(await openSeat(db, (await memberByUser(db, server.id, 'd'))?.id ?? 0), undefined);
  const room = await podRoomOf(stage, 'd');
  assert.equal(room.name, 'waiting-room');
  assert.match(lastPost(room), /\*\*2 of 3\*\* people are waiting for the next pod/);
  assert.doesNotMatch(lastPost(stage.staff), /enough for a new pod/, 'two waiting is not yet a pod of three');
});

test('a quiet member is nudged at their front desk at two days and again at three, once each', async () => {
  await runHabitSweep(guild, db, later(47 * HOUR));
  assert.doesNotMatch(allPosts(await deskOf(stage, 'c')), /couple of days/);

  await speak('a', later(47 * HOUR));
  await speak('b', later(47 * HOUR));
  await runHabitSweep(guild, db, later(49 * HOUR));
  const desk = await deskOf(stage, 'c');
  assert.match(lastPost(desk), /couple of days/);
  assert.doesNotMatch(allPosts(await deskOf(stage, 'a')), /couple of days/, 'someone who spoke is not nudged');
  assert.doesNotMatch(allPosts(await podRoomOf(stage, 'c')), /couple of days/, 'the pod room stays for voices');

  const posts = desk.visible.length;
  await runHabitSweep(guild, db, later(50 * HOUR));
  assert.equal(desk.visible.length, posts, 'the same nudge is not sent twice');

  await speak('a', later(72 * HOUR));
  await speak('b', later(72 * HOUR));
  await runHabitSweep(guild, db, later(73 * HOUR));
  assert.match(lastPost(desk), /three days/i);
});

let voteId = '';

test('after a week of silence the member shows as inactive and the rest of the pod is asked to vote', async () => {
  await speak('a', later(7 * DAY));
  await speak('b', later(7 * DAY));
  await runHabitSweep(guild, db, later(7 * DAY + HOUR));

  assert.match(podCard(await podRoomOf(stage, 'a'))?.content ?? '', /\*\*Coral Finch\*\* · no notes yet · \*\*inactive\*\*/);
  assert.match(allPosts(stage.staff), /Coral Finch\*\* is inactive/);

  for (const voter of ['a', 'b']) {
    assert.match(allPosts(await deskOf(stage, voter)), /Coral Finch\*\* has not sent a voice note for a week.*everyone.*Replace/s);
  }
  assert.doesNotMatch(allPosts(await deskOf(stage, 'c')), /seat go to someone new/, 'the member being voted on is not asked');

  const [row] = await db.query<{ id: number }>('select id from votes where outcome is null');
  voteId = String(row?.id);
  await runHabitSweep(guild, db, later(7 * DAY + 2 * HOUR));
  assert.equal((await db.query('select id from votes')).length, 1, 'a second sweep does not open a second vote');
});

test('the seat changes only when every pod-mate votes Replace', async () => {
  assert.match(await vote('a', voteId, 'replace'), /recorded: \*\*Replace\*\*/);
  assert.deepEqual(await nicknames(), ['Amber Fox', 'Blue Heron', 'Coral Finch']);
  await vote('b', voteId, 'keep');
  assert.deepEqual(await nicknames(), ['Amber Fox', 'Blue Heron', 'Coral Finch'], 'one Keep is enough to keep the seat');
  assert.match(await vote('c', voteId, 'replace'), /not yours to cast/, 'the member being voted on has no vote');

  const oldRoom = await podRoomOf(stage, 'c');
  const desk = await deskOf(stage, 'c');
  await vote('b', voteId, 'replace');
  assert.deepEqual(await nicknames(), ['Amber Fox', 'Blue Heron', 'Dusty Owl'], 'the first person waiting takes the seat');
  assert.match(await vote('a', voteId, 'keep'), /vote is over/);

  // The replaced member keeps their front desk, is told why, and gets an empty pod room.
  assert.equal(oldRoom.deleted, true);
  assert.equal(desk.deleted, false);
  assert.match(allPosts(desk), /gave your seat to someone new/);
  const waitingRoom = await podRoomOf(stage, 'c');
  assert.equal(waitingRoom.name, 'waiting-room');
  assert.match(lastPost(waitingRoom), /\*\*2 of 3\*\* people are waiting for the next pod/);

  // The newcomer sees the pod and is asked to say hello; the others are told who joined.
  const newcomer = await podRoomOf(stage, 'd');
  assert.match(podCard(newcomer)?.content ?? '', /Dusty Owl\*\* \(you\)/);
  assert.match(lastPost(newcomer), /Welcome to Pod: .+joining a pod that is already talking/);
  assert.equal(newcomer.name, (await podRoomOf(stage, 'a')).name, "the newcomer's room takes the pod's name");
  assert.doesNotMatch(allPosts(newcomer), /Waiting room/);
  assert.match(lastPost(await podRoomOf(stage, 'a')), /\*\*Dusty Owl\*\* has joined your pod/);
  assert.match(allPosts(await deskOf(stage, 'a')), /seat will go to someone new/);
  assert.match(allPosts(stage.staff), /voted to replace \*\*Coral Finch\*\*/);
});

test('someone voted out of a pod is not put back into it when another seat frees', async () => {
  await handleLeave(guild, 'a', db);
  assert.deepEqual(await nicknames(), ['Blue Heron', 'Dusty Owl', 'Ember Wolf']);
  assert.equal(await openSeat(db, (await memberByUser(db, server.id, 'c'))?.id ?? 0), undefined);
});

test('a note from an inactive member cancels the vote about them', async () => {
  // Everyone but Blue Heron keeps talking for another week.
  const week2 = 14 * DAY + 2 * HOUR;
  await speak('d', later(week2));
  await speak('e', later(week2));
  await runHabitSweep(guild, db, later(week2 + HOUR));
  assert.match(allPosts(await deskOf(stage, 'd')), /Blue Heron\*\* has not sent a voice note for a week/);

  await speak('b', later(week2 + 2 * HOUR));
  // The vote message itself is rewritten.
  assert.match(allPosts(await deskOf(stage, 'd')), /Blue Heron\*\* is back, so the vote is cancelled/);
  assert.doesNotMatch(allPosts(await deskOf(stage, 'd')), /Blue Heron\*\* has not sent a voice note for a week/);
  assert.doesNotMatch(podCard(await podRoomOf(stage, 'd'))?.content ?? '', /inactive/);
  assert.deepEqual(await nicknames(), ['Blue Heron', 'Dusty Owl', 'Ember Wolf']);
});

test('a vote that runs out of time keeps the member, and the pod is not asked again for a week', async () => {
  const week3 = 21 * DAY + 4 * HOUR;
  await speak('b', later(week3));
  await speak('e', later(week3));
  await runHabitSweep(guild, db, later(week3 + HOUR)); // Dusty Owl last spoke a week ago
  assert.match(allPosts(await deskOf(stage, 'b')), /Dusty Owl\*\* has not sent a voice note for a week/);

  await runHabitSweep(guild, db, later(week3 + 50 * HOUR));
  assert.match(allPosts(await deskOf(stage, 'b')), /vote is over\. \*\*Dusty Owl\*\* keeps their seat/);
  assert.ok((await nicknames()).includes('Dusty Owl'));

  const before = (await db.query('select id from votes')).length;
  await speak('b', later(week3 + 3 * DAY));
  await speak('e', later(week3 + 3 * DAY));
  await runHabitSweep(guild, db, later(week3 + 3 * DAY + HOUR));
  assert.equal((await db.query('select id from votes')).length, before, 'no new vote three days later');
});

test('a typed prompt reaches every pod room once, and nobody on the waiting list', async () => {
  const now = new Date();
  await addPrompt(db, { guildId: server.id, podId: null, body: 'What made you smile today?', voice: null, sendAt: now, createdBy: 'admin' });
  await sendDuePrompts(guild, db, now);
  for (const seated of ['b', 'd', 'e']) {
    assert.equal(lastPost(await podRoomOf(stage, seated)), '**Prompt:** What made you smile today?');
  }
  assert.doesNotMatch(allPosts(await podRoomOf(stage, 'c')), /Prompt/, 'Coral Finch is waiting, not in a pod');
  assert.match(lastPost(stage.staff), /reached 3 room\(s\)/);

  const posts = (await podRoomOf(stage, 'b')).visible.length;
  await sendDuePrompts(guild, db, new Date());
  assert.equal((await podRoomOf(stage, 'b')).visible.length, posts, 'it is not sent a second time');
});

test('a prompt set for later waits for its time', async () => {
  const now = new Date();
  const inAnHour = new Date(now.getTime() + HOUR);
  await addPrompt(db, { guildId: server.id, podId, body: 'Later prompt', voice: null, sendAt: inAnHour, createdBy: 'admin' });
  await sendDuePrompts(guild, db, now);
  assert.doesNotMatch(lastPost(await podRoomOf(stage, 'b')), /Later prompt/);
  await sendDuePrompts(guild, db, new Date(inAnHour.getTime() + 1000));
  assert.match(lastPost(await podRoomOf(stage, 'b')), /Later prompt/);
});

test('a prompt recorded in the staff channel arrives in pods as a voice note', async () => {
  server.join('admin', { admin: true });
  server.message('admin', stage.staff, { at: new Date(Date.now() - 5000) }); // a typed message, ignored
  const recording = server.message('admin', stage.staff, { voiceSeconds: 15 });
  server.message('someone-else', stage.staff, { voiceSeconds: 9, at: new Date(Date.now() + 5000) });
  assert.equal(latestVoiceNoteBy(stage.staff.fromPeople.values(), 'admin')?.id, recording.id);
  assert.equal(latestVoiceNoteBy(stage.staff.fromPeople.values(), 'nobody'), undefined);

  const now = new Date();
  await addPrompt(db, {
    guildId: server.id,
    podId: null,
    body: null,
    voice: { channelId: stage.staff.id, messageId: recording.id },
    sendAt: now,
    createdBy: 'admin',
  });
  await sendDuePrompts(guild, db, now);
  const arrived = (await podRoomOf(stage, 'e')).visible.at(-1);
  assert.deepEqual(arrived?.via, { username: 'Prompt', avatarURL: 'https://cdn.discordapp.com/embed/avatars/0.png', voiceNote: true });
});
