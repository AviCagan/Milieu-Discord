import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Client, MessageReaction, ModalSubmitInteraction, User } from 'discord.js';
import type { Db } from '../src/db/client.js';
import {
  counts,
  getGuildSettings,
  memberByUser,
  openSeat,
  podRoster,
  saveSettings,
  setStaffChannel,
} from '../src/db/store.js';
import { handleIntakeForm } from '../src/intake.js';
import { ensureRoom, handleLeave, syncRooms } from '../src/members.js';
import { openPods } from '../src/pods.js';
import { handleRoomMessage, mirrorReaction } from '../src/relay.js';
import { testDb } from './helpers/db.js';
import { FakeServer, type FakeRoom } from './helpers/discord.js';

/**
 * One story, told in order: a server is set up, six people sign up, pods open, notes are
 * relayed and someone leaves. Each step checks what members and staff would have seen.
 */

let db: Db;
const server = new FakeServer();
const guild = server.guild;
let staff: FakeRoom;

const PEOPLE = [
  { userId: 'u1', podName: 'Amber Fox', gender: 'woman' },
  { userId: 'u2', podName: 'Blue Heron', gender: 'woman' },
  { userId: 'u3', podName: 'Coral Finch', gender: 'woman' },
  { userId: 'u4', podName: 'Dusty Owl', gender: 'man' },
  { userId: 'u5', podName: 'Ember Wolf', gender: 'man' },
  { userId: 'u6', podName: 'Flint Hare', gender: 'man' },
] as const;

before(async () => {
  db = await testDb();
  staff = server.addRoom();
  await setStaffChannel(db, server.id, staff.id);
  await saveSettings(db, server.id, { podSize: 3, podsOpenAt: 6 });
});
after(() => db.close());

const roomOf = async (userId: string) => server.room((await memberByUser(db, server.id, userId))?.roomChannelId);
const lastPost = (room: FakeRoom) => room.visible.at(-1)?.content ?? '';

/** Fill in and submit the sign-up form as this person, from their own room. */
async function submitForm(
  userId: string,
  form: { podName: string; gender: string; adult?: boolean },
): Promise<{ replies: string[]; updates: string[] }> {
  const room = await roomOf(userId);
  const seen = { replies: [] as string[], updates: [] as string[] };
  const interaction = {
    channelId: room.id,
    user: { id: userId },
    guildId: server.id,
    guild,
    fields: {
      getCheckbox: () => form.adult ?? true,
      getStringSelectValues: (id: string) => ({ gender: [form.gender], age: ['1'], interests: ['Music', 'Books'] })[id] ?? [],
      getTextInputValue: () => form.podName,
    },
    isFromMessage: () => true,
    update: async (message: { content: string }) => void seen.updates.push(message.content),
    reply: async (message: { content: string }) => void seen.replies.push(message.content),
    followUp: (message: { content: string }) => room.send(message),
  };
  await handleIntakeForm(interaction as unknown as ModalSubmitInteraction<'cached'>, db);
  return seen;
}

test('setup gives every ordinary member a private room with the welcome', async () => {
  server.join('admin', { admin: true });
  server.join('helper-bot', { bot: true });
  for (const person of PEOPLE) server.join(person.userId);

  assert.equal(await syncRooms(guild, db), 6);
  assert.equal(await syncRooms(guild, db), 0, 'running it again makes no second room');
  assert.equal(await memberByUser(db, server.id, 'admin'), undefined, 'staff get no room');
  assert.equal(server.categories.length, 1);

  const room = await roomOf('u1');
  assert.match(lastPost(room), /Get started/);
  assert.equal(room.overwrites.length, 3, 'hidden from everyone, open to the bot and the member');
});

test('the sign-up form refuses anyone who does not tick the 18+ box, and a taken pod name', async () => {
  const unticked = await submitForm('u1', { podName: 'Amber Fox', gender: 'woman', adult: false });
  assert.match(unticked.replies[0] ?? '', /18 or older/);
  assert.equal((await memberByUser(db, server.id, 'u1'))?.signedUp, false);

  const first = await submitForm('u1', { podName: 'Amber Fox', gender: 'woman' });
  assert.match(first.updates[0] ?? '', /signed up as \*\*Amber Fox\*\*.*6 people.*So far there are 1/);
  const room = await roomOf('u1');
  assert.match(room.visible.at(-2)?.content ?? '', /colour/);
  assert.match(lastPost(room), /How often do you feel lonely/);
  assert.match(lastPost(staff), /Sign-up 1: \*\*Amber Fox\*\*/);

  const taken = await submitForm('u2', { podName: 'amber fox', gender: 'woman' });
  assert.match(taken.replies[0] ?? '', /already has the pod name/);
});

test('a voice note sent before pods open is held back', async () => {
  const room = await roomOf('u1');
  const note = server.message('u1', room, { voiceSeconds: 10 });
  await handleRoomMessage(note, db);
  assert.equal(note.removed, true);
  assert.match(lastPost(room), /has not opened yet/);
});

