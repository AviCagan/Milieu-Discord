import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ApplicationCommandOptionType } from 'discord.js';
import { pilotCommand, renderHelp } from '../src/commands.js';
import { loadConfig } from '../src/config.js';
import { connectionOptions } from '../src/db/client.js';
import { toCsv } from '../src/export.js';
import type { PodMate } from '../src/db/store.js';
import { BOT_ROOM_ALLOW, INVITE_PERMISSIONS, MEMBER_ALLOW, MEMBER_DENY } from '../src/permissions.js';
import type { Member } from '../src/db/store.js';
import { renderPodCard } from '../src/podCard.js';
import { podNumbers, podTitle } from '../src/podNames.js';
import { seeded } from '../src/random.js';
import {
  ALL_NICKNAMES,
  AVATAR_COUNT,
  AVATAR_SHEET,
  COLOURS,
  PICTURES,
  PICTURE_EMOJI,
  avatarName,
  avatarOf,
  avatarParts,
  avatarStrip,
  avatarUrl,
  cleanNickname,
  pickOffers,
} from '../src/nicknames.js';
import { DEFAULT_SETTINGS, mergeSettings, numberSettingProblem, parseInterests } from '../src/settings.js';
import { renderDigest, splitMessage } from '../src/staff.js';
import { combinedRecipe } from '../src/matching.js';
import { ago } from '../src/reports.js';
import { exceedsCap, formatDuration } from '../src/voice.js';
import { renderWaiting } from '../src/waiting.js';

test('the defaults match what was agreed for the pilot', () => {
  assert.equal(DEFAULT_SETTINGS.podSize, 6);
  assert.equal(DEFAULT_SETTINGS.podsOpenAt, 30);
  assert.equal(DEFAULT_SETTINGS.noteCapSeconds, 60);
});

test('saved settings lie over the defaults, and bad saved values are ignored', () => {
  assert.deepEqual(mergeSettings(null), DEFAULT_SETTINGS);
  const merged = mergeSettings({ podSize: 4, noteCapSeconds: 'long', podsOpenAt: -3, interests: ['Chess', 'Tea'] });
  assert.equal(merged.podSize, 4);
  assert.equal(merged.noteCapSeconds, DEFAULT_SETTINGS.noteCapSeconds);
  assert.equal(merged.podsOpenAt, DEFAULT_SETTINGS.podsOpenAt);
  assert.deepEqual(merged.interests, ['Chess', 'Tea']);
  assert.notEqual(mergeSettings(null).interests, DEFAULT_SETTINGS.interests, 'the default list is never shared');
});

test('number settings are held to sensible ranges', () => {
  assert.equal(numberSettingProblem('podSize', 6), null);
  assert.match(numberSettingProblem('podSize', 1) ?? '', /2 to 10/);
  assert.match(numberSettingProblem('noteCapSeconds', 2.5) ?? '', /whole number/);
  assert.equal(numberSettingProblem('digestHourUtc', 0), null);
  assert.notEqual(numberSettingProblem('digestHourUtc', 24), null);
});

test('an interests list is tidied, and a bad one is explained', () => {
  assert.deepEqual(parseInterests(' Music,  Film  and TV ,music,,Books '), { interests: ['Music', 'Film and TV', 'Books'] });
  assert.ok('problem' in parseInterests('Music'));
  assert.ok('problem' in parseInterests(Array.from({ length: 26 }, (_, i) => `Thing ${i}`).join(',')));
  assert.ok('problem' in parseInterests(`Music, ${'x'.repeat(51)}`));
});

test('pod names are tidied and held to one or two plain words', () => {
  assert.deepEqual(cleanNickname('  Quiet   Maple '), { nickname: 'Quiet Maple' });
  assert.deepEqual(cleanNickname("O'Brien-Lee"), { nickname: "O'Brien-Lee" });
  assert.deepEqual(cleanNickname('Søren'), { nickname: 'Søren' });
  for (const bad of ['ab', 'x'.repeat(25), 'One Two Three', 'Quiet_Maple', '@everyone', 'Discord Fan', 'big clyde']) {
    assert.ok('problem' in cleanNickname(bad), `"${bad}" should be refused`);
  }
});

