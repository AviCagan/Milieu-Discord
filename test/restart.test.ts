import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ModalSubmitInteraction } from 'discord.js';
import type { Db } from '../src/db/client.js';
import { addReport, closePod, counts, memberByUser, openSeat, podName, podRoster, reportHistory } from '../src/db/store.js';
import { INTAKE_START, handleIntakeStart } from '../src/intake.js';
import { resetPodRoom } from '../src/members.js';
import { settlePods } from '../src/placement.js';
import { DESK_NAME, handleDeskNameForm, handleDeskNameStart } from '../src/realName.js';
import { handleRoomMessage } from '../src/relay.js';
import { describeRestart, planRestart, restartPilot } from '../src/restart.js';
import { nudgeUnfinishedSignUps } from '../src/signUpNudge.js';
import { testDb } from './helpers/db.js';
import { FakeServer, type FakeRoom } from './helpers/discord.js';
import { allPosts, deskOf, heard, lastPost, podCard, podRoomOf, press, pressIntake, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * A fresh start that keeps what is working. Sign-up has changed, so everyone who signed up the
 * old way is asked to do it again, but the pod that is going well stays exactly as it is, with
 * its members together. Told with two pods of three, one of them kept.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
let podA: number;
let podB: number;

// Signed up the old way, with a made-up name and no hello.
const OLD: Record<string, string> = {
  a: 'Amber Fox',
  b: 'Blue Heron',
  c: 'Coral Finch',
  d: 'Dusty Owl',
  e: 'Ember Wolf',
  f: 'Fern Otter',
  g: 'Golden Wren',
};
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
const idOf = async (userId: string) => (await memberByUser(db, server.id, userId))?.id ?? 0;
const podOf = async (userId: string) => (await openSeat(db, await idOf(userId)))?.podId;
const voices = (room: FakeRoom) => room.visible.flatMap((post) => (post.via ? [post.via.username] : []));

/** Send in the name form from this member's front desk. Returns what they were told. */
async function nameAtDesk(userId: string, name: string): Promise<string> {
  let told = '';
  const say = async (message: string | { content: string }) => void (told = typeof message === 'string' ? message : message.content);
  await handleDeskNameForm(
    {
      channelId: (await deskOf(stage, userId)).id,
      user: { id: userId, username: `${userId}_on_discord` },
      guildId: server.id,
      guild,
      fields: { getTextInputValue: () => name },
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
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 3, podStartsAt: 3, notesInARow: 0 });
  for (const userId of [...Object.keys(OLD), 'h']) server.join(userId, { at: hoursAgo(30) });
  for (const [userId, nickname] of Object.entries(OLD)) await signUp(stage, userId, { nickname, gender: 'woman' });
  // One person has already signed up the new way, with a first name and a hello.
  await signUp(stage, 'h', { nickname: 'Hana', gender: 'woman' }, { hello: true });
  podA = (await podOf('a')) ?? 0;
  podB = (await podOf('d')) ?? 0;
  await handleRoomMessage(server.message('a', await podRoomOf(stage, 'a'), { voiceSeconds: 9 }), db);
  await addReport(db, { reporterId: await idOf('e'), reportedId: await idOf('d'), podId: podB, noteId: null, details: 'Rude to me.' });
});
after(() => db.close());

test('staff see what a fresh start would do before anything is changed', async () => {
  const plan = await planRestart(db, server.id, [await podName(db, podA)]);
  assert.deepEqual(plan.kept.map((pod) => [pod.podId, pod.members.map((member) => member.nickname).sort()]), [
    [podA, ['Amber Fox', 'Blue Heron', 'Coral Finch']],
  ]);
  assert.deepEqual(plan.closing.map((pod) => pod.podId), [podB]);
  assert.deepEqual(plan.signUpAgain.map((member) => member.nickname).sort(), ['Dusty Owl', 'Ember Wolf', 'Fern Otter', 'Golden Wren']);
  assert.deepEqual(plan.placedAgain.map((member) => member.nickname), ['Hana']);

  const told = describeRestart(plan);
  assert.match(told, new RegExp(`\\*\\*Pod ${await podName(db, podA)} stays as it is\\*\\*, with \\*\\*Amber Fox\\*\\*, \\*\\*Blue Heron\\*\\*, \\*\\*Coral Finch\\*\\*\\.`));
  assert.match(told, /Its members with a made-up name are asked at their front desk for the first name they go by\./);
  assert.match(told, new RegExp(`Closed: Pod ${await podName(db, podB)}\\.`));
  assert.match(told, /\*\*Asked to sign up again with the new form: 4 people\.\*\*/);
  assert.match(told, /Already signed up the new way, so only placed again: \*\*Hana\*\*\./);
  assert.match(told, /Nobody is removed from the server\./);
  assert.deepEqual(await counts(db, server.id), { signedUp: 8, waiting: 2, seated: 6, pods: 2 }, 'looking changes nothing');

  // A pod number that is not an open pod stops everything, so a typing mistake cannot close the pod that was meant to stay.
  const wrong = await restartPilot(guild, db, ['999'], new Date());
  assert.match(describeRestart(wrong.plan), /There is no open pod 999\. .* Nothing was changed\./);
  assert.deepEqual(await counts(db, server.id), { signedUp: 8, waiting: 2, seated: 6, pods: 2 });
});

