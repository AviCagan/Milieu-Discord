import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/client.js';
import { migrate } from '../src/db/schema.js';
import {
  completeIntake,
  counts,
  createPods,
  endSeat,
  ensureMember,
  getGuildSettings,
  guildsWithStaffChannel,
  markLeft,
  memberByRoom,
  memberByUser,
  openSeat,
  otherCopies,
  addBlock,
  addReport,
  anyBlockAmong,
  blockedWith,
  combinePods,
  countRemoval,
  earlierReports,
  eraseMember,
  getReport,
  hasLaunched,
  lastClosedPods,
  memberById,
  memberByNickname,
  memberChannels,
  mutualKeepPairs,
  openPodByName,
  noteCopiesBy,
  podActivity,
  podName,
  podRoster,
  podlessMembers,
  podsWithSpace,
  recentNotesHeard,
  recordNote,
  removeBlocks,
  reportHistory,
  saveAnswer,
  saveKeepPicks,
  saveSettings,
  seatMember,
  setCardMessage,
  setInactive,
  setLastDigestOn,
  setRemoved,
  setReportsChannel,
  setRoom,
  setStaffChannel,
  settleReport,
  closePod,
  usedPodNames,
  waitingMembers,
  wipeGuild,
  type IntakeAnswers,
  type Member,
} from '../src/db/store.js';
import type { Candidate, PlannedPod } from '../src/matching.js';
import { DEFAULT_SETTINGS } from '../src/settings.js';
import { testDb } from './helpers/db.js';

let db: Db;
before(async () => {
  db = await testDb();
});
after(() => db.close());

// Each test works in its own server, so they cannot disturb one another.
let nextGuild = 0;
const newGuild = () => `guild-${(nextGuild += 1)}`;

const answers = (nickname: string, extra: Partial<IntakeAnswers> = {}): IntakeAnswers => ({
  nickname,
  avatar: 2,
  gender: 'woman',
  ageBand: 1,
  interests: ['Music', 'Books'],
  ...extra,
});

/** A signed-up member with a room. */
async function signUp(guildId: string, userId: string, nickname: string): Promise<Member> {
  const member = await ensureMember(db, guildId, userId);
  await setRoom(db, member.id, `room-${guildId}-${userId}`);
  assert.equal(await completeIntake(db, member, answers(nickname)), true);
  const saved = await memberByUser(db, guildId, userId);
  assert.ok(saved);
  return saved;
}

const asCandidate = (member: Member): Candidate => ({ id: member.id, gender: 'woman', ageBand: 1, interests: [] });
const plan = (...members: Member[]): PlannedPod[] => [
  { genderRecipe: 'women', ageRecipe: 'narrow', members: members.map(asCandidate) },
];

// Passed as the pod size when a pod is to have exactly as many seats as it has members.
const FULL = 0;

test('migrations apply once', async () => {
  assert.deepEqual(await migrate(db), []);
});

test('settings start at the defaults and keep each saved change', async () => {
  const guild = newGuild();
  assert.deepEqual((await getGuildSettings(db, guild)).settings, DEFAULT_SETTINGS);

  await saveSettings(db, guild, { podSize: 4 });
  await saveSettings(db, guild, { noteCapSeconds: 90, interests: ['Chess', 'Gardening'] });
  const { settings, staffChannelId } = await getGuildSettings(db, guild);
  assert.equal(settings.podSize, 4);
  assert.equal(settings.noteCapSeconds, 90);
  assert.deepEqual(settings.interests, ['Chess', 'Gardening']);
  assert.equal(settings.podsOpenAt, DEFAULT_SETTINGS.podsOpenAt);
  assert.equal(staffChannelId, null);
});

test('the staff channel and the digest date are remembered per server', async () => {
  const guild = newGuild();
  assert.ok(!(await guildsWithStaffChannel(db)).includes(guild));
  await setStaffChannel(db, guild, 'staff-1');
  await saveSettings(db, guild, { podSize: 5 });
  await setLastDigestOn(db, guild, '2026-12-03');

  const saved = await getGuildSettings(db, guild);
  assert.equal(saved.staffChannelId, 'staff-1');
  assert.equal(saved.lastDigestOn, '2026-12-03');
  assert.equal(saved.settings.podSize, 5);
  assert.ok((await guildsWithStaffChannel(db)).includes(guild));
});