test('a profile picture is one of twenty pictures on one of six colours, and every one of them exists', () => {
  assert.deepEqual([PICTURES.length, COLOURS.length, AVATAR_COUNT], [20, 6, 120]);
  assert.match(avatarUrl(0), /^https:\/\/.+\/assets\/avatars\/sun-blue\.png$/);
  assert.match(avatarUrl(avatarOf(12, 2)), /\/horse-green\.png$/);
  assert.equal(avatarName(avatarOf(12, 2)), 'Horse on Green');
  assert.deepEqual(avatarParts(avatarOf(19, 5)), { picture: 19, colour: 5 });
  // A number from before there were pictures, or one out of range, still gives a real picture.
  assert.match(avatarUrl(7), /\/moon-grey\.png$/);
  assert.match(avatarUrl(-1), /\/sparkle-pink\.png$/);
  // Every picture the bot can name is in the repository, along with the sheet that shows them all
  // and, for each picture, the strip that shows it in every colour. Each has an emoji for its button.
  const folder = dirname(AVATAR_SHEET);
  assert.ok(existsSync(AVATAR_SHEET));
  assert.equal(PICTURE_EMOJI.length, PICTURES.length);
  for (let picture = 0; picture < PICTURES.length; picture += 1) assert.ok(existsSync(avatarStrip(picture)), PICTURES[picture]);
  for (let avatar = 0; avatar < AVATAR_COUNT; avatar += 1) {
    const file = avatarUrl(avatar).split('/').at(-1) ?? '';
    assert.ok(existsSync(join(folder, file)), file);
  }
});

test('the note limit passes a note of exactly the limit and stops a longer one', () => {
  assert.equal(exceedsCap(60, 60), false);
  assert.equal(exceedsCap(60.4, 60), true);
  assert.equal(formatDuration(60), '1:00');
  assert.equal(formatDuration(65.4), '1:05');
});

const mate = (memberId: number, nickname: string, lastNoteAt: Date | null): PodMate => ({
  seatId: memberId,
  memberId,
  userId: `user-${memberId}`,
  nickname,
  avatar: 0,
  roomChannelId: `room-${memberId}`,
  deskChannelId: `desk-${memberId}`,
  waitingMessageId: null,
  cardMessageId: null,
  lastNoteAt,
  host: false,
  hasHello: false,
});

test('the pod card names everyone, marks the viewer and shows when each last spoke', () => {
  const roster = [mate(1, 'Quiet Maple', new Date('2026-12-03T10:00:00Z')), mate(2, 'Blue Heron', null)];
  const card = renderPodCard(roster, 2, 60);
  assert.match(card, /^\*\*Your pod\*\*\n/);
  assert.match(card, /- \*\*Quiet Maple\*\* · last note <t:1796292000:R>/);
  assert.match(card, /- \*\*Blue Heron\*\* \(you\) · no notes yet/);
  assert.match(card, /up to 1:00/);
  assert.match(card, /How to react to a note, mute someone or report someone is pinned at your front desk/);
  assert.doesNotMatch(card, /🚩/, 'reporting is no longer done by reaction');
  assert.doesNotMatch(renderPodCard(roster, 1, 60), /Blue Heron\*\* \(you\)/);
});

test('the digest gives totals and one line per pod', () => {
  const digest = renderDigest(
    { signedUp: 34, seated: 30, waiting: 4, pods: 5 },
    [
      {
        podId: 3,
        name: '547',
        genderRecipe: 'mixed',
        ageRecipe: 'narrow',
        seated: 6,
        size: 6,
        filling: false,
        notesLastDay: 12,
        secondsLastDay: 520,
        activeLastDay: 4,
        activeLast3Days: 5,
        activeLast7Days: 6,
        lastNoteAt: null,
      },
      {
        podId: 4,
        name: '561',
        genderRecipe: 'women',
        ageRecipe: 'any',
        seated: 2,
        size: 6,
        filling: true,
        notesLastDay: 1,
        secondsLastDay: 20,
        activeLastDay: 1,
        activeLast3Days: 1,
        activeLast7Days: 1,
        lastNoteAt: null,
      },
    ],
    [{ podId: 3, week: 2, answered: 4, averages: { active: 3.75, connections: 4 } }],
    '2026-12-10',
  );
  assert.match(digest, /Signed up: 34 · In pods: 30 · Waiting: 4 · Pods: 5/);
  assert.match(digest, /\*\*Pod 547\*\* \(mixed, narrow age\) · 6 seated · 12 notes and 8:40 of audio in 24h/);
  assert.match(digest, /active in 1\/3\/7 days: 4\/5\/6 · no notes yet/);
  assert.match(digest, /Week 2 check-in, 4 answered: active 3\.8 · connections 4\.0/);
  // A pod that opened with seats free is shown as filling, and is not flagged as quiet for being small.
  assert.match(digest, /\*\*Pod 561\*\* \(female, any age\) · 2 of 6 seated, still filling · 1 notes/);
  assert.doesNotMatch(digest, /under 3 active/);
});

