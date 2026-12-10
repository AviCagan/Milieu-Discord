import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ButtonInteraction, ChatInputCommandInteraction } from 'discord.js';
import { handlePilot } from '../src/commands.js';
import type { Db } from '../src/db/client.js';
import {
  addBlock,
  addReport,
  closePod,
  counts,
  exportMembers,
  getGuildSettings,
  hostSeats,
  memberByUser,
  openSeat,
  podActivity,
  podName,
  podRoster,
  podsWithSpace,
  removeBlocks,
  seatActivity,
  waitingMembers,
} from '../src/db/store.js';
import { clearHostRooms, startHosting } from '../src/host.js';
import { handleLeave, renameMember, resetPodRoom, syncRooms } from '../src/members.js';
import { settlePods } from '../src/placement.js';
import { addToPromptList } from '../src/promptList.js';
import { nextPromptTime, sendDailyPrompts } from '../src/prompts.js';
import { DEFAULT_SETTINGS } from '../src/settings.js';
import { handleRoomMessage } from '../src/relay.js';
import { REPORT_ACT_PREFIX, handleReportAction } from '../src/reports.js';
import { resetPilot } from '../src/reset.js';
import { nudgeUnfinishedSignUps } from '../src/signUpNudge.js';
import { testDb } from './helpers/db.js';
import { FakeServer, type FakeRoom } from './helpers/discord.js';
import { allPosts, heard, lastPost, podCard, podRoomOf, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * The host, in pods of three: one of the team sits in every pod under an ordinary nickname, to
 * get people talking. They are an extra voice and never take a member's place, and they have a
 * room of their own for each pod.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
let podA: number;
let podB: number;
let host: string;

const NAMES: Record<string, string> = {
  a: 'Amber Fox',
  b: 'Blue Heron',
  c: 'Coral Finch',
  d: 'Dusty Owl',
  e: 'Ember Wolf',
  f: 'Fern Otter',
  g: 'Gold Wren',
};
const DAY = 24 * 3_600_000;

const idOf = async (userId: string) => (await memberByUser(db, server.id, userId))?.id ?? 0;
const podOf = async (userId: string) => (await openSeat(db, await idOf(userId)))?.podId;
const join = (userId: string) => signUp(stage, userId, { nickname: NAMES[userId] ?? userId, gender: 'woman' });
/** The host's room for a pod. */
const hostRoom = async (podId: number): Promise<FakeRoom> =>
  server.room((await hostSeats(db, server.id)).find((seat) => seat.podId === podId)?.roomChannelId);
const speak = async (userId: string, room: FakeRoom) => handleRoomMessage(server.message(userId, room, { voiceSeconds: 8 }), db);
/** Who is on a pod's card, as this room shows it. */
const onCard = (room: FakeRoom) => [...(podCard(room)?.content ?? '').matchAll(/^- \*\*(.+?)\*\*/gm)].map((match) => match[1]).sort();
const voices = (room: FakeRoom) => room.visible.flatMap((post) => (post.via ? [post.via.username] : []));

/** Run `/pilot host on` or `/pilot host off` as an administrator. Returns what they were told. */
async function pilotHost(subcommand: 'on' | 'off', userId?: string): Promise<string> {
  let told = '';
  const say = async (message: string | { content: string }) => void (told = typeof message === 'string' ? message : message.content);
  await handlePilot(
    {
      guild,
      guildId: server.id,
      user: { id: 'admin' },
      memberPermissions: { has: () => true },
      options: {
        getSubcommandGroup: () => 'host',
        getSubcommand: () => subcommand,
        getUser: () => ({ id: userId, bot: server.people.get(userId ?? '')?.bot ?? false }),
        getString: () => null,
        getInteger: () => null,
      },
      deferReply: async () => undefined,
      editReply: say,
    } as unknown as ChatInputCommandInteraction<'cached'>,
    db,
  );
  return told;
}

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 3, podStartsAt: 3, notesInARow: 0 });
  for (const userId of Object.keys(NAMES)) server.join(userId);
  server.join('admin', { admin: true });
  server.join('nuri', { admin: true });
  server.join('listing-bot', { bot: true });
});
after(() => db.close());

