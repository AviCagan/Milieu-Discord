import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { BOT_ROOM_ALLOW, INVITE_PERMISSIONS, MEMBER_ALLOW, MEMBER_DENY } from '../src/permissions.js';
import { testIdentities } from '../src/podNames.js';
import { Store, type Pod } from '../src/store.js';
import { exceedsCap, formatDuration } from '../src/voice.js';

const pod: Pod = {
  guildId: 'g1',
  categoryId: 'c0',
  mode: 'webhook-voice',
  ageRestricted: true,
  automodRuleId: null,
  rooms: [
    { channelId: 'c1', memberId: 'm1', podName: 'Quiet Maple', avatarUrl: 'https://example.com/0.png' },
    { channelId: 'c2', memberId: 'm2', podName: 'Blue Heron', avatarUrl: 'https://example.com/1.png' },
  ],
};

test('a room is found by its channel, and unknown channels are not', () => {
  const store = new Store(null);
  store.setPod(pod);
  assert.equal(store.findRoom('c2')?.room.memberId, 'm2');
  assert.equal(store.findRoom('c2')?.pod.guildId, 'g1');
  assert.equal(store.findRoom('elsewhere'), undefined);
});

test('a reaction on any copy of a note reaches every other copy, and only those', () => {
  const store = new Store(null);
  store.linkNote([
    { channelId: 'c1', messageId: 'original' },
    { channelId: 'c2', messageId: 'copy-a' },
    { channelId: 'c3', messageId: 'copy-b' },
  ]);
  assert.deepEqual(
    store.otherCopies('copy-a').map((copy) => copy.messageId),
    ['original', 'copy-b'],
  );
  assert.deepEqual(store.otherCopies('not-a-note'), []);
});

test('old note links are dropped once the limit is passed', () => {
  const store = new Store(null);
  for (let index = 0; index < 501; index += 1) {
    store.linkNote([
      { channelId: 'c1', messageId: `o${index}` },
      { channelId: 'c2', messageId: `c${index}` },
    ]);
  }
  assert.deepEqual(store.otherCopies('o0'), []);
  assert.equal(store.otherCopies('o500').length, 1);
});

test('pods survive a restart, and nothing secret is written', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'pods-')), 'nested', 'state.json');
  new Store(file).setPod(pod);
  assert.deepEqual(new Store(file).getPod('g1'), pod);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /token/i);

  const reopened = new Store(file);
  reopened.deletePod('g1');
  assert.equal(new Store(file).getPod('g1'), undefined);
});

test('the note cap passes a note of exactly the limit and stops a longer one', () => {
  assert.equal(exceedsCap(600, 600), false);
  assert.equal(exceedsCap(600.4, 600), true);
  assert.equal(formatDuration(600), '10:00');
  assert.equal(formatDuration(65.4), '1:05');
});

test('test identities are distinct and capped', () => {
  const identities = testIdentities(6);
  assert.equal(new Set(identities.map((identity) => identity.podName)).size, 6);
  assert.ok(identities.every((identity) => identity.avatarUrl.startsWith('https://cdn.discordapp.com/')));
  assert.throws(() => testIdentities(9));
});

test('no permission is both allowed and denied to a member, and the invite covers all of them', () => {
  const denied = new Set<bigint>(MEMBER_DENY);
  assert.ok(MEMBER_ALLOW.every((permission) => !denied.has(permission)));
  const invite = new Set<bigint>(INVITE_PERMISSIONS);
  for (const permission of [...MEMBER_ALLOW, ...MEMBER_DENY, ...BOT_ROOM_ALLOW]) {
    assert.ok(invite.has(permission));
  }
});

test('config has sensible defaults and refuses bad values', () => {
  const config = loadConfig({ DISCORD_TOKEN: 'x' });
  assert.equal(config.noteCapSeconds, 600);
  assert.equal(config.defaultMode, 'webhook-voice');
  assert.throws(() => loadConfig({}), /DISCORD_TOKEN/);
  assert.throws(() => loadConfig({ DISCORD_TOKEN: 'x', RELAY_MODE: 'carrier-pigeon' }), /RELAY_MODE/);
  assert.throws(() => loadConfig({ DISCORD_TOKEN: 'x', NOTE_CAP_SECONDS: '-5' }), /NOTE_CAP_SECONDS/);
});