test('a member is created once and found by their room', async () => {
  const guild = newGuild();
  const first = await ensureMember(db, guild, 'u1');
  const again = await ensureMember(db, guild, 'u1');
  assert.equal(first.id, again.id);
  assert.equal(first.signedUp, false);

  await setRoom(db, first.id, `room-${guild}`);
  assert.equal((await memberByRoom(db, `room-${guild}`))?.userId, 'u1');
  assert.equal(await memberByRoom(db, 'no-such-room'), undefined);
});

test('the sign-up form is saved, and a pod name can be used only once per server', async () => {
  const guild = newGuild();
  const first = await signUp(guild, 'u1', 'Quiet Maple');
  assert.equal(first.signedUp, true);
  assert.equal(first.gender, 'woman');
  assert.equal(first.ageBand, 1);
  assert.deepEqual(first.interests, ['Music', 'Books']);

  const second = await ensureMember(db, guild, 'u2');
  assert.equal(await completeIntake(db, second, answers('quiet maple')), false, 'same name in another case');
  assert.equal((await memberByUser(db, guild, 'u2'))?.signedUp, false);
  assert.equal(await completeIntake(db, second, answers('Blue Heron')), true);

  // The same name is free in a different server.
  await signUp(newGuild(), 'u1', 'Quiet Maple');
});

test('waiting members are listed in sign-up order and leave the list once seated', async () => {
  const guild = newGuild();
  const a = await signUp(guild, 'a', 'Amber Fox');
  const b = await signUp(guild, 'b', 'Blue Heron');
  await ensureMember(db, guild, 'not-signed-up');
  assert.deepEqual((await waitingMembers(db, guild)).map((m) => m.nickname), ['Amber Fox', 'Blue Heron']);
  assert.deepEqual(await counts(db, guild), { signedUp: 2, waiting: 2, seated: 0, pods: 0 });

  const [pod] = await db.transaction((tx) => createPods(tx, guild, plan(a), ['Warm Lantern'], FULL));
  assert.ok(pod);
  assert.deepEqual((await waitingMembers(db, guild)).map((m) => m.nickname), ['Blue Heron']);
  assert.deepEqual(await counts(db, guild), { signedUp: 2, waiting: 1, seated: 1, pods: 1 });
  assert.equal((await openSeat(db, a.id))?.podId, pod.podId);
  assert.equal(await openSeat(db, b.id), undefined);
  assert.equal(pod.name, 'Warm Lantern');
  assert.equal(await podName(db, pod.podId), 'Warm Lantern');
  assert.deepEqual(await usedPodNames(db, guild), ['Warm Lantern']);
  // A pod name is used once per server, whatever its capitals.
  await assert.rejects(db.transaction((tx) => createPods(tx, guild, plan(b), ['warm lantern'], FULL)));
});

test('a pod that cannot be saved whole is not saved at all', async () => {
  const guild = newGuild();
  const real = await signUp(guild, 'a', 'Amber Fox');
  const ghost = { ...real, id: 999_999 };
  await assert.rejects(db.transaction((tx) => createPods(tx, guild, plan(real, ghost), ['Warm Lantern'], FULL)));
  assert.equal((await counts(db, guild)).pods, 0);
  assert.equal(await openSeat(db, real.id), undefined);
});

test('leaving a pod frees the seat, and leaving the server takes the member off every list', async () => {
  const guild = newGuild();
  const a = await signUp(guild, 'a', 'Amber Fox');
  const b = await signUp(guild, 'b', 'Blue Heron');
  const [pod] = await db.transaction((tx) => createPods(tx, guild, plan(a, b), ['Warm Lantern'], FULL));
  assert.ok(pod);

  assert.equal(await endSeat(db, a.id, 'left the pod'), pod.podId);
  assert.equal(await endSeat(db, a.id, 'left the pod'), undefined, 'there is no second seat to end');
  assert.deepEqual((await podRoster(db, pod.podId)).map((mate) => mate.nickname), ['Blue Heron']);
  assert.deepEqual((await waitingMembers(db, guild)).map((m) => m.nickname), ['Amber Fox']);

  await markLeft(db, a.id);
  assert.deepEqual(await waitingMembers(db, guild), []);
  assert.equal((await counts(db, guild)).signedUp, 1);

  // Coming back keeps the sign-up and puts them on the waiting list again.
  const back = await ensureMember(db, guild, 'a');
  assert.equal(back.id, a.id);
  assert.equal(back.roomChannelId, null);
  assert.deepEqual((await waitingMembers(db, guild)).map((m) => m.nickname), ['Amber Fox']);
});

