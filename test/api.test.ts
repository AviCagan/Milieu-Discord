import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createApi } from '../src/api.js';
import { MIN_TOKEN_LENGTH, loadConfig } from '../src/config.js';
import type { Db } from '../src/db/client.js';
import { memberByUser, openSeat, recapState } from '../src/db/store.js';
import { intakeMessage } from '../src/intake.js';
import { eraseFromPilot, handleLeave } from '../src/members.js';
import { handleRoomMessage } from '../src/relay.js';
import { RECAP_EVERY, TRANSCRIPT_NOTICE, setTranscripts } from '../src/transcripts.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { allPosts, deskOf, lastPost, podCard, podRoomOf, setUp, signUp, type Stage } from './helpers/scenario.js';

/**
 * The transcriber's API, used the way the transcriber uses it: over HTTP, with a secret token.
 * It asks for the voice notes that are waiting, fetches each one's audio, sends back the words,
 * and writes each pod's recap, which the bot shows to people who join that pod.
 */

let db: Db;
let stage: Stage;
let api: Server;
let base: string;
const server = new FakeServer();
const guild = server.guild;
const TOKEN = 'k'.repeat(MIN_TOKEN_LENGTH + 8);
let clock = new Date();
const MINUTE = 60_000;
const hello = { hello: true };

/** A request as the transcriber makes it. Returns the status, and the body as JSON when it is JSON. */
async function call(method: string, path: string, body?: unknown, token: string | null = TOKEN) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const type = response.headers.get('content-type') ?? '';
  return { status: response.status, type, json: type.includes('json') ? ((await response.json()) as Record<string, any>) : null, response };
}
const idOf = async (userId: string) => (await memberByUser(db, server.id, userId))?.id ?? 0;
const podOf = async (userId: string) => (await openSeat(db, await idOf(userId)))?.podId ?? 0;
async function speak(userId: string) {
  const message = server.message(userId, await podRoomOf(stage, userId), { voiceSeconds: 12 });
  await handleRoomMessage(message, db);
  return message;
}

before(async () => {
  db = await testDb();
  setTranscripts(true);
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 2, notesInARow: 0 });
  for (const userId of ['a', 'b', 'c', 'd']) server.join(userId);
  await signUp(stage, 'a', { nickname: 'Amber', gender: 'woman' }, hello);
  await signUp(stage, 'b', { nickname: 'Blue', gender: 'woman' }, hello);
  // The transcriber's clock starts here, after the two hellos.
  clock = new Date();
  api = createApi({ token: TOKEN, db, guildOf: (guildId) => (guildId === server.id ? guild : undefined), now: () => clock });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});
after(async () => {
  await new Promise((resolve) => api.close(resolve));
  await db.close();
});

test('nothing is given out without the token, and the token has to be a long one', async () => {
  assert.deepEqual((await call('GET', '/health', undefined, null)).json, { ok: true });
  for (const token of [null, 'wrong', `${TOKEN}x`, TOKEN.slice(1)]) {
    const refused = await call('GET', '/v1/notes/pending', undefined, token);
    assert.equal(refused.status, 401, String(token));
    assert.match(refused.json?.error, /needs the token/);
  }
  assert.equal((await call('GET', '/v1/nowhere')).status, 404);

  const env = { DISCORD_TOKEN: 'x', DATABASE_URL: 'postgres://localhost/pods' };
  assert.equal(loadConfig(env).transcriptApiToken, null, 'with no token set, voice notes are not transcribed');
  // A token too short to be safe is not used, and the bot says so instead of stopping.
  const short = loadConfig({ ...env, TRANSCRIPT_API_TOKEN: 'short' });
  assert.deepEqual([short.transcriptApiToken, /shorter than 32 characters, so voice notes are not being transcribed/.test(short.warning ?? '')], [null, true]);
  assert.equal(loadConfig(env).warning, null);
  assert.deepEqual([loadConfig({ ...env, TRANSCRIPT_API_TOKEN: TOKEN, PORT: '4321' }).transcriptApiToken, loadConfig({ ...env, PORT: '4321' }).port], [TOKEN, 4321]);
});

test('people are told that voice notes are transcribed, for as long as they are', async () => {
  // They are told where it is done and that an AI writes the recaps.
  assert.match(TRANSCRIPT_NOTICE, /transcribed automatically on the organisers’ own computer/);
  assert.match(TRANSCRIPT_NOTICE, /written by an AI, Anthropic’s Claude/);
  assert.ok(intakeMessage().content?.includes(TRANSCRIPT_NOTICE));
  assert.ok(podCard(await podRoomOf(stage, 'a'))?.content.includes(TRANSCRIPT_NOTICE));
  setTranscripts(false);
  assert.ok(!intakeMessage().content?.includes('transcribed'));
  setTranscripts(true);
});

