import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ButtonInteraction } from 'discord.js';
import type { Db } from '../src/db/client.js';
import {
  addBlock,
  closePod,
  counts,
  markLeft,
  memberById,
  memberByNickname,
  memberByUser,
  openSeat,
  podRoster,
  setInactive,
  waitingMembers,
} from '../src/db/store.js';
import { INTAKE_START, handleIntakeStart } from '../src/intake.js';
import { handleJoin, removeFromPod, renameMember, resetPodRoom, restoreToPilot, syncRooms } from '../src/members.js';
import { settlePods } from '../src/placement.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { deskOf, lastPost, podCard, podRoomOf, setUp, signUp, type Stage } from './helpers/scenario.js';

/** A fourth story, in pods of three: who is and is not placed after a pod closes, a block, a return and a restart. */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
const NAMES: Record<string, string> = { a: 'Amber Fox', b: 'Blue Heron', c: 'Coral Finch', d: 'Dusty Owl', e: 'Ember Wolf', f: 'Fern Otter' };

const idOf = async (userId: string) => (await memberByUser(db, server.id, userId))?.id ?? 0;
const podOf = async (userId: string) => (await openSeat(db, await idOf(userId)))?.podId;
const join = (userId: string) => signUp(stage, userId, { nickname: NAMES[userId] ?? userId, gender: 'woman' });

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 3, podStartsAt: 3, notesInARow: 0 });
  for (const userId of Object.keys(NAMES)) server.join(userId);
  for (const userId of ['a', 'b', 'c']) await join(userId);
});
after(() => db.close());

test('the members of a pod staff closed are not simply put back together', async () => {
  const podId = (await podOf('a')) ?? 0;
  for (const member of (await closePod(db, server.id, podId)) ?? []) await resetPodRoom(guild, db, member.id, 'Your pod has been closed.');
  await settlePods(guild, db);
  assert.deepEqual(await counts(db, server.id), { signedUp: 3, waiting: 3, seated: 0, pods: 0 });
  assert.match(lastPost(await podRoomOf(stage, 'a')), /You will be placed in a pod soon/);

  // Someone from outside lets a pod form, with one of the three left waiting for the next.
  await join('d');
  assert.deepEqual(await counts(db, server.id), { signedUp: 4, waiting: 1, seated: 3, pods: 1 });
  assert.notEqual(await podOf('d'), undefined);
});

test('a new pod is not opened with two people who have a block between them', async () => {
  const [left] = await waitingMembers(db, server.id);
  assert.ok(left);
  await join('e');
  await addBlock(db, await idOf('e'), left.id);
  await join('f');
  // Three are waiting, but the only pod they could make would seat the blocked pair together.
  assert.deepEqual(await counts(db, server.id), { signedUp: 6, waiting: 3, seated: 3, pods: 1 });
});

test('someone the bot did not see come back is placed again once they press Get started', async () => {
  // Fern Otter left and rejoined while the bot was offline: still marked as gone, rooms forgotten.
  await markLeft(db, await idOf('f'));
  assert.equal((await waitingMembers(db, server.id)).some((member) => member.nickname === 'Fern Otter'), false);

  let told = '';
  await handleIntakeStart(
    {
      customId: INTAKE_START,
      user: { id: 'f' },
      member: server.member('f'),
      guildId: server.id,
      guild,
      deferReply: async () => undefined,
      editReply: async (message: string) => void (told = message),
    } as unknown as ButtonInteraction<'cached'>,
    db,
  );
  assert.match(told, /already signed up as \*\*Fern Otter\*\*/);
  assert.equal((await waitingMembers(db, server.id)).some((member) => member.nickname === 'Fern Otter'), true);
  assert.match(lastPost(await podRoomOf(stage, 'f')), /You will be placed in a pod soon/);
});

test('starting up tidies after someone who left while the bot was offline, and their seat is filled', async () => {
  const podId = (await podOf('d')) ?? 0;
  const [room, desk] = [await podRoomOf(stage, 'd'), await deskOf(stage, 'd')];
  server.people.delete('d'); // gone from the server, with no leave event seen
  await syncRooms(guild, db);
  assert.deepEqual([room.deleted, desk.deleted], [true, true]);
  assert.equal(await podOf('d'), undefined);
  assert.equal((await podRoster(db, podId)).length, 3, 'someone waiting took the seat');
  assert.equal((await counts(db, server.id)).signedUp, 5);
});

test('an inactive member who rejoins gets the role again, and restoring a removed one clears the inactive mark', async () => {
  const [waiting] = await waitingMembers(db, server.id);
  assert.ok(waiting);
  await setInactive(db, waiting.id, new Date());
  server.people.delete(waiting.userId);
  await markLeft(db, waiting.id);
  await handleJoin(server.join(waiting.userId), db);
  assert.deepEqual(server.rolesOf(waiting.userId), ['inactive']);

  // Removed for good, as when staff remove someone from the server.
  assert.equal(await removeFromPod(guild, db, waiting.id, new Date(), { final: true }), 'out');
  const removed = await memberByUser(db, server.id, waiting.userId);
  assert.ok(removed?.removed && removed.inactive);
  assert.equal(await restoreToPilot(guild, db, removed), true);
  const restored = await memberByUser(db, server.id, waiting.userId);
  assert.deepEqual([restored?.removed, restored?.inactive], [false, false]);
  assert.equal((await waitingMembers(db, server.id)).some((member) => member.id === waiting.id), true);
});

test('staff can give a member a different nickname, and their pod sees it', async () => {
  const [seated, other] = await podRoster(db, (await podOf('a')) ?? (await podOf('b')) ?? (await podOf('c')) ?? 0);
  assert.ok(seated && other);
  const member = await memberById(db, seated.memberId);
  assert.ok(member);

  assert.deepEqual(await renameMember(guild, db, member, 'Sexy Beast'), {
    problem: 'That name is not allowed here. Please use your first name or a nickname you go by.',
  });
  assert.match(('problem' in (await renameMember(guild, db, member, other.nickname)) && 'taken') || '', /taken/);
  assert.equal((await memberById(db, member.id))?.nickname, seated.nickname, 'a refused name changes nothing');

  assert.deepEqual(await renameMember(guild, db, member, ' Gentle  Brook '), { nickname: 'Gentle Brook' });
  assert.equal((await memberByNickname(db, server.id, 'gentle brook'))?.id, member.id);
  assert.equal(await memberByNickname(db, server.id, seated.nickname), undefined, 'the old name is free again');
  const card = podCard(server.room(other.roomChannelId))?.content ?? '';
  assert.match(card, /\*\*Gentle Brook\*\*/);
  assert.doesNotMatch(card, new RegExp(seated.nickname));
  assert.match(lastPost(server.room(member.deskChannelId)), /Staff have changed your nickname to \*\*Gentle Brook\*\*/);
});