test('a note is logged with all its copies, and shows on the roster', async () => {
  const guild = newGuild();
  const a = await signUp(guild, 'a', 'Amber Fox');
  const b = await signUp(guild, 'b', 'Blue Heron');
  const [pod] = await db.transaction((tx) => createPods(tx, guild, plan(a, b), ['Warm Lantern'], FULL));
  const seat = await openSeat(db, a.id);
  assert.ok(pod && seat);

  const sentAt = new Date('2026-12-03T10:00:00Z');
  await recordNote(
    db,
    { podId: pod.podId, seatId: seat.seatId, memberId: a.id, seconds: 42.5, failed: 0, sentAt },
    [
      { channelId: 'room-a', messageId: `${guild}-original` },
      { channelId: 'room-b', messageId: `${guild}-copy` },
    ],
  );

  assert.deepEqual(await otherCopies(db, `${guild}-copy`), [{ channelId: 'room-a', messageId: `${guild}-original` }]);
  assert.deepEqual(await otherCopies(db, `${guild}-original`), [{ channelId: 'room-b', messageId: `${guild}-copy` }]);
  assert.deepEqual(await otherCopies(db, 'not-a-note'), []);

  await setCardMessage(db, seat.seatId, 'card-1');
  const roster = await podRoster(db, pod.podId);
  assert.deepEqual(
    roster.map((mate) => [mate.nickname, mate.avatar, mate.cardMessageId, mate.lastNoteAt?.toISOString() ?? null]),
    [
      ['Amber Fox', 2, 'card-1', '2026-12-03T10:00:00.000Z'],
      ['Blue Heron', 2, null, null],
    ],
  );
});

test('pod activity counts notes, audio and active members in each window', async () => {
  const guild = newGuild();
  const a = await signUp(guild, 'a', 'Amber Fox');
  const b = await signUp(guild, 'b', 'Blue Heron');
  const c = await signUp(guild, 'c', 'Coral Finch');
  const [pod] = await db.transaction((tx) => createPods(tx, guild, plan(a, b, c), ['Warm Lantern'], FULL));
  assert.ok(pod);

  const now = new Date('2026-12-10T12:00:00Z');
  const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
  let message = 0;
  const note = async (member: Member, hours: number, seconds: number) => {
    const seat = await openSeat(db, member.id);
    assert.ok(seat);
    await recordNote(
      db,
      { podId: pod.podId, seatId: seat.seatId, memberId: member.id, seconds, failed: 0, sentAt: hoursAgo(hours) },
      [{ channelId: 'room', messageId: `${guild}-m${(message += 1)}` }],
    );
  };
  await note(a, 2, 30);
  await note(a, 5, 20);
  await note(b, 50, 10); // two days ago
  await note(c, 200, 10); // more than a week ago

  const [activity] = await podActivity(db, guild, now);
  assert.ok(activity);
  assert.equal(activity.seated, 3);
  assert.equal(activity.notesLastDay, 2);
  assert.equal(activity.secondsLastDay, 50);
  assert.equal(activity.activeLastDay, 1);
  assert.equal(activity.activeLast3Days, 2);
  assert.equal(activity.activeLast7Days, 2);
  assert.equal(activity.lastNoteAt?.toISOString(), hoursAgo(2).toISOString());
  assert.equal(activity.name, 'Warm Lantern');
  assert.equal(activity.genderRecipe, 'women');
  assert.equal(activity.ageRecipe, 'narrow');

  // Someone who has left the pod no longer counts as one of its active members.
  await endSeat(db, a.id, 'left the pod');
  const [afterLeaving] = await podActivity(db, guild, now);
  assert.equal(afterLeaving?.activeLastDay, 0);
  assert.equal(afterLeaving?.seated, 2);
});