test('voice notes sent from the moment transcribing starts are handed out once, with their audio', async () => {
  // The hellos were recorded before the transcriber first asked, so they are left alone.
  assert.deepEqual((await call('GET', '/v1/notes/pending')).json, { notes: [] });
  await speak('a');
  await speak('b');

  const { json } = await call('GET', '/v1/notes/pending?limit=5');
  const pod = await podOf('a');
  assert.equal(json?.notes.length, 2);
  const [first, second] = json?.notes ?? [];
  assert.deepEqual([first.by, second.by, first.pod, first.seconds, first.audio], ['Amber', 'Blue', pod, 12, `/v1/notes/${first.id}/audio`]);
  assert.match(first.podNumber, /^5\d\d$/);
  assert.ok(!Number.isNaN(Date.parse(first.sentAt)));
  assert.deepEqual((await call('GET', '/v1/notes/pending')).json, { notes: [] }, 'a note that has been handed out is held, not handed out again');

  const audio = await call('GET', first.audio);
  assert.deepEqual([audio.status, audio.type], [200, 'audio/ogg']);
  assert.equal(Buffer.from(await audio.response.arrayBuffer()).toString('latin1'), 'OggS');
  assert.equal((await call('GET', '/v1/notes/999999/audio')).status, 404);
});

test('the words are kept, sending them twice is harmless, and a note never finished is handed out again', async () => {
  const [first, second] = (await db.query<{ id: number }>('select id from notes where transcript_claimed_at is not null order by id')).map((row) => row.id);
  assert.ok(first && second);
  const words = { text: '  I finally fixed my bike today, and rode it to the lake.  ' };
  assert.deepEqual((await call('POST', `/v1/notes/${first}/transcript`, words)).json, { ok: true });
  assert.deepEqual((await call('POST', `/v1/notes/${first}/transcript`, words)).json, { ok: true });
  assert.deepEqual(await db.query('select transcript from notes where id = $1', [first]), [{ transcript: 'I finally fixed my bike today, and rode it to the lake.' }]);

  assert.equal((await call('POST', `/v1/notes/${second}/transcript`, { words: 'no text' })).status, 400);
  assert.equal((await call('POST', `/v1/notes/${second}/transcript`, 'not json')).status, 400);
  assert.equal((await call('POST', `/v1/notes/${second}/transcript`, { text: 'x'.repeat(5001) })).status, 400);
  assert.equal((await call('POST', '/v1/notes/999999/transcript', words)).status, 404);

  // The second note was handed out and never came back. Ten minutes on it is offered again.
  clock = new Date(clock.getTime() + 9 * MINUTE);
  assert.deepEqual((await call('GET', '/v1/notes/pending')).json, { notes: [] });
  clock = new Date(clock.getTime() + 2 * MINUTE);
  assert.deepEqual((await call('GET', '/v1/notes/pending')).json?.notes.map((note: { id: number }) => note.id), [second]);
  await call('POST', `/v1/notes/${second}/transcript`, { text: 'A lake sounds lovely. I mostly stayed in and cooked.' });
});

test('someone who joins a pod is shown its recap at their front desk as soon as one is written', async () => {
  const pod = await podOf('a');
  assert.deepEqual((await call('GET', '/v1/recaps/pending')).json, { recaps: [] }, 'nobody has asked for one yet');

  await signUp(stage, 'c', { nickname: 'Coral', gender: 'woman' }, hello);
  assert.equal(await podOf('c'), pod);
  const desk = await deskOf(stage, 'c');
  assert.doesNotMatch(allPosts(desk), /What your pod has been talking about/, 'there is no recap to show yet');

  const { json } = await call('GET', '/v1/recaps/pending');
  assert.equal(json?.recaps.length, 1);
  const [wanted] = json?.recaps ?? [];
  assert.deepEqual([wanted.pod, wanted.previous, wanted.notes.length], [pod, null, 2]);
  assert.deepEqual(wanted.notes.map((note: { by: string; text: string }) => [note.by, note.text.slice(0, 12)]), [
    ['Amber', 'I finally fi'],
    ['Blue', 'A lake sound'],
  ]);
  assert.deepEqual((await call('GET', '/v1/recaps/pending')).json, { recaps: [] }, 'a recap being written is not asked for twice');

  assert.equal((await call('POST', `/v1/pods/${pod}/recap`, { text: 'Bikes and lakes.' })).status, 400, 'it must say which notes it covers');
  assert.equal((await call('POST', `/v1/pods/${pod}/recap`, { text: ' ', upto: wanted.upto })).status, 400);
  assert.equal((await call('POST', '/v1/pods/999999/recap', { text: 'Bikes and lakes.', upto: wanted.upto })).status, 404);
  const recap = 'Amber got her bike working and rode to the lake. Blue had a quiet day cooking at home.';
  assert.deepEqual((await call('POST', `/v1/pods/${pod}/recap`, { text: recap, upto: wanted.upto })).json, { ok: true, shownTo: 1 });
  assert.equal(
    lastPost(desk),
    `<@c> **What your pod has been talking about.** ${recap}\nThis is a summary of the pod’s voice notes. The notes themselves are in your pod room.`,
  );
  assert.doesNotMatch(allPosts(await podRoomOf(stage, 'c')), /What your pod has been talking about/, 'it is shown at the front desk, not in the pod room');
});

