import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Db } from '../src/db/client.js';
import { counts, memberByUser, unavailableNicknames } from '../src/db/store.js';
import {
  INTAKE_COLOUR_PREFIX,
  INTAKE_NICK_PREFIX,
  INTAKE_NICK_REFRESH,
  INTAKE_PICTURE_AGAIN,
  INTAKE_PICTURE_PREFIX,
  INTAKE_START,
  handleColourPick,
  handleIntakeStart,
  handleNicknamePick,
  handleNicknameRefresh,
  handlePictureAgain,
  handlePicturePick,
} from '../src/intake.js';
import { renameMember } from '../src/members.js';
import { ALL_NICKNAMES, avatarOf } from '../src/nicknames.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { allPosts, deskOf, lastPost, podRoomOf, pressIntake, setUp, submitForm, type Stage } from './helpers/scenario.js';

/** A fifth story: signing up by answering the form, choosing a picture, and then choosing one of the nicknames on offer. */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;

const form = { gender: 'woman' } as const;
/** The nickname buttons, without the refresh button. */
const namesIn = (buttons: string[]) => buttons.filter((label) => !label.startsWith('Show five others'));
const refreshIn = (buttons: string[]) => buttons.find((label) => label.startsWith('Show five others'));
const refresh = (userId: string) => pressIntake(stage, userId, INTAKE_NICK_REFRESH, handleNicknameRefresh);
const pick = (userId: string, name: string) => pressIntake(stage, userId, `${INTAKE_NICK_PREFIX}${name}`, handleNicknamePick);
/** Tap a picture, by its place in the list. */
const picture = (userId: string, index: number) => pressIntake(stage, userId, `${INTAKE_PICTURE_PREFIX}${index}`, handlePicturePick);
/** Tap a colour, which leads on to the nicknames. */
const colour = (userId: string, index: number) => pressIntake(stage, userId, `${INTAKE_COLOUR_PREFIX}${index}`, handleColourPick);
/** Tap a picture and a colour, to get as far as the nicknames. */
const next = async (userId: string) => {
  await picture(userId, 0);
  return colour(userId, 0);
};

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 99, podStartsAt: 3 });
  for (const userId of ['a', 'b', 'c']) server.join(userId);
});
after(() => db.close());

let firstFive: string[] = [];
const seenByA: string[] = [];

test('after the form a person taps a picture and then a colour, with a button for each', async () => {
  const shown = await submitForm(stage, 'a', { ...form, lonely: 4 });
  assert.match(shown.told, /Pick your picture.*Tap one/s);
  assert.equal(shown.buttons.length, 20, 'a button for each picture');
  assert.deepEqual(shown.buttons.slice(0, 3), ['Sun', 'Moon', 'Star']);
  assert.equal(shown.options.length, 0, 'no lists to open');
  // The loneliness answer from the form is already on record.
  const member = await memberByUser(db, server.id, 'a');
  assert.deepEqual(await db.query("select value from answers where member_id = $1 and survey = 'baseline'", [member?.id]), [{ value: 4 }]);

  const colours = await picture('a', 12);
  assert.match(colours.told, /Now pick a colour for your horse/);
  assert.deepEqual(colours.buttons, ['Blue', 'Grey', 'Green', 'Orange', 'Red', 'Pink', 'Change picture']);
  // Changing their mind takes them back to the pictures.
  assert.equal((await pressIntake(stage, 'a', INTAKE_PICTURE_AGAIN, handlePictureAgain)).buttons.length, 20);
  await picture('a', 12);
  // A picture or colour that does not exist is not accepted.
  assert.match((await picture('a', 99)).told, /Press \*\*Get started\*\*/);
  assert.match((await colour('a', 9)).told, /Press \*\*Get started\*\*/);
  assert.equal((await memberByUser(db, server.id, 'a'))?.nicknameOffers.length, 0);
  // Coming back before choosing a colour shows the pictures again.
  assert.match((await pressIntake(stage, 'a', INTAKE_START, handleIntakeStart)).told, /Pick your picture/);
});