test('long staff messages are cut at line ends to fit Discord', () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i} ${'x'.repeat(60)}`);
  const parts = splitMessage(lines.join('\n'));
  assert.ok(parts.length > 1);
  assert.ok(parts.every((part) => part.length <= 2000));
  assert.deepEqual(parts.join('\n').split('\n'), lines);
  assert.deepEqual(splitMessage('short'), ['short']);
});

test('no permission is both allowed and denied to a member, and the invite covers all of them', () => {
  const denied = new Set<bigint>(MEMBER_DENY);
  assert.ok(MEMBER_ALLOW.every((permission) => !denied.has(permission)));
  const invite = new Set<bigint>(INVITE_PERMISSIONS);
  for (const permission of [...MEMBER_ALLOW, ...MEMBER_DENY, ...BOT_ROOM_ALLOW]) {
    assert.ok(invite.has(permission));
  }
});

test('the bot will not start without its token and database', () => {
  const config = loadConfig({ DISCORD_TOKEN: 'x', DATABASE_URL: 'postgres://localhost/pods' });
  assert.equal(config.databaseCaFile, null);
  assert.throws(() => loadConfig({ DATABASE_URL: 'postgres://localhost/pods' }), /DISCORD_TOKEN/);
  assert.throws(() => loadConfig({ DISCORD_TOKEN: 'x' }), /DATABASE_URL/);
});

test('a CA file turns on a checked, encrypted database connection', () => {
  const caFile = join(mkdtempSync(join(tmpdir(), 'ca-')), 'ca.crt');
  writeFileSync(caFile, 'CERTIFICATE TEXT');
  const options = connectionOptions('postgres://user:pw@db.example.com:5432/pods?sslmode=require', caFile);
  assert.deepEqual(options.ssl, { ca: 'CERTIFICATE TEXT' });
  assert.doesNotMatch(options.connectionString ?? '', /sslmode/, 'the string must not override the CA setting');

  const plain = connectionOptions('postgres://user:pw@localhost:5432/pods', null);
  assert.deepEqual(plain, { connectionString: 'postgres://user:pw@localhost:5432/pods' });
});

test('an unencrypted database connection is warned about, except on this machine or a private network', () => {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (message: string) => void warnings.push(message);
  try {
    connectionOptions('postgres://user:pw@localhost:5432/pods', null);
    connectionOptions('postgres://user:pw@postgres.railway.internal:5432/railway', null);
    connectionOptions('postgres://user:pw@db.example.com:5432/pods?sslmode=require', null);
    assert.deepEqual(warnings, []);
    connectionOptions('postgres://user:pw@db.example.com:5432/pods', null);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? '', /not encrypted/);
  } finally {
    console.warn = original;
  }
});

test('pods are numbered at random from 520 to 599, and no two open pods share a number', () => {
  const numbers = podNumbers(40, [], seeded(7));
  assert.equal(new Set(numbers).size, 40);
  assert.ok(numbers.every((number) => /^5[2-9]\d$/.test(number)), numbers.join(', '));
  assert.deepEqual(podNumbers(40, [], seeded(7)), numbers);
  assert.notDeepEqual(podNumbers(40, [], seeded(8)), numbers);
  assert.notDeepEqual(numbers, [...numbers].sort(), 'they are not handed out in order');

  // Numbers that open pods are using are skipped, and all eighty can be given out.
  const rest = podNumbers(40, numbers, seeded(7));
  assert.ok(rest.every((number) => !numbers.includes(number)));
  assert.deepEqual([...numbers, ...rest].sort(), Array.from({ length: 80 }, (_, index) => String(520 + index)));
  // With every number in use, the next ones carry on above the range.
  assert.deepEqual(podNumbers(2, [...numbers, ...rest], seeded(1)), ['600', '601']);
});

test('staff see a pod as "Pod 547"', () => {
  assert.equal(podTitle('547'), 'Pod 547');
});

test('a waiting room gives no numbers, before or after the first pods open', () => {
  const member = { nickname: 'Quiet Maple', inactive: false } as Member;
  const before = renderWaiting(member, false);
  assert.match(before, /Waiting room.*signed up as \*\*Quiet Maple\*\*/);
  assert.match(before, /Pods will start soon, once we have enough people\./);

  const after = renderWaiting(member, true);
  assert.match(after, /You will be placed in a pod soon, as a seat opens up or once enough people are waiting for a new one\./);
  for (const shown of [before, after]) assert.doesNotMatch(shown, /\d/, 'no counts and no targets');
});

test('someone moved out for going quiet is told why and how to come back', () => {
  const quiet = { nickname: 'Quiet Maple', inactive: true } as Member;
  const shown = renderWaiting(quiet, true);
  assert.match(shown, /moved here after 3 days without a voice note/);
  assert.match(shown, /Press \*\*I’m back\*\*/);
});

test('pods that have shrunk can combine only into a pod the rules allow', () => {
  const group = (men: number, women: number, other = 0) => [
    ...Array.from({ length: men }, () => ({ gender: 'man' as const })),
    ...Array.from({ length: women }, () => ({ gender: 'woman' as const })),
    ...Array.from({ length: other }, () => ({ gender: 'other' as const })),
  ];
  assert.equal(combinedRecipe(group(6, 0)), 'men');
  assert.equal(combinedRecipe(group(0, 6)), 'women');
  assert.equal(combinedRecipe(group(0, 0, 6)), 'other');
  assert.equal(combinedRecipe(group(3, 3)), 'mixed');
  assert.equal(combinedRecipe(group(4, 2)), 'mixed');
  assert.equal(combinedRecipe(group(5, 1)), null, 'one woman would be alone among men');
  assert.equal(combinedRecipe(group(1, 5)), null);
});

test('a time gone by is put in plain words for the list of notes to report', () => {
  const now = new Date('2026-12-03T12:00:00Z');
  const back = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  assert.equal(ago(back(0), now), 'just now');
  assert.equal(ago(back(1), now), '1 minute ago');
  assert.equal(ago(back(45), now), '45 minutes ago');
  assert.equal(ago(back(60), now), '1 hour ago');
  assert.equal(ago(back(26 * 60), now), '1 day ago');
  assert.equal(ago(back(3 * 24 * 60), now), '3 days ago');
});

test('/help lists every staff command with what it does, in messages Discord will take', () => {
  const help = renderHelp();
  const commands = pilotCommand.toJSON().options ?? [];
  assert.ok(commands.length >= 15);
  for (const command of commands) {
    assert.ok(command.description.length <= 100, `${command.name}: Discord allows 100 characters`);
    // A group, such as the daily prompt list, is listed command by command.
    const group = command.type === ApplicationCommandOptionType.SubcommandGroup ? (command.options ?? []) : null;
    for (const listed of group ?? [command]) {
      const name = group ? `${command.name} ${listed.name}` : listed.name;
      assert.ok(help.includes(`\`/pilot ${name}`), `${name} is listed`);
      assert.ok(help.includes(listed.description), `${name} is explained`);
      assert.ok(listed.description.length <= 100, `${name}: Discord allows 100 characters`);
    }
  }
  assert.match(help, /`\/pilot prompts add \[text\] \[example\] \[position\]` · /);
  assert.match(help, /`\/pilot host on user \[name\]` · /);
  assert.match(help, /`\/pilot hello \[text\] \[example\]` · /);
  assert.match(help, /`\/pilot prompts move from to` · /);
  // Options that must be given are shown plainly, and ones that can be left out in brackets.
  assert.match(help, /`\/pilot remove nickname \[from_server\]` · /);
  assert.match(help, /`\/pilot reset server_name` · /);
  assert.match(help, /`\/help` · /);
  for (const part of splitMessage(help)) assert.ok(part.length <= 2000, 'each part fits in a Discord message');
});

