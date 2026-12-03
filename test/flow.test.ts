import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PermissionFlagsBits, type Client, type MessageReaction, type User } from 'discord.js';
import type { Db } from '../src/db/client.js';
import { counts, getGuildSettings, memberByUser, openSeat, podRoster } from '../src/db/store.js';
import { handleJoin, handleLeave, syncRooms } from '../src/members.js';
import { openPods } from '../src/pods.js';
import { handleRoomMessage, mirrorReaction } from '../src/relay.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { allPosts, deskOf, heard, lastPost, podCard, podRoomOf, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * One story, told in order: a server is set up, six people sign up, pods open, notes are
 * relayed and someone leaves. Each step checks what members and staff would have seen.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;

const PEOPLE = [
  { userId: 'u1', nickname: 'Amber Fox', gender: 'woman' },
  { userId: 'u2', nickname: 'Blue Heron', gender: 'woman' },
  { userId: 'u3', nickname: 'Coral Finch', gender: 'woman' },
  { userId: 'u4', nickname: 'Dusty Owl', gender: 'man' },
  { userId: 'u5', nickname: 'Ember Wolf', gender: 'man' },
  { userId: 'u6', nickname: 'Flint Hare', gender: 'man' },
] as const;

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 6 });
  server.join('admin', { admin: true });
  server.join('helper-bot', { bot: true });
  for (const person of PEOPLE) server.join(person.userId);
});
after(() => db.close());

test('setup makes the two shared channels, with sign-up at the top, and no private rooms yet', async () => {
  assert.equal(stage.intake.name, 'rules-and-intake');
  assert.equal(stage.about.name, 'what-is-milieu');
  assert.ok(Number(stage.intake.id) < Number(stage.about.id), 'sign-up and rules come first');
  assert.match(lastPost(stage.intake), /Get started/);
  assert.equal(stage.about.visible.length, 0, 'the description is left for staff to write');

  const everyone = stage.intake.overwrites[0] as { allow: bigint[]; deny: bigint[] };
  assert.ok(everyone.allow.includes(PermissionFlagsBits.ViewChannel));
  assert.ok(everyone.deny.includes(PermissionFlagsBits.SendMessages), 'members read the shared channels but cannot post');

  assert.equal(await syncRooms(guild, db), 0);
  assert.equal(server.named('waiting-room').length, 0);
});

test('the sign-up form refuses an unticked 18+ box, a taken nickname and staff accounts', async () => {
  assert.match(await signUp(stage, 'u1', { nickname: 'Amber Fox', gender: 'woman', adult: false }), /18 or older/);
  assert.equal((await memberByUser(db, server.id, 'u1'))?.signedUp ?? false, false);
  assert.equal(server.named('waiting-room').length, 0, 'no rooms are made for a refused sign-up');

  assert.match(await signUp(stage, 'admin', { nickname: 'The Boss', gender: 'man' }), /Staff accounts cannot join/);

  await signUp(stage, 'u1', { nickname: 'Amber Fox', gender: 'woman' });
  assert.match(await signUp(stage, 'u2', { nickname: 'amber fox', gender: 'woman' }), /already has the nickname/);
});

test('the sign-up form refuses an offensive nickname, and one that gives away the Discord account', async () => {
  const rooms = server.named('waiting-room').length;
  assert.match(await signUp(stage, 'u2', { nickname: 'Sh1t Head', gender: 'woman' }), /not allowed here.*Get started/s);
  const own = { gender: 'woman', discordName: 'blue_heron_22' } as const;
  assert.match(await signUp(stage, 'u2', { ...own, nickname: 'BlueHeron' }), /not your Discord name.*Get started/s);
  assert.match(await signUp(stage, 'u2', { ...own, nickname: 'Heron' }), /not your Discord name/);
  assert.equal((await memberByUser(db, server.id, 'u2'))?.signedUp ?? false, false);
  assert.equal(server.named('waiting-room').length, rooms, 'no rooms are made for a refused sign-up');
});