test('if Discord refuses the emoji on the picture buttons, they are shown again with names only', async () => {
  const sent: { emoji: boolean; labels: number }[] = [];
  await handlePictureAgain(
    {
      customId: INTAKE_PICTURE_AGAIN,
      user: { id: 'a' },
      member: server.member('a'),
      guildId: server.id,
      guild,
      update: async (message: { components: { toJSON: () => { components: { emoji?: unknown; label?: string }[] } }[] }) => {
        const buttons = message.components.flatMap((row) => row.toJSON().components);
        const emoji = buttons.some((button) => button.emoji !== undefined);
        sent.push({ emoji, labels: buttons.filter((button) => button.label).length });
        if (emoji) throw new Error('Invalid emoji');
      },
    } as unknown as Parameters<typeof handlePictureAgain>[0],
    db,
  );
  assert.deepEqual(sent, [{ emoji: true, labels: 20 }, { emoji: false, labels: 20 }]);
});

test('then five nicknames are offered, and the person is not signed up until they pick one', async () => {
  await picture('a', 12);
  const shown = await colour('a', 2);
  assert.equal((await memberByUser(db, server.id, 'a'))?.avatar, avatarOf(12, 2), 'the horse on green');
  assert.match(shown.told, /Last step: pick your nickname.*nobody else can have the same one.*five others 3 more times/s);
  firstFive = namesIn(shown.buttons);
  assert.equal(firstFive.length, 5);
  assert.equal(new Set(firstFive).size, 5);
  assert.ok(firstFive.every((name) => ALL_NICKNAMES.includes(name)), firstFive.join(', '));
  assert.equal(refreshIn(shown.buttons), 'Show five others (3 left)');
  seenByA.push(...firstFive);

  assert.equal((await memberByUser(db, server.id, 'a'))?.signedUp, false);
  assert.equal(server.named('waiting-room').length, 0);
  assert.deepEqual(await counts(db, server.id), { signedUp: 0, waiting: 0, seated: 0, pods: 0 });
});

test('five others can be asked for three times and no more, and no name is shown twice', async () => {
  for (const left of [2, 1]) {
    const shown = await refresh('a');
    const names = namesIn(shown.buttons);
    assert.equal(names.length, 5);
    assert.ok(names.every((name) => !seenByA.includes(name)), 'all five are new');
    assert.equal(refreshIn(shown.buttons), `Show five others (${left} left)`);
    seenByA.push(...names);
  }
  const last = await refresh('a');
  seenByA.push(...namesIn(last.buttons));
  assert.equal(new Set(seenByA).size, 20);
  assert.equal(refreshIn(last.buttons), undefined, 'the button goes after the third use');
  assert.match(last.told, /These are your last five, so pick one of them/);

  // A fourth press, from a copy of the message that still has the button, changes nothing.
  const again = await refresh('a');
  assert.deepEqual(namesIn(again.buttons), seenByA.slice(15));
  assert.equal((await memberByUser(db, server.id, 'a'))?.nicknameOffers.length, 4);
});

let fiveForB: string[] = [];

test('two people choosing at the same time are never offered the same nickname', async () => {
  await submitForm(stage, 'b', form);
  fiveForB = namesIn((await next('b')).buttons);
  assert.equal(fiveForB.length, 5);
  assert.ok(fiveForB.every((name) => !seenByA.includes(name)));
  await submitForm(stage, 'c', form);
  const [forB, forC] = await Promise.all([refresh('b'), next('c')]);
  const all = [...seenByA, ...fiveForB, ...namesIn(forB.buttons), ...namesIn(forC.buttons)];
  assert.equal(new Set(all).size, all.length);
  fiveForB = namesIn(forB.buttons);
});

