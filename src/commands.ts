import {
  ChannelType,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import type { Db } from './db/client.js';
import { counts, getGuildSettings, saveSettings, setStaffChannel } from './db/store.js';
import { syncRooms } from './members.js';
import { describeOpened, openPods } from './pods.js';
import { numberSettingProblem, parseInterests, type NumberSetting, type Settings } from './settings.js';
import { buildDigest, splitMessage } from './staff.js';
import { formatDuration } from './voice.js';

// Each `/pilot set` option and the setting it changes.
const NUMBER_OPTIONS: { option: string; setting: NumberSetting; description: string }[] = [
  { option: 'pod_size', setting: 'podSize', description: 'People per pod, for pods opened from now on' },
  { option: 'pods_open_at', setting: 'podsOpenAt', description: 'Sign-ups needed before the first pods open' },
  { option: 'note_cap_seconds', setting: 'noteCapSeconds', description: 'Longest voice note, in seconds' },
  { option: 'digest_hour_utc', setting: 'digestHourUtc', description: 'Hour of the daily digest, 0 to 23, UTC' },
];

export const pilotCommand = (() => {
  const command = new SlashCommandBuilder()
    .setName('pilot')
    .setDescription('Run the voice-note pods pilot')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setContexts(InteractionContextType.Guild);

  command.addSubcommand((sub) =>
    sub
      .setName('setup')
      .setDescription('Choose the staff channel and give every member a private room')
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
  return command;
})();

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
      await setStaffChannel(db, guild.id, channel.id);
      const created = await syncRooms(guild, db);
      await interaction.editReply(
        `Staff channel set to ${channel.toString()}. Created ${created} private room(s). ` +
          'New members get a room as they join.',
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
      const result = await openPods(guild, db, settings, Date.now());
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
