import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { closePod, everyoneSigningUp, openPodNames, openSeat, takeBackSignUp, type Member } from './db/store.js';
import { clearHostRooms } from './host.js';
import { resetPodRoom } from './members.js';
import { podTitle } from './podNames.js';
import { askForName, isMadeUpName } from './realName.js';
import { setInactiveRoleFor } from './roles.js';
import { deleteRoom } from './rooms.js';
import { forgetWebhook } from './webhooks.js';

/**
 * A fresh start that keeps what is working. Sign-up has changed: people now give a first name
 * and record a hello. Staff name the pods that are going well, and those stay exactly as they
 * are, with their members together. Every other pod is closed, and everyone who signed up the
 * old way is asked to sign up again with the new form. Nobody is removed from the server.
 */

export interface RestartPlan {
  /** The pods that stay, with who is in them. */
  kept: { podId: number; name: string; members: Member[] }[];
  /** The other open pods, which are closed. */
  closing: { podId: number; name: string }[];
  /** People who already signed up the new way and are in no kept pod: they wait, and are placed again. */
  placedAgain: Member[];
  /** Those of them who are in a pod that closes, and so need a fresh waiting room. */
  unseated: number[];
  /** People who signed up the old way and are in no kept pod: their sign-up is taken back. */
  signUpAgain: Member[];
  /** Pod numbers staff gave that are not open pods. With any of these, nothing is done. */
  unknown: string[];
}

/** Work out what a fresh start would do, without doing it. `keep` is the numbers of the pods to keep. */
export async function planRestart(db: Db, guildId: string, keep: string[]): Promise<RestartPlan> {
  const open = await openPodNames(db, guildId);
  const wanted = new Set(keep.map((name) => name.trim()).filter(Boolean));
  const keptPods = open.filter((pod) => wanted.has(pod.name));
  const keptIds = new Set(keptPods.map((pod) => pod.podId));
  const plan: RestartPlan = {
    kept: keptPods.map((pod) => ({ ...pod, members: [] })),
    closing: open.filter((pod) => !keptIds.has(pod.podId)),
    placedAgain: [],
    unseated: [],
    signUpAgain: [],
    unknown: [...wanted].filter((name) => !open.some((pod) => pod.name === name)),
  };
  for (const member of await everyoneSigningUp(db, guildId)) {
    const seat = await openSeat(db, member.id);
    const kept = seat && plan.kept.find((pod) => pod.podId === seat.podId);
    if (kept) kept.members.push(member);
    // A hello is what the new sign-up ends with, so having one means they have been through it.
    else if (member.signedUp && member.hello) {
      plan.placedAgain.push(member);
      if (seat) plan.unseated.push(member.id);
    } else plan.signUpAgain.push(member);
  }
  return plan;
}

const names = (members: Member[]) => members.map((member) => `**${member.nickname ?? 'someone part-way through signing up'}**`).join(', ');
const people = (count: number) => `${count} ${count === 1 ? 'person' : 'people'}`;

/** A plan in words, for staff to read before they confirm it. */
export function describeRestart(plan: RestartPlan): string {
  if (plan.unknown.length > 0) {
    return `There is no open pod ${plan.unknown.join(' or ')}. \`/pilot digest\` lists the pods. Nothing was changed.`;
  }
  return [
    plan.kept.length > 0
      ? plan.kept.map((pod) => `**${podTitle(pod.name)} stays as it is**, with ${names(pod.members) || 'nobody in it'}.`).join('\n')
      : '**No pod is kept.**',
    plan.kept.some((pod) => pod.members.some((member) => isMadeUpName(member.nickname)))
      ? 'Its members with a made-up name are asked at their front desk for the first name they go by.'
      : '',
    plan.closing.length > 0 ? `Closed: ${plan.closing.map((pod) => podTitle(pod.name)).join(', ')}.` : 'No other pod is open.',
    `**Asked to sign up again with the new form: ${people(plan.signUpAgain.length)}.** Their rooms are deleted and their answers, name and picture are taken back. ` +
      'They stay in the server, get one direct message asking them to sign up, and any reports or removals stay on their record.',
    plan.placedAgain.length > 0
      ? `Already signed up the new way, so only placed again: ${names(plan.placedAgain)}.`
      : '',
    'Nobody is removed from the server. The settings, the daily prompt list and the host are kept.',
  ]
    .filter(Boolean)
    .join('\n');
}

export interface RestartResult {
  plan: RestartPlan;
  /** How many of the kept pods' members were asked for a first name. */
  asked: number;
}

/**
 * Carry out a fresh start. Call it inside the queue that seats people, and settle the pods
 * afterwards, so the people who are placed again get their pods. Returns what was done, or the
 * plan untouched if staff named a pod that is not open.
 */
export async function restartPilot(guild: Guild, db: Db, keep: string[], now: Date): Promise<RestartResult> {
  const plan = await planRestart(db, guild.id, keep);
  if (plan.unknown.length > 0) return { plan, asked: 0 };

  for (const pod of plan.closing) await closePod(db, guild.id, pod.podId);
  await clearHostRooms(guild, db);

  for (const member of plan.signUpAgain) {
    for (const channelId of [member.roomChannelId, member.deskChannelId]) {
      if (!channelId) continue;
      forgetWebhook(channelId);
      await deleteRoom(guild, channelId);
    }
    if (member.inactive) await setInactiveRoleFor(guild, db, member.userId, false);
    await takeBackSignUp(db, member.id, now);
  }
  // Someone who was in a pod that closed gets a fresh waiting room, with their hello taken along.
  for (const memberId of plan.unseated) {
    await resetPodRoom(guild, db, memberId, 'The pods have been rearranged. You are back in the waiting room and will be placed in a pod again shortly.');
  }

  let asked = 0;
  for (const pod of plan.kept) {
    for (const member of pod.members) {
      if (isMadeUpName(member.nickname) && (await askForName(guild, db, member))) asked += 1;
    }
  }
  return { plan, asked };
}
