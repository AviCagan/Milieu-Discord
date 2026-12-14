import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Message } from 'discord.js';
import type { Db } from '../src/db/client.js';
import { getGuildSettings, memberByUser, openSeat, podName, setInviteUrl } from '../src/db/store.js';
import { askWhyTheyLeft, handleDirectMessage, inviteLink, isInviteLink, neverSignedUpFarewell, quietFarewell } from '../src/departures.js';
import { handleLeave, kickFromServer } from '../src/members.js';
import { nudgeUnfinishedSignUps } from '../src/signUpNudge.js';
import { testDb } from './helpers/db.js';
import { FakeServer } from './helpers/discord.js';
import { lastPost, setUp, signUp, submitForm, type Stage } from './helpers/scenario.js';

/**
 * People who leave. Staff are told who left and whether they were in a pod. The person is asked
 * by direct message why they left, with a link back in case it was a mistake, and a reply they
 * send the bot is passed to staff. Discord only lets a bot message someone who shares a server
 * with it, so for most people who leave the message cannot get through, and staff are told so.
 */

let db: Db;
let stage: Stage;
const server = new FakeServer();
const guild = server.guild;
const guildOf = (guildId: string) => (guildId === server.id ? guild : undefined);
const hello = { hello: true };

const idOf = async (userId: string) => (await memberByUser(db, server.id, userId))?.id ?? 0;
const podOf = async (userId: string) => (await openSeat(db, await idOf(userId)))?.podId ?? 0;
const dmTo = (userId: string) => server.dms.filter((dm) => dm.userId === userId).at(-1)?.content ?? '';

/** A direct message to the bot from this person. Returns whether it was passed to staff, and any reply. */
async function dmFromThem(userId: string, username: string, content: string, files: string[] = []) {
  const replies: string[] = [];
  const passed = await handleDirectMessage(
    {
      inGuild: () => false,
      author: { id: userId, username, bot: false },
      content,
      attachments: new Map(files.map((url, index) => [String(index), { url }])),
      reply: async (message: { content: string }) => void replies.push(message.content),
    } as unknown as Message,
    db,
    guildOf,
  );
  return { passed, replies };
}

before(async () => {
  db = await testDb();
  stage = await setUp(server, db, { podSize: 3, podsOpenAt: 2, notesInARow: 0 });
  for (const userId of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) server.join(userId);
  // The server's own invite link to its sign-up channel, as staff share it.
  server.invites.push({ code: 'expires', url: 'https://discord.gg/expires', maxAge: 86400, maxUses: 0, temporary: false, channelId: stage.intake.id });
  server.invites.push({ code: 'milieu', url: 'https://discord.gg/milieu', maxAge: 0, maxUses: 0, temporary: false, channelId: stage.intake.id });
  await signUp(stage, 'a', { nickname: 'Amber', gender: 'woman' }, hello);
  await signUp(stage, 'b', { nickname: 'Blue', gender: 'woman' }, hello);
  await signUp(stage, 'c', { nickname: 'Coral', gender: 'woman' }, hello);
});
after(() => db.close());

test('the link back is a lasting invite to the server, or one the bot makes, or the one staff chose', async () => {
  assert.equal(await inviteLink(guild, db), 'https://discord.gg/milieu', 'an invite that never expires, not the one that does');
  server.invites.length = 0;
  assert.equal(await inviteLink(guild, db), null, 'with none, and no permission to make one, there is no link');
  server.canCreateInvites = true;
  const made = await inviteLink(guild, db);
  assert.equal(made, `https://discord.gg/room${stage.intake.id}`, 'the bot makes one to the sign-up channel');
  assert.equal((await getGuildSettings(db, server.id)).inviteUrl, made, 'and keeps it, so the same link is sent every time');
  assert.equal(await inviteLink(guild, db), made);
  assert.equal(server.invites.length, 1);
  // A link staff choose with `/pilot invite` is the one used from then on.
  await setInviteUrl(db, server.id, 'https://discord.gg/chosen');
  assert.equal(await inviteLink(guild, db), 'https://discord.gg/chosen');
  assert.deepEqual(['https://discord.gg/abc', 'https://discord.com/invite/abc', 'https://discord.gg/', 'http://discord.gg/abc'].map(isInviteLink), [true, true, false, false]);
});

test('when someone in a pod leaves, staff are told who they were and which pod they were in', async () => {
  const pod = await podOf('a');
  server.people.delete('a');
  await handleLeave(guild, 'a', db, { username: 'amber_on_discord' });
  assert.equal(
    lastPost(stage.staff).split('\n')[0],
    `**Amber** (amber_on_discord on Discord) left the server. They were in Pod ${await podName(db, pod)}. ` +
      'The bot could not message them to ask why: Discord does not let a bot message someone who no longer shares a server with it.',
  );
  assert.equal(dmTo('a'), '', 'nothing could be sent');
});

