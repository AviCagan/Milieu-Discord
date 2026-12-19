import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ButtonInteraction, MessageReaction, ModalSubmitInteraction, StringSelectMenuInteraction, User } from 'discord.js';
import {
  CHECKIN_FORM_PREFIX,
  CHECKIN_PREFIX,
  EXIT_FORM,
  KEEP_PICK,
  handleKeepPick,
  handleSurveyForm,
  handleSurveyStart,
  postDueCheckins,
  postExitSurvey,
  remindCheckins,
} from '../src/checkins.js';
import type { Db } from '../src/db/client.js';
import {
  blockedWith,
  closePod,
  counts,
  endSeat,
  getReport,
  keepPickSummaries,
  latestCheckins,
  memberByNickname,
  memberByUser,
  openSeat,
  podRoster,
  removeBlocks,
  setInactive,
  waitingMembers,
} from '../src/db/store.js';
import { DESK_REPORT } from '../src/desk.js';
import { buildExport } from '../src/export.js';
import { eraseFromPilot, handleJoin, handleLeave, removeFromPod, resetPodRoom, restoreToPilot } from '../src/members.js';
import { settlePods } from '../src/placement.js';
import { avatarUrl } from '../src/nicknames.js';
import { handleRoomMessage } from '../src/relay.js';
import {
  REPORT_ACT_PREFIX,
  REPORT_FORM_PREFIX,
  REPORT_NOTE_PREFIX,
  REPORT_WHO,
  handleReportAction,
  handleReportForm,
  handleReportNote,
  handleReportStart,
  handleReportWho,
} from '../src/reports.js';
import { BLOCK_EMOJI, handleBlockReaction, handleBlockReactionRemoved } from '../src/safety.js';
import { buildDigest } from '../src/staff.js';
import { testDb } from './helpers/db.js';
import { FakeServer, type FakeRoom } from './helpers/discord.js';
import {
  allPosts,
  choicesIn,
  deskOf,
  heard,
  lastPost,
  podCard,
  podRoomOf,
  press,
  setUp,
  signUp,
  type Choice,
  type Stage,
} from './helpers/scenario.js';

/**
 * A third story, in one pod of three with a fourth person waiting: reporting a member and what
 * staff do with the report, check-ins, the exit survey, blocking, erasing a member's data and
 * closing the pod.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
let podId: number;
const NAMES: Record<string, string> = { a: 'Amber Fox', b: 'Blue Heron', c: 'Coral Finch', z: 'Zinc Lynx' };
const DAY = 24 * 3_600_000;

const idOf = async (userId: string) => (await memberByUser(db, server.id, userId))?.id ?? 0;
const nicknames = async () => (await podRoster(db, podId)).map((mate) => mate.nickname).sort();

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

/** Answer the stay-with list at this person's front desk. Returns what replaced it. */
async function stayWith(userId: string, picks: number[]): Promise<string> {
  const desk = await deskOf(stage, userId);
  let told = '';
  const say = async (message: { content: string }) => void (told = message.content);
  await handleKeepPick(
    {
      customId: KEEP_PICK,
      values: picks.map(String),
      channelId: desk.id,
      user: { id: userId },
      guildId: server.id,
      guild,
      update: say,
      reply: say,
    } as unknown as StringSelectMenuInteraction<'cached'>,
    db,
  );
  return told;
}

/** Pick from a drop-down list at this person's front desk. Returns what replaced it, or the form that opened. */
async function choose(
  userId: string,
  customId: string,
  value: string,
  handler: (interaction: StringSelectMenuInteraction<'cached'>) => Promise<void>,
): Promise<{ told: string; choices: Choice[]; formId: string }> {
  const desk = await deskOf(stage, userId);
  const seen = { told: '', choices: [] as Choice[], formId: '' };
  await handler({
    customId,
    values: [value],
    channelId: desk.id,
    user: { id: userId },
    guildId: server.id,
    guild,
    update: async (message: { content: string; components: unknown[] }) => {
      seen.told = message.content;
      seen.choices = choicesIn(message.components);
    },
    showModal: async (modal: { toJSON: () => { custom_id: string } }) => void (seen.formId = modal.toJSON().custom_id),
  } as unknown as StringSelectMenuInteraction<'cached'>);
  return seen;
}

const reportForm = (userId: string, reportedId: number, note: string, details: string) =>
  submit(userId, `${REPORT_FORM_PREFIX}${reportedId}:${note}`, { getTextInputValue: () => details }, handleReportForm);

/** The report's message in the reports channel, as staff see it now. */
async function cardOf(reportId: number) {
  const cardId = (await getReport(db, reportId))?.cardMessageId;
  const card = stage.reports.visible.find((post) => post.id === cardId);
  assert.ok(card, `report ${reportId} has a card in the reports channel`);
  return card;
}