test('signing up gives a waiting room above a front desk, with the last questions waiting at the desk', async () => {
  const room = await podRoomOf(stage, 'u1');
  const desk = await deskOf(stage, 'u1');
  assert.deepEqual([room.name, desk.name], ['waiting-room', 'front-desk']);
  assert.ok(Number(room.id) < Number(desk.id), 'the pod room is made first, so it sits above the desk');
  assert.equal(room.parentId, desk.parentId);

  const mine = (channel: typeof room) => channel.overwrites[2] as { id: string; allow: bigint[]; deny: bigint[] };
  assert.equal(mine(room).id, 'u1');
  assert.ok(mine(room).allow.includes(PermissionFlagsBits.SendVoiceMessages));
  assert.ok(mine(desk).deny.includes(PermissionFlagsBits.SendMessages), 'the desk is used through buttons only');

  assert.match(lastPost(room), /Waiting room.*signed up as \*\*Amber Fox\*\*.*\*\*1 of 6\*\* people have signed up/s);
  const posts = desk.visible.map((post) => post.content);
  assert.match(posts[0] ?? '', /Front desk/);
  assert.ok(desk.visible[0]?.pinned, 'the desk button is pinned');
  assert.match(posts[1] ?? '', /colour/);
  assert.match(posts[2] ?? '', /How often do you feel lonely/);
  assert.match(lastPost(stage.staff), /Sign-up 1: \*\*Amber Fox\*\*/);
});

test('a voice note sent before pods open is held back', async () => {
  const room = await podRoomOf(stage, 'u1');
  const note = server.message('u1', room, { voiceSeconds: 10 });
  await handleRoomMessage(note, db);
  assert.equal(note.removed, true);
  assert.match(lastPost(room), /has not opened yet/);
});

test('pods cannot open before the launch number, and the waiting rooms keep count', async () => {
  const { settings } = await getGuildSettings(db, server.id);
  for (const person of PEOPLE.slice(1, 5)) await signUp(stage, person.userId, person);
  // Running `/pilot open-pods` early changes nothing.
  const early = await openPods(guild, db, settings, 1);
  assert.deepEqual([early.opened.length, early.waiting, early.needed, early.first], [0, 5, 6, true]);
  assert.deepEqual(await counts(db, server.id), { signedUp: 5, waiting: 5, seated: 0, pods: 0 });

  // The first person's waiting room has kept count as the others arrived, in one message.
  const first = await podRoomOf(stage, 'u1');
  assert.match(allPosts(first), /\*\*5 of 6\*\* people have signed up\. Pods open by themselves when the last one arrives/);
  assert.equal(first.visible.filter((post) => post.content.startsWith('**Waiting room.**')).length, 1);
});

test('the first pods open by themselves when the launch number signs up, and each member sees their pod', async () => {
  await signUp(stage, 'u6', PEOPLE[5]);
  // Three women and three men in pods of three can only be one pod of each.
  const pods = await db.query<{ gender_recipe: string }>('select gender_recipe from pods where guild_id = $1', [server.id]);
  assert.deepEqual(pods.map((pod) => pod.gender_recipe).sort(), ['men', 'women']);
  assert.deepEqual(await counts(db, server.id), { signedUp: 6, waiting: 0, seated: 6, pods: 2 });
  assert.match(
    lastPost(stage.staff),
    /\*\*The first pods are open\.\*\* 6 people placed, 0 still waiting\.\nPod \d+ · .+: (male|female), (narrow|any) age, 3 members\nPod \d+ · /,
  );
  assert.doesNotMatch(allPosts(stage.staff), /open-pods/, 'staff are not asked to do anything');

  const room = await podRoomOf(stage, 'u1');
  const card = podCard(room);
  assert.ok(card?.pinned);
  assert.match(card.content, /\*\*Amber Fox\*\* \(you\) · no notes yet/);
  assert.match(card.content, /\*\*Blue Heron\*\* · no notes yet/);
  assert.doesNotMatch(card.content, /Dusty Owl/, 'the other pod is not shown');
  assert.match(card.content, /up to 1:00/);
  assert.match(card.content, /front desk/);
  assert.match(card.content, /^\*\*Pod: [A-Z][a-z]+ [A-Z][A-Za-z ]+\*\*\n/, 'the card is headed by the pod name');
  assert.match(lastPost(room), /\*\*Pod: .+ is open\.\*\*/);
  assert.doesNotMatch(allPosts(room), /Waiting room/, 'the waiting count is cleared');

  // The room takes the pod's name, and pod-mates' rooms share it while the other pod's differs.
  assert.match(room.name, /^pod-[a-z]+(-[a-z]+)+$/);
  assert.equal((await podRoomOf(stage, 'u2')).name, room.name);
  assert.notEqual((await podRoomOf(stage, 'u4')).name, room.name);
  assert.equal(server.named('waiting-room').length, 0);
});

