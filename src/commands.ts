import {
  ApplicationCommandOptionType,
  AttachmentBuilder,
  ChannelType,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type SlashCommandIntegerOption,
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
  hostSeats,
  memberByNickname,
  memberByUser,
  openSeat,
  openPodByName,
  removeBlocks,
  reportHistory,
  saveSettings,
  setInviteUrl,
  setStaffChannel,
} from './db/store.js';
import {
  eraseFromPilot,
  kickFromServer,
  kickProblem,
  removeFromPod,
  renameMember,
  resetPodRoom,
  restoreToPilot,
  syncRooms,
} from './members.js';
import { catchHostUp, clearHostRooms, nameHost, startHosting, stopHosting } from './host.js';
import { oneAtATime, settlePods } from './placement.js';
import { describeOpened, openPods, shareHellos } from './pods.js';
import { MAX_PROMPT_LENGTH, PROMPTS_GROUP, handlePromptList, promptsForm } from './promptList.js';
import { latestVoiceNoteBy, sendDuePrompts } from './prompts.js';
import { buildExport } from './export.js';
import { inviteLink, isInviteLink } from './departures.js';
import { refreshWaitingRooms } from './waiting.js';
import { resetPilot } from './reset.js';
import { describeRegroup, planRegroup, regroupPods } from './regroup.js';
import { describeRestart, planRestart, restartPilot } from './restart.js';
import { prepareServer } from './setup.js';
import { MAX_TEXT_SETTING, numberSettingProblem, parseInterests, type NumberSetting, type Settings } from './settings.js';
import { buildDigest, notifyStaff, podLabel, splitMessage } from './staff.js';
import { formatDuration } from './voice.js';

// Each `/pilot set` option and the setting it changes.
const NUMBER_OPTIONS: { option: string; setting: NumberSetting; description: string }[] = [
  { option: 'pod_size', setting: 'podSize', description: 'People per pod, for pods opened from now on' },
  { option: 'pods_open_at', setting: 'podsOpenAt', description: 'Sign-ups needed before the first pods open' },
  { option: 'pod_starts_at', setting: 'podStartsAt', description: 'After that, people needed waiting to start a pod, which then fills' },
  { option: 'refill_seats', setting: 'refillSeats', description: '1: free seats in running pods go to people waiting. 0: they wait for a new pod' },
  { option: 'note_cap_seconds', setting: 'noteCapSeconds', description: 'Longest voice note, in seconds' },
  { option: 'notes_in_a_row', setting: 'notesInARow', description: 'Voice notes one person can send in a row; 0 for no limit' },
  { option: 'cooldown_minutes', setting: 'cooldownMinutes', description: 'Minutes they then wait, unless someone else speaks first' },
  { option: 'keep_after_notes', setting: 'keepAfterNotes', description: 'More voice notes than this in their pod and they are never moved out for going quiet; 0 for none' },
  { option: 'prompt_hour_utc', setting: 'promptHourUtc', description: 'Hour the daily prompt goes out, 0 to 23, UTC' },
  { option: 'digest_hour_utc', setting: 'digestHourUtc', description: 'Hour of the daily digest, 0 to 23, UTC' },
];