test('staff are told when the launch number is reached, and pods cannot open before it', async () => {
  const { settings } = await getGuildSettings(db, server.id);
  for (const person of PEOPLE.slice(1, 5)) await submitForm(person.userId, person);
  const early = await openPods(guild, db, settings, 1);
  assert.deepEqual([early.opened.length, early.waiting, early.needed], [0, 5, 6]);

  await submitForm('u6', PEOPLE[5]);
  assert.match(lastPost(staff), /6 people have signed up.*\/pilot open-pods/);
});

test('opening pods seats everyone and shows each member their pod', async () => {
  const { settings } = await getGuildSettings(db, server.id);
  const result = await openPods(guild, db, settings, 1);
  // Three women and three men in pods of three can only be one pod of each.
  assert.deepEqual(result.opened.map((pod) => pod.genderRecipe).sort(), ['men', 'women']);
  assert.equal(result.waiting, 0);
  assert.deepEqual(await counts(db, server.id), { signedUp: 6, waiting: 0, seated: 6, pods: 2 });

  const room = await roomOf('u1');
  const card = room.visible.find((post) => post.content.startsWith('**Your pod**'));
  assert.ok(card?.pinned);
  assert.match(card.content, /\*\*Amber Fox\*\* \(you\) · no notes yet/);
  assert.match(card.content, /\*\*Blue Heron\*\* · no notes yet/);
  assert.doesNotMatch(card.content, /Dusty Owl/, 'the other pod is not shown');
  assert.match(card.content, /up to 1:00/);
  assert.match(lastPost(room), /Your pod is open/);
});

test('a voice note reaches every pod-mate as a voice note under the pod name, and nobody else', async () => {
  const mine = await roomOf('u1');
  const note = server.message('u1', mine, { voiceSeconds: 20 });
  await handleRoomMessage(note, db);
  assert.equal(note.removed, false, "the sender's own note stays in their room");

  for (const mate of ['u2', 'u3']) {
    const relayed = (await roomOf(mate)).visible.filter((post) => post.via);
    assert.equal(relayed.length, 1);
    assert.deepEqual(relayed[0]?.via, {
      username: 'Amber Fox',
      avatarURL: `https://cdn.discordapp.com/embed/avatars/${(await memberByUser(db, server.id, 'u1'))?.avatar}.png`,
      voiceNote: true,
    });
  }
  assert.equal((await roomOf('u4')).visible.filter((post) => post.via).length, 0, 'the other pod hears nothing');

  const [logged] = await db.query<{ seconds: number; delivered: number; failed: number }>(
    'select seconds, delivered, failed from notes',
  );
  assert.deepEqual(logged, { seconds: 20, delivered: 2, failed: 0 });

  // Everyone's pod card now shows when Amber Fox last spoke.
  const theirCard = (await roomOf('u2')).visible.find((post) => post.content.startsWith('**Your pod**'));
  assert.match(theirCard?.content ?? '', /\*\*Amber Fox\*\* · last note <t:\d+:R>/);
});

test('typed messages and over-long notes are removed and never relayed', async () => {
  const mine = await roomOf('u2');
  const relayedBefore = (await roomOf('u1')).visible.filter((post) => post.via).length;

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

  assert.equal((await roomOf('u1')).visible.filter((post) => post.via).length, relayedBefore);
});

test('an emoji reaction on one copy of a note appears on the other copies', async () => {
  const copyInU2 = (await roomOf('u2')).visible.find((post) => post.via);
  const copyInU3 = (await roomOf('u3')).visible.find((post) => post.via);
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

test('when someone leaves the server their seat is freed and their pod no longer lists them', async () => {
  const leaver = await memberByUser(db, server.id, 'u3');
  const seat = await openSeat(db, leaver?.id ?? 0);
  const oldRoom = await roomOf('u3');
  assert.ok(seat);

  await handleLeave(guild, 'u3', db);
  assert.equal(oldRoom.deleted, true);
  assert.deepEqual((await podRoster(db, seat.podId)).map((mate) => mate.podName), ['Amber Fox', 'Blue Heron']);
  const card = (await roomOf('u1')).visible.find((post) => post.content.startsWith('**Your pod**'));
  assert.doesNotMatch(card?.content ?? '', /Coral Finch/);

  // A note sent afterwards goes only to the pod-mate who is still there.
  await handleRoomMessage(server.message('u1', await roomOf('u1'), { voiceSeconds: 5 }), db);
  assert.equal((await roomOf('u2')).visible.filter((post) => post.via).length, 2);
});

test('someone who comes back gets a fresh room and waits for the next pod', async () => {
  assert.equal(await ensureRoom(server.join('u3'), db), true);
  const room = await roomOf('u3');
  assert.match(lastPost(room), /signed up as \*\*Coral Finch\*\*.*waiting list for the next pod/);
  assert.equal(room.visible.filter((post) => post.via).length, 0, "none of the old pod's notes are in the new room");
});