test('a survey answer can be changed, and the latest one is kept', async () => {
  const guild = newGuild();
  const member = await signUp(guild, 'a', 'Amber Fox');
  const answer = { memberId: member.id, survey: 'baseline', period: 0, question: 'lonely' };
  await saveAnswer(db, { ...answer, value: 2 });
  await saveAnswer(db, { ...answer, value: 4 });
  const rows = await db.query<{ value: number }>('select value from answers where member_id = $1', [member.id]);
  assert.deepEqual(rows.map((row) => row.value), [4]);
});

test('someone marked inactive or removed by staff is not waiting for a seat', async () => {
  const guild = newGuild();
  const a = await signUp(guild, 'a', 'Amber Fox');
  const b = await signUp(guild, 'b', 'Blue Heron');
  const c = await signUp(guild, 'c', 'Coral Finch');
  assert.equal(await hasLaunched(db, guild), false);

  await setInactive(db, b.id, new Date());
  assert.deepEqual((await waitingMembers(db, guild)).map((m) => m.nickname), ['Amber Fox', 'Coral Finch']);
  // An inactive member still has a waiting room, so is still listed among the podless.
  assert.deepEqual((await podlessMembers(db, guild)).map((m) => [m.nickname, m.inactive]), [
    ['Amber Fox', false],
    ['Blue Heron', true],
    ['Coral Finch', false],
  ]);
  assert.deepEqual(await counts(db, guild), { signedUp: 3, waiting: 2, seated: 0, pods: 0 });

  await setRemoved(db, c.id, new Date());
  assert.equal((await memberById(db, c.id))?.removed, true);
  assert.deepEqual((await podlessMembers(db, guild)).map((m) => m.nickname), ['Amber Fox', 'Blue Heron']);
  assert.deepEqual(await counts(db, guild), { signedUp: 2, waiting: 1, seated: 0, pods: 0 });

  await setInactive(db, b.id, null);
  assert.deepEqual((await waitingMembers(db, guild)).map((m) => m.nickname), ['Amber Fox', 'Blue Heron']);
  assert.equal((await memberByNickname(db, guild, '  blue heron '))?.id, b.id, 'a nickname is found whatever its capitals');
  assert.equal(await memberByNickname(db, guild, 'Nobody Here'), undefined);

  await db.transaction((tx) => createPods(tx, guild, plan(a), ['Warm Lantern'], FULL));
  assert.equal(await hasLaunched(db, guild), true);
});

test('a block cuts both ways and can be lifted', async () => {
  const guild = newGuild();
  const a = await signUp(guild, 'a', 'Amber Fox');
  const b = await signUp(guild, 'b', 'Blue Heron');
  const c = await signUp(guild, 'c', 'Coral Finch');
  assert.equal(await addBlock(db, a.id, b.id), true);
  assert.equal(await addBlock(db, a.id, b.id), false, 'the same block is not added twice');
  assert.deepEqual([...(await blockedWith(db, a.id))], [b.id]);
  assert.deepEqual([...(await blockedWith(db, b.id))], [a.id]);
  assert.deepEqual([...(await blockedWith(db, c.id))], []);
  assert.equal(await anyBlockAmong(db, [a.id, b.id, c.id]), true);
  assert.equal(await anyBlockAmong(db, [a.id, c.id]), false);
  assert.equal(await anyBlockAmong(db, [a.id]), false);

  assert.equal(await removeBlocks(db, b.id, a.id), 1, 'either of the two can be named first');
  assert.equal(await removeBlocks(db, b.id, a.id), 0);
  assert.equal(await anyBlockAmong(db, [a.id, b.id, c.id]), false);
});