test('a voice note reaches every pod-mate as a voice note under the pod name, and nobody else', async () => {
  const mine = await podRoomOf(stage, 'u1');
  const note = server.message('u1', mine, { voiceSeconds: 20 });
  await handleRoomMessage(note, db);
  assert.equal(note.removed, false, "the sender's own note stays in their room");

  for (const mate of ['u2', 'u3']) {
    const relayed = (await podRoomOf(stage, mate)).visible.filter((post) => post.via);
    assert.equal(relayed.length, 1);
    assert.deepEqual(relayed[0]?.via, {
      username: 'Amber Fox',
      avatarURL: `https://cdn.discordapp.com/embed/avatars/${(await memberByUser(db, server.id, 'u1'))?.avatar}.png`,
      voiceNote: true,
    });
  }
  assert.equal(heard(await podRoomOf(stage, 'u4')), 0, 'the other pod hears nothing');
  assert.equal(heard(await deskOf(stage, 'u2')), 0, 'notes go to the pod room, never the front desk');

  const [logged] = await db.query<{ seconds: number; delivered: number; failed: number }>(
    'select seconds, delivered, failed from notes',
  );
  assert.deepEqual(logged, { seconds: 20, delivered: 2, failed: 0 });

  // Everyone's pod card now shows when Amber Fox last spoke.
  assert.match(podCard(await podRoomOf(stage, 'u2'))?.content ?? '', /\*\*Amber Fox\*\* · last note <t:\d+:R>/);
});

test('typed messages and over-long notes are removed and never relayed', async () => {
  const mine = await podRoomOf(stage, 'u2');
  const relayedBefore = heard(await podRoomOf(stage, 'u1'));

  const text = server.message('u2', mine);
  await handleRoomMessage(text, db);
  assert.equal(text.removed, true);
  assert.match(lastPost(mine), /voice notes only/);

  const long = server.message('u2', mine, { voiceSeconds: 61 });
  await handleRoomMessage(long, db);
  assert.equal(long.removed, true);
  assert.match(lastPost(mine), /That note was 1:01\. The limit is 1:00/);

  const staffInRoom = server.message('admin', mine);
  await handleRoomMessage(staffInRoom, db);
  assert.equal(staffInRoom.removed, false, 'staff looking into a room are left alone');

  assert.equal(heard(await podRoomOf(stage, 'u1')), relayedBefore);
});

test('a note whose audio cannot be fetched is not passed on, and the sender is told', async () => {
  const mine = await podRoomOf(stage, 'u1');
  const before = { mine: mine.visible.length, theirs: heard(await podRoomOf(stage, 'u2')) };
  const notes = (await db.query('select id from notes')).length;
  await handleRoomMessage(server.message('u1', mine, { voiceSeconds: 5, brokenAudio: true }), db);
  assert.equal(heard(await podRoomOf(stage, 'u2')), before.theirs);
  assert.equal((await db.query('select id from notes')).length, notes, 'nothing is logged as sent');
  assert.match(lastPost(mine), /could not be delivered\. Please try again/);
  assert.equal(mine.visible.length, before.mine + 1);
});

test('a relay webhook deleted in Discord is made again, so the next note still arrives', async () => {
  const theirs = await podRoomOf(stage, 'u2');
  const before = heard(theirs);
  theirs.breakWebhook();
  await handleRoomMessage(server.message('u1', await podRoomOf(stage, 'u1'), { voiceSeconds: 5 }), db);
  assert.equal(heard(theirs), before + 1);
  assert.equal(heard(await podRoomOf(stage, 'u3')), before + 1);
});

test('an emoji reaction on one copy of a note appears on the other copies', async () => {
  const copyInU2 = (await podRoomOf(stage, 'u2')).visible.find((post) => post.via);
  const copyInU3 = (await podRoomOf(stage, 'u3')).visible.find((post) => post.via);
  assert.ok(copyInU2 && copyInU3);

  const client = { user: { id: server.botId }, channels: { fetch: async (id: string) => server.room(id) } };
  await mirrorReaction(
    { message: { id: copyInU2.id }, emoji: { id: null, name: '👍' } } as unknown as MessageReaction,
    { id: 'u2' } as User,
    db,
    client as unknown as Client,
  );
  assert.deepEqual(copyInU3.reactions, ['👍']);
  assert.deepEqual(copyInU2.reactions, [], 'the copy that was reacted to is not reacted to again');
});

