import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import { claimOneTimeTask, getGuildSettings, openPodNames } from './db/store.js';
import { oneAtATime, settlePods } from './placement.js';
import { podTitle } from './podNames.js';
import { nextPromptTime, putFirstAndSendNow } from './prompts.js';
import { describeRegroup, regroupPods } from './regroup.js';
import { notifyStaff } from './staff.js';

/** The 15 daily questions staff asked for on 19 December, one a day for each pod, in this order. */
export const DAILY_QUESTIONS_19_DEC = [
  'What’s the worst job you’ve ever had?',
  'What’s a movie everyone loves that you can’t stand?',
  'If you could live anywhere for a year, where would you go?',
  'What’s the best concert or live show you’ve ever been to?',
  'If you could swap lives with anyone for a day, who would it be?',
  'What’s the dumbest way you’ve ever hurt yourself?',
  'What’s your go-to comfort meal?',
  'What’s the best advice anyone’s ever given you?',
  'What’s a hobby you got really into and then totally dropped?',
  'What’s a weird food combo you swear by?',
  'If a theme song played every time you walked into a room, what would it be?',
  'What’s the most overrated thing ever?',
  'What’s something you believed as a kid for way too long?',
  'Are you a morning person or a night owl, and what’s your proof?',
  'If you could only eat at one restaurant for the rest of your life, which one?',
];

/** The pod that was to have the first of them at once. */
const FIRST_NOW_TO = '522';

/**
 * Changes staff asked for that the bot makes by itself, once, the next time it starts in each
 * server. Each is put on record before it runs, so a restart never runs it twice.
 */
const TASKS: { name: string; run: (guild: Guild, db: Db, now: Date) => Promise<void> }[] = [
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
  {
    // Asked for on 19 December: 15 questions at the top of the daily list, one a day, and the
    // first sent to pod 522 at once.
    name: 'daily-questions-19-dec',
    run: async (guild, db, now) => {
      const pod = (await openPodNames(db, guild.id)).find((open) => open.name === FIRST_NOW_TO);
      const questions = DAILY_QUESTIONS_19_DEC.map((body) => ({ body, example: null }));
      const { moved, sent } = await putFirstAndSendNow(guild, db, questions, pod?.podId, guild.client.user?.id ?? 'bot', now);
      const { settings } = await getGuildSettings(db, guild.id);
      const next = Math.floor(nextPromptTime(now, settings.promptHourUtc).getTime() / 1000);
      const lines = [
        `**Loaded the ${questions.length} daily questions** as prompts 1 to ${questions.length}, ahead of the rest of the list.` +
          (moved > 0 ? ` ${moved} of them were on the list already and were moved up, not added twice.` : '') +
          ` Each pod gets the next one it has not had every day at <t:${next}:t>; a pod that opens later starts at question 1.`,
      ];
      const title = podTitle(FIRST_NOW_TO);
      if (!pod) lines.push(`${title} is not open, so nothing was sent straight away.`);
      else if (!sent) lines.push(`Nothing was sent to ${title} straight away: it has had every prompt on the list.`);
      else {
        const which = sent.prompt.position === 1 ? 'Question 1' : `${title} had already had question 1, so prompt ${sent.prompt.position}`;
        lines.push(
          `${which} went to ${title} just now and reached ${sent.reached} room${sent.reached === 1 ? '' : 's'}: “${sent.prompt.body}”` +
            (sent.reached === 0 ? ' Nobody saw it, so check the pod’s rooms.' : ` The next one goes out <t:${next}:F>.`),
        );
      }
      await notifyStaff(guild, db, lines.join('\n'));
    },
  },
];

/** Make any one-time change not yet made in this server. `only` limits it to the changes named. */
export async function runOneTimeTasks(guild: Guild, db: Db, now: Date = new Date(), only?: string[]): Promise<string[]> {
  const ran: string[] = [];
  for (const task of TASKS) {
    if (only && !only.includes(task.name)) continue;
    if (!(await claimOneTimeTask(db, task.name, guild.id, now))) continue;
    try {
      await task.run(guild, db, now);
      ran.push(task.name);
    } catch (error) {
      console.error(`One-time task ${task.name} failed:`, error);
      await notifyStaff(guild, db, `A change the bot was to make once (${task.name}) failed part-way: ${error instanceof Error ? error.message : String(error)}`).catch(() => undefined);
    }
  }
  return ran;
}