test('a report is opened, warned at most once, then removed or dismissed, and each step is final', async () => {
  const guild = newGuild();
  const a = await signUp(guild, 'a', 'Amber Fox');
  const b = await signUp(guild, 'b', 'Blue Heron');
  const [pod] = await db.transaction((tx) => createPods(tx, guild, plan(a, b), ['Warm Lantern'], FULL));
  assert.ok(pod);
  await setReportsChannel(db, guild, 'reports-1');
  assert.equal((await getGuildSettings(db, guild)).reportsChannelId, 'reports-1');

  const report = await addReport(db, { reporterId: a.id, reportedId: b.id, podId: pod.podId, noteId: null, details: 'Rude.' });
  assert.deepEqual(
    [report.status, report.details, report.noteId, report.handledBy, report.cardMessageId],
    ['open', 'Rude.', null, null, null],
  );
  const now = new Date();
  assert.equal(await settleReport(db, report.reportId, 'warned', 'staff-1', now), true);
  assert.equal(await settleReport(db, report.reportId, 'warned', 'staff-2', now), false, 'one warning per report');
  assert.deepEqual(await reportHistory(db, b.id), { reports: 1, warnings: 1 });
  assert.equal(await settleReport(db, report.reportId, 'removed', 'staff-2', now), true, 'a warning can be followed by removal');
  assert.equal(await settleReport(db, report.reportId, 'dismissed', 'staff-1', now), false, 'a removal is final');
  assert.deepEqual([(await getReport(db, report.reportId))?.status, (await getReport(db, report.reportId))?.handledBy], ['removed', 'staff-2']);

  const second = await addReport(db, { reporterId: a.id, reportedId: b.id, podId: pod.podId, noteId: null, details: '' });
  assert.equal(await settleReport(db, second.reportId, 'dismissed', 'staff-1', now), true);
  assert.equal(await settleReport(db, second.reportId, 'warned', 'staff-1', now), false, 'a dismissal is final');
  // The warning stays on the member's record, even though that report went on to a removal.
  assert.deepEqual(await reportHistory(db, b.id), { reports: 2, warnings: 1 });
  assert.deepEqual(await reportHistory(db, a.id), { reports: 0, warnings: 0 });
  assert.deepEqual(
    (await earlierReports(db, b.id, second.reportId + 1, 5)).map((past) => [past.reportId, past.status, past.warned, past.details]),
    [
      [second.reportId, 'dismissed', false, ''],
      [report.reportId, 'removed', true, 'Rude.'],
    ],
  );
  assert.deepEqual(await earlierReports(db, b.id, report.reportId, 5), [], 'nothing came before the first');

  // Removals are counted, and one can be taken back.
  assert.equal(await countRemoval(db, b.id), 1);
  assert.equal(await countRemoval(db, b.id), 2);
  assert.equal(await countRemoval(db, b.id, -1), 1);
  assert.equal((await memberById(db, b.id))?.removals, 1);
});

test("the notes offered when reporting are the named person's, newest first, as heard in the reporter's room", async () => {
  const guild = newGuild();
  const a = await signUp(guild, 'a', 'Amber Fox');
  const b = await signUp(guild, 'b', 'Blue Heron');
  const [pod] = await db.transaction((tx) => createPods(tx, guild, plan(a, b), ['Warm Lantern'], FULL));
  const [seatA, seatB] = [await openSeat(db, a.id), await openSeat(db, b.id)];
  assert.ok(pod && seatA && seatB);
  const roomA = `room-${guild}-a`;
  const roomB = `room-${guild}-b`;
  const note = (from: Member, seatId: number, minute: number, key: string) =>
    recordNote(
      db,
      { podId: pod.podId, seatId, memberId: from.id, seconds: 10 + minute, failed: 0, sentAt: new Date(Date.UTC(2026, 11, 3, 10, minute)) },
      [
        { channelId: from.id === a.id ? roomA : roomB, messageId: `${guild}-${key}-original` },
        { channelId: from.id === a.id ? roomB : roomA, messageId: `${guild}-${key}-copy` },
      ],
    );
  await note(b, seatB.seatId, 1, 'b1');
  await note(b, seatB.seatId, 2, 'b2');
  await note(b, seatB.seatId, 3, 'b3');
  await note(a, seatA.seatId, 4, 'a1');

  const heard = await recentNotesHeard(db, b.id, roomA, 2);
  assert.deepEqual(
    heard.map((n) => [n.messageId, n.seconds, n.sentAt.toISOString()]),
    [
      [`${guild}-b3-copy`, 13, '2026-12-03T10:03:00.000Z'],
      [`${guild}-b2-copy`, 12, '2026-12-03T10:02:00.000Z'],
    ],
  );
  assert.equal((await recentNotesHeard(db, a.id, roomA, 10)).length, 1, "the sender's own original counts as a copy in their room");
  assert.equal((await recentNotesHeard(db, b.id, 'some-other-room', 10)).length, 0);
  assert.equal((await noteCopiesBy(db, b.id)).length, 6);
});

