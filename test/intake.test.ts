import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ModalSubmitInteraction } from 'discord.js';
import type { Db } from '../src/db/client.js';
import { counts, memberByUser, openSeat, saveSettings } from '../src/db/store.js';
import {
  INTAKE_COLOUR_PREFIX,
  INTAKE_NAME,
  INTAKE_PICTURE_AGAIN,
  INTAKE_PICTURE_PREFIX,
  INTAKE_START,
  handleColourPick,
  handleIntakeStart,
  handleNameForm,
  handleNameStart,
  handlePictureAgain,
  handlePicturePick,
} from '../src/intake.js';
import { renameMember } from '../src/members.js';
import { avatarOf } from '../src/nicknames.js';
import { handleRoomMessage } from '../src/relay.js';
import { testDb } from './helpers/db.js';
import { FakeServer, type FakeRoom } from './helpers/discord.js';
import { allPosts, deskOf, lastPost, podCard, podRoomOf, pressIntake, recordIn, setUp, signUp, submitForm, type Shown, type Stage } from './helpers/scenario.js';

/**
 * A fifth story: signing up. A person gives the first name or nickname their pod will call
 * them, answers a few questions, picks a picture, and then records a short voice note to say
 * hello. That hello is their way in, and every pod they join is played it.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;

const woman = (nickname: string, extra: { discordName?: string; lonely?: number; interests?: string[] } = {}) =>
  ({ nickname, gender: 'woman', ...extra }) as const;
/** Tap a picture, by its place in the list. */
const picture = (userId: string, index: number) => pressIntake(stage, userId, `${INTAKE_PICTURE_PREFIX}${index}`, handlePicturePick);
/** Tap a colour, which makes the person's rooms. */
const colour = (userId: string, index: number) => pressIntake(stage, userId, `${INTAKE_COLOUR_PREFIX}${index}`, handleColourPick);
const voices = (room: FakeRoom) => room.visible.flatMap((post) => (post.via ? [post.via.username] : []));

/** Send in the short form that asks only for a name. Returns what the person was shown. */
async function nameForm(userId: string, name: string, username?: string): Promise<Shown> {
  const shown: Shown = { told: '', buttons: [], options: [] };
  const say = async (message: string | { content: string; components?: { toJSON: () => { components: { label?: string }[] } }[] }) => {
    shown.told = typeof message === 'string' ? message : message.content;
    shown.buttons =
      typeof message === 'string' ? [] : (message.components ?? []).flatMap((row) => row.toJSON().components.flatMap((button) => button.label ?? []));
  };
  await handleNameForm(
    {
      user: { id: userId, ...(username ? { username } : {}) },
      guildId: server.id,
      guild,
      fields: { getTextInputValue: () => name },
      deferReply: async () => undefined,
      editReply: say,
    } as unknown as ModalSubmitInteraction<'cached'>,
    db,
  );
  return shown;
}

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 99 });
  for (const userId of ['a', 'b', 'c', 'd']) server.join(userId);
});
after(() => db.close());

test('the form asks for a first name or nickname, and one that cannot be used is refused with the other answers kept', async () => {
  const refused = await submitForm(stage, 'a', woman('Shithead', { lonely: 4, interests: [] }));
  assert.match(refused.told, /That name is not allowed here\. .*\nYour other answers are saved\. Press \*\*Choose a name\*\*/);
  assert.deepEqual(refused.buttons, ['Choose a name']);

  // Everything else on the form was kept: the questions are not asked again. Interests were left empty, which is allowed.
  const saved = await memberByUser(db, server.id, 'a');
  assert.deepEqual([saved?.gender, saved?.ageBand, saved?.interests, saved?.nickname, saved?.signedUp], ['woman', 1, [], null, false]);
  assert.deepEqual(await db.query("select value from answers where member_id = $1 and survey = 'baseline'", [saved?.id]), [{ value: 4 }]);
  assert.equal((await pressIntake(stage, 'a', INTAKE_NAME, handleNameStart)).told, 'Your name', 'the button opens a form with only the name on it');
  assert.match((await pressIntake(stage, 'a', INTAKE_START, handleIntakeStart)).told, /You still need a name/);

  assert.match((await nameForm('a', 'J')).told, /A name needs at least 2 letters/);
  assert.match((await nameForm('a', 'R2D2')).told, /letters, spaces, hyphens and apostrophes only/);
  assert.match((await nameForm('a', 'Mary Jane Watson')).told, /one or two words/);
  assert.match((await nameForm('a', 'Maggie', 'maggie')).told, /That is your Discord username/);
  // A first name that is only part of the Discord username is fine: it does not lead to the account.
  const shown = await nameForm('a', '  margaret ', 'margaret_w_1987');
  assert.match(shown.told, /Pick your picture/);
  assert.equal(shown.buttons.length, 20, 'a button for each picture');
  assert.equal((await memberByUser(db, server.id, 'a'))?.nickname, 'margaret');
  for (const name of ['Jo', 'Bo', "O'Neil", 'Mary-Jane', 'José', 'Jay B']) assert.match((await nameForm('a', name)).told, /Pick your picture/, name);
  await nameForm('a', 'Margaret');
});