test('someone the bot can still reach is asked why they left, with a link back in case it was a mistake', async () => {
  // Blue is in another server with the bot, so a message can still reach her after she leaves this one.
  server.sharesAnotherServer.add('b');
  const pod = await podOf('b');
  server.people.delete('b');
  await handleLeave(guild, 'b', db, { username: 'blue_b' });
  const link = await inviteLink(guild, db);
  assert.equal(dmTo('b'), askWhyTheyLeft('Test server', link));
  assert.match(dmTo('b'), /^Hi, sorry to see you go from \*\*Test server\*\*\. Could you tell us why you left\?.*reply to this message.*if you left by mistake, here is the way back in: https:\/\/discord\.gg\//s);
  assert.match(
    lastPost(stage.staff),
    new RegExp(`^\\*\\*Blue\\*\\* \\(blue_b on Discord\\) left the server\\. They were in Pod ${await podName(db, pod)}\\. They were asked by direct message why they left, with a link back\\. A reply will appear here\\.`),
  );
});

test('a reply to the bot is passed to staff, with who sent it, and they are thanked once', async () => {
  const first = await dmFromThem('b', 'blue_b', 'Honestly it was too quiet,\nnobody replied to me.', ['https://cdn.example/voice.ogg']);
  assert.equal(first.passed, true);
  assert.deepEqual(first.replies, ['Thank you. The team has your message.']);
  assert.match(lastPost(stage.staff), /^\*\*Direct message to the bot\*\* from \*\*Blue\*\* \(blue_b on Discord\), who left <t:\d+:R>:\n> Honestly it was too quiet,\n> nobody replied to me\.\nAttached: https:\/\/cdn\.example\/voice\.ogg$/);

  const second = await dmFromThem('b', 'blue_b', 'Also the prompts were a bit samey.');
  assert.deepEqual(second.replies, [], 'one thank-you is enough for a run of messages');
  assert.match(lastPost(stage.staff), /> Also the prompts were a bit samey\./);

  assert.equal((await dmFromThem('stranger', 'who', 'hello?')).passed, false, 'a message from someone the bot does not know goes nowhere');
});

test('someone who never signed up, or stopped part-way, is described as such', async () => {
  server.people.delete('d');
  await handleLeave(guild, 'd', db, { username: 'dusty_d' });
  assert.match(lastPost(stage.staff), /^\*\*dusty_d\*\* left the server\. They had not signed up\./);

  await submitForm(stage, 'e', { nickname: 'Elle', gender: 'woman' });
  server.people.delete('e');
  await handleLeave(guild, 'e', db, { username: 'elle_e' });
  // The name they typed on the form is known, so staff see it.
  assert.match(lastPost(stage.staff), /^\*\*Elle\*\* \(elle_e on Discord\) left the server\. They had started signing up but not finished\./);

  await signUp(stage, 'f', { nickname: 'Fern', gender: 'woman' }, hello);
  const pod = await podOf('f');
  assert.ok(pod > 0);
});

test('a bot leaving is not news, and nor is someone the bot removed itself', async () => {
  const posts = stage.staff.visible.length;
  server.join('listing-bot', { bot: true });
  server.people.delete('listing-bot');
  await handleLeave(guild, 'listing-bot', db, { username: 'ListingBot', bot: true });
  assert.equal(stage.staff.visible.length, posts);

  // Removed by the bot: whatever removed them told staff, and Discord's report that they left adds nothing.
  assert.equal(await kickFromServer(guild, 'g'), null);
  await handleLeave(guild, 'g', db, { username: 'gold_g' });
  assert.equal(stage.staff.visible.length, posts);
  assert.equal(dmTo('g'), '');
});

test('someone the bot removes is sent the message first, while it can still reach them, and it is on record', async () => {
  server.join('lurker', { at: new Date(Date.now() - 5 * 24 * 3_600_000) });
  await db.query("update guild_settings set sign_up_clock_from = now() - interval '5 days' where guild_id = $1", [server.id]);
  const day = (hours: number) => new Date(Date.now() + hours * 3_600_000);
  await nudgeUnfinishedSignUps(guild, db, day(0));
  await nudgeUnfinishedSignUps(guild, db, day(21));
  assert.ok(server.kicked.includes('lurker'));
  const link = await inviteLink(guild, db);
  assert.equal(dmTo('lurker'), neverSignedUpFarewell('Test server', 3, link));
  assert.match(dmTo('lurker'), /we would like to know why.*If you want to come back, you are welcome any time: https:\/\/discord\.gg\//s);
  assert.deepEqual(await db.query("select how, reached from departures where user_id = 'lurker'"), [{ how: 'never signed up', reached: true }]);

  // A reply from them later still reaches staff.
  assert.equal((await dmFromThem('lurker', 'lurker_l', 'Sorry, I forgot about it!')).passed, true);
  assert.match(lastPost(stage.staff), /^\*\*Direct message to the bot\*\* from \*\*lurker_l\*\*, who left <t:\d+:R>:\n> Sorry, I forgot about it!$/);
  assert.match(quietFarewell('Test server', 3, link), /after 3 days without a voice note in your pod.*welcome any time/s);
});