/** Press Warn, Remove or Dismiss under a report. Returns what the person pressing was told, if anything. */
async function settle(userId: string, reportId: number, action: 'warn' | 'remove' | 'kick' | 'dismiss'): Promise<string> {
  const card = await cardOf(reportId);
  let told = '';
  await handleReportAction(
    {
      customId: `${REPORT_ACT_PREFIX}${reportId}:${action}`,
      user: { id: userId },
      member: server.member(userId),
      guildId: server.id,
      guild,
      reply: async (message: { content: string }) => void (told = message.content),
      followUp: async (message: { content: string }) => void (told = message.content),
      deferUpdate: async () => undefined,
      // Editing the reply to a button press edits the message the button is on.
      editReply: (message: { content: string; components: unknown[] }) => stage.reports.messages.edit(card.id, message),
    } as unknown as ButtonInteraction<'cached'>,
    db,
    new Date(),
  );
  return told;
}

async function react(userId: string, room: FakeRoom, messageId: string, emoji: string, off = false): Promise<boolean> {
  return (off ? handleBlockReactionRemoved : handleBlockReaction)(
    { emoji: { id: null, name: emoji }, message: { id: messageId, channelId: room.id } } as unknown as MessageReaction,
    { id: userId } as User,
    guild,
    db,
  );
}

/** Take a reaction off again. */
const unreact = (userId: string, room: FakeRoom, messageId: string, emoji: string) => react(userId, room, messageId, emoji, true);

const reportCount = async () => (await db.query('select id from member_reports')).length;

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 3, podStartsAt: 3, notesInARow: 0 });
  for (const userId of [...Object.keys(NAMES), 'y']) server.join(userId);
  server.join('admin', { admin: true });
  // With a launch number of three, the third sign-up opens the first pod.
  for (const userId of ['a', 'b', 'c']) await signUp(stage, userId, { nickname: NAMES[userId] ?? userId, gender: 'man' });
  podId = (await openSeat(db, await idOf('a')))?.podId ?? 0;
  await signUp(stage, 'z', { nickname: 'Zinc Lynx', gender: 'man' }); // in a waiting room
});
after(() => db.close());

test('the front desk has a pinned button to report a member, and the pod card points to it', async () => {
  const desk = await deskOf(stage, 'a');
  const menu = desk.visible.find((post) => post.content.startsWith('**Front desk.**'));
  assert.ok(menu?.pinned);
  assert.deepEqual(menu.buttons, ['Report a member']);
  assert.doesNotMatch(allPosts(desk), /call/i, 'calls are not offered');

  // How to talk, react, mute and report is kept at the front desk, where it is always pinned.
  assert.match(menu.content, /How your pod works.*\*\*Talk\.\*\*.*microphone.*\*\*React\.\*\*.*not who left it/s);
  assert.match(menu.content, new RegExp(`\\*\\*Mute someone\\.\\*\\* React to one of their voice notes with ${BLOCK_EMOJI}.*nobody in your pod is told`, 's'));
  assert.match(menu.content, /\*\*Report someone\.\*\* Press the button below\. Only staff see a report\./);

  const card = podCard(await podRoomOf(stage, 'a'))?.content ?? '';
  assert.match(card, /How to react to a note, mute someone or report someone is pinned at your front desk\./);
  assert.doesNotMatch(card, /🚩/, 'nothing is reported by reacting');
});

let firstReport = 0;
let secondReport = 0;

