import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, type ButtonInteraction, type Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { activeCall, closeCall, dueCalls, podRoster, recordCall, seatedRooms, type Call } from './db/store.js';
import { deskOwner } from './desk.js';
import { createCallChannel, deleteRoom, fetchRoom } from './rooms.js';
import { notifyStaff } from './staff.js';

export const CALL_HOURS_PREFIX = 'call:';
/** How long a pod call may be opened for. */
export const CALL_HOURS = [1, 2, 3] as const;

const HOUR_MS = 60 * 60 * 1000;
const NOT_SEATED = { content: 'You can request a call once you are in a pod.', flags: MessageFlags.Ephemeral } as const;

const callLine = (call: Call) =>
  `Your pod already has a call open: <#${call.channelId}>. It closes <t:${Math.floor(call.closesAt.getTime() / 1000)}:R>.`;

/** Tell every pod-mate, in their pod room, something about the pod's call. */
async function tellPod(guild: Guild, db: Db, podId: number, text: string): Promise<void> {
  for (const roomId of await seatedRooms(db, guild.id, podId)) {
    const room = await fetchRoom(guild, roomId);
    await room?.send({ content: text, allowedMentions: { parse: [] } }).catch(() => undefined);
  }
}

/** "Request a call" at the front desk: ask how long the call should stay open. */
export async function handleCallRequest(interaction: ButtonInteraction<'cached'>, db: Db): Promise<void> {
  const owner = await deskOwner(db, interaction.channelId, interaction.user.id);
  if (!owner?.seat) {
    await interaction.reply(NOT_SEATED);
    return;
  }
  const open = await activeCall(db, owner.seat.podId);
  if (open) {
    await interaction.reply({ content: callLine(open), flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.reply({
    content:
      'How long should the call stay open? Everyone in your pod is invited, and it closes by itself.\n' +
      'On a call your pod-mates can see your Discord account, not only your pod name.',
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        CALL_HOURS.map((hours) =>
          new ButtonBuilder()
            .setCustomId(`${CALL_HOURS_PREFIX}${hours}`)
            .setLabel(hours === 1 ? '1 hour' : `${hours} hours`)
            .setStyle(ButtonStyle.Primary),
        ),
      ),
    ],
    flags: MessageFlags.Ephemeral,
  });
}

/** A length was chosen: open a voice channel for the pod and invite everyone. */
export async function handleCallHours(interaction: ButtonInteraction<'cached'>, db: Db, now: Date): Promise<void> {
  const hours = Number(interaction.customId.slice(CALL_HOURS_PREFIX.length));
  const owner = await deskOwner(db, interaction.channelId, interaction.user.id);
  if (!owner?.seat || !CALL_HOURS.some((allowed) => allowed === hours)) {
    await interaction.reply(NOT_SEATED);
    return;
  }
  // Making the channel can take longer than Discord waits for an answer, so acknowledge first.
  await interaction.deferUpdate();
  const { podId } = owner.seat;
  const roster = await podRoster(db, podId);
  const channel = await createCallChannel(
    interaction.guild,
    roster.map((mate) => mate.userId),
  );
  const closesAt = new Date(now.getTime() + hours * HOUR_MS);
  const recorded = await recordCall(db, {
    podId,
    requestedBy: owner.member.id,
    channelId: channel.id,
    hours,
    openedAt: now,
    closesAt,
  });
  if (!recorded) {
    // A pod-mate opened one a moment earlier. Theirs stands, and this spare channel goes.
    await deleteRoom(interaction.guild, channel.id);
    const open = await activeCall(db, podId);
    await interaction.editReply({ content: open ? callLine(open) : 'Your pod already has a call open.', components: [] });
    return;
  }

  await interaction.editReply({ content: `Your pod call is open: <#${channel.id}>.`, components: [] });
  await tellPod(
    interaction.guild,
    db,
    podId,
    `**${owner.member.podName}** opened a pod call for ${hours === 1 ? '1 hour' : `${hours} hours`}: <#${channel.id}>. ` +
      `It closes <t:${Math.floor(closesAt.getTime() / 1000)}:R>. Joining is up to you. ` +
      'On a call your pod-mates can see your Discord account, not only your pod name.',
  );
  await notifyStaff(interaction.guild, db, `Pod ${podId}: **${owner.member.podName}** opened a ${hours}-hour call.`);
}

/** Close one call: remove its voice channel, which also ends the call for anyone still in it. */
export async function endCall(guild: Guild, db: Db, call: Call, now: Date): Promise<void> {
  if (!(await closeCall(db, call.callId, now))) return;
  await deleteRoom(guild, call.channelId);
  await tellPod(guild, db, call.podId, 'The pod call has ended.');
}

/** Close every call whose time is up. */
export async function closeDueCalls(guild: Guild, db: Db, now: Date): Promise<void> {
  for (const call of await dueCalls(db, guild.id, now)) await endCall(guild, db, call, now);
}

/** A pod is closing or losing a member: end its call, so nobody keeps access they should not have. */
export async function endPodCall(guild: Guild, db: Db, podId: number, now: Date): Promise<void> {
  const call = await activeCall(db, podId);
  if (call) await endCall(guild, db, call, now);
}
