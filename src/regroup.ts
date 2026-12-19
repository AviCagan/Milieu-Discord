import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { closePod, memberById, openPodNames, podRoster, type Member } from './db/store.js';
import { clearHostRooms } from './host.js';
import { resetPodRoom } from './members.js';
import { podTitle } from './podNames.js';

/**
 * Regrouping: every pod is closed except the ones staff name, which stay exactly as they are.
 * The members of the closed pods go back to waiting rooms, and start new pods together once
 * there are enough of them. Nobody signs up again and nobody is removed from the server.
 */

export interface RegroupPlan {
  /** The pods that stay, with who is in them. */
  kept: { podId: number; name: string; members: Member[] }[];
  /** The pods that close, with who is in them. */
  closing: { podId: number; name: string; members: Member[] }[];
  /** Pod numbers staff gave that are not open pods. With any of these, nothing is done. */
  unknown: string[];
}

/** Work out what regrouping would do, without doing it. `keep` is the numbers of the pods to keep. */
export async function planRegroup(db: Db, guildId: string, keep: string[]): Promise<RegroupPlan> {
  const open = await openPodNames(db, guildId);
  const wanted = new Set(keep.map((name) => name.trim()).filter(Boolean));
  const withMembers = async (pod: { podId: number; name: string }) => {
    const members: Member[] = [];
    for (const mate of await podRoster(db, pod.podId)) {
      if (mate.host) continue;
      const member = await memberById(db, mate.memberId);
      if (member) members.push(member);
    }
    return { ...pod, members };
  };
  return {
    kept: await Promise.all(open.filter((pod) => wanted.has(pod.name)).map(withMembers)),
    closing: await Promise.all(open.filter((pod) => !wanted.has(pod.name)).map(withMembers)),
    unknown: [...wanted].filter((name) => !open.some((pod) => pod.name === name)),
  };
}

const names = (members: Member[]) => members.map((member) => `**${member.nickname}**`).join(', ') || 'nobody';

/** A plan in words, for staff to read before they confirm it. */
export function describeRegroup(plan: RegroupPlan): string {
  if (plan.unknown.length > 0) {
    return `There is no open pod ${plan.unknown.join(' or ')}. \`/pilot digest\` lists the pods. Nothing was changed.`;
  }
  const moving = plan.closing.reduce((sum, pod) => sum + pod.members.length, 0);
  return [
    plan.kept.length > 0
      ? plan.kept.map((pod) => `**${podTitle(pod.name)} stays as it is**, with ${names(pod.members)}.`).join('\n')
      : '**No pod is kept.**',
    plan.closing.length > 0
      ? `**Closed, with their members moved to waiting rooms (${moving} ${moving === 1 ? 'person' : 'people'}):**\n` +
        plan.closing.map((pod) => `- ${podTitle(pod.name)}: ${names(pod.members)}`).join('\n')
      : 'No other pod is open.',
    'Everyone in a waiting room starts a new pod together once there are enough of them, and a new pod starts at prompt 1. ' +
      'Nobody signs up again and nobody is removed from the server.',
  ].join('\n');
}

/** What the members of a closed pod are told at their front desk. */
export const REGROUPED =
  'We are regrouping the pods, so that each new pod starts together with a full group. You are in the waiting room, ' +
  'and you will be placed in a new pod as soon as there are enough people to start one.';

/**
 * Close every pod but the kept ones, and move their members to waiting rooms. Call it inside the
 * queue that seats people, and settle the pods afterwards. Returns the plan, done, or untouched
 * if staff named a pod that is not open.
 */
export async function regroupPods(guild: Guild, db: Db, keep: string[]): Promise<RegroupPlan> {
  const plan = await planRegroup(db, guild.id, keep);
  if (plan.unknown.length > 0) return plan;
  for (const pod of plan.closing) {
    for (const member of (await closePod(db, guild.id, pod.podId)) ?? []) {
      await resetPodRoom(guild, db, member.id, REGROUPED);
    }
  }
  // The host's rooms for the closed pods go with them.
  await clearHostRooms(guild, db);
  return plan;
}