test('reporting asks which member, then which of their voice notes, then for a few words', async () => {
  assert.match((await press(stage, 'z', DESK_REPORT, handleReportStart)).told, /not in a pod, so there is nobody to report/);

  await speak('b');
  await speak('b');
  await speak('c');
  const blue = await idOf('b');

  const who = await press(stage, 'a', DESK_REPORT, handleReportStart);
  assert.match(who.told, /Report a member.*Who is this about\?/s);
  assert.deepEqual(who.choices.map((choice) => choice.label).sort(), ['Blue Heron', 'Coral Finch'], 'pod-mates only, never oneself');

  const which = await choose('a', REPORT_WHO, String(blue), (interaction) => handleReportWho(interaction, db, new Date()));
  assert.match(which.told, /Which of \*\*Blue Heron\*\*’s voice notes is this about\?/);
  assert.deepEqual(
    which.choices.map((choice) => choice.label),
    ['just now · 0:10', 'just now · 0:10', 'No particular message'],
    'only the notes that person sent, newest first',
  );

  const picked = which.choices[0]?.value ?? '';
  const form = await choose('a', `${REPORT_NOTE_PREFIX}${blue}`, picked, handleReportNote);
  assert.equal(form.formId, `${REPORT_FORM_PREFIX}${blue}:${picked}`);

  const before = stage.reports.visible.length;
  assert.match(await reportForm('a', blue, picked, 'Kept talking over everyone.\nIt felt hostile.'), /Staff have your report/);
  const [row] = await db.query<{ id: number }>('select id from member_reports');
  firstReport = row?.id ?? 0;

  // Staff get the report in the reports channel, with the voice note itself underneath.
  const [card, note] = stage.reports.visible.slice(before);
  assert.equal(card?.id, (await getReport(db, firstReport))?.cardMessageId);
  assert.match(card?.content ?? '', new RegExp(`^\\*\\*Report #${firstReport}\\*\\* · Open\\nPod 5\\d\\d\\n`));
  assert.match(card?.content ?? '', /\*\*Amber Fox\*\* reported \*\*Blue Heron\*\*\.\n> Kept talking over everyone\.\n> It felt hostile\./);
  assert.match(card?.content ?? '', /The voice note it is about is posted below\.\nThis is the first report about them\./);
  assert.deepEqual(card?.buttons, ['Warn', 'Remove from pod', 'Remove from server', 'Dismiss']);
  assert.deepEqual(note?.via, {
    username: `Blue Heron · report #${firstReport}`,
    avatarURL: avatarUrl((await memberByUser(db, server.id, 'b'))?.avatar ?? -1),
    voiceNote: true,
  });

  // The staff channel gets a pointer to it, without the details.
  assert.equal(lastPost(stage.staff), `**New report #${firstReport}** about **Blue Heron** is in <#${stage.reports.id}>.`);
  assert.doesNotMatch(allPosts(stage.staff), /Kept talking/);
  assert.doesNotMatch(allPosts(await podRoomOf(stage, 'b')), /reported|Kept talking/, 'the person reported is not told');
  assert.doesNotMatch(allPosts(await deskOf(stage, 'b')), /reported|Kept talking/);
  assert.doesNotMatch(allPosts(await deskOf(stage, 'a')), /Kept talking/, 'and the words are not kept in the room');
});

test('a report can be made without a note or any words, but only about a current pod-mate', async () => {
  const blue = await idOf('b');
  await reportForm('a', blue, 'none', '');
  assert.equal(await reportCount(), 2);
  secondReport = firstReport + 1;
  const card = await cardOf(secondReport);
  const today = new Date().toISOString().slice(0, 10);
  // A second report about the same person shows what came before, on the card and in the staff channel.
  assert.ok(
    card.content.endsWith(
      `reported **Blue Heron**.\nNo particular message was chosen.\n**Before this:** 1 earlier report · 0 warnings\n` +
        `- #${firstReport} · ${today} · Open · "Kept talking over everyone. It felt hostile."`,
    ),
    card.content,
  );
  assert.match(lastPost(stage.staff), /New report #\d+\*\* about \*\*Blue Heron\*\* is in <#\d+>\. They have a history: 1 earlier report · 0 warnings\./);
  assert.equal(stage.reports.visible.at(-1)?.id, card.id, 'no voice note follows it');

  assert.match(await reportForm('a', await idOf('z'), 'none', 'x'), /nobody to report/);
  assert.match(await reportForm('a', await idOf('a'), 'none', 'x'), /nobody to report/);
  // A note that the named person did not send is left out rather than attached.
  const [coralNote] = await db.query<{ id: number }>('select id from notes where member_id = $1', [await idOf('c')]);
  await reportForm('a', blue, String(coralNote?.id), '');
  assert.equal(await reportCount(), 3);
  assert.equal((await getReport(db, secondReport + 1))?.noteId, null);
});

test('only staff can settle a report, and a warning reaches the member privately', async () => {
  assert.match(await settle('a', firstReport, 'warn'), /Only staff can settle a report/);
  assert.equal((await getReport(db, firstReport))?.status, 'open');

  assert.equal(await settle('admin', firstReport, 'warn'), '');
  const card = await cardOf(firstReport);
  assert.match(card.content, new RegExp(`^\\*\\*Report #${firstReport}\\*\\* · Warned by <@admin>`));
  assert.deepEqual(card.buttons, ['Remove from pod', 'Remove from server', 'Dismiss'], 'a warned member can still be removed on the same report');
  assert.match(lastPost(await deskOf(stage, 'b')), /^<@b> \*\*A note from staff\.\*\*.*Another report may mean losing your place/s, 'they are mentioned, so Discord notifies them');
  assert.doesNotMatch(allPosts(await podRoomOf(stage, 'b')), /note from staff/, 'the warning is not put in the pod room');
  assert.match(lastPost(await deskOf(stage, 'a')), /Staff have reviewed your report and acted on it/);
  assert.match(await settle('admin', firstReport, 'warn'), /already been settled/);

  await settle('admin', secondReport, 'dismiss');
  const dismissed = await cardOf(secondReport);
  assert.match(dismissed.content, /· Dismissed by <@admin>/);
  assert.deepEqual(dismissed.buttons, []);
  assert.match(lastPost(await deskOf(stage, 'a')), /No action was needed this time/);
  assert.match(await settle('admin', secondReport, 'remove'), /already been settled/);
  assert.deepEqual(await nicknames(), ['Amber Fox', 'Blue Heron', 'Coral Finch'], 'nobody has been moved');
});

test('a check-in goes to each front desk once the pod enters a new week, and only once', async () => {
  await postDueCheckins(guild, db, new Date(Date.now() + 6 * DAY));
  assert.doesNotMatch(allPosts(await deskOf(stage, 'a')), /Week \d+ check-in/);

  const weekOne = new Date(Date.now() + 7 * DAY + 3_600_000);
  await postDueCheckins(guild, db, weekOne);
  for (const userId of ['a', 'b', 'c']) {
    const post = (await deskOf(stage, userId)).visible.at(-1);
    assert.match(post?.content ?? '', /Week 1 check-in\.\*\* Five quick questions about your week\. What you share is private and is only used to improve the experience\./);
    assert.deepEqual(post?.buttons, ['Check in']);
    assert.ok(post?.content.startsWith(`<@${userId}> `), 'each person is mentioned, so Discord notifies them');
  }
  assert.doesNotMatch(allPosts(await deskOf(stage, 'z')), /Week \d+ check-in/, 'nobody in a waiting room is asked');
  const posts = (await deskOf(stage, 'a')).visible.length;
  await postDueCheckins(guild, db, weekOne);
  assert.equal((await deskOf(stage, 'a')).visible.length, posts);

  const form = await press(stage, 'a', `${CHECKIN_PREFIX}1`, handleSurveyStart);
  // Five questions is the most a Discord form holds; the fifth is loneliness.
  assert.deepEqual([form.told, form.components, form.choices.length], ['Week 1 check-in', 5, 0]);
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
    averages: { active: 4, comfortable: 4, connections: 4, enjoying: 4, lonely: 4 },
  });
  assert.match(
    await buildDigest(db, server.id, new Date()),
    /Week 1 check-in, 2 answered: active 4\.0 · comfortable 4\.0 · connections 4\.0 · enjoying 4\.0 · lonely 4\.0/,
  );
  assert.deepEqual(await keepPickSummaries(db, server.id), [], 'the first week does not ask who to stay with');
});