test('when someone leaves the server both their rooms go, and their pod no longer lists them', async () => {
  const leaver = await memberByUser(db, server.id, 'u3');
  const seat = await openSeat(db, leaver?.id ?? 0);
  const oldRoom = await podRoomOf(stage, 'u3');
  const oldDesk = await deskOf(stage, 'u3');
  assert.ok(seat);

  await handleLeave(guild, 'u3', db);
  assert.deepEqual([oldRoom.deleted, oldDesk.deleted], [true, true]);
  assert.deepEqual((await podRoster(db, seat.podId)).map((mate) => mate.nickname).sort(), ['Amber Fox', 'Blue Heron']);
  assert.doesNotMatch(podCard(await podRoomOf(stage, 'u1'))?.content ?? '', /Coral Finch/);

  // A note sent afterwards goes only to the pod-mate who is still there.
  const before = heard(await podRoomOf(stage, 'u2'));
  await handleRoomMessage(server.message('u1', await podRoomOf(stage, 'u1'), { voiceSeconds: 5 }), db);
  assert.equal(heard(await podRoomOf(stage, 'u2')), before + 1);
});

test('someone who comes back to the server gets fresh rooms and takes the free seat in their old pod', async () => {
  await handleJoin(server.join('u3'), db);
  const room = await podRoomOf(stage, 'u3');
  assert.equal(room.name, (await podRoomOf(stage, 'u1')).name);
  assert.match(lastPost(room), /Welcome to Pod: .+joining a pod that is already talking/);
  assert.match(podCard(room)?.content ?? '', /Coral Finch\*\* \(you\)/);
  assert.match(lastPost(await podRoomOf(stage, 'u1')), /\*\*Coral Finch\*\* has joined your pod/);
  assert.match(allPosts(await deskOf(stage, 'u3')), /Front desk/);
  assert.equal(heard(room), 0, 'none of the notes from before they left are in the new room');
  assert.equal(server.named('waiting-room').length, 0);

  // Someone who never signed up gets no rooms by joining; they start at the shared channel.
  await handleJoin(server.join('newcomer'), db);
  assert.equal(server.named('waiting-room').length, 0);
  assert.deepEqual(await counts(db, server.id), { signedUp: 6, waiting: 0, seated: 6, pods: 2 });
});

test('after launch, new sign-ups wait until there are enough for a pod, which then opens without staff', async () => {
  for (const userId of ['u7', 'u8', 'u9']) server.join(userId);
  await signUp(stage, 'u7', { nickname: 'Gold Wren', gender: 'man' });
  await signUp(stage, 'u8', { nickname: 'Hazel Moth', gender: 'man' });
  const waiting = await podRoomOf(stage, 'u7');
  assert.equal(waiting.name, 'waiting-room');
  assert.match(lastPost(waiting), /\*\*2 of 3\*\* people are waiting for the next pod/);
  assert.doesNotMatch(allPosts(stage.staff), /Opened from the waiting room/);

  await signUp(stage, 'u9', { nickname: 'Ivory Lark', gender: 'man' });
  assert.deepEqual(await counts(db, server.id), { signedUp: 9, waiting: 0, seated: 9, pods: 3 });
  const room = await podRoomOf(stage, 'u7');
  assert.match(room.name, /^pod-/);
  // The order of names on a card carries no meaning.
  for (const name of ['Gold Wren', 'Hazel Moth', 'Ivory Lark']) assert.match(podCard(room)?.content ?? '', new RegExp(name));
  assert.match(lastPost(room), /\*\*Pod: .+ is open\.\*\*/);
  assert.match(lastPost(stage.staff), /Opened from the waiting room:\nPod \d+ · .+: male, (narrow|any) age, 3 members/);
});

test('two people signing up at the same moment are not both given the one free seat', async () => {
  const seat = await openSeat(db, (await memberByUser(db, server.id, 'u1'))?.id ?? 0);
  assert.ok(seat);
  for (const userId of ['u10', 'u11']) server.join(userId);
  await handleLeave(guild, 'u1', db);
  assert.equal((await podRoster(db, seat.podId)).length, 2);

  await Promise.all([
    signUp(stage, 'u10', { nickname: 'Jade Swift', gender: 'woman' }),
    signUp(stage, 'u11', { nickname: 'Kelp Robin', gender: 'woman' }),
  ]);
  assert.equal((await podRoster(db, seat.podId)).length, 3, 'the pod is full, not over-full');
  assert.deepEqual(await counts(db, server.id), { signedUp: 10, waiting: 1, seated: 9, pods: 3 });
  assert.equal(server.named('waiting-room').length, 1);
});