test('two people here cannot go by the same name', async () => {
  const taken = await submitForm(stage, 'b', woman('MARGARET'));
  assert.match(taken.told, /Someone here already goes by \*\*MARGARET\*\*\. Add an initial, like “MARGARET M”, or use a nickname\./);
  assert.match((await nameForm('b', 'Margaret B')).told, /Pick your picture/);
});

test('after the form a person taps a picture and then a colour, with a button for each', async () => {
  const colours = await picture('a', 12);
  assert.match(colours.told, /Now pick a colour for your horse/);
  assert.deepEqual(colours.buttons, ['Blue', 'Grey', 'Green', 'Orange', 'Red', 'Pink', 'Change picture']);
  // Changing their mind takes them back to the pictures.
  const again = await pressIntake(stage, 'a', INTAKE_PICTURE_AGAIN, handlePictureAgain);
  assert.equal(again.buttons.length, 20);
  assert.deepEqual(again.buttons.slice(0, 3), ['Sun', 'Moon', 'Star']);
  await picture('a', 12);
  // A picture or colour that does not exist is not accepted.
  assert.match((await picture('a', 99)).told, /Press \*\*Get started\*\*/);
  assert.match((await colour('a', 9)).told, /Press \*\*Get started\*\*/);
  // Coming back before choosing a colour shows the pictures again.
  assert.match((await pressIntake(stage, 'a', INTAKE_START, handleIntakeStart)).told, /Pick your picture/);
  assert.equal(server.named('waiting-room').length, 0, 'no rooms yet');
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

test('the colour makes their two rooms, and the last step is to record a hello in the first', async () => {
  const told = await colour('a', 2);
  const member = await memberByUser(db, server.id, 'a');
  assert.equal(member?.avatar, avatarOf(12, 2));
  const room = await podRoomOf(stage, 'a');
  assert.equal(told.told, `**One last step.** Record a short voice note in <#${room.id}> to say hello, and you are in. It tells you what to say.`);
  assert.equal(room.name, 'waiting-room');
  assert.match(allPosts(await deskOf(stage, 'a')), /Front desk/);
  assert.equal(
    lastPost(room),
    '<@a> **One last step: say hello.** Record a short voice note here, and your sign-up is complete.\n\n' +
      'Tell your pod your name, where you are from, and a food you love.\nFor example: “Hi, I’m Margaret, I’m from Melbourne and I love pizza.”\n\n' +
      'Hold the microphone button to record, on your phone. Your pod hears it when you join.',
  );

  // They are not signed up yet, and staff have not been told of a sign-up.
  assert.equal(member?.signedUp, false);
  assert.deepEqual(await counts(db, server.id), { signedUp: 0, waiting: 0, seated: 0, pods: 0 });
  assert.doesNotMatch(allPosts(stage.staff), /Sign-up/);
  // Coming back to the button points them at the room again, and does not make a second one.
  assert.match((await pressIntake(stage, 'a', INTAKE_START, handleIntakeStart)).told, new RegExp(`Record a short voice note in <#${room.id}>`));
  assert.equal(server.named('waiting-room').length, 1);
});

test('only a voice note within the limit counts as the hello, and it completes the sign-up', async () => {
  const room = await podRoomOf(stage, 'a');
  const typed = server.message('a', room);
  await handleRoomMessage(typed, db);
  const long = server.message('a', room, { voiceSeconds: 200 });
  await handleRoomMessage(long, db);
  assert.deepEqual([typed.removed, long.removed], [true, true]);
  assert.match(allPosts(room), /That note was 3:20\. Keep your hello under 1:00 and record it again\./);
  assert.equal((await memberByUser(db, server.id, 'a'))?.signedUp, false);

  const hello = server.message('a', room, { voiceSeconds: 7 });
  await handleRoomMessage(hello, db);
  const member = await memberByUser(db, server.id, 'a');
  assert.equal(hello.removed, false, 'the recording stays in their room');
  assert.deepEqual([member?.signedUp, member?.nickname, member?.hello?.messageId, member?.hello?.seconds], [true, 'Margaret', hello.id, 7]);
  assert.match(lastPost(stage.staff), /Sign-up 1: \*\*Margaret\*\*\./);
  assert.deepEqual(await counts(db, server.id), { signedUp: 1, waiting: 1, seated: 0, pods: 0 });
  // The invitation to record has become the waiting room's message, so the room holds one and not both.
  assert.match(allPosts(room), /\*\*Waiting room\.\*\* You are signed up as \*\*Margaret\*\*\./);
  assert.doesNotMatch(allPosts(room), /One last step/);

  // Recording again while waiting replaces the hello.
  const better = server.message('a', room, { voiceSeconds: 9 });
  await handleRoomMessage(better, db);
  assert.equal((await memberByUser(db, server.id, 'a'))?.hello?.messageId, better.id);
  assert.match(allPosts(room), /Your hello has been replaced with this one/);
});

test('a pod opens with its members’ hellos, and someone who joins later is heard by the pod at once', async () => {
  await saveSettings(db, server.id, { podsOpenAt: 2 });
  await picture('b', 0);
  await colour('b', 0);
  await recordIn(stage, 'b');
  const pod = (await openSeat(db, (await memberByUser(db, server.id, 'a'))?.id ?? 0))?.podId ?? 0;
  assert.ok(pod > 0, 'the second hello reaches the launch number, and the pod opens');

  const [roomA, roomB] = [await podRoomOf(stage, 'a'), await podRoomOf(stage, 'b')];
  assert.deepEqual([voices(roomA), voices(roomB)], [['Margaret B'], ['Margaret']], 'each hears the other say hello');
  assert.match(allPosts(roomA), /<@a> \*\*Your pod is open\.\*\* The voice notes just below are your pod-mates saying hello\. Listen, then reply to someone with a voice note\./);
  assert.match(podCard(roomA)?.content ?? '', /\*\*Margaret B\*\* · last note/, 'a hello counts as a voice note of theirs in the pod');
  assert.equal((await db.query('select 1 from notes where pod_id = $1', [pod])).length, 2);

  // A third person signs up, all the way through, and takes the free seat.
  assert.match(await signUp(stage, 'c', woman('Chloe'), { hello: true }), /One last step/);
  const roomC = await podRoomOf(stage, 'c');
  assert.deepEqual(voices(roomC), ['Margaret', 'Margaret B'], 'they are played what the pod has said, which so far is its hellos');
  assert.equal(voices(roomA).at(-1), 'Chloe');
  assert.equal(voices(roomB).at(-1), 'Chloe');
  assert.equal(
    lastPost(roomC),
    '<@c> **Welcome to your pod.** Your pod has just heard your hello. The voice notes above are what it said before you joined. ' +
      'Listen, then reply to someone with a voice note.',
  );
});

test('someone who signed up before hellos existed joins as before, and is asked to say hello in the pod', async () => {
  await saveSettings(db, server.id, { podSize: 4 });
  // Their sign-up carries no hello, as for everyone who joined before this was added. The pod now has a fourth seat.
  await db.query('update pods set size = 4, filled_at = null');
  await signUp(stage, 'd', woman('Dana'));
  const room = await podRoomOf(stage, 'd');
  assert.equal(room.name, 'your-pod');
  assert.equal(voices(await podRoomOf(stage, 'a')).at(-1), 'Chloe', 'the pod is played nothing from them');
  assert.match(lastPost(room), /^<@d> \*\*Welcome to your pod\.\*\* You are joining a pod that is already talking\. The voice notes above .* Say hello with a voice note/);
});

test('staff can give someone a different name, by the same rules', async () => {
  const member = await memberByUser(db, server.id, 'c');
  assert.ok(member);
  assert.match(JSON.stringify(await renameMember(guild, db, member, 'Chloe99')), /letters, spaces, hyphens and apostrophes only/);
  assert.match(JSON.stringify(await renameMember(guild, db, member, 'margaret')), /Someone already has/);
  assert.deepEqual(await renameMember(guild, db, member, 'Clo'), { nickname: 'Clo' });
  assert.match(podCard(await podRoomOf(stage, 'a'))?.content ?? '', /\*\*Clo\*\*/);
});