test('a day after a check-in, whoever has not answered is reminded once', async () => {
  // Week one was posted a week and an hour in. Amber Fox and Blue Heron have answered; Coral Finch has not.
  const posted = Date.now() + 7 * DAY + 3_600_000;
  const desks = { a: await deskOf(stage, 'a'), c: await deskOf(stage, 'c'), z: await deskOf(stage, 'z') };
  const before = { a: desks.a.visible.length, c: desks.c.visible.length, z: desks.z.visible.length };

  await remindCheckins(guild, db, new Date(posted + 23 * 3_600_000));
  assert.equal(desks.c.visible.length, before.c, 'not before a day has passed');

  await remindCheckins(guild, db, new Date(posted + 25 * 3_600_000));
  const reminder = desks.c.visible.at(-1);
  assert.match(reminder?.content ?? '', /A reminder\.\*\* Your week 1 check-in is still waiting.*What you share is private/s);
  assert.deepEqual(reminder?.buttons, ['Check in']);
  assert.equal(desks.c.visible.length, before.c + 1);
  assert.equal(desks.a.visible.length, before.a, 'someone who has answered is left alone');
  assert.equal(desks.z.visible.length, before.z, 'and so is someone who is not in a pod');

  await remindCheckins(guild, db, new Date(posted + 30 * 3_600_000));
  assert.equal(desks.c.visible.length, before.c + 1, 'there is no second reminder');
});