test('staff choose the host: a person in the server who is not signed up as a member', async () => {
  await join('g');
  assert.match(await pilotHost('on', 'g'), /is signed up as a member, \*\*Gold Wren\*\*, and a host cannot also be a member/);
  assert.match(await pilotHost('on', 'listing-bot'), /has to be a person in this server/);
  assert.match(await pilotHost('on', 'nobody-here'), /has to be a person in this server/);
  assert.match(await pilotHost('off'), /There is no host/);
  assert.equal((await getGuildSettings(db, server.id)).hostUserId, null);

  const told = await pilotHost('on', 'nuri');
  host = (await memberByUser(db, server.id, 'nuri'))?.nickname ?? '';
  assert.ok(host.length > 0 && !Object.values(NAMES).includes(host), 'the host gets a nickname nobody else has');
  assert.equal(told, `<@nuri> now hosts every pod as **${host}**. They are in 0 pod(s) now, each with its own room under **Hosting**, and join every new pod as it opens. Pods see an ordinary pod-mate; the host does not take one of a pod's places.`);
  assert.match(lastPost(stage.staff), /now hosts every pod/);
  assert.match(await pilotHost('on', 'admin'), /<@nuri> is the host already\. Run `\/pilot host off` first/);

  // The host is not a member: they are not waiting for a pod, and are not reminded to sign up.
  assert.deepEqual((await waitingMembers(db, server.id)).map((member) => member.nickname), ['Gold Wren']);
  server.people.set('nuri', { admin: false, bot: false, roles: new Set() });
  server.joinedAt.set('nuri', new Date(Date.now() - 2 * DAY));
  await nudgeUnfinishedSignUps(guild, db, new Date());
  assert.ok(!server.dms.some((dm) => dm.userId === 'nuri'));
});

test('the host is in a pod from the moment it opens, as one more pod-mate, without taking a place', async () => {
  await join('a');
  await join('b');
  podA = (await podOf('a')) ?? 0;
  const name = await podName(db, podA);

  const room = await hostRoom(podA);
  assert.deepEqual([room.name, room.topic], [`pod-${name}`, `Pod ${name}`], "the host's room is named after its pod");
  assert.equal(server.categories.find((category) => category.id === room.parentId)?.name, 'Hosting');
  assert.match(allPosts(room), new RegExp(`<@nuri> \\*\\*You are in Pod ${name} as ${host}\\.\\*\\*`));
  assert.doesNotMatch(allPosts(room), /Your pod is open/, 'the host is not asked to introduce themselves like a new member');

  const everyone = ['Amber Fox', 'Blue Heron', 'Gold Wren', host].sort();
  assert.deepEqual(onCard(await podRoomOf(stage, 'a')), everyone, 'members see the host on the pod card like anyone else');
  assert.deepEqual(onCard(room), everyone);
  assert.match(podCard(room)?.content ?? '', new RegExp(`\\*\\*${host}\\*\\* \\(you\\)`));
  assert.match(allPosts(await podRoomOf(stage, 'a')), /\*\*Your pod is open\.\*\*/);

  // Three members make the pod full. The host is a fourth voice, not a fourth member.
  assert.deepEqual(await counts(db, server.id), { signedUp: 3, waiting: 0, seated: 3, pods: 1 });
  assert.deepEqual(await podsWithSpace(db, server.id), []);
  assert.match(allPosts(stage.staff), new RegExp(`Pod ${name}: female, (narrow|any) age, 3 members`));
});

test('the pod hears the host under their nickname, and the host hears the pod', async () => {
  const room = await hostRoom(podA);
  await speak('nuri', room);
  for (const userId of ['a', 'b', 'g']) assert.deepEqual(voices(await podRoomOf(stage, userId)), [host]);
  await speak('a', await podRoomOf(stage, 'a'));
  assert.deepEqual(voices(room), ['Amber Fox']);
  assert.deepEqual(voices(await podRoomOf(stage, 'b')), [host, 'Amber Fox']);

  // The host's rooms are voice-only too, and nobody else can post in them.
  const typed = server.message('nuri', room);
  await handleRoomMessage(typed, db);
  const stranger = server.message('admin', room, { voiceSeconds: 5 });
  await handleRoomMessage(stranger, db);
  assert.deepEqual([typed.removed, stranger.removed], [true, true]);

  // A member can mute the host like any other pod-mate.
  await addBlock(db, await idOf('b'), await idOf('nuri'));
  await speak('nuri', room);
  assert.equal(heard(await podRoomOf(stage, 'b')), 2);
  assert.equal(heard(await podRoomOf(stage, 'a')), 2);
  await removeBlocks(db, await idOf('b'), await idOf('nuri'));
});

