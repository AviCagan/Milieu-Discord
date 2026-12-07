import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type Guild,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import type { Db } from './db/client.js';
import {
  addBlock,
  addReport,
  earlierReports,
  getGuildSettings,
  getReport,
  memberById,
  podName,
  podRoster,
  recentNotesHeard,
  reportHistory,
  setReportCard,
  settleReport,
  type Report,
  type ReportStatus,
} from './db/store.js';
import { deskOwner } from './desk.js';
import { kickFromServer, kickProblem, removeFromPod } from './members.js';
import { tellAtDesk } from './notify.js';
import { avatarUrl } from './nicknames.js';
import { podTitle } from './podNames.js';
import { fetchRoom } from './rooms.js';
import { notifyStaff } from './staff.js';
import { formatDuration, noteInfo } from './voice.js';
import { download, sendVoiceNote } from './webhooks.js';

export const REPORT_WHO = 'report:who';
export const REPORT_NOTE_PREFIX = 'report:note:';
export const REPORT_FORM_PREFIX = 'report:form:';
export const REPORT_ACT_PREFIX = 'report:act:';

const NO_NOTE = 'none';
// How many of a pod-mate's latest notes are offered to choose from.
const NOTES_OFFERED = 10;
const MAX_DETAILS = 1000;

const NOT_YOUR_DESK = { content: 'Only the member this front desk belongs to can do that.', flags: MessageFlags.Ephemeral } as const;
const NOBODY_TO_REPORT = { content: 'You are not in a pod, so there is nobody to report.', flags: MessageFlags.Ephemeral } as const;

/** "5 minutes ago", for a list where Discord's own live timestamps cannot be used. */
export function ago(then: Date, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - then.getTime()) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

/** Step one, "Report a member" at the front desk: ask which pod-mate. */
export async function handleReportStart(interaction: ButtonInteraction<'cached'>, db: Db): Promise<void> {
  const owner = await deskOwner(db, interaction.channelId, interaction.user.id);
  if (!owner) {
    await interaction.reply(NOT_YOUR_DESK);
    return;
  }
  const podMates = owner.seat ? (await podRoster(db, owner.seat.podId)).filter((mate) => mate.memberId !== owner.member.id) : [];
  if (podMates.length === 0) {
    await interaction.reply(NOBODY_TO_REPORT);
    return;
  }
  await interaction.reply({
    content: '**Report a member.** Who is this about? Only staff see a report.',
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(REPORT_WHO)
          .setPlaceholder('Choose a pod-mate')
          .addOptions(podMates.map((mate) => ({ label: mate.nickname, value: String(mate.memberId) }))),
      ),
    ],
    flags: MessageFlags.Ephemeral,
  });
}

/** Step two: ask which of that person's voice notes it is about. */
export async function handleReportWho(interaction: StringSelectMenuInteraction<'cached'>, db: Db, now: Date): Promise<void> {
  const owner = await deskOwner(db, interaction.channelId, interaction.user.id);
  const reportedId = Number(interaction.values[0]);
  const reported = owner?.seat
    ? (await podRoster(db, owner.seat.podId)).find((mate) => mate.memberId === reportedId && mate.memberId !== owner.member.id)
    : undefined;
  if (!owner?.seat || !owner.member.roomChannelId || !reported) {
    await interaction.update({ content: NOBODY_TO_REPORT.content, components: [] });
    return;
  }
  const notes = await recentNotesHeard(db, reportedId, owner.member.roomChannelId, NOTES_OFFERED);
  await interaction.update({
    content: `Which of **${reported.nickname}**’s voice notes is this about? Staff will be able to listen to it.`,
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(`${REPORT_NOTE_PREFIX}${reportedId}`)
          .setPlaceholder('Choose a voice note')
          .addOptions([
            ...notes.map((note) => ({
              label: `${ago(note.sentAt, now)} · ${formatDuration(note.seconds)}`,
              value: String(note.noteId),
            })),
            { label: 'No particular message', value: NO_NOTE },
          ]),
      ),
    ],
  });
}

/** Step three: an optional few words, then the report is sent. */
export async function handleReportNote(interaction: StringSelectMenuInteraction<'cached'>): Promise<void> {
  const reportedId = interaction.customId.slice(REPORT_NOTE_PREFIX.length);
  const choice = interaction.values[0] ?? NO_NOTE;
  await interaction.showModal(
    new ModalBuilder()
      .setCustomId(`${REPORT_FORM_PREFIX}${reportedId}:${choice}`)
      .setTitle('Report a member')
      .addLabelComponents(
        new LabelBuilder()
          .setLabel('What happened?')
          .setDescription('Optional. Only staff read this.')
          .setTextInputComponent(
            new TextInputBuilder()
              .setCustomId('details')
              .setStyle(TextInputStyle.Paragraph)
              .setMaxLength(MAX_DETAILS)
              .setRequired(false),
          ),
      ),
  );
}

const STATUS_WORDS: Record<ReportStatus, string> = {
  open: 'Open',
  warned: 'Warned',
  removed: 'Removed from their pod',
  kicked: 'Removed from the server',
  dismissed: 'Dismissed',
};

