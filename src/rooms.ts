import { ChannelType, OverwriteType, type Guild, type GuildMember, type TextChannel } from 'discord.js';
import type { RelayMode } from './config.js';
import { BOT_ROOM_ALLOW, MEMBER_ALLOW, MEMBER_DENY } from './permissions.js';
import { testIdentities } from './podNames.js';
import { forgetWebhook } from './relay.js';
import type { Pod, Room } from './store.js';

// Every room carries the same neutral name, so a leaked channel name says nothing about who is in it.
const ROOM_NAME = 'your-pod';
const CATEGORY_NAME = 'Pods';

function podCard(pod: Pod, viewer: Room): string {
  const lines = pod.rooms.map((room) =>
    room.memberId === viewer.memberId ? `- **${room.podName}** (you)` : `- **${room.podName}**`,
  );
  return [
    '**Your pod**',
    ...lines,
    '',
    'Hold the microphone button to record a voice note. Everyone above hears it, and you hear theirs here.',
    'This pod is voice notes only, so typed messages are removed.',
  ].join('\n');
}

/** Create one private room per member and post the pod card in each. */
export async function createPod(options: {
  guild: Guild;
  members: GuildMember[];
  mode: RelayMode;
  ageRestricted: boolean;
}): Promise<Pod> {
  const { guild, members, mode, ageRestricted } = options;
  const botId = guild.client.user.id;
  const everyone = guild.roles.everyone.id;
  const identities = testIdentities(members.length);

  const category = await guild.channels.create({
    name: CATEGORY_NAME,
    type: ChannelType.GuildCategory,
    permissionOverwrites: [
      { id: everyone, type: OverwriteType.Role, deny: ['ViewChannel'] },
      { id: botId, type: OverwriteType.Member, allow: [...BOT_ROOM_ALLOW] },
    ],
  });

  const pod: Pod = { guildId: guild.id, categoryId: category.id, rooms: [], mode, ageRestricted, automodRuleId: null };
  const channels: TextChannel[] = [];

  for (const [index, member] of members.entries()) {
    const identity = identities[index];
    if (!identity) throw new Error('Ran out of test pod names.');
    const channel = await guild.channels.create({
      name: ROOM_NAME,
      type: ChannelType.GuildText,
      parent: category.id,
      nsfw: ageRestricted,
      permissionOverwrites: [
        { id: everyone, type: OverwriteType.Role, deny: ['ViewChannel'] },
        { id: botId, type: OverwriteType.Member, allow: [...BOT_ROOM_ALLOW] },
        { id: member.id, type: OverwriteType.Member, allow: [...MEMBER_ALLOW], deny: [...MEMBER_DENY] },
      ],
    });
    channels.push(channel);
    pod.rooms.push({ channelId: channel.id, memberId: member.id, ...identity });
  }

  for (const [index, channel] of channels.entries()) {
    const room = pod.rooms[index];
    if (!room) continue;
    const card = await channel.send({ content: podCard(pod, room), allowedMentions: { parse: [] } });
    // Pinning is a nicety. The test still works if Discord refuses it.
    await card.pin().catch(() => undefined);
  }

  return pod;
}

/** Delete the pod's rooms and category. Channels that are already gone are skipped. */
export async function deletePod(guild: Guild, pod: Pod): Promise<void> {
  for (const id of [...pod.rooms.map((room) => room.channelId), pod.categoryId]) {
    forgetWebhook(id);
    const channel = await guild.channels.fetch(id).catch(() => null);
    await channel?.delete('Pilot test teardown');
  }
}