test('only a nickname from the five on screen can be picked', async () => {
  const stale = seenByA[0] ?? '';
  const shown = await pick('a', stale);
  assert.match(shown.told, /Those names have changed\. These are your current ones/);
  assert.deepEqual(namesIn(shown.buttons), seenByA.slice(15));
  assert.match((await pick('a', fiveForB[0] ?? '')).told, /Those names have changed/, "nor one that is on offer to someone else");
  assert.equal((await memberByUser(db, server.id, 'a'))?.signedUp, false);
});

let nicknameOfA = '';

test('picking a nickname completes the sign-up, and the names not chosen go back for others', async () => {
  nicknameOfA = seenByA[17] ?? '';
  const shown = await pick('a', nicknameOfA);
  assert.match(shown.told, new RegExp(`^You are in as \\*\\*${nicknameOfA}\\*\\*\\. Your room is <#\\d+> and your front desk is <#\\d+>\\.$`));
  assert.deepEqual(shown.buttons, []);
  const member = await memberByUser(db, server.id, 'a');
  assert.deepEqual([member?.signedUp, member?.nickname, member?.nicknameOffers], [true, nicknameOfA, []]);
  assert.equal(member?.avatar, avatarOf(12, 2), 'with the picture they chose');
  assert.match(lastPost(await podRoomOf(stage, 'a')), new RegExp(`signed up as \\*\\*${nicknameOfA}\\*\\*`));
  assert.equal((await deskOf(stage, 'a')).visible.length, 1, 'the front desk has nothing left to ask');
  assert.match(allPosts(await deskOf(stage, 'a')), /Front desk/);
  assert.match(lastPost(stage.staff), new RegExp(`Sign-up 1: \\*\\*${nicknameOfA}\\*\\*`));

  const kept = (await unavailableNicknames(db, server.id)).map((name) => name.toLowerCase());
  assert.ok(kept.includes(nicknameOfA.toLowerCase()), 'the chosen name stays taken');
  assert.ok(seenByA.filter((name) => name !== nicknameOfA).every((name) => !kept.includes(name.toLowerCase())));
  // Pressing an old button afterwards does nothing.
  assert.match((await pick('a', seenByA[16] ?? '')).told, new RegExp(`already signed up as \\*\\*${nicknameOfA}`));
});

test('coming back to Get started shows the same five, with no refreshes regained', async () => {
  const shown = await pressIntake(stage, 'b', INTAKE_START, handleIntakeStart);
  assert.deepEqual(namesIn(shown.buttons), fiveForB);
  assert.equal(refreshIn(shown.buttons), 'Show five others (2 left)');
  // Sending the form again does not hand out a new set either.
  assert.deepEqual(namesIn((await submitForm(stage, 'b', form)).buttons), fiveForB);
  // Someone who has not answered the form yet is shown the form.
  server.join('d');
  assert.equal((await pressIntake(stage, 'd', INTAKE_START, handleIntakeStart)).told, 'Join a pod');
});

test('a nickname someone else got first cannot be picked, and the set is replaced at no cost', async () => {
  // Staff rename the first member to a name that is on offer to the second.
  const first = await memberByUser(db, server.id, 'a');
  assert.ok(first);
  const wanted = fiveForB[0] ?? '';
  assert.deepEqual(await renameMember(guild, db, first, wanted), { nickname: wanted });

  const shown = await pick('b', wanted);
  assert.match(shown.told, new RegExp(`\\*\\*${wanted}\\*\\* has just been taken`));
  const replaced = namesIn(shown.buttons);
  assert.equal(replaced.length, 5);
  assert.ok(!replaced.includes(wanted));
  assert.equal(refreshIn(shown.buttons), 'Show five others (2 left)');
  assert.match((await pick('b', replaced[0] ?? '')).told, /^You are in as/);
  assert.deepEqual(await counts(db, server.id), { signedUp: 2, waiting: 2, seated: 0, pods: 0 });
});