test('combining pods closes the old ones and seats everyone in one new pod', async () => {
  const guild = newGuild();
  const [a, b, c] = [await signUp(guild, 'a', 'Amber Fox'), await signUp(guild, 'b', 'Blue Heron'), await signUp(guild, 'c', 'Coral Finch')];
  const d = await signUp(guild, 'd', 'Dusty Owl');
  const [first, second] = await db.transaction((tx) =>
    createPods(tx, guild, [...plan(a, b), ...plan(c, d)], ['Warm Lantern', 'Quiet Harbour'], FULL),
  );
  assert.ok(first && second);
  assert.deepEqual(await podsWithSpace(db, guild), [], 'a full pod has no space');

  await endSeat(db, b.id, 'left');
  await endSeat(db, d.id, 'left');
  const short = await podsWithSpace(db, guild);
  assert.deepEqual(
    short.map((pod) => [pod.podId, pod.free, pod.members.map((m) => m.id)]),
    [
      [first.podId, 1, [a.id]],
      [second.podId, 1, [c.id]],
    ],
  );

  const combined = await db.transaction((tx) =>
    combinePods(tx, guild, [first.podId, second.podId], { name: 'Amber Hearth', genderRecipe: 'women', ageRecipe: 'any', size: 2 }),
  );
  assert.deepEqual((await podRoster(db, combined)).map((mate) => mate.nickname), ['Amber Fox', 'Coral Finch']);
  assert.equal(await podName(db, combined), 'Amber Hearth');
  assert.equal((await openSeat(db, a.id))?.podId, combined);
  assert.deepEqual(await counts(db, guild), { signedUp: 4, waiting: 2, seated: 2, pods: 1 });
  assert.deepEqual(await podsWithSpace(db, guild), []);
  // Only open pods hold on to their names; a closed pod's is free to use again.
  assert.deepEqual(await usedPodNames(db, guild), ['Amber Hearth']);
  assert.equal(await openPodByName(db, guild, 'amber hearth'), combined);
  assert.equal(await openPodByName(db, guild, 'Warm Lantern'), undefined, 'a closed pod is not found by its name');

  // A seat that frees in the new pod can be given to someone waiting.
  await endSeat(db, c.id, 'left');
  await seatMember(db, combined, b.id);
  assert.deepEqual((await podRoster(db, combined)).map((mate) => mate.nickname), ['Amber Fox', 'Blue Heron']);
});

test('erasing a member leaves counts behind and nothing that says who they were', async () => {
  const guild = newGuild();
  const a = await signUp(guild, 'a', 'Amber Fox');
  const b = await signUp(guild, 'b', 'Blue Heron');
  const [pod] = await db.transaction((tx) => createPods(tx, guild, plan(a, b), ['Warm Lantern'], FULL));
  const seat = await openSeat(db, a.id);
  assert.ok(pod && seat);
  await recordNote(
    db,
    { podId: pod.podId, seatId: seat.seatId, memberId: a.id, seconds: 20, failed: 0, sentAt: new Date() },
    [{ channelId: 'room-a', messageId: `${guild}-original` }, { channelId: 'room-b', messageId: `${guild}-copy` }],
  );
  await saveAnswer(db, { memberId: a.id, survey: 'weekly', period: 1, question: 'active', value: 4, podId: pod.podId });
  await addBlock(db, b.id, a.id);
  const written = await addReport(db, { reporterId: a.id, reportedId: b.id, podId: pod.podId, noteId: null, details: 'My words.' });
  const about = await addReport(db, { reporterId: b.id, reportedId: a.id, podId: pod.podId, noteId: null, details: 'About them.' });

  await eraseMember(db, a.id);
  assert.equal(await memberByUser(db, guild, 'a'), undefined);
  assert.equal(await memberByNickname(db, guild, 'Amber Fox'), undefined);
  const erased = await memberById(db, a.id);
  assert.deepEqual(
    [erased?.userId, erased?.nickname, erased?.gender, erased?.ageBand, erased?.interests, erased?.roomChannelId],
    [`erased-${a.id}`, null, null, null, null, null],
  );
  assert.equal(await openSeat(db, a.id), undefined);
  assert.deepEqual((await podRoster(db, pod.podId)).map((mate) => mate.nickname), ['Blue Heron']);
  assert.deepEqual(await counts(db, guild), { signedUp: 1, waiting: 0, seated: 1, pods: 1 });
  assert.equal((await db.query('select 1 from answers where member_id = $1', [a.id])).length, 0);
  assert.deepEqual([...(await blockedWith(db, b.id))], []);
  assert.deepEqual(await noteCopiesBy(db, a.id), []);
  assert.equal((await db.query('select 1 from notes where member_id = $1', [a.id])).length, 1, 'the note still counts');
  assert.equal((await getReport(db, written.reportId))?.details, '', 'what they wrote in a report goes');
  assert.equal((await getReport(db, about.reportId))?.details, 'About them.', "someone else's report about them stays for staff");

  // The nickname is free again, and the same account can start afresh.
  const again = await signUp(guild, 'a', 'Amber Fox');
  assert.notEqual(again.id, a.id);
});

