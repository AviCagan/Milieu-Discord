import {
  ChannelType,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type SlashCommandSubcommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { postExitSurvey } from './checkins.js';
import type { Db } from './db/client.js';
import {
  addPrompt,
  closePod,
  counts,
  getGuildSettings,
  memberByNickname,
  openSeat,
  podExists,
  removeBlocks,
  reportHistory,
  saveSettings,
  setFrontChannels,
  setReportsChannel,
  setStaffChannel,
} from './db/store.js';
import { eraseFromPilot, removeFromPilot, resetPodRoom, syncRooms } from './members.js';
import { oneAtATime, settlePods } from './placement.js';
import { describeOpened, openPods } from './pods.js';
import { latestVoiceNoteBy, sendDuePrompts } from './prompts.js';
import { inactiveRoleId } from './roles.js';
import { createFrontChannels, createStaffChannel, fetchRoom } from './rooms.js';
import { intakeMessage } from './intake.js';
import { numberSettingProblem, parseInterests, type NumberSetting, type Settings } from './settings.js';
import { buildDigest, notifyStaff, podLabel, splitMessage } from './staff.js';
import { formatDuration } from './voice.js';

// Each `/pilot set` option and the setting it changes.
const NUMBER_OPTIONS: { option: string; setting: NumberSetting; description: string }[] = [
  { option: 'pod_size', setting: 'podSize', description: 'People per pod, for pods opened from now on' },
  { option: 'pods_open_at', setting: 'podsOpenAt', description: 'Sign-ups needed before the first pods open' },
  { option: 'note_cap_seconds', setting: 'noteCapSeconds', description: 'Longest voice note, in seconds' },
  { option: 'digest_hour_utc', setting: 'digestHourUtc', description: 'Hour of the daily digest, 0 to 23, UTC' },
];

const MAX_PROMPT_LENGTH = 1500;
const MAX_DELAY_MINUTES = 7 * 24 * 60;
// How far back in the staff channel to look for the staff member's recorded prompt.
const RECENT_MESSAGES = 30;

export const pilotCommand = (() => {
  const command = new SlashCommandBuilder()
    .setName('pilot')
    .setDescription('Run the voice-note pods pilot')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setContexts(InteractionContextType.Guild);

  command.addSubcommand((sub) =>
    sub
      .setName('setup')
      .setDescription('Choose the staff channel and create the two channels everyone sees')
      .addChannelOption((option) =>
        option
          .setName('staff_channel')
          .setDescription('A private channel only staff can see')
          .addChannelTypes(ChannelType.GuildText)
          .setRequired(true),
      ),
  );
  command.addSubcommand((sub) => sub.setName('status').setDescription('Show sign-ups, pods and settings'));
  command.addSubcommand((sub) =>
    sub.setName('open-pods').setDescription('Match the people who are waiting into pods and open them'),
  );
  command.addSubcommand((sub) => {
    sub.setName('set').setDescription('Change a setting');
    for (const { option, description } of NUMBER_OPTIONS) {
      sub.addIntegerOption((builder) => builder.setName(option).setDescription(description));
    }
    return sub;
  });
  command.addSubcommand((sub) =>
    sub
      .setName('interests')
      .setDescription('Replace the interests offered on the sign-up form')
      .addStringOption((option) =>
        option.setName('list').setDescription('Interests separated by commas').setRequired(true),
      ),
  );
  command.addSubcommand((sub) => sub.setName('digest').setDescription('Show the activity digest now'));
  command.addSubcommand((sub) =>
    sub
      .setName('prompt')
      .setDescription('Send a prompt to pods: type it, or record a voice note here first and leave text empty')
      .addStringOption((option) => option.setName('text').setDescription('The prompt, if typed').setMaxLength(MAX_PROMPT_LENGTH))
      .addIntegerOption((option) => option.setName('pod').setDescription('One pod number; leave empty for every pod').setMinValue(1))
      .addIntegerOption((option) =>
        option
          .setName('delay_minutes')
          .setDescription('Send this many minutes from now; leave empty to send straight away')
          .setMinValue(1)
          .setMaxValue(MAX_DELAY_MINUTES),
      ),
  );
  command.addSubcommand((sub) =>
    sub.setName('exit-survey').setDescription('Post the end-of-pilot survey in every seated member\'s room'),
  );
  command.addSubcommand((sub) =>
    sub
      .setName('close-pod')
      .setDescription('Close a pod and put its members back on the waiting list')
      .addIntegerOption((option) => option.setName('pod').setDescription('The pod number').setMinValue(1).setRequired(true)),
  );
  const nickname = (sub: SlashCommandSubcommandBuilder, name = 'nickname', description = 'Their nickname in the pilot') =>
    sub.addStringOption((option) => option.setName(name).setDescription(description).setRequired(true));
  command.addSubcommand((sub) => nickname(sub.setName('who').setDescription('Look up a member by nickname')));
  command.addSubcommand((sub) =>
    nickname(sub.setName('remove').setDescription('Remove a member from the pilot and give their seat to someone waiting')),
  );
  command.addSubcommand((sub) =>
    nickname(
      nickname(sub.setName('unblock').setDescription('Lift a block between two members'), 'first', 'One member’s nickname'),
      'second',
      'The other member’s nickname',
    ),
  );
  command.addSubcommand((sub) =>
    nickname(sub.setName('erase').setDescription('Erase a member’s personal data for good'))
      .addBooleanOption((option) =>
        option.setName('confirm').setDescription('Choose True to confirm. This cannot be undone.').setRequired(true),
      ),
  );
  return command;
})();

/**
 * Make sure the two shared channels at the top exist, with the sign-up button in the first.
 * If staff deleted one, both are made again so they stay together and in order.
 */
async function ensureFrontChannels(
  guild: ChatInputCommandInteraction<'cached'>['guild'],
  db: Db,
): Promise<{ intakeId: string; aboutId: string; created: boolean }> {
  const saved = await getGuildSettings(db, guild.id);
  const intake = await fetchRoom(guild, saved.intakeChannelId);
  const about = await fetchRoom(guild, saved.aboutChannelId);
  if (intake && about) return { intakeId: intake.id, aboutId: about.id, created: false };
  const made = await createFrontChannels(guild);
  await made.intake.send(intakeMessage());
  await setFrontChannels(db, guild.id, made.intake.id, made.about.id);
  return { intakeId: made.intake.id, aboutId: made.about.id, created: true };
}

/** Make sure the staff-only reports channel exists, and return its id. */
async function ensureReportsChannel(guild: ChatInputCommandInteraction<'cached'>['guild'], db: Db): Promise<string> {
  const saved = await fetchRoom(guild, (await getGuildSettings(db, guild.id)).reportsChannelId);
  if (saved) return saved.id;
  const channel = await createStaffChannel(guild, 'reports');
  await channel.send(
    '**Reports.** Each report from a member appears here with the voice note it is about. ' +
      'Use the buttons under a report to warn the member, remove them from the pilot, or dismiss it.',
  );
  await setReportsChannel(db, guild.id, channel.id);
  return channel.id;
}

function describeSettings(settings: Settings): string {
  return [
    `Pod size: ${settings.podSize}`,
    `Pods open at: ${settings.podsOpenAt} sign-ups`,
    `Voice note limit: ${formatDuration(settings.noteCapSeconds)}`,
    `Daily digest: ${settings.digestHourUtc}:00 UTC`,
    `Interests: ${settings.interests.join(', ')}`,
  ].join('\n');
}

export async function handlePilot(interaction: ChatInputCommandInteraction<'cached'>, db: Db): Promise<void> {
  const { guild } = interaction;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const { staffChannelId, settings } = await getGuildSettings(db, guild.id);

  const subcommand = interaction.options.getSubcommand();
  if (subcommand !== 'setup' && !staffChannelId) {
    await interaction.editReply('Run `/pilot setup` first to choose the staff channel.');
    return;
  }

  switch (subcommand) {
    case 'setup': {
      const channel = interaction.options.getChannel('staff_channel', true, [ChannelType.GuildText]);
      if (channel.permissionsFor(guild.roles.everyone).has(PermissionFlagsBits.ViewChannel)) {
        await interaction.editReply(
          `Everyone can see ${channel.toString()}, so it cannot be the staff channel. ` +
            'A channel everyone can see would also show members who else is in the server.',
        );
        return;
      }
      const botCan = channel.permissionsFor(guild.client.user);
      if (!botCan?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory])) {
        await interaction.editReply(
          `The bot cannot read and post in ${channel.toString()}. Add the bot to that channel, then run this again.`,
        );
        return;
      }
      await setStaffChannel(db, guild.id, channel.id);
      const front = await ensureFrontChannels(guild, db);
      const reportsId = await ensureReportsChannel(guild, db);
      await inactiveRoleId(guild, db);
      const restored = await syncRooms(guild, db);
      await interaction.editReply(
        [
          `Staff channel set to ${channel.toString()}.`,
          front.created
            ? `Created <#${front.intakeId}> with the sign-up button and <#${front.aboutId}>. Add the rules under the button, and the description and links in the second channel.`
            : `Sign-up is in <#${front.intakeId}>, and <#${front.aboutId}> is in place.`,
          `Reports from members arrive in <#${reportsId}>, where staff settle them.`,
          restored > 0 ? `Restored rooms for ${restored} member(s).` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      );
      return;
    }

    case 'status': {
      const totals = await counts(db, guild.id);
      await interaction.editReply(
        [
          `Signed up: ${totals.signedUp} · In pods: ${totals.seated} · Waiting: ${totals.waiting} · Pods: ${totals.pods}`,
          '',
          describeSettings(settings),
        ].join('\n'),
      );
      return;
    }

    case 'open-pods': {
      const result = await oneAtATime(guild.id, () => openPods(guild, db, settings, Date.now()));
      if (result.opened.length === 0) {
        await interaction.editReply(
          result.needed !== undefined
            ? `Not yet: ${result.waiting} people are waiting and ${result.needed} are needed.`
            : `No valid pod could be formed from the ${result.waiting} people waiting. ` +
                'A mixed pod has to be balanced, so this can happen when one gender is short.',
        );
        return;
      }
      await interaction.editReply(
        `Opened ${result.opened.length} pod(s). ${result.waiting} people are still waiting.\n${describeOpened(result.opened)}`,
      );
      return;
    }

    case 'set': {
      const changes: Partial<Settings> = {};
      for (const { option, setting } of NUMBER_OPTIONS) {
        const value = interaction.options.getInteger(option);
        if (value === null) continue;
        const problem = numberSettingProblem(setting, value);
        if (problem) {
          await interaction.editReply(problem);
          return;
        }
        changes[setting] = value;
      }
      if (Object.keys(changes).length === 0) {
        await interaction.editReply('Pick at least one setting to change.');
        return;
      }
      await saveSettings(db, guild.id, changes);
      await interaction.editReply(`Saved.\n${describeSettings({ ...settings, ...changes })}`);
      return;
    }

    case 'interests': {
      const parsed = parseInterests(interaction.options.getString('list', true));
      if ('problem' in parsed) {
        await interaction.editReply(parsed.problem);
        return;
      }
      await saveSettings(db, guild.id, { interests: parsed.interests });
      await interaction.editReply(`Saved. The sign-up form now offers: ${parsed.interests.join(', ')}`);
      return;
    }

    case 'prompt': {
      const body = interaction.options.getString('text')?.trim() || null;
      const podId = interaction.options.getInteger('pod');
      const delayMinutes = interaction.options.getInteger('delay_minutes') ?? 0;
      if (podId !== null && !(await podExists(db, guild.id, podId))) {
        await interaction.editReply(`There is no open pod ${podId}. \`/pilot digest\` lists the pods.`);
        return;
      }
      let voice: { channelId: string; messageId: string } | null = null;
      if (!body) {
        const recent = await interaction.channel?.messages.fetch({ limit: RECENT_MESSAGES }).catch(() => null);
        const recording = recent && latestVoiceNoteBy(recent.values(), interaction.user.id);
        if (!recording) {
          await interaction.editReply(
            'Type the prompt in `text`, or record a voice note in this channel first and run the command again.',
          );
          return;
        }
        voice = { channelId: recording.channelId, messageId: recording.id };
      }
      const now = new Date();
      const promptId = await addPrompt(db, {
        guildId: guild.id,
        podId,
        body,
        voice,
        sendAt: new Date(now.getTime() + delayMinutes * 60_000),
        createdBy: interaction.user.id,
      });
      const kind = voice ? 'Spoken prompt' : 'Prompt';
      const target = podId === null ? 'every pod' : `pod ${podId}`;
      if (delayMinutes > 0) {
        await interaction.editReply(`${kind} ${promptId} will go to ${target} in ${delayMinutes} minute(s).`);
        return;
      }
      await interaction.editReply(`${kind} ${promptId} is going to ${target} now. The result will appear in the staff channel.`);
      await sendDuePrompts(guild, db, now);
      return;
    }

    case 'exit-survey': {
      const reached = await postExitSurvey(guild, db);
      await interaction.editReply(`The exit survey was posted in ${reached} room(s).`);
      return;
    }

    case 'close-pod': {
      const podId = interaction.options.getInteger('pod', true);
      const members = await closePod(db, guild.id, podId);
      if (!members) {
        await interaction.editReply(`There is no open pod ${podId}. \`/pilot digest\` lists the pods.`);
        return;
      }
      for (const member of members) {
        await resetPodRoom(guild, db, member.id, 'Your pod has been closed. You are back on the waiting list for a new one.');
      }
      await settlePods(guild, db);
      await interaction.editReply(
        `Pod ${podId} is closed. Its ${members.length} member(s) are back in the waiting room and are placed again automatically.`,
      );
      return;
    }

    case 'who': {
      const member = await memberByNickname(db, guild.id, interaction.options.getString('nickname', true));
      if (!member) {
        await interaction.editReply('Nobody in the pilot has that nickname.');
        return;
      }
      const seat = await openSeat(db, member.id);
      const history = await reportHistory(db, member.id);
      const where = member.removed
        ? 'Removed from the pilot'
        : seat
          ? `In ${await podLabel(db, seat.podId)}`
          : member.inactive
            ? 'In the waiting room, marked inactive'
            : 'In the waiting room';
      await interaction.editReply({
        content: [
          `**${member.nickname}** is <@${member.userId}>.`,
          where + '.',
          `Reports about them: ${history.reports}, of which ${history.warnings} led to a warning.`,
        ].join('\n'),
        allowedMentions: { parse: [] },
      });
      return;
    }

    case 'remove': {
      const member = await memberByNickname(db, guild.id, interaction.options.getString('nickname', true));
      if (!member || !(await removeFromPilot(guild, db, member.id, new Date()))) {
        await interaction.editReply('Nobody still in the pilot has that nickname.');
        return;
      }
      await interaction.editReply(`**${member.nickname}** has been removed from the pilot. Their seat goes to someone in the waiting room.`);
      return;
    }

    case 'unblock': {
      const first = await memberByNickname(db, guild.id, interaction.options.getString('first', true));
      const second = await memberByNickname(db, guild.id, interaction.options.getString('second', true));
      if (!first || !second) {
        await interaction.editReply('One of those nicknames is not in the pilot.');
        return;
      }
      const lifted = await removeBlocks(db, first.id, second.id);
      await interaction.editReply(
        lifted > 0
          ? `**${first.nickname}** and **${second.nickname}** can hear each other again.`
          : 'There was no block between those two.',
      );
      return;
    }

    case 'erase': {
      const member = await memberByNickname(db, guild.id, interaction.options.getString('nickname', true));
      if (!member) {
        await interaction.editReply('Nobody in the pilot has that nickname.');
        return;
      }
      if (!interaction.options.getBoolean('confirm', true)) {
        await interaction.editReply('Nothing was erased. Choose True for `confirm` to go ahead.');
        return;
      }
      // Taking their voice notes out of other rooms can take a few minutes for a busy member.
      await interaction.editReply(`Erasing **${member.nickname}**. This can take a few minutes.`);
      const copies = await eraseFromPilot(guild, db, member);
      const done =
        `Erased **${member.nickname}**: their account link, nickname, form answers and survey answers are gone, their rooms are deleted, ` +
        `and ${copies} cop${copies === 1 ? 'y' : 'ies'} of their voice notes were removed from other members' rooms. ` +
        'Counts of notes stay, with nothing to say whose they were. Reports about them stay in the reports channel.';
      // Discord stops accepting edits to a reply after fifteen minutes, so the staff channel gets it too.
      await interaction.editReply(done).catch(() => undefined);
      await notifyStaff(guild, db, done);
      return;
    }

    case 'digest': {
      const [first, ...rest] = splitMessage(await buildDigest(db, guild.id, new Date()));
      await interaction.editReply({ content: first ?? 'Nothing to report yet.', allowedMentions: { parse: [] } });
      for (const part of rest) {
        await interaction.followUp({ content: part, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      }
      return;
    }
  }
}
