import {
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type GuildMember,
} from 'discord.js';
import { disableTextBlock, enableTextBlock } from './automod.js';
import { RELAY_MODES, isRelayMode, type Config } from './config.js';
import { createPod, deletePod } from './rooms.js';
import type { Store } from './store.js';

const MEMBER_OPTIONS = ['member1', 'member2', 'member3', 'member4', 'member5', 'member6'] as const;

export const pilotTestCommand = (() => {
  const command = new SlashCommandBuilder()
    .setName('pilot-test')
    .setDescription('Phone-test tools for the voice-note pods bot')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setContexts(InteractionContextType.Guild);

  command.addSubcommand((sub) => {
    sub.setName('setup').setDescription('Create one private pod room per tester');
    for (const [index, name] of MEMBER_OPTIONS.entries()) {
      sub.addUserOption((option) =>
        option.setName(name).setDescription(`Tester ${index + 1}`).setRequired(index < 2),
      );
    }
    sub.addBooleanOption((option) =>
      option.setName('age_restricted').setDescription('Mark the rooms age-restricted (default: yes)'),
    );
    return sub;
  });

  command.addSubcommand((sub) =>
    sub
      .setName('mode')
      .setDescription('Choose how a relayed note shows the pod name')
      .addStringOption((option) =>
        option
          .setName('carrier')
          .setDescription('The method to try next')
          .setRequired(true)
          .addChoices(...RELAY_MODES.map((mode) => ({ name: mode, value: mode }))),
      ),
  );

  command.addSubcommand((sub) =>
    sub
      .setName('automod')
      .setDescription('Turn the server-wide block on typed text on or off')
      .addBooleanOption((option) => option.setName('enabled').setDescription('On or off').setRequired(true)),
  );

  command.addSubcommand((sub) => sub.setName('status').setDescription('Show the test pod and its settings'));
  command.addSubcommand((sub) => sub.setName('teardown').setDescription('Delete the test pod rooms'));

  return command;
})();

export async function handlePilotTest(
  interaction: ChatInputCommandInteraction<'cached'>,
  store: Store,
  config: Config,
): Promise<void> {
  const { guild } = interaction;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const pod = store.getPod(guild.id);

  switch (interaction.options.getSubcommand()) {
    case 'setup': {
      if (pod) {
        await interaction.editReply('A test pod already exists. Run `/pilot-test teardown` first.');
        return;
      }
      const members = new Map<string, GuildMember>();
      for (const name of MEMBER_OPTIONS) {
        const member = interaction.options.getMember(name);
        if (member && !member.user.bot) members.set(member.id, member);
      }
      if (members.size < 2) {
        await interaction.editReply('Pick at least two different people who are in this server (bots do not count).');
        return;
      }
      const created = await createPod({
        guild,
        members: [...members.values()],
        mode: config.defaultMode,
        ageRestricted: interaction.options.getBoolean('age_restricted') ?? true,
      });
      store.setPod(created);
      await interaction.editReply(
        `Created ${created.rooms.length} pod rooms. Relay mode: \`${created.mode}\`. ` +
          `Age-restricted: ${created.ageRestricted ? 'yes' : 'no'}.`,
      );
      return;
    }

    case 'mode': {
      if (!pod) {
        await interaction.editReply('No test pod yet. Run `/pilot-test setup` first.');
        return;
      }
      const carrier = interaction.options.getString('carrier', true);
      if (!isRelayMode(carrier)) {
        await interaction.editReply(`Unknown carrier. Use one of: ${RELAY_MODES.join(', ')}.`);
        return;
      }
      store.setPod({ ...pod, mode: carrier });
      await interaction.editReply(`Relay mode is now \`${carrier}\`. Send a voice note to try it.`);
      return;
    }

    case 'automod': {
      if (!pod) {
        await interaction.editReply('No test pod yet. Run `/pilot-test setup` first.');
        return;
      }
      const enabled = interaction.options.getBoolean('enabled', true);
      if (pod.automodRuleId) await disableTextBlock(guild, pod.automodRuleId);
      const automodRuleId = enabled ? await enableTextBlock(guild) : null;
      store.setPod({ ...pod, automodRuleId });
      await interaction.editReply(
        enabled
          ? 'Typed text is now blocked for ordinary members across the server. Administrators are never blocked.'
          : 'The text block is off. The bot still removes typed messages in pod rooms.',
      );
      return;
    }

    case 'status': {
      if (!pod) {
        await interaction.editReply('No test pod yet. Run `/pilot-test setup` first.');
        return;
      }
      const rooms = pod.rooms.map((room) => `- ${room.podName}: <@${room.memberId}> in <#${room.channelId}>`);
      await interaction.editReply({
        content: [
          `Relay mode: \`${pod.mode}\``,
          `Age-restricted rooms: ${pod.ageRestricted ? 'yes' : 'no'}`,
          `Text block: ${pod.automodRuleId ? 'on' : 'off'}`,
          `Note limit: ${config.noteCapSeconds} seconds`,
          ...rooms,
        ].join('\n'),
        allowedMentions: { parse: [] },
      });
      return;
    }

    case 'teardown': {
      if (!pod) {
        await interaction.editReply('There is no test pod to remove.');
        return;
      }
      if (pod.automodRuleId) await disableTextBlock(guild, pod.automodRuleId);
      await deletePod(guild, pod);
      store.deletePod(guild.id);
      await interaction.editReply('Test pod removed.');
      return;
    }
  }
}