test('every new pod gets the host, each in its own room, and a pod only hears what is said in its room', async () => {
  for (const userId of ['c', 'd', 'e']) await join(userId);
  podB = (await podOf('c')) ?? 0;
  assert.notEqual(podB, podA);
  const [roomA, roomB] = [await hostRoom(podA), await hostRoom(podB)];
  assert.notEqual(roomA.id, roomB.id);
  assert.equal((await hostSeats(db, server.id)).length, 2);

  await speak('nuri', roomB);
  assert.deepEqual(voices(await podRoomOf(stage, 'c')), [host]);
  assert.equal(heard(await podRoomOf(stage, 'a')), 2, 'the first pod does not hear what the host says to the second');
  await speak('d', await podRoomOf(stage, 'd'));
  assert.deepEqual(voices(roomB), ['Dusty Owl']);
  assert.deepEqual(voices(roomA), ['Amber Fox']);
});

test('the host is left out of everything that measures members', async () => {
  const hostId = await idOf('nuri');
  assert.ok(!(await seatActivity(db, server.id)).some((seat) => seat.memberId === hostId), 'never nudged or moved for being quiet');
  const activity = (await podActivity(db, server.id, new Date())).find((pod) => pod.podId === podA);
  assert.deepEqual([activity?.seated, activity?.notesLastDay, activity?.activeLastDay], [3, 1, 1], 'the digest counts members and their notes only');
  assert.ok(!(await exportMembers(db, server.id)).some((member) => member.nickname === host));
  assert.deepEqual(await counts(db, server.id), { signedUp: 6, waiting: 0, seated: 6, pods: 2 });
  assert.equal(await openSeat(db, hostId), undefined, 'the host holds no seat of the kind a member holds');
});

test('a freed seat still goes to someone waiting, and a daily prompt reaches the host without a mention', async () => {
  await handleLeave(guild, 'g', db);
  assert.equal((await podsWithSpace(db, server.id)).find((pod) => pod.podId === podA)?.free, 1);
  await join('f');
  assert.equal(await podOf('f'), podA, 'the host being there does not make the pod look full');
  assert.match(lastPost(await hostRoom(podA)), /\*\*Fern Otter\*\* has joined your pod\./);

  await addToPromptList(db, server.id, ['What made you smile today?'], null, 'admin', new Date());
  await sendDailyPrompts(guild, db, nextPromptTime(new Date(), DEFAULT_SETTINGS.promptHourUtc));
  assert.equal(lastPost(await podRoomOf(stage, 'a')), '<@a> **Today’s prompt:** What made you smile today?');
  assert.equal(lastPost(await hostRoom(podA)), '**Today’s prompt:** What made you smile today?');
});

test('staff cannot remove the host by a report, and a renamed host is renamed on every card', async () => {
  const report = await addReport(db, { reporterId: await idOf('a'), reportedId: await idOf('nuri'), podId: podA, noteId: null, details: '' });
  let told = '';
  await handleReportAction(
    {
      customId: `${REPORT_ACT_PREFIX}${report.reportId}:remove`,
      user: { id: 'admin' },
      member: server.member('admin'),
      guildId: server.id,
      guild,
      reply: async (message: { content: string }) => void (told = message.content),
    } as unknown as ButtonInteraction<'cached'>,
    db,
    new Date(),
  );
  assert.match(told, new RegExp(`\\*\\*${host}\\*\\* is the host, not a member, so nothing was changed`));
  assert.equal((await hostSeats(db, server.id)).length, 2);

  const hostMember = await memberByUser(db, server.id, 'nuri');
  assert.ok(hostMember);
  assert.deepEqual(await renameMember(guild, db, hostMember, 'Quiet Harbor'), { nickname: 'Quiet Harbor' });
  host = 'Quiet Harbor';
  for (const userId of ['a', 'c']) assert.ok(onCard(await podRoomOf(stage, userId)).includes(host), 'both pods see the new name');
});