test('two weeks in, each member is also asked who they would most like to stay with', async () => {
  await postDueCheckins(guild, db, new Date(Date.now() + 14 * DAY + 3_600_000));
  const [checkin, list] = (await deskOf(stage, 'a')).visible.slice(-2);
  assert.match(checkin?.content ?? '', /Week 2 check-in/);
  assert.match(list?.content ?? '', /One more this week.*Who in your pod would you most like to stay with\?.*Nobody in your pod sees/s);
  assert.deepEqual([...(list?.options ?? [])].sort(), ['Blue Heron', 'Coral Finch'], 'pod-mates only, never oneself');
  assert.doesNotMatch(allPosts(await deskOf(stage, 'z')), /stay with/);

  // The form itself is the same five questions every week.
  const form = await press(stage, 'a', `${CHECKIN_PREFIX}2`, handleSurveyStart);
  assert.deepEqual([form.told, form.components, form.choices.length], ['Week 2 check-in', 5, 0]);

  const [amber, blue, coral, zinc] = [await idOf('a'), await idOf('b'), await idOf('c'), await idOf('z')];
  // Oneself and anyone outside the pod are dropped, whatever is sent.
  assert.match(await stayWith('a', [blue, coral, amber, zinc]), /Your picks are saved/);
  await stayWith('b', [amber]);
  for (const userId of ['a', 'b', 'c']) await answer(userId, `${CHECKIN_FORM_PREFIX}2`, '4');
  assert.deepEqual(await keepPickSummaries(db, server.id), [{ podId, picks: 3, mutualPairs: 1 }]);
  assert.match(await buildDigest(db, server.id, new Date()), /Week 2 check-in, 3 answered:.*\nWould stay with: 3 picks, 1 mutual pair\n?/);

  // Answering the list again replaces the earlier picks.
  await stayWith('a', [coral]);
  assert.deepEqual(await keepPickSummaries(db, server.id), [{ podId, picks: 2, mutualPairs: 0 }]);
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

test('the export gives staff every answer and every member as spreadsheets, under nicknames only', async () => {
  const files = await buildExport(db, server.id);
  const answers = files.answers.trimEnd().split('\r\n');
  assert.equal(answers[0], 'nickname,form,week,pod_id,pod_number,active,enjoying,connections,comfortable,lonely,closeness,disappointed,in_touch,answered_on');
  const today = new Date().toISOString().slice(0, 10);
  const name = answers.find((row) => row.startsWith('Amber Fox,weekly,1,'))?.split(',')[4] ?? '';
  // Amber Fox answered both weeks: 5 for everything in week one, 4 in week two.
  assert.ok(answers.includes(`Amber Fox,weekly,1,${podId},${name},5,5,5,5,5,,,,${today}`));
  assert.ok(answers.includes(`Amber Fox,weekly,2,${podId},${name},4,4,4,4,4,,,,${today}`));
  // Blue Heron changed their week-one answers, and only the last ones are kept.
  assert.ok(answers.includes(`Blue Heron,weekly,1,${podId},${name},3,3,3,3,3,,,,${today}`));
  // The exit survey has its own questions, and no week.
  assert.ok(answers.includes(`Coral Finch,exit,,${podId},${name},,,,,1,1,1,1,${today}`));
  // Everyone answered the loneliness question while signing up, including Zinc Lynx, who is not in a pod.
  assert.ok(answers.includes(`Zinc Lynx,baseline,,,,,,,,3,,,,${today}`));
  assert.equal(answers.length, 1 + 4 + 6, 'one row for each form filled in');

  const members = files.members.trimEnd().split('\r\n');
  assert.equal(
    members[0],
    'nickname,gender,age_range,interests,signed_up_on,status,pod_id,pod_number,pod_kind,pod_ages,voice_notes,audio_seconds,last_note_on,hoping_for,keep_coming_back,heard_about_us',
  );
  assert.equal(members.length, 1 + 4);
  assert.match(members[1] ?? '', new RegExp(`^Amber Fox,male,25-34,Music; Books,${today},in a pod,${podId},${name},male,(narrow|any),0,0,,,,$`));
  assert.match(members[2] ?? '', new RegExp(`^Blue Heron,male,25-34,Music; Books,${today},in a pod,${podId},${name},male,(narrow|any),2,20,${today},,,$`));
  assert.match(members[4] ?? '', new RegExp(`^Zinc Lynx,male,25-34,Music; Books,${today},waiting,,,,,0,0,,,,$`));
});

test('muting stops notes passing between two members in both directions, and taking the reaction off undoes it', async () => {
  await speak('a');
  const room = await podRoomOf(stage, 'c');
  const fromAmber = room.visible.find((post) => post.via?.username === 'Amber Fox');
  assert.ok(fromAmber);

  // Staff reacting in someone's room, or an ordinary emoji, blocks nothing.
  assert.equal(await react('admin', room, fromAmber.id, BLOCK_EMOJI), true);
  assert.equal(await react('c', room, fromAmber.id, '👍'), false);
  assert.equal((await db.query('select 1 from blocks')).length, 0);

  assert.equal(await react('c', room, fromAmber.id, BLOCK_EMOJI), true);
  assert.match(lastPost(await deskOf(stage, 'c')), /no longer hear \*\*Amber Fox\*\*.*Take the 🔇 off their note to undo this/s);
  assert.match(lastPost(stage.staff), /Block\*\* in Pod 5\d\d: \*\*Coral Finch\*\* blocked \*\*Amber Fox/);

  const count = async (userId: string) => heard(await podRoomOf(stage, userId));
  const before = { a: await count('a'), b: await count('b'), c: await count('c') };
  await speak('a');
  assert.equal(await count('c'), before.c, 'Coral Finch no longer hears Amber Fox');
  assert.equal(await count('b'), before.b + 1, 'Blue Heron still does');
  await speak('c');
  assert.equal(await count('a'), before.a, 'and Amber Fox no longer hears Coral Finch');
  assert.equal(await count('b'), before.b + 2);

  // Taking the reaction off lifts the mute, and they hear each other from then on.
  assert.equal(await unreact('c', room, fromAmber.id, '👍'), false);
  assert.equal(await unreact('admin', room, fromAmber.id, BLOCK_EMOJI), true);
  assert.equal((await db.query('select 1 from blocks')).length, 1, "staff taking a reaction off in someone's room changes nothing");
  assert.equal(await unreact('c', room, fromAmber.id, BLOCK_EMOJI), true);
  assert.match(lastPost(await deskOf(stage, 'c')), /You will hear \*\*Amber Fox\*\* again from now on, and they will hear you\./);
  assert.match(lastPost(stage.staff), /Unblock\*\* in Pod 5\d\d: \*\*Coral Finch\*\* unmuted \*\*Amber Fox/);
  await speak('a');
  assert.equal(await count('c'), before.c + 1, 'they hear each other again');
  await speak('c');
  assert.equal(await count('a'), before.a + 1);
  // Taking it off a second time does nothing more.
  const deskPosts = (await deskOf(stage, 'c')).visible.length;
  await unreact('c', room, fromAmber.id, BLOCK_EMOJI);
  assert.equal((await deskOf(stage, 'c')).visible.length, deskPosts);

  // If each has muted the other, one of them undoing theirs is not enough.
  await react('c', room, fromAmber.id, BLOCK_EMOJI);
  const fromCoral = (await podRoomOf(stage, 'a')).visible.find((post) => post.via?.username === 'Coral Finch');
  assert.ok(fromCoral);
  await react('a', await podRoomOf(stage, 'a'), fromCoral.id, BLOCK_EMOJI);
  await unreact('c', room, fromAmber.id, BLOCK_EMOJI);
  assert.match(lastPost(await deskOf(stage, 'c')), /They have muted you as well/);
  const muted = await count('c');
  await speak('a');
  assert.equal(await count('c'), muted, 'still muted from the other side');

  // What `/pilot unblock` does: staff lift whatever is left between the two.
  assert.equal(await removeBlocks(db, await idOf('a'), await idOf('c')), 1);
  await speak('a');
  assert.equal(await count('c'), muted + 1);
});

test('a first removal moves the member to a different pod, and the seat goes to someone waiting', async () => {
  const blue = await idOf('b');
  const oldRoom = await podRoomOf(stage, 'b');
  await reportForm('c', blue, 'none', 'Still at it.');
  const reportId = secondReport + 2;
  // Staff see the history before deciding: the counts, then each earlier report with how it ended.
  const before = (await cardOf(reportId)).content;
  assert.match(before, /\*\*Before this:\*\* 3 earlier reports · 1 warning\n- #\d+ · [\d-]+ · Open\n- #\d+ · [\d-]+ · Dismissed\n- #\d+ · [\d-]+ · Warned · "Kept talking/);
  assert.match(lastPost(stage.staff), /They have a history: 3 earlier reports · 1 warning\./);
  assert.match((await cardOf(firstReport)).content, /This is the first report about them\./, 'later reports do not change an earlier card');

  assert.equal(await settle('admin', reportId, 'remove'), '');
  const card = await cardOf(reportId);
  assert.match(card.content, /· Removed from their pod by <@admin>/);
  assert.match(card.content, /This was their first removal, so they are back in the waiting room and will be placed in a different pod\./);
  assert.deepEqual(card.buttons, []);

  // They get a waiting room in place of the pod room, and are told at their front desk.
  assert.equal(oldRoom.deleted, true);
  assert.equal((await podRoomOf(stage, 'b')).name, 'waiting-room');
  assert.match(lastPost(await deskOf(stage, 'b')), /^<@b> Staff have removed you from your pod\. You will be placed in a different one\./);
  assert.deepEqual(server.kicked, [], 'they stay in the server');
  assert.deepEqual([(await memberByUser(db, server.id, 'b'))?.removed, (await memberByUser(db, server.id, 'b'))?.removals], [false, 1]);
  assert.match(lastPost(await deskOf(stage, 'c')), /Staff have reviewed your report and acted on it/);

  // The seat goes straight to the person who was already waiting.
  assert.deepEqual(await nicknames(), ['Amber Fox', 'Coral Finch', 'Zinc Lynx']);
  const room = await podRoomOf(stage, 'a');
  assert.match(allPosts(room), /\*\*Blue Heron\*\* is no longer in your pod\./);
  assert.match(lastPost(room), /\*\*Zinc Lynx\*\* has joined your pod/);
  assert.doesNotMatch(podCard(room)?.content ?? '', /Blue Heron/);
  assert.match(lastPost(await podRoomOf(stage, 'z')), /^<@z> \*\*Welcome to your pod\.\*\*/);
  assert.deepEqual(await counts(db, server.id), { signedUp: 4, waiting: 1, seated: 3, pods: 1 });
});

test('someone removed from a pod is never put back in it, nor placed with the person who reported them', async () => {
  const blue = await idOf('b');
  // The reporter and the reported are kept apart from now on.
  assert.deepEqual([...(await blockedWith(db, blue))], [await idOf('c')]);

  // A seat frees up in the pod they were removed from. They are the only one waiting, and still do not get it.
  const zinc = await idOf('z');
  await endSeat(db, zinc, 'left');
  await setInactive(db, zinc, new Date());
  await settlePods(guild, db);
  assert.deepEqual(await nicknames(), ['Amber Fox', 'Coral Finch']);
  assert.equal(await openSeat(db, blue), undefined);

  // Anyone else who is waiting does get it.
  await setInactive(db, zinc, null);
  await settlePods(guild, db);
  assert.deepEqual(await nicknames(), ['Amber Fox', 'Coral Finch', 'Zinc Lynx']);
});

test('a second removal is final: no pod room, and no signing up again', async () => {
  const blue = await idOf('b');
  const waitingRoom = await podRoomOf(stage, 'b');
  assert.equal(await removeFromPod(guild, db, blue, new Date()), 'out');
  assert.equal(waitingRoom.deleted, true);
  const member = await memberByUser(db, server.id, 'b');
  assert.deepEqual([member?.removed, member?.removals, member?.roomChannelId], [true, 2, null]);
  assert.match(lastPost(await deskOf(stage, 'b')), /^<@b> Staff have removed you from a pod for the second time\. You will not be placed in a pod again\./);
  assert.equal(await removeFromPod(guild, db, blue, new Date()), null, 'there is nothing more to remove');

  assert.deepEqual(await counts(db, server.id), { signedUp: 3, waiting: 0, seated: 3, pods: 1 });
  assert.match(await signUp(stage, 'b', { nickname: 'Blue Again', gender: 'man' }), /removed you from the pilot, so you cannot sign up again/);
  await settlePods(guild, db);
  assert.equal(await openSeat(db, blue), undefined, 'and they are never placed again');
});

test('erasing a member removes their rooms, their voice notes from other rooms and what says who they were', async () => {
  const coral = await memberByUser(db, server.id, 'c');
  assert.ok(coral);
  const [room, desk] = [await podRoomOf(stage, 'c'), await deskOf(stage, 'c')];
  const fromCoral = async (userId: string) =>
    (await podRoomOf(stage, userId)).visible.filter((post) => post.via?.username === 'Coral Finch').length;
  // Amber Fox heard them as they were sent. Zinc Lynx joined later and was played them on arriving.
  const copies = (await fromCoral('a')) + (await fromCoral('z'));
  assert.ok((await fromCoral('a')) > 0 && (await fromCoral('z')) > 0);
  const notes = async () => (await db.query('select id from notes where member_id = $1', [coral.id])).length;
  const sent = await notes();

  // Their notes were also relayed to Blue Heron, whose room has gone since, so those copies are not there to remove.
  assert.equal(await eraseFromPilot(guild, db, coral), copies);
  assert.deepEqual([await fromCoral('a'), await fromCoral('z')], [0, 0]);
  assert.ok(heard(await podRoomOf(stage, 'a')) > 0, "other people's notes stay");
  assert.deepEqual([room.deleted, desk.deleted], [true, true]);
  assert.equal(await memberByUser(db, server.id, 'c'), undefined);
  assert.equal(await memberByNickname(db, server.id, 'Coral Finch'), undefined);
  assert.equal((await db.query("select 1 from answers where survey = 'exit'")).length, 0, 'their survey answers are gone');
  assert.deepEqual(await keepPickSummaries(db, server.id), []);
  assert.equal(await notes(), sent, 'the count of notes stays, with nothing to say whose they were');

  assert.deepEqual(await nicknames(), ['Amber Fox', 'Zinc Lynx']);
  assert.match(lastPost(await podRoomOf(stage, 'z')), /\*\*Coral Finch\*\* is no longer in your pod/);
  assert.deepEqual(await counts(db, server.id), { signedUp: 2, waiting: 0, seated: 2, pods: 1 });
});

test('closing a pod sends its members to waiting rooms, and they are placed again by themselves', async () => {
  const oldRoom = await podRoomOf(stage, 'a');
  const desk = await deskOf(stage, 'a');
  const members = await closePod(db, server.id, podId);
  assert.equal(members?.length, 2);
  assert.equal(await closePod(db, server.id, podId), undefined, 'it cannot be closed twice');
  for (const member of members ?? []) await resetPodRoom(guild, db, member.id, 'Your pod has been closed.');
  await settlePods(guild, db);

  assert.equal(oldRoom.deleted, true);
  assert.equal(desk.deleted, false, 'the front desk stays');
  assert.match(allPosts(desk), /Your pod has been closed\./);
  const fresh = await podRoomOf(stage, 'a');
  assert.equal(fresh.name, 'waiting-room');
  // Pods have opened before, so the two of them count towards the next pod rather than the launch number.
  assert.match(lastPost(fresh), /Waiting room.*You will be placed in a pod soon/s);
  assert.equal((await waitingMembers(db, server.id)).length, 2);
  assert.deepEqual(await counts(db, server.id), { signedUp: 2, waiting: 2, seated: 0, pods: 0 });

  // A voice note recorded now goes nowhere, as nobody is in a pod. It is kept as their hello for the next one.
  const note = server.message('a', fresh, { voiceSeconds: 5 });
  await handleRoomMessage(note, db);
  assert.equal(note.removed, false);
  assert.equal((await memberByUser(db, server.id, 'a'))?.hello?.messageId, note.id);

  // A third person arriving completes a pod, which opens without staff doing anything.
  await signUp(stage, 'y', { nickname: 'Yew Stoat', gender: 'man' });
  assert.deepEqual(await counts(db, server.id), { signedUp: 3, waiting: 0, seated: 3, pods: 1 });
  assert.match(lastPost(await podRoomOf(stage, 'a')), /\*\*Your pod is open\.\*\*/);
  assert.match(allPosts(stage.staff), /Opened from the waiting room:/);
});

test('staff can remove someone from the server too, but only when the bot is able to', async () => {
  const yew = await idOf('y');
  podId = (await openSeat(db, yew))?.podId ?? 0;
  await reportForm('a', yew, 'none', 'Threats.');
  const [row] = await db.query<{ id: number }>('select max(id) as id from member_reports');
  const reportId = row?.id ?? 0;

  // With its role below theirs the bot cannot do it, so nothing is recorded as done.
  server.unkickable.add('y');
  assert.match(await settle('admin', reportId, 'kick'), /cannot remove that person from the server.*Nothing was changed/s);
  assert.equal((await getReport(db, reportId))?.status, 'open');
  assert.deepEqual(await nicknames(), ['Amber Fox', 'Yew Stoat', 'Zinc Lynx']);

  server.unkickable.delete('y');
  assert.equal(await settle('admin', reportId, 'kick'), '');
  assert.deepEqual(server.kicked, ['y']);
  const card = await cardOf(reportId);
  assert.match(card.content, /· Removed from the server by <@admin>/);
  assert.deepEqual(card.buttons, []);
  assert.deepEqual(await nicknames(), ['Amber Fox', 'Zinc Lynx']);

  // Discord tells the bot they left, and the rest of their rooms go.
  const desk = await deskOf(stage, 'y');
  await handleLeave(guild, 'y', db);
  assert.equal(desk.deleted, true);
  assert.deepEqual(await counts(db, server.id), { signedUp: 2, waiting: 0, seated: 2, pods: 1 });

  // If they come back with an invite link they get no rooms and cannot sign up.
  const rooms = server.channels.size;
  await handleJoin(server.join('y'), db);
  assert.equal(server.channels.size, rooms);
  assert.match(await signUp(stage, 'y', { nickname: 'Yew Again', gender: 'man' }), /cannot sign up again/);
});

test('a removal can be undone, and the member is placed again', async () => {
  const blue = await memberByUser(db, server.id, 'b');
  assert.ok(blue?.removed);
  assert.equal(await restoreToPilot(guild, db, blue), true);
  assert.equal((await memberByUser(db, server.id, 'b'))?.removed, false);
  assert.match(allPosts(await deskOf(stage, 'b')), /Staff have put you back in the pilot/);
  // The pod has a free seat, so they take it straight away.
  assert.deepEqual(await nicknames(), ['Amber Fox', 'Blue Heron', 'Zinc Lynx']);
  assert.match(lastPost(await podRoomOf(stage, 'b')), /Welcome to your pod\./);

  // Someone who was removed from the server gets their rooms when they rejoin.
  const yew = await memberByUser(db, server.id, 'y');
  assert.ok(yew?.removed);
  server.people.delete('y');
  assert.equal(await restoreToPilot(guild, db, yew), false);
  await handleJoin(server.join('y'), db);
  assert.equal((await podRoomOf(stage, 'y')).name, 'waiting-room');
  assert.match(lastPost(await podRoomOf(stage, 'y')), /You will be placed in a pod soon/);
});