test('only picks made by both people count as a pair, and they outlast the pod', async () => {
  const guild = newGuild();
  const [a, b, c] = [await signUp(guild, 'a', 'Amber Fox'), await signUp(guild, 'b', 'Blue Heron'), await signUp(guild, 'c', 'Coral Finch')];
  const [pod] = await db.transaction((tx) => createPods(tx, guild, plan(a, b, c), ['Warm Lantern'], FULL));
  assert.ok(pod);
  await saveKeepPicks(db, a.id, pod.podId, [b.id, c.id, a.id]);
  await saveKeepPicks(db, b.id, pod.podId, [a.id]);
  assert.deepEqual(await mutualKeepPairs(db, guild), [[a.id, b.id]]);
  assert.deepEqual(await mutualKeepPairs(db, newGuild()), []);

  // The picks are what keeps the two together once the pod has closed.
  await endSeat(db, a.id, 'pod closed');
  assert.deepEqual(await mutualKeepPairs(db, guild), [[a.id, b.id]]);
  await saveKeepPicks(db, b.id, pod.podId, []);
  assert.deepEqual(await mutualKeepPairs(db, guild), []);
});

test("starting again forgets one server's members and pods, and keeps its settings and other servers", async () => {
  const guild = newGuild();
  const other = newGuild();
  await setStaffChannel(db, guild, 'staff-1');
  await saveSettings(db, guild, { podSize: 4 });
  await setReportsChannel(db, guild, 'reports-1');
  const a = await signUp(guild, 'a', 'Amber Fox');
  const b = await signUp(guild, 'b', 'Blue Heron');
  const elsewhere = await signUp(other, 'a', 'Amber Fox');
  const [pod] = await db.transaction((tx) => createPods(tx, guild, plan(a, b), ['Warm Lantern'], FULL));
  const seat = await openSeat(db, a.id);
  assert.ok(pod && seat);
  await recordNote(
    db,
    { podId: pod.podId, seatId: seat.seatId, memberId: a.id, seconds: 20, failed: 0, sentAt: new Date() },
    [{ channelId: 'room-a', messageId: `${guild}-original` }, { channelId: 'room-b', messageId: `${guild}-copy` }],
  );
  await saveAnswer(db, { memberId: a.id, survey: 'weekly', period: 1, question: 'active', value: 4, podId: pod.podId });
  await saveKeepPicks(db, a.id, pod.podId, [b.id]);
  await addBlock(db, b.id, a.id);
  await addReport(db, { reporterId: a.id, reportedId: b.id, podId: pod.podId, noteId: null, details: 'Rude.' });
  assert.deepEqual((await memberChannels(db, guild)).sort(), [`room-${guild}-a`, `room-${guild}-b`]);

  assert.equal(await wipeGuild(db, guild), 2);
  assert.deepEqual(await counts(db, guild), { signedUp: 0, waiting: 0, seated: 0, pods: 0 });
  assert.equal(await hasLaunched(db, guild), false, 'the launch number applies again');
  assert.equal(await memberByUser(db, guild, 'a'), undefined);
  for (const table of ['notes', 'answers', 'blocks', 'member_reports', 'keep_picks', 'seats']) {
    const rows = await db.query(`select 1 from ${table} t where exists (select 1 from members m where m.guild_id = $1)`, [guild]);
    assert.equal(rows.length, 0, table);
  }
  const kept = await getGuildSettings(db, guild);
  assert.deepEqual([kept.staffChannelId, kept.settings.podSize, kept.reportsChannelId], ['staff-1', 4, null]);
  assert.equal((await memberByUser(db, other, 'a'))?.id, elsewhere.id, 'another server is untouched');
  // The same people can sign up afresh under the same nicknames.
  await signUp(guild, 'a', 'Amber Fox');
});