test('pods that are combined get one new host room, and a closed pod loses its', async () => {
  const oldRooms = [await hostRoom(podA), await hostRoom(podB)];
  // The first pod falls to one member and the second to two, which together make one pod.
  await handleLeave(guild, 'a', db);
  await handleLeave(guild, 'b', db);
  await handleLeave(guild, 'c', db);
  const combined = (await podOf('f')) ?? 0;
  assert.equal(await podOf('d'), combined);
  assert.ok(combined !== podA && combined !== podB);

  assert.ok(oldRooms.every((room) => room.deleted), "the host's rooms for the old pods are deleted");
  const seats = await hostSeats(db, server.id);
  assert.deepEqual(seats.map((seat) => seat.podId), [combined]);
  const room = await hostRoom(combined);
  assert.equal(room.name, `pod-${await podName(db, combined)}`);
  assert.deepEqual(onCard(room), ['Dusty Owl', 'Ember Wolf', 'Fern Otter', host].sort());
  assert.equal((await podRoster(db, combined)).filter((mate) => mate.host).length, 1);
  assert.doesNotMatch(allPosts(room), /Your pod has joined with another/);

  // Staff close the pod, as `/pilot close-pod` does.
  const members = (await closePod(db, server.id, combined)) ?? [];
  assert.deepEqual(members.map((member) => member.nickname).sort(), ['Dusty Owl', 'Ember Wolf', 'Fern Otter'], 'the host is not sent to a waiting room');
  for (const member of members) await resetPodRoom(guild, db, member.id, 'Your pod has been closed.');
  await clearHostRooms(guild, db);
  await settlePods(guild, db);
  assert.equal(room.deleted, true);
  assert.deepEqual(await hostSeats(db, server.id), []);
});

test('turning the host off takes them out of every pod, and turning it on puts them in the pods that are open', async () => {
  // Someone from outside the closed pod, so a new one can form.
  server.join('h');
  await signUp(stage, 'h', { nickname: 'Hazel Moth', gender: 'woman' });
  const pod = (await podOf('h')) ?? 0;
  assert.ok(pod > 0);
  const room = await hostRoom(pod);
  const mate = (await podRoster(db, pod)).find((seated) => !seated.host);
  const mateRoom = server.room(mate?.roomChannelId);
  assert.ok(onCard(mateRoom).includes(host));

  assert.equal(await pilotHost('off'), `**${host}** no longer hosts. They are out of 1 pod(s), and their rooms are deleted.`);
  assert.equal(room.deleted, true);
  assert.equal(lastPost(mateRoom), `**${host}** is no longer in your pod.`);
  assert.ok(!onCard(mateRoom).includes(host));
  assert.equal((await getGuildSettings(db, server.id)).hostUserId, null);
  assert.equal((await memberByUser(db, server.id, 'nuri'))?.host, false);

  assert.match(await pilotHost('on', 'nuri'), new RegExp(`now hosts every pod as \\*\\*${host}\\*\\*\\. They are in 1 pod\\(s\\) now`));
  assert.equal(lastPost(mateRoom), `**${host}** has joined your pod.`);
  assert.deepEqual(onCard(mateRoom), onCard(await hostRoom(pod)));
});

test('a missing host room is put back at start-up, and a reset keeps the host for the pods that come next', async () => {
  const [seat] = await hostSeats(db, server.id);
  assert.ok(seat);
  await server.room(seat.roomChannelId).delete();
  await syncRooms(guild, db);
  const again = await hostRoom(seat.podId);
  assert.notEqual(again.id, seat.roomChannelId);
  assert.ok(podCard(again), 'the new room has the pod card');

  await startHosting(guild, db, 'nuri');
  await resetPilot(guild, db);
  assert.equal(again.deleted, true);
  assert.equal(server.categories.length, 0, 'the Hosting category goes with the rest');
  assert.equal((await getGuildSettings(db, server.id)).hostUserId, 'nuri');
  assert.deepEqual(await hostSeats(db, server.id), []);

  for (const userId of ['a', 'b', 'c']) server.join(userId);
  for (const userId of ['a', 'b', 'c']) await join(userId);
  const pod = (await podOf('a')) ?? 0;
  const named = (await memberByUser(db, server.id, 'nuri'))?.nickname ?? '';
  assert.ok(named.length > 0);
  assert.ok(onCard(await podRoomOf(stage, 'a')).includes(named), 'the first pod after a reset has the host in it');
  assert.equal((await hostRoom(pod)).name, `pod-${await podName(db, pod)}`);
});

test('if the host leaves the server, they are out of every pod and staff are told', async () => {
  const [seat] = await hostSeats(db, server.id);
  const room = server.room(seat?.roomChannelId);
  const named = (await memberByUser(db, server.id, 'nuri'))?.nickname;
  server.people.delete('nuri');
  await handleLeave(guild, 'nuri', db);
  assert.equal(room.deleted, true);
  assert.equal((await getGuildSettings(db, server.id)).hostUserId, null);
  assert.equal(lastPost(await podRoomOf(stage, 'a')), `**${named}** is no longer in your pod.`);
  assert.match(lastPost(stage.staff), /The host, \*\*.+\*\*, left the server, so they are out of 1 pod\(s\)\. There is no host now\./);
});
