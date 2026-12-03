import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pilotCommand, renderHelp } from '../src/commands.js';
import { loadConfig } from '../src/config.js';
import { connectionOptions } from '../src/db/client.js';
import { toCsv } from '../src/export.js';
import type { PodMate } from '../src/db/store.js';
import { BOT_ROOM_ALLOW, INVITE_PERMISSIONS, MEMBER_ALLOW, MEMBER_DENY } from '../src/permissions.js';
import type { Member } from '../src/db/store.js';
import { renderPodCard } from '../src/podCard.js';
import { comfyNames, podChannelName, podTitle } from '../src/podNames.js';
import { seeded } from '../src/random.js';
import { ALL_NICKNAMES, avatarUrl, cleanNickname, pickOffers } from '../src/nicknames.js';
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

test('avatar colours map onto Discord default avatars', () => {
  assert.equal(avatarUrl(0), 'https://cdn.discordapp.com/embed/avatars/0.png');
  assert.equal(avatarUrl(7), 'https://cdn.discordapp.com/embed/avatars/1.png');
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
});

test('the pod card is headed by the pod name, names everyone, marks the viewer and shows when each last spoke', () => {
  const roster = [mate(1, 'Quiet Maple', new Date('2026-12-03T10:00:00Z')), mate(2, 'Blue Heron', null)];
  const card = renderPodCard('Warm Lantern', roster, 2, 60);
  assert.match(card, /^\*\*Pod: Warm Lantern\*\*\n/);
  assert.match(card, /- \*\*Quiet Maple\*\* · last note <t:1796292000:R>/);
  assert.match(card, /- \*\*Blue Heron\*\* \(you\) · no notes yet/);
  assert.match(card, /up to 1:00/);
  assert.match(card, /🔇 to stop hearing that person/);
  assert.match(card, /To report someone, use your front desk/);
  assert.doesNotMatch(card, /🚩/, 'reporting is no longer done by reaction');
  assert.doesNotMatch(renderPodCard('Warm Lantern', roster, 1, 60), /Blue Heron\*\* \(you\)/);
});

test('the digest gives totals and one line per pod', () => {
  const digest = renderDigest(
    { signedUp: 34, seated: 30, waiting: 4, pods: 5 },
    [
      {
        podId: 3,
        name: 'Warm Lantern',
        genderRecipe: 'mixed',
        ageRecipe: 'narrow',
        seated: 6,
        notesLastDay: 12,
        secondsLastDay: 520,
        activeLastDay: 4,
        activeLast3Days: 5,
        activeLast7Days: 6,
        lastNoteAt: null,
      },
    ],
    [{ podId: 3, week: 2, answered: 4, averages: { active: 3.75, connections: 4 } }],
    '2026-12-10',
  );
  assert.match(digest, /Signed up: 34 · In pods: 30 · Waiting: 4 · Pods: 5/);
  assert.match(digest, /\*\*Pod 3 · Warm Lantern\*\* \(mixed, narrow age\) · 6 seated · 12 notes and 8:40 of audio in 24h/);
  assert.match(digest, /active in 1\/3\/7 days: 4\/5\/6 · no notes yet/);
  assert.match(digest, /Week 2 check-in, 4 answered: active 3\.8 · connections 4\.0/);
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

test('pod names are cosy, never repeated, and the same for the same seed', () => {
  const names = comfyNames(40, [], seeded(7));
  assert.equal(new Set(names).size, 40);
  assert.ok(names.every((name) => /^[A-Z][a-z]+ [A-Z][a-z]+( [A-Z][a-z]+)?$/.test(name)), names.join(', '));
  assert.deepEqual(comfyNames(40, [], seeded(7)), names);
  assert.notDeepEqual(comfyNames(40, [], seeded(8)), names);

  const more = comfyNames(40, names, seeded(7));
  assert.ok(more.every((name) => !names.includes(name)), 'names already in use are skipped, whatever their capitals');
  assert.ok(comfyNames(5, names.map((name) => name.toUpperCase()), seeded(7)).every((name) => !names.includes(name)));

  // With every pairing used, a number keeps the names apart.
  const everything = comfyNames(576, [], seeded(1));
  const [extra] = comfyNames(1, everything, seeded(1));
  assert.match(extra ?? '', / 2$/);
});

test('a pod is shown as "Pod: Name" and its room is named to match', () => {
  assert.equal(podTitle('Warm Lantern'), 'Pod: Warm Lantern');
  assert.equal(podChannelName('Warm Lantern'), 'pod-warm-lantern');
  assert.equal(podChannelName('Cosy Window Seat 2'), 'pod-cosy-window-seat-2');
});

test('a waiting room shows the live count, and what it counts changes once pods are open', () => {
  const member = { nickname: 'Quiet Maple', inactive: false } as Member;
  const before = renderWaiting(member, DEFAULT_SETTINGS, { signedUp: 12, waiting: 12, seated: 0, pods: 0 }, false);
  assert.match(before, /Waiting room.*signed up as \*\*Quiet Maple\*\*/);
  assert.match(before, /\*\*12 of 30\*\* people have signed up/);

  const ready = renderWaiting(member, DEFAULT_SETTINGS, { signedUp: 30, waiting: 30, seated: 0, pods: 0 }, false);
  assert.match(ready, /\*\*30\*\* people have signed up\. Pods are about to open/);

  const after = renderWaiting(member, DEFAULT_SETTINGS, { signedUp: 34, waiting: 4, seated: 30, pods: 5 }, true);
  assert.match(after, /\*\*4 of 6\*\* people are waiting for the next pod\. It opens by itself when it is full/);

  // Once pods have opened the count is towards the next pod, even if every pod has since closed.
  const relaunch = renderWaiting(member, DEFAULT_SETTINGS, { signedUp: 4, waiting: 4, seated: 0, pods: 0 }, true);
  assert.match(relaunch, /\*\*4 of 6\*\* people are waiting for the next pod/);
});

test('someone moved out for going quiet is told why and how to come back, not shown a count', () => {
  const quiet = { nickname: 'Quiet Maple', inactive: true } as Member;
  const shown = renderWaiting(quiet, DEFAULT_SETTINGS, { signedUp: 34, waiting: 4, seated: 29, pods: 5 }, true);
  assert.match(shown, /moved here after 5 days without a voice note/);
  assert.match(shown, /Press \*\*I’m back\*\*/);
  assert.doesNotMatch(shown, /of 6/);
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

test('/help lists every staff command with what it does, and fits in one message', () => {
  const help = renderHelp();
  const commands = pilotCommand.toJSON().options ?? [];
  assert.ok(commands.length >= 15);
  for (const command of commands) {
    assert.ok(help.includes(`\`/pilot ${command.name}`), `${command.name} is listed`);
    assert.ok(help.includes(command.description), `${command.name} is explained`);
    assert.ok(command.description.length <= 100, `${command.name}: Discord allows 100 characters`);
  }
  // Options that must be given are shown plainly, and ones that can be left out in brackets.
  assert.match(help, /`\/pilot remove nickname \[from_server\]` · /);
  assert.match(help, /`\/pilot reset server_name` · /);
  assert.match(help, /`\/help` · /);
  assert.ok(help.length <= 2000, 'one Discord message');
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
