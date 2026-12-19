import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { claimOneTimeTask } from './db/store.js';
import { oneAtATime, settlePods } from './placement.js';
import { describeRegroup, regroupPods } from './regroup.js';
import { notifyStaff } from './staff.js';

/**
 * Changes staff asked for that the bot makes by itself, once, the next time it starts in each
 * server. Each is put on record before it runs, so a restart never runs it twice.
 */
const TASKS: { name: string; run: (guild: Guild, db: Db) => Promise<void> }[] = [
  {
    // Asked for on 19 December: keep pod 522 as it is, close every other pod, and have their
    // members wait for new pods. Exactly what `/pilot regroup keep_pods:522` does.
    name: 'regroup-keep-522',
    run: async (guild, db) => {
      const plan = await oneAtATime(guild.id, () => regroupPods(guild, db, ['522']));
      if (plan.unknown.length > 0) {
        await notifyStaff(guild, db, `The regroup that was asked for did not run. ${describeRegroup(plan)} Run \`/pilot regroup\` to do it yourself.`);
        return;
      }
      await notifyStaff(guild, db, `**Regrouped, as asked.**\n${describeRegroup(plan)}`);
      await settlePods(guild, db);
    },
  },
];

/** Make any one-time change not yet made in this server. */
export async function runOneTimeTasks(guild: Guild, db: Db, now: Date = new Date()): Promise<string[]> {
  const ran: string[] = [];
  for (const task of TASKS) {
    if (!(await claimOneTimeTask(db, task.name, guild.id, now))) continue;
    try {
      await task.run(guild, db);
      ran.push(task.name);
    } catch (error) {
      console.error(`One-time task ${task.name} failed:`, error);
      await notifyStaff(guild, db, `A change the bot was to make once (${task.name}) failed part-way: ${error instanceof Error ? error.message : String(error)}`).catch(() => undefined);
    }
  }
  return ran;
}