test('the pod that is kept stays exactly as it is, and everyone else is asked to sign up again', async () => {
  const kept = await podRoomOf(stage, 'b');
  const before = heard(kept);
  const gone = [await podRoomOf(stage, 'd'), await deskOf(stage, 'd'), await podRoomOf(stage, 'g'), await deskOf(stage, 'g')];
  const hana = await podRoomOf(stage, 'h');

  const result = await restartPilot(guild, db, [await podName(db, podA)], new Date());
  await settlePods(guild, db);
  assert.equal(result.asked, 3);

  // The kept pod: the same pod, the same rooms, and what was said in them.
  assert.deepEqual([await podOf('a'), await podOf('b'), await podOf('c')], [podA, podA, podA]);
  assert.deepEqual([kept.deleted, heard(kept)], [false, before]);

  // Everyone else who signed up the old way: no rooms, no sign-up, and the full form when they come back.
  assert.ok(gone.every((room) => room.deleted));
  for (const userId of ['d', 'e', 'f', 'g']) {
    const member = await memberByUser(db, server.id, userId);
    assert.deepEqual([member?.signedUp, member?.nickname, member?.gender, member?.roomChannelId], [false, null, null, null], userId);
  }
  assert.equal((await pressIntake(stage, 'd', INTAKE_START, handleIntakeStart)).told, 'Join a pod', 'they are shown the form from the start');
  assert.equal((await reportHistory(db, await idOf('d'))).reports, 1, 'what is on their record stays there');

  // Someone who had already signed up the new way is left as they are.
  const h = await memberByUser(db, server.id, 'h');
  assert.deepEqual([h?.signedUp, h?.nickname, hana.deleted, h?.hello !== null], [true, 'Hana', false, true]);
  assert.deepEqual(await counts(db, server.id), { signedUp: 4, waiting: 1, seated: 3, pods: 1 });
  assert.equal(server.people.size, 8, 'nobody is removed from the server');
});

test('the members of the kept pod are asked for the first name they go by, and can change it once', async () => {
  const desk = await deskOf(stage, 'a');
  assert.match(lastPost(desk), /^<@a> \*\*One change for you\.\*\* Pods now use first names, because names like \*\*Amber Fox\*\* were hard to tell apart\./);
  assert.deepEqual(desk.visible.at(-1)?.buttons, ['Choose my name']);
  assert.equal((await press(stage, 'a', DESK_NAME, handleDeskNameStart)).told, 'Your name');

  assert.match(await nameAtDesk('a', 'A'), /A name needs at least 2 letters.* Press \*\*Choose my name\*\* to try another\./);
  assert.match(await nameAtDesk('a', 'Hana'), /Someone here already goes by \*\*Hana\*\*/);
  assert.equal(await nameAtDesk('a', 'Avi'), 'From now on your pod knows you as **Avi**. Voice notes you have already sent keep the old name.');

  const mate = await podRoomOf(stage, 'b');
  assert.equal(lastPost(mate), '**Amber Fox** now goes by **Avi**.');
  assert.match(podCard(mate)?.content ?? '', /\*\*Avi\*\*/);
  assert.doesNotMatch(podCard(mate)?.content ?? '', /Amber Fox/);
  assert.match(lastPost(stage.staff), /\*\*Amber Fox\*\* now goes by \*\*Avi\*\*\./);
  assert.equal(await podOf('a'), podA);

  // Once they have a real name it is for staff to change.
  assert.match((await press(stage, 'a', DESK_NAME, handleDeskNameStart)).told, /You already go by \*\*Avi\*\*\. If it needs changing, ask staff\./);
  assert.match(await nameAtDesk('a', 'Abe'), /You already go by \*\*Avi\*\*/);
  // Their pod-mates, who still have made-up names, can each do the same.
  assert.equal((await press(stage, 'b', DESK_NAME, handleDeskNameStart)).told, 'Your name');
});

test('the people asked to sign up again get one direct message saying sign-up has changed', async () => {
  // Ten minutes after their sign-up was taken back.
  const tally = await nudgeUnfinishedSignUps(guild, db, new Date(Date.now() + 11 * 60_000));
  assert.equal(tally.welcomes, 4);
  for (const userId of ['d', 'e', 'f', 'g']) {
    const dm = server.dms.find((sent) => sent.userId === userId);
    assert.match(dm?.content ?? '', /has a new, shorter way to sign up, and everyone is signing up again with it\..*record a short voice note to say hello/s, userId);
  }
  assert.ok(!server.dms.some((sent) => ['a', 'b', 'c', 'h'].includes(sent.userId)));
});

test('someone who signs up again keeps their record, and the new pod opens with hellos', async () => {
  const before = await idOf('d');
  await signUp(stage, 'd', { nickname: 'Dee', gender: 'woman' }, { hello: true });
  assert.equal(await idOf('d'), before, 'it is the same record, so what staff knew about them carries over');
  await signUp(stage, 'e', { nickname: 'Elle', gender: 'woman' }, { hello: true });
  const pod = (await podOf('h')) ?? 0;
  assert.deepEqual((await podRoster(db, pod)).map((mate) => mate.nickname).sort(), ['Dee', 'Elle', 'Hana']);
  assert.deepEqual(voices(await podRoomOf(stage, 'h')).sort(), ['Dee', 'Elle']);
  assert.match(allPosts(await podRoomOf(stage, 'h')), /The voice notes just below are your pod-mates saying hello/);
});

test('a hello goes with its owner when their room is replaced, so the next pod still hears it', async () => {
  const pod = (await podOf('h')) ?? 0;
  const old = await podRoomOf(stage, 'h');
  const members = (await closePod(db, server.id, pod)) ?? [];
  for (const member of members) await resetPodRoom(guild, db, member.id, 'Your pod has been closed.');

  const room = await podRoomOf(stage, 'h');
  const hana = await memberByUser(db, server.id, 'h');
  assert.equal(old.deleted, true);
  assert.equal(hana?.hello?.channelId, room.id, 'the hello now lives in the new room');
  assert.deepEqual(voices(room), ['Hana']);
  assert.match(allPosts(room), /Your hello, kept from before\./);
});