function actionButtons(report: Report) {
  // A warning leaves the report open to a later removal; removing or dismissing closes it.
  if (report.status !== 'open' && report.status !== 'warned') return [];
  const button = (action: string, label: string, style: ButtonStyle) =>
    new ButtonBuilder().setCustomId(`${REPORT_ACT_PREFIX}${report.reportId}:${action}`).setLabel(label).setStyle(style);
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      ...(report.status === 'open' ? [button('warn', 'Warn', ButtonStyle.Primary)] : []),
      button('remove', 'Remove from pod', ButtonStyle.Danger),
      button('kick', 'Remove from server', ButtonStyle.Danger),
      button('dismiss', 'Dismiss', ButtonStyle.Secondary),
    ),
  ];
}

/** The report as staff see it in the reports channel. */
/** "1 earlier report", "2 warnings": a count with its word. */
const counted = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** What staff should know about a member's past before acting: counts, in one line. Empty if there is nothing. */
function historyLine(history: { reports: number; warnings: number }, removals: number): string {
  if (history.reports === 0 && removals === 0) return '';
  return [
    counted(history.reports, 'earlier report'),
    counted(history.warnings, 'warning'),
    ...(removals > 0 ? [`removed from a pod ${removals === 1 ? 'once' : `${removals} times`}`] : []),
  ].join(' · ');
}

// How many earlier reports are listed on a card, and how much of each one's words.
const PAST_SHOWN = 5;
const PAST_WORDS = 80;

async function reportCard(db: Db, report: Report) {
  const [reporter, reported, name, history, past] = await Promise.all([
    memberById(db, report.reporterId),
    memberById(db, report.reportedId),
    podName(db, report.podId),
    reportHistory(db, report.reportedId, report.reportId),
    earlierReports(db, report.reportedId, report.reportId, PAST_SHOWN),
  ]);
  const before = historyLine(history, reported?.removals ?? 0);
  const outcome =
    report.status === 'removed'
      ? reported?.removed
        ? 'They had been removed from a pod before, so they will not be placed in a pod again.'
        : 'This was their first removal, so they are back in the waiting room and will be placed in a different pod.'
      : null;
  const lines = [
    `**Report #${report.reportId}** · ${STATUS_WORDS[report.status]}${report.handledBy ? ` by <@${report.handledBy}>` : ''}`,
    podTitle(name),
    `**${reporter?.nickname ?? 'A member'}** reported **${reported?.nickname ?? 'a member'}**${reported?.host ? ', who is the host' : ''}.`,
    ...(report.details ? [`> ${report.details.replace(/\n/g, '\n> ')}`] : []),
    report.noteId ? 'The voice note it is about is posted below.' : 'No particular message was chosen.',
    ...(outcome ? [outcome] : []),
    // What came before is on the card itself, so nobody has to go looking for it.
    ...(before
      ? [
          `**Before this:** ${before}`,
          ...past.map((earlier) => {
            const words = earlier.details.replace(/\s+/g, ' ').trim();
            const quoted = words ? ` · "${words.length > PAST_WORDS ? `${words.slice(0, PAST_WORDS)}…` : words}"` : '';
            const result = earlier.warned && earlier.status !== 'warned' ? `Warned, then ${STATUS_WORDS[earlier.status].toLowerCase()}` : STATUS_WORDS[earlier.status];
            return `- #${earlier.reportId} · ${earlier.createdAt.toISOString().slice(0, 10)} · ${result}${quoted}`;
          }),
        ]
      : ['This is the first report about them.']),
  ];
  return { content: lines.join('\n'), components: actionButtons(report), allowedMentions: { parse: [] } };
}