test('a nickname with an offensive word is refused, however it is spelled', () => {
  for (const bad of ['Fuck You', 'fuuuck', 'Sh1t Head', 'B1tch', 'big ass', 'A ss', 'Pen Is', 'Hitler Fan', 'nazi', 'Sexy Beast', 'Horny', 'Rapist', 'Tits', 'P0rn Star', 'Slut']) {
    assert.deepEqual(cleanNickname(bad), { problem: 'That nickname is not allowed here. Please pick another.' }, bad);
  }
});

test('ordinary words that happen to contain a refused one are still allowed', () => {
  const fine = [
    'Peacock', 'Raccoon', 'Grape Soda', 'Essex Girl', 'Therapist', 'Bass Player', 'Cassie', 'Night Owl', 'Sea Shell',
    'Nigeria', 'Swanky Fox', 'Glass Moon', 'Analog Kid', 'Assam Tea', 'Ashkenazi', 'Montenegro', 'Thorny Rose', 'Torpedo',
    'Spice Rack', 'Dickens', 'Hancock', 'Document', 'Quiet Sphere', 'Hello There', 'Coral 88',
  ];
  for (const name of fine) assert.deepEqual(cleanNickname(name), { nickname: name }, name);
  // Discord itself refuses these two only as a whole name.
  assert.ok('problem' in cleanNickname('Here'));
  assert.ok('problem' in cleanNickname('everyone'));
});