const MAX_EXAMPLE_LENGTH = 300;
const HOST_GROUP = 'host';
// What staff are told when they try to treat the host as a member.
const IS_HOST = (nickname: string | null) => `**${nickname}** is the host, not a member. \`/pilot host off\` takes them out of every pod.`;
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
      .setDescription('Choose the staff channel and create the shared channels and the reports channel')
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
    sub.setName('open-pods').setDescription('Try now to match the people waiting into pods. This normally happens by itself'),
  );
  command.addSubcommand((sub) => {
    sub.setName('set').setDescription('Change the numbers the pilot runs on: pod sizes, voice note limits, and the daily hours');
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
    sub.setName('export').setDescription('Download every survey answer, and every member with their activity, as spreadsheets'),
  );
  command.addSubcommand((sub) =>
    sub
      .setName('prompt')
      .setDescription('Send an extra prompt now, outside the daily list: type it, or record a voice note here first')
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
  const position = (name: string, description: string) => (option: SlashCommandIntegerOption) =>
    option.setName(name).setDescription(description).setMinValue(1).setRequired(true);
  command.addSubcommandGroup((group) =>
    group
      .setName(PROMPTS_GROUP)
      .setDescription('The daily prompt list: each pod gets one prompt a day, in order, starting when it opens')
      .addSubcommand((sub) => sub.setName('list').setDescription('Show the daily prompt list and how far each pod has got'))
      .addSubcommand((sub) =>
        sub
          .setName('add')
          .setDescription('Add to the daily prompt list. Leave text empty to paste several at once, one on each line')
          .addStringOption((option) => option.setName('text').setDescription('One prompt').setMaxLength(MAX_PROMPT_LENGTH))
          .addStringOption((option) =>
            option.setName('example').setDescription('An example answer, shown under the prompt').setMaxLength(MAX_EXAMPLE_LENGTH),
          )
          .addIntegerOption((option) =>
            option.setName('position').setDescription('Where in the list it goes; leave empty for the end').setMinValue(1),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName('move')
          .setDescription('Move a prompt to another place in the daily list')
          .addIntegerOption(position('from', 'The number of the prompt to move'))
          .addIntegerOption(position('to', 'The number it should have')),
      )
      .addSubcommand((sub) =>
        sub
          .setName('remove')
          .setDescription('Take a prompt off the daily list')
          .addIntegerOption(position('number', 'The number of the prompt')),
      )
      .addSubcommand((sub) =>
        sub
          .setName('edit')
          .setDescription('Change the wording of a prompt on the daily list')
          .addIntegerOption(position('number', 'The number of the prompt'))
          .addStringOption((option) => option.setName('text').setDescription('The new wording').setMaxLength(MAX_PROMPT_LENGTH).setRequired(true))
          .addStringOption((option) =>
            option.setName('example').setDescription('A new example answer; leave empty to keep the one it has').setMaxLength(MAX_EXAMPLE_LENGTH),
          ),
      ),
  );
  command.addSubcommand((sub) =>
    sub
      .setName('invite')
      .setDescription('Show or set the invite link sent to people who leave, so they can come back')
      .addStringOption((option) => option.setName('link').setDescription('An invite link to this server, such as https://discord.gg/abc123')),
  );
  command.addSubcommand((sub) =>
    sub
      .setName('hello')
      .setDescription('Change the optional hello offered to people waiting for a pod, which their pod hears when they join')
      .addStringOption((option) => option.setName('text').setDescription('What to say, such as: your name and a food you love').setMaxLength(MAX_TEXT_SETTING))
      .addStringOption((option) => option.setName('example').setDescription('An example answer, shown with it').setMaxLength(MAX_TEXT_SETTING)),
  );
  command.addSubcommandGroup((group) =>
    group
      .setName(HOST_GROUP)
      .setDescription('The host: one of the team in every pod under an ordinary nickname, to get people talking')
      .addSubcommand((sub) =>
        sub
          .setName('on')
          .setDescription('Put one of the team in every pod as an extra voice. Pods see an ordinary pod-mate')
          .addUserOption((option) => option.setName('user').setDescription('Who hosts').setRequired(true))
          .addStringOption((option) =>
            option.setName('name').setDescription('The first name pods know them by; left out, a made-up one is used').setMaxLength(20),
          ),
      )
      .addSubcommand((sub) => sub.setName('off').setDescription('Take the host out of every pod and delete their rooms')),
  );
  command.addSubcommand((sub) =>
    sub.setName('exit-survey').setDescription('Post the end-of-pilot survey at the front desk of everyone in a pod'),
  );
  command.addSubcommand((sub) =>
    sub
      .setName('close-pod')
      .setDescription('Close a pod and put its members back on the waiting list')
      .addIntegerOption((option) => option.setName('pod').setDescription('The pod number').setMinValue(1).setRequired(true)),
  );
  const nickname = (sub: SlashCommandSubcommandBuilder, name = 'nickname', description = 'Their nickname in the pilot') =>
    sub.addStringOption((option) => option.setName(name).setDescription(description).setRequired(true));
  command.addSubcommand((sub) => nickname(sub.setName('who').setDescription('Look up a nickname: the account behind it, where they are and reports about them')));
  command.addSubcommand((sub) =>
    nickname(sub.setName('remove').setDescription('Remove a member from their pod (a second removal is final), or from the server')).addBooleanOption(
      (option) => option.setName('from_server').setDescription('Also remove them from the Discord server (default: no)'),
    ),
  );
  command.addSubcommand((sub) =>
    nickname(
      nickname(sub.setName('rename').setDescription('Give a member a different nickname, if theirs is not appropriate')),
      'new_nickname',
      'The nickname they should have',
    ),
  );
  command.addSubcommand((sub) =>
    nickname(sub.setName('restore').setDescription('Undo a removal: it no longer counts, and the member can be placed again')),
  );
  command.addSubcommand((sub) =>
    sub
      .setName('reset')
      .setDescription('Start again: delete every member room and pod and forget every sign-up')
      .addStringOption((option) =>
        option.setName('server_name').setDescription('Type this server\'s name to confirm. This cannot be undone.').setRequired(true),
      ),
  );
  command.addSubcommand((sub) =>
    sub
      .setName('regroup')
      .setDescription('Close every pod except the ones you name; their members wait to start new pods together')
      .addStringOption((option) => option.setName('keep_pods').setDescription('The numbers of the pods to keep, such as 522 or 522, 547'))
      .addStringOption((option) =>
        option.setName('server_name').setDescription('Leave empty to see what would happen. Type this server\'s name to do it.'),
      ),
  );
  command.addSubcommand((sub) =>
    sub
      .setName('fresh-start')
      .setDescription('Have everyone sign up again with the new form, keeping the pods you name exactly as they are')
      .addStringOption((option) => option.setName('keep_pods').setDescription('The numbers of the pods to keep, such as 522 or 522, 547'))
      .addStringOption((option) =>
        option.setName('server_name').setDescription('Leave empty to see what would happen. Type this server\'s name to do it.'),
      ),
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

/** `/help`: every staff command and what it does. */
export const helpCommand = new SlashCommandBuilder()
  .setName('help')
  .setDescription('List the staff commands and what each one does')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .setContexts(InteractionContextType.Guild);

/** The list `/help` shows. It is built from the commands themselves, so it cannot fall out of date. */
export function renderHelp(): string {
  const lines = ['**Staff commands.** Only administrators can use these. An option in [brackets] can be left out.'];
  const line = (path: string, sub: { name: string; description: string; options?: { name: string; required?: boolean }[] }) => {
    const options = (sub.options ?? []).map((option) => (option.required ? option.name : `[${option.name}]`));
    lines.push(`\`/pilot ${[path, sub.name, ...options].filter(Boolean).join(' ')}\` · ${sub.description}`);
  };
  for (const sub of pilotCommand.toJSON().options ?? []) {
    if (sub.type === ApplicationCommandOptionType.Subcommand) line('', sub);
    // A group of commands, such as the ones for the daily prompt list, is listed one by one.
    if (sub.type === ApplicationCommandOptionType.SubcommandGroup) for (const inner of sub.options ?? []) line(sub.name, inner);
  }
  lines.push(`\`/${helpCommand.name}\` · ${helpCommand.description}`);
  return lines.join('\n');
}

const ADMINS_ONLY = { content: 'Only administrators can use the staff commands.', flags: MessageFlags.Ephemeral } as const;

export async function handleHelp(interaction: ChatInputCommandInteraction<'cached'>): Promise<void> {
  if (!interaction.memberPermissions.has(PermissionFlagsBits.Administrator)) {
    await interaction.reply(ADMINS_ONLY);
    return;
  }
  const [first, ...rest] = splitMessage(renderHelp());
  await interaction.reply({ content: first ?? '', flags: MessageFlags.Ephemeral });
  for (const part of rest) await interaction.followUp({ content: part, flags: MessageFlags.Ephemeral });
}

function describeSettings(settings: Settings): string {
  return [
    `Pod size: ${settings.podSize}`,
    `Pods open at: ${settings.podsOpenAt} sign-ups`,
    settings.podStartsAt < settings.podSize
      ? `After that, a new pod starts with: ${settings.podStartsAt} people waiting, and fills to ${settings.podSize}`
      : 'After that, a new pod starts with: a full pod of people waiting',
    settings.refillSeats
      ? 'Free seats in running pods: given to people waiting'
      : 'Free seats in running pods: left empty; people waiting start new pods together',
    `Voice note limit: ${formatDuration(settings.noteCapSeconds)}`,
    settings.notesInARow > 0
      ? `Voice notes in a row: ${settings.notesInARow}, then a wait of ${settings.cooldownMinutes} minutes unless someone else speaks`
      : 'Voice notes in a row: no limit',
    settings.keepAfterNotes > 0
      ? `Moved out after 5 quiet days: everyone except those with more than ${settings.keepAfterNotes} voice notes in their pod`
      : 'Moved out after 5 quiet days: everyone',
    `Daily prompt: ${settings.promptHourUtc}:00 UTC`,
    `Daily digest: ${settings.digestHourUtc}:00 UTC`,
    `Optional hello, offered in the waiting room: ${settings.helloPrompt} For example: “${settings.helloExample}”`,
    `Interests: ${settings.interests.join(', ')}`,
  ].join('\n');
}

/** `/pilot host on` and `/pilot host off`. */
async function handleHost(interaction: ChatInputCommandInteraction<'cached'>, db: Db, subcommand: string): Promise<void> {
  const { guild } = interaction;
  const { hostUserId } = await getGuildSettings(db, guild.id);
  if (subcommand === 'off') {
    // Seats change one at a time in each server, so this waits its turn behind any placing.
    const stopped = await oneAtATime(guild.id, () => stopHosting(guild, db));
    if (!stopped) {
      await interaction.editReply('There is no host.');
      return;
    }
    const done = `**${stopped.nickname}** no longer hosts. They are out of ${stopped.pods} pod(s), and their rooms are deleted.`;
    await interaction.editReply(done);
    await notifyStaff(guild, db, done);
    return;
  }

  const user = interaction.options.getUser('user', true);
  const account = await guild.members.fetch(user.id).catch(() => null);
  if (!account || user.bot) {
    await interaction.editReply('The host has to be a person in this server.');
    return;
  }
  if (hostUserId && hostUserId !== user.id) {
    await interaction.editReply({
      content: `<@${hostUserId}> is the host already. Run \`/pilot host off\` first to change who it is.`,
      allowedMentions: { parse: [] },
    });
    return;
  }
  const member = await memberByUser(db, guild.id, user.id);
  if (member?.signedUp) {
    // Erasing a sign-up is never done by guesswork: a wrong name here must not cost a member their place.
    await interaction.editReply({
      content:
        `<@${user.id}> is signed up as a member, **${member.nickname}**, and a host cannot also be a member. ` +
        `Erase that sign-up with \`/pilot erase nickname:${member.nickname} confirm:True\`, then run this again.`,
      allowedMentions: { parse: [] },
    });
    return;
  }
  const name = interaction.options.getString('name')?.trim();
  if (name) {
    const problem = await nameHost(guild, db, user.id, name);
    if (problem) {
      await interaction.editReply(`${problem} Nothing was changed.`);
      return;
    }
  }
  const started = await oneAtATime(guild.id, () => startHosting(guild, db, user.id));
  if (!started) {
    await interaction.editReply('The host could not be set up: no nickname was free. Nothing was changed.');
    return;
  }
  const done =
    `<@${user.id}> now hosts every pod as **${started.nickname}**. They are in ${started.pods} pod(s) now, each with its own room under **Hosting**, ` +
    'and join every new pod as it opens. Pods see an ordinary pod-mate; the host does not take one of a pod\'s places.';
  await interaction.editReply({ content: done, allowedMentions: { parse: [] } });
  await notifyStaff(guild, db, done);
  // In pods that were already talking, the host is played what was said lately, to know where things stand.
  await catchHostUp(guild, db, started.joined);
}

export async function handlePilot(interaction: ChatInputCommandInteraction<'cached'>, db: Db): Promise<void> {
  const { guild } = interaction;
  // Discord's own limit on who sees the command can be changed per server, so it is checked here too.
  if (!interaction.memberPermissions.has(PermissionFlagsBits.Administrator)) {
    await interaction.reply(ADMINS_ONLY);
    return;
  }
  const group = interaction.options.getSubcommandGroup(false);
  const subcommand = interaction.options.getSubcommand();
  // Several prompts at once are pasted into a pop-up, which has to be the first answer to the command.
  if (group === PROMPTS_GROUP && subcommand === 'add' && !interaction.options.getString('text')?.trim()) {
    await interaction.showModal(promptsForm(interaction.options.getInteger('position')));
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const { staffChannelId, settings } = await getGuildSettings(db, guild.id);

  if (subcommand !== 'setup' && !staffChannelId) {
    await interaction.editReply('Run `/pilot setup` first to choose the staff channel.');
    return;
  }
  // `/pilot prompts remove` and `/pilot remove` share a name, so the group is settled first.
  if (group === PROMPTS_GROUP) {
    await handlePromptList(interaction, db, subcommand);
    return;
  }
  if (group === HOST_GROUP) {
    await handleHost(interaction, db, subcommand);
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
      const ready = await prepareServer(guild, db);
      const restored = await syncRooms(guild, db);
      await interaction.editReply(
        [
          `Staff channel set to ${channel.toString()}.`,
          ready.frontCreated
            ? `Created <#${ready.intakeId}> with the sign-up button and <#${ready.aboutId}>. Add the rules under the button, and the description and links in the second channel.`
            : `Sign-up is in <#${ready.intakeId}>, and <#${ready.aboutId}> is in place.`,
          `Reports from members arrive in <#${ready.reportsId}>, where staff settle them.`,
          restored > 0 ? `Restored rooms for ${restored} member(s).` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      );
      return;
    }

    case 'status': {
      const totals = await counts(db, guild.id);
      const { hostUserId } = await getGuildSettings(db, guild.id);
      const host = hostUserId ? await memberByUser(db, guild.id, hostUserId) : undefined;
      await interaction.editReply({
        content: [
          `Signed up: ${totals.signedUp} · In pods: ${totals.seated} · Waiting: ${totals.waiting} · Pods: ${totals.pods}`,
          hostUserId
            ? `Host: <@${hostUserId}>${host?.nickname ? ` as **${host.nickname}**` : ''}, in ${(await hostSeats(db, guild.id)).length} pod(s). Not counted above.`
            : 'Host: none',
          '',
          describeSettings(settings),
        ].join('\n'),
        allowedMentions: { parse: [] },
      });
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
      await shareHellos(guild, db, result.opened);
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
      // A lower launch number or pod size can mean pods are due to open now.
      await settlePods(guild, db);
      return;
    }

    case 'invite': {
      const link = interaction.options.getString('link')?.trim();
      if (link) {
        if (!isInviteLink(link)) {
          await interaction.editReply('That is not an invite link. It should start with https://discord.gg/ or https://discord.com/invite/. Nothing was changed.');
          return;
        }
        await setInviteUrl(db, guild.id, link);
        await interaction.editReply(`Saved. People who leave are sent ${link} to come back.`);
        return;
      }
      const current = await inviteLink(guild, db);
      await interaction.editReply(
        current
          ? `People who leave are sent ${current} to come back. To use a different link, give it as \`link\`.`
          : 'There is no invite link to send, and the bot is not allowed to make one. Give one as `link`, or give the bot the Create Invite permission.',
      );
      return;
    }

    case 'hello': {
      const text = interaction.options.getString('text')?.trim();
      const example = interaction.options.getString('example')?.trim();
      if (!text && !example) {
        await interaction.editReply(`People waiting for a pod are offered: ${settings.helloPrompt}\nFor example: “${settings.helloExample}”\nGive \`text\`, \`example\` or both to change it.`);
        return;
      }
      const changes = { ...(text ? { helloPrompt: text } : {}), ...(example ? { helloExample: example } : {}) };
      await saveSettings(db, guild.id, changes);
      const now = { ...settings, ...changes };
      await interaction.editReply(`Saved. People waiting for a pod are now offered: ${now.helloPrompt}\nFor example: “${now.helloExample}”`);
      await refreshWaitingRooms(guild, db);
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
      const podNumber = interaction.options.getInteger('pod');
      const delayMinutes = interaction.options.getInteger('delay_minutes') ?? 0;
      const podId = podNumber === null ? null : ((await openPodByName(db, guild.id, String(podNumber))) ?? undefined);
      if (podId === undefined) {
        await interaction.editReply(`There is no open pod ${podNumber}. \`/pilot digest\` lists the pods.`);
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
      const target = podNumber === null ? 'every pod' : `pod ${podNumber}`;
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
      const podNumber = interaction.options.getInteger('pod', true);
      const podId = await openPodByName(db, guild.id, String(podNumber));
      const members = podId === undefined ? undefined : await closePod(db, guild.id, podId);
      if (!members) {
        await interaction.editReply(`There is no open pod ${podNumber}. \`/pilot digest\` lists the pods.`);
        return;
      }
      for (const member of members) {
        await resetPodRoom(guild, db, member.id, 'Your pod has been closed. You are back on the waiting list for a new one.');
      }
      await clearHostRooms(guild, db);
      await settlePods(guild, db);
      await interaction.editReply(
        `Pod ${podNumber} is closed. Its ${members.length} member(s) are back in the waiting room and are placed again automatically.`,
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
      const where = member.host
        ? `The host, in ${(await hostSeats(db, guild.id)).length} pod(s) as an extra voice`
        : member.removed
          ? 'Removed for good: not placed in a pod again'
          : seat
          ? `In ${await podLabel(db, seat.podId)}`
          : member.inactive
            ? 'In the waiting room, marked inactive'
            : 'In the waiting room';
      await interaction.editReply({
        content: [
          `**${member.nickname}** is <@${member.userId}>.`,
          where + '.',
          `Reports about them: ${history.reports}, of which ${history.warnings} led to a warning. Removed from a pod: ${member.removals === 1 ? 'once' : `${member.removals} times`}.`,
        ].join('\n'),
        allowedMentions: { parse: [] },
      });
      return;
    }

    case 'remove': {
      const member = await memberByNickname(db, guild.id, interaction.options.getString('nickname', true));
      const fromServer = interaction.options.getBoolean('from_server') ?? false;
      if (!member) {
        await interaction.editReply('Nobody in the pilot has that nickname.');
        return;
      }
      if (member.host) {
        await interaction.editReply(IS_HOST(member.nickname));
        return;
      }
      if (fromServer) {
        const problem = await kickProblem(guild, member.userId);
        if (problem) {
          await interaction.editReply(`${problem} Nothing was changed.`);
          return;
        }
      }
      const outcome = await removeFromPod(guild, db, member.id, new Date(), { final: fromServer });
      if (!outcome && !fromServer) {
        await interaction.editReply(`**${member.nickname}** has already been removed for good.`);
        return;
      }
      const problem = fromServer ? await kickFromServer(guild, member.userId) : null;
      await interaction.editReply(
        problem
          ? `**${member.nickname}** is out of their pod, but still in the server. ${problem}`
          : fromServer
            ? `**${member.nickname}** has been removed from the server. Their seat goes to someone in the waiting room.`
            : outcome === 'moved'
              ? `**${member.nickname}** has been removed from their pod. It is their first removal, so they are in the waiting room and will be placed in a different pod. Their seat goes to someone waiting.`
              : `**${member.nickname}** has been removed from a pod for the second time and will not be placed in another. Their seat goes to someone in the waiting room.`,
      );
      return;
    }

    case 'rename': {
      const member = await memberByNickname(db, guild.id, interaction.options.getString('nickname', true));
      if (!member?.signedUp && !member?.host) {
        await interaction.editReply('Nobody in the pilot has that nickname.');
        return;
      }
      const renamed = await renameMember(guild, db, member, interaction.options.getString('new_nickname', true));
      await interaction.editReply({
        content:
          'problem' in renamed
            ? `Nothing was changed. ${renamed.problem}`
            : `**${member.nickname}** is now **${renamed.nickname}**, and they have been told. Voice notes already sent keep the old name.`,
        allowedMentions: { parse: [] },
      });
      return;
    }

    case 'restore': {
      const member = await memberByNickname(db, guild.id, interaction.options.getString('nickname', true));
      if (!member || (!member.removed && member.removals === 0)) {
        await interaction.editReply('Nobody who was removed has that nickname.');
        return;
      }
      const here = await restoreToPilot(guild, db, member);
      await interaction.editReply(
        !member.removed
          ? `The removal no longer counts against **${member.nickname}**.`
          : here
            ? `**${member.nickname}** is back in the pilot and waiting for a pod.`
            : `**${member.nickname}** can take part again. They are not in the server, so they get their rooms when they rejoin.`,
      );
      return;
    }

    case 'reset': {
      if (interaction.options.getString('server_name', true).trim() !== guild.name) {
        await interaction.editReply(`Nothing was changed. To reset, type the server's name exactly: ${guild.name}`);
        return;
      }
      await interaction.editReply('Resetting. This can take a few minutes.');
      const result = await oneAtATime(guild.id, () => resetPilot(guild, db));
      const done = [
        `**The pilot has been reset.** ${result.forgotten} sign-up(s) forgotten and ${result.deleted} channel(s) deleted.`,
        `Sign-up is open in <#${result.intakeId}>, and reports arrive in <#${result.reportsId}>. The settings, the daily prompt list and the host were kept.`,
        result.leftAlone.length > 0
          ? `Not made by the bot, so left alone: ${result.leftAlone.map((name) => `#${name}`).join(', ')}.`
          : '',
      ]
        .filter(Boolean)
        .join('\n');
      // Discord stops accepting edits to a reply after fifteen minutes, so the staff channel gets it too.
      await interaction.editReply(done).catch(() => undefined);
      await notifyStaff(guild, db, done);
      return;
    }

    case 'regroup': {
      const keep = (interaction.options.getString('keep_pods') ?? '').split(/[\s,]+/).filter(Boolean);
      const confirmed = interaction.options.getString('server_name')?.trim();
      if (confirmed !== guild.name) {
        // Without the server's name this only shows what would happen.
        const [first, ...rest] = splitMessage(
          `${describeRegroup(await planRegroup(db, guild.id, keep))}\n\n` +
            (confirmed ? `Nothing was changed. To go ahead, type the server's name exactly: ${guild.name}` : `Nothing has been changed. To go ahead, run this again with \`server_name\` set to: ${guild.name}`),
        );
        await interaction.editReply({ content: first ?? '', allowedMentions: { parse: [] } });
        for (const part of rest) await interaction.followUp({ content: part, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        return;
      }
      await interaction.editReply('Regrouping. This can take a few minutes.');
      const plan = await oneAtATime(guild.id, () => regroupPods(guild, db, keep));
      const done = plan.unknown.length > 0 ? describeRegroup(plan) : `**Regrouped.**\n${describeRegroup(plan)}`;
      // Discord stops accepting edits to a reply after fifteen minutes, so the staff channel gets it too.
      const [first, ...rest] = splitMessage(done);
      await interaction.editReply({ content: first ?? '', allowedMentions: { parse: [] } }).catch(() => undefined);
      for (const part of rest) await interaction.followUp({ content: part, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => undefined);
      if (plan.unknown.length === 0) {
        await notifyStaff(guild, db, done);
        // Anyone waiting who can now start a pod together does.
        await settlePods(guild, db);
      }
      return;
    }

    case 'fresh-start': {
      const keep = (interaction.options.getString('keep_pods') ?? '').split(/[\s,]+/).filter(Boolean);
      const confirmed = interaction.options.getString('server_name')?.trim();
      if (confirmed !== guild.name) {
        // Without the server's name this only shows what would happen.
        const [first, ...rest] = splitMessage(
          `${describeRestart(await planRestart(db, guild.id, keep))}\n\n` +
            (confirmed ? `Nothing was changed. To go ahead, type the server's name exactly: ${guild.name}` : `Nothing has been changed. To go ahead, run this again with \`server_name\` set to: ${guild.name}`),
        );
        await interaction.editReply({ content: first ?? '', allowedMentions: { parse: [] } });
        for (const part of rest) await interaction.followUp({ content: part, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        return;
      }
      await interaction.editReply('Starting afresh. This can take a few minutes.');
      const result = await oneAtATime(guild.id, () => restartPilot(guild, db, keep, new Date()));
      const done =
        result.plan.unknown.length > 0
          ? describeRestart(result.plan)
          : `**Fresh start done.**\n${describeRestart(result.plan)}` +
            (result.asked > 0 ? `\n${result.asked} member(s) of the kept pods have been asked for their first name.` : '');
      // Discord stops accepting edits to a reply after fifteen minutes, so the staff channel gets it too.
      const [first, ...rest] = splitMessage(done);
      await interaction.editReply({ content: first ?? '', allowedMentions: { parse: [] } }).catch(() => undefined);
      for (const part of rest) await interaction.followUp({ content: part, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => undefined);
      if (result.plan.unknown.length === 0) {
        await notifyStaff(guild, db, done);
        // The people who had already signed up the new way are placed again.
        await settlePods(guild, db);
      }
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
      if (member.host) {
        await interaction.editReply(IS_HOST(member.nickname));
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

    case 'export': {
      const files = await buildExport(db, guild.id);
      const today = new Date().toISOString().slice(0, 10);
      await interaction.editReply({
        content:
          'Two spreadsheets. **answers** has a row for each form a member filled in: the sign-up question, each weekly check-in and the exit survey. ' +
          '**members** has a row for each member, with where they are now and how much they have spoken. Members appear under their nicknames only.',
        files: [
          new AttachmentBuilder(Buffer.from(files.answers), { name: `answers-${today}.csv` }),
          new AttachmentBuilder(Buffer.from(files.members), { name: `members-${today}.csv` }),
        ],
      });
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
