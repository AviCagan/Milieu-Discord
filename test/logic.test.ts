import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { connectionOptions } from '../src/db/client.js';
import type { PodMate } from '../src/db/store.js';
import { BOT_ROOM_ALLOW, INVITE_PERMISSIONS, MEMBER_ALLOW, MEMBER_DENY } from '../src/permissions.js';
import { renderPodCard } from '../src/podCard.js';
import { avatarUrl, cleanPodName } from '../src/podNames.js';
import { DEFAULT_SETTINGS, mergeSettings, numberSettingProblem, parseInterests } from '../src/settings.js';
import { renderDigest, splitMessage } from '../src/staff.js';
import { exceedsCap, formatDuration } from '../src/voice.js';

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
  assert.deepEqual(cleanPodName('  Quiet   Maple '), { podName: 'Quiet Maple' });
  assert.deepEqual(cleanPodName("O'Brien-Lee"), { podName: "O'Brien-Lee" });
  assert.deepEqual(cleanPodName('Søren'), { podName: 'Søren' });
  for (const bad of ['ab', 'x'.repeat(25), 'One Two Three', 'Quiet_Maple', '@everyone', 'Discord Fan', 'big clyde']) {
    assert.ok('problem' in cleanPodName(bad), `"${bad}" should be refused`);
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

const mate = (memberId: number, podName: string, lastNoteAt: Date | null): PodMate => ({
  seatId: memberId,
  memberId,
  userId: `user-${memberId}`,
  podName,
  avatar: 0,
  roomChannelId: `room-${memberId}`,
  deskChannelId: `desk-${memberId}`,
  cardMessageId: null,
  lastNoteAt,
  inactive: false,
});

test('the pod card names everyone, marks the viewer and shows when each last spoke', () => {
  const roster = [mate(1, 'Quiet Maple', new Date('2026-12-03T10:00:00Z')), mate(2, 'Blue Heron', null)];
  const card = renderPodCard(roster, 2, 60);
  assert.match(card, /- \*\*Quiet Maple\*\* · last note <t:1796292000:R>/);
  assert.match(card, /- \*\*Blue Heron\*\* \(you\) · no notes yet/);
  assert.match(card, /up to 1:00/);
  assert.doesNotMatch(renderPodCard(roster, 1, 60), /Blue Heron\*\* \(you\)/);
});

test('the digest gives totals and one line per pod', () => {
  const digest = renderDigest(
    { signedUp: 34, seated: 30, waiting: 4, pods: 5 },
    [
      {
        podId: 3,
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
  assert.match(digest, /\*\*Pod 3\*\* \(mixed, narrow age\) · 6 seated · 12 notes and 8:40 of audio in 24h/);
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