test("a nickname must not be the person's Discord name, a piece of it, or a word from it", () => {
  const own = ['shadowfox15', 'Sam Rivers'];
  const refused = 'Please pick a nickname that is not your Discord name, so your pod cannot find your profile.';
  for (const name of ['shadowfox15', 'ShadowFox', 'Shadow Fox', 'Shadow', 'Sam Rivers', 'samrivers', 'Sam', 'Rivers', 'Mr Sam-Rivers', 'Quiet Sam']) {
    assert.deepEqual(cleanNickname(name, own), { problem: refused }, name);
  }
  for (const name of ['Quiet Maple', 'Shade', 'Fox', 'River Stone', 'Samba']) {
    assert.deepEqual(cleanNickname(name, own), { nickname: name }, name);
  }
  // A very short Discord name does not rule out every word that happens to contain it.
  assert.deepEqual(cleanNickname('Coral Finch', ['al', '42']), { nickname: 'Coral Finch' });
  assert.deepEqual(cleanNickname('Quiet Maple'), { nickname: 'Quiet Maple' });
});

test('every nickname the bot can offer is distinct and passes the same checks as a typed one', () => {
  assert.ok(ALL_NICKNAMES.length >= 3000);
  assert.equal(new Set(ALL_NICKNAMES.map((name) => name.toLowerCase())).size, ALL_NICKNAMES.length);
  for (const name of ALL_NICKNAMES) assert.deepEqual(cleanNickname(name), { nickname: name }, name);
});

test('the nicknames offered leave out any that are taken or that lead back to the Discord account', () => {
  const five = pickOffers([], [], seeded(3));
  assert.equal(five.length, 5);
  assert.equal(new Set(five).size, 5);
  assert.deepEqual(pickOffers([], [], seeded(3)), five);
  assert.notDeepEqual(pickOffers([], [], seeded(4)), five);

  // Taken names are left out whatever their capitals.
  const rest = pickOffers(five.map((name) => name.toUpperCase()), [], seeded(3), ALL_NICKNAMES.length);
  assert.equal(rest.length, ALL_NICKNAMES.length - 5);
  assert.ok(five.every((name) => !rest.includes(name)));

  // Someone called amber_fox is never offered a name with either word in it.
  const forAmber = pickOffers([], ['amber_fox'], seeded(3), ALL_NICKNAMES.length);
  assert.ok(forAmber.length > 2000);
  assert.ok(forAmber.every((name) => !/Amber|Fox/.test(name)));
  // When the names run out, fewer come back.
  assert.equal(pickOffers(ALL_NICKNAMES.slice(3), [], seeded(1)).length, 3);
});

test('a spreadsheet file quotes what needs quoting and never lets a value be read as a formula', () => {
  const csv = toCsv(['name', 'note', 'count'], [
    ['Amber Fox', 'plain', 3],
    ['Blue, Heron', 'said "hi"', null],
    ['=SUM(A1)', 'two\nlines', 0],
  ]);
  assert.equal(csv, 'name,note,count\r\nAmber Fox,plain,3\r\n"Blue, Heron","said ""hi""",\r\n\'=SUM(A1),"two\nlines",0\r\n');
});