test('the next person to join is shown the recap straight away, while it is still up to date', async () => {
  await handleLeave(guild, 'b', db);
  await signUp(stage, 'd', { nickname: 'Dusty', gender: 'woman' }, hello);
  assert.match(lastPost(await deskOf(stage, 'd')), /^<@d> \*\*What your pod has been talking about\.\*\* Amber got her bike working/);
  assert.deepEqual((await call('GET', '/v1/recaps/pending')).json, { recaps: [] }, 'and no new one is asked for');
});

test('a new recap is asked for once enough more notes have been written out, carrying on from the last', async () => {
  const pod = await podOf('a');
  for (let note = 0; note < RECAP_EVERY; note += 1) await speak(note % 2 === 0 ? 'a' : 'c');
  // The new hellos and these notes are all waiting. They are handed out in batches.
  const pending: { id: number }[] = [];
  for (;;) {
    const batch = (await call('GET', '/v1/notes/pending?limit=25')).json?.notes ?? [];
    if (batch.length === 0) break;
    pending.push(...batch);
  }
  assert.ok(pending.length >= RECAP_EVERY);
  for (const [index, note] of pending.entries()) await call('POST', `/v1/notes/${note.id}/transcript`, { text: `Something said, number ${index}.` });

  const [wanted] = (await call('GET', '/v1/recaps/pending')).json?.recaps ?? [];
  assert.deepEqual([wanted?.pod, wanted?.previous?.slice(0, 5), wanted?.notes.length], [pod, 'Amber', pending.length]);
  await call('POST', `/v1/pods/${pod}/recap`, { text: 'A second recap.', upto: wanted.upto });
  assert.deepEqual(await recapState(db, pod), { recap: 'A second recap.', newer: 0, transcribed: pending.length + 2 });
});

test('a note whose audio has gone from Discord is given up on, and silence is not counted as something said', async () => {
  const gone = await speak('a');
  const silent = await speak('c');
  // Every copy of the first note is deleted in Discord before the transcriber gets to it.
  (await podRoomOf(stage, 'a')).fromPeople.delete(gone.id);
  for (const userId of ['c', 'd']) for (const post of (await podRoomOf(stage, userId)).visible.slice(-2)) if (post.via?.username === 'Amber') post.deleted = true;

  const [first, second] = (await call('GET', '/v1/notes/pending')).json?.notes ?? [];
  const lost = await call('GET', first.audio);
  assert.equal(lost.status, 404);
  assert.match(lost.json?.error, /no longer in Discord\. It will not be offered again/);
  assert.ok(silent && second);
  assert.deepEqual((await call('POST', `/v1/notes/${second.id}/transcript`, { text: '' })).json, { ok: true });
  clock = new Date(clock.getTime() + 11 * MINUTE);
  assert.deepEqual((await call('GET', '/v1/notes/pending')).json, { notes: [] }, 'neither is offered again');
  assert.equal((await recapState(db, await podOf('a'))).newer, 0, 'and neither counts towards a recap');
});

test('erasing a member takes what they said out of the transcripts, and the recap that drew on it', async () => {
  const pod = await podOf('a');
  const amber = await memberByUser(db, server.id, 'a');
  assert.ok(amber);
  await eraseFromPilot(guild, db, amber);
  assert.deepEqual(await db.query('select count(*)::int as kept from notes where member_id = $1 and transcript is not null', [amber.id]), [{ kept: 0 }]);
  assert.equal((await recapState(db, pod)).recap, null);
  assert.ok((await recapState(db, pod)).transcribed > 0, 'what the others said is still there');
});