/** The form was submitted: save the report and post it, with the voice note, where staff will see it. */
export async function handleReportForm(interaction: ModalSubmitInteraction<'cached'>, db: Db): Promise<void> {
  const owner = await deskOwner(db, interaction.channelId, interaction.user.id);
  if (!owner) {
    await interaction.reply(NOT_YOUR_DESK);
    return;
  }
  const [who, choice] = interaction.customId.slice(REPORT_FORM_PREFIX.length).split(':');
  const reportedId = Number(who);
  // The pod may have changed while the form was open, so check the person is still a pod-mate.
  const reported = owner.seat
    ? (await podRoster(db, owner.seat.podId)).find((mate) => mate.memberId === reportedId && mate.memberId !== owner.member.id)
    : undefined;
  if (!owner.seat || !owner.member.roomChannelId || !reported) {
    await interaction.reply(NOBODY_TO_REPORT);
    return;
  }
  // The note must be one this person really sent to the reporter in this pod.
  const heard = await recentNotesHeard(db, reportedId, owner.member.roomChannelId, NOTES_OFFERED);
  const note = heard.find((candidate) => String(candidate.noteId) === choice);
  const thanks = 'Thank you. Staff have your report and will look into it.';
  // The form was opened from the list of notes, so the thanks takes that list's place.
  if (interaction.isFromMessage()) await interaction.update({ content: thanks, components: [] });
  else await interaction.reply({ content: thanks, flags: MessageFlags.Ephemeral });

  const { guild } = interaction;
  const report = await addReport(db, {
    reporterId: owner.member.id,
    reportedId,
    podId: owner.seat.podId,
    noteId: note?.noteId ?? null,
    details: interaction.fields.getTextInputValue('details').trim(),
  });
  const { reportsChannelId } = await getGuildSettings(db, guild.id);
  const channel = await fetchRoom(guild, reportsChannelId);
  if (!channel) {
    await notifyStaff(guild, db, `Report #${report.reportId} was made, but there is no reports channel. Run \`/pilot setup\` again.`);
    return;
  }
  const card = await channel.send(await reportCard(db, report));
  await setReportCard(db, report.reportId, card.id);
  // The staff channel gets a pointer, and is told at once if this person has a history.
  const before = historyLine(await reportHistory(db, reportedId, report.reportId), (await memberById(db, reportedId))?.removals ?? 0);
  await notifyStaff(
    guild,
    db,
    `**New report #${report.reportId}** about **${reported.nickname}** is in <#${channel.id}>.` +
      (before ? ` They have a history: ${before}.` : ''),
  );

  if (!note) return;
  // The audio is copied into the reports channel, so it is still there if the pod's rooms go.
  try {
    const room = await fetchRoom(guild, owner.member.roomChannelId);
    const info = room && noteInfo(await room.messages.fetch(note.messageId));
    if (!info) throw new Error('the note is no longer in the room');
    await sendVoiceNote(
      channel,
      { username: `${reported.nickname} · report #${report.reportId}`, avatarURL: avatarUrl(reported.avatar) },
      { data: await download(info.url), durationSeconds: info.durationSeconds, waveform: info.waveform },
    );
  } catch (error) {
    await channel.send(`The voice note for report #${report.reportId} could not be copied here: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const REPORTER_TOLD: Record<Exclude<ReportStatus, 'open'>, string> = {
  warned: 'Staff have reviewed your report and acted on it. Thank you for telling us.',
  removed: 'Staff have reviewed your report and acted on it. Thank you for telling us.',
  kicked: 'Staff have reviewed your report and acted on it. Thank you for telling us.',
  dismissed: 'Staff have reviewed your report. No action was needed this time, but thank you for telling us.',
};

const WARNING =
  '**A note from staff.** Someone in your pod reported your behaviour, and staff agree it broke the rules. ' +
  'Please read the rules again. Another report may mean losing your place.';

/** Tell a member something at their front desk, with a mention so they are notified. */
async function tellMember(guild: Guild, db: Db, memberId: number, text: string): Promise<void> {
  const member = await memberById(db, memberId);
  await tellAtDesk(guild, db, member?.deskChannelId ?? null, text);
}

/** Staff pressed Warn, Remove from pod, Remove from server or Dismiss on a report. */
export async function handleReportAction(interaction: ButtonInteraction<'cached'>, db: Db, now: Date): Promise<void> {
  if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
    await interaction.reply({ content: 'Only staff can settle a report.', flags: MessageFlags.Ephemeral });
    return;
  }
  const [id, action] = interaction.customId.slice(REPORT_ACT_PREFIX.length).split(':');
  const status = ({ warn: 'warned', remove: 'removed', kick: 'kicked', dismiss: 'dismissed' } as const)[action ?? ''];
  const reportId = Number(id);
  const { guild } = interaction;
  const reported = await memberById(db, (await getReport(db, reportId))?.reportedId ?? 0);
  if (reported?.host && (status === 'removed' || status === 'kicked')) {
    await interaction.reply({
      content: `**${reported.nickname}** is the host, not a member, so nothing was changed. \`/pilot host off\` takes them out of every pod, or dismiss the report.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (status === 'kicked' && reported) {
    // Checked before anything is recorded, so a report is never marked as acted on when it was not.
    const problem = await kickProblem(guild, reported.userId);
    if (problem) {
      await interaction.reply({ content: `${problem} Nothing was changed.`, flags: MessageFlags.Ephemeral });
      return;
    }
  }
  if (!status || !(await settleReport(db, reportId, status, interaction.user.id, now))) {
    await interaction.reply({ content: 'That report has already been settled.', flags: MessageFlags.Ephemeral });
    return;
  }
  // Removing someone refills their seat, which can take a while, so acknowledge first.
  await interaction.deferUpdate();
  const report = await getReport(db, reportId);
  if (!report) return;

  if (status === 'warned') await tellMember(guild, db, report.reportedId, WARNING);
  if (status === 'removed' || status === 'kicked') {
    // The two are kept apart from now on: never placed in the same pod, and never hearing each other.
    await addBlock(db, report.reporterId, report.reportedId);
    await removeFromPod(guild, db, report.reportedId, now, { final: status === 'kicked' });
  }
  await tellMember(guild, db, report.reporterId, REPORTER_TOLD[status]);
  await interaction.editReply(await reportCard(db, report));
  if (status === 'kicked' && reported) {
    const problem = await kickFromServer(guild, reported.userId);
    if (problem) {
      await interaction.followUp({
        content: `${problem} They are out of their pod, but still in the server.`,
        flags: MessageFlags.Ephemeral,
      });
    }
  }
}