test('a check-in answer given in a second pod does not replace the one given in the first', async () => {
  const guild = newGuild();
  const a = await signUp(guild, 'a', 'Amber Fox');
  const [first] = await db.transaction((tx) => createPods(tx, guild, plan(a), ['Warm Lantern'], FULL));
  assert.ok(first);
  const answer = (podId: number | undefined, value: number) =>
    saveAnswer(db, { memberId: a.id, survey: 'weekly', period: 1, question: 'active', value, ...(podId ? { podId } : {}) });
  await answer(first.podId, 2);
  await answer(first.podId, 3);

  await endSeat(db, a.id, 'pods combined');
  const [second] = await db.transaction((tx) => createPods(tx, guild, plan(a), ['Quiet Harbour'], FULL));
  assert.ok(second);
  await answer(second.podId, 5);
  const rows = await db.query<{ pod_id: number; value: number }>('select pod_id, value from answers where member_id = $1 order by pod_id', [a.id]);
  assert.deepEqual(rows.map((row) => [row.pod_id, row.value]), [[first.podId, 3], [second.podId, 5]]);

  // An answer that belongs to no pod, like the sign-up question, is still kept once.
  await saveAnswer(db, { memberId: a.id, survey: 'baseline', period: 0, question: 'lonely', value: 2 });
  await saveAnswer(db, { memberId: a.id, survey: 'baseline', period: 0, question: 'lonely', value: 4 });
  assert.deepEqual(await db.query("select value from answers where member_id = $1 and survey = 'baseline'", [a.id]), [{ value: 4 }]);
});

test('a report card can count only the reports made before it', async () => {
  const guild = newGuild();
  const a = await signUp(guild, 'a', 'Amber Fox');
  const b = await signUp(guild, 'b', 'Blue Heron');
  const [pod] = await db.transaction((tx) => createPods(tx, guild, plan(a, b), ['Warm Lantern'], FULL));
  assert.ok(pod);
  const report = () => addReport(db, { reporterId: a.id, reportedId: b.id, podId: pod.podId, noteId: null, details: '' });
  const [first, second, third] = [await report(), await report(), await report()];
  await settleReport(db, first.reportId, 'warned', 'staff', new Date());
  assert.deepEqual(await reportHistory(db, b.id, first.reportId), { reports: 0, warnings: 0 });
  assert.deepEqual(await reportHistory(db, b.id, second.reportId), { reports: 1, warnings: 1 });
  assert.deepEqual(await reportHistory(db, b.id, third.reportId), { reports: 2, warnings: 1 });
  assert.deepEqual(await reportHistory(db, b.id), { reports: 3, warnings: 1 });
});

test('the pod staff closed is remembered for its members until they are seated again', async () => {
  const guild = newGuild();
  const [a, b, c] = [await signUp(guild, 'a', 'Amber Fox'), await signUp(guild, 'b', 'Blue Heron'), await signUp(guild, 'c', 'Coral Finch')];
  const [pod] = await db.transaction((tx) => createPods(tx, guild, plan(a, b, c), ['Warm Lantern'], FULL));
  assert.ok(pod);
  await endSeat(db, c.id, 'inactive');
  await closePod(db, guild, pod.podId);
  assert.deepEqual([...(await lastClosedPods(db, guild))].sort(), [[a.id, pod.podId], [b.id, pod.podId]]);

  const [next] = await db.transaction((tx) => createPods(tx, guild, plan(a), ['Quiet Harbour'], FULL));
  assert.ok(next);
  assert.deepEqual([...(await lastClosedPods(db, guild))], [[b.id, pod.podId]]);
});
