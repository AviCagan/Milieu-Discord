import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  CheckboxBuilder,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  type ButtonInteraction,
  type MessageCreateOptions,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import type { Db } from './db/client.js';
import {
  completeIntake,
  counts,
  ensureMember,
  getGuildSettings,
  memberByDesk,
  memberByUser,
  saveAnswer,
  saveIntakeForm,
  setAvatar,
  setNicknameOffers,
  unavailableNicknames,
  type Member,
} from './db/store.js';
import { canTakePart, ensureRooms } from './members.js';
import { AVATARS, pickOffers } from './nicknames.js';
import { settlePods } from './placement.js';
import { serialQueue } from './queue.js';
import { fetchRoom } from './rooms.js';
import { AGE_BANDS, GENDERS, type Gender, type Settings } from './settings.js';
import { notifyStaff } from './staff.js';
import { PRIVACY_NOTE } from './wording.js';

// The number of sign-ups at which staff are reminded they can start varying pod size.
const VARY_SIZE_AT = 100;

export const INTAKE_START = 'intake:start';
export const INTAKE_FORM = 'intake:form';
/** A nickname button: the prefix is followed by the nickname itself. */
export const INTAKE_NICK_PREFIX = 'intake:nick:';
export const INTAKE_NICK_REFRESH = 'intake:nick-refresh';
export const INTAKE_AVATAR = 'intake:avatar';

/** How many times a person can ask for a different set of nicknames. */
export const MAX_REFRESHES = 3;
export const BASELINE_LONELY = 'survey:baseline:lonely';

const GENDER_LABELS: Record<Gender, string> = { man: 'Male', woman: 'Female', other: 'Other' };

// The UK Office for National Statistics loneliness question and its five answers.
const LONELY_ANSWERS = ['Never', 'Hardly ever', 'Occasionally', 'Some of the time', 'Often or always'] as const;

/** The sign-up message at the top of the shared rules-and-intake channel. */
export function intakeMessage(): MessageCreateOptions {
  return {
    content: [
      '**Join a pod.** A pod is a small group that talks only by voice note. ' +
        'Your pod never sees your Discord profile, only the nickname you choose.',
      '',
      'Press **Get started** to answer four quick questions and pick a nickname. Two private rooms then appear below: ' +
        'a waiting room that becomes your pod, and a front desk that is just you and the bot.',
      '',
      PRIVACY_NOTE,
    ].join('\n'),
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(INTAKE_START).setLabel('Get started').setStyle(ButtonStyle.Primary),
      ),
    ],
  };
}

function intakeModal(settings: Settings): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(INTAKE_FORM)
    .setTitle('Join a pod')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Gender')
        .setDescription('Used only to form pods. Never shown to your pod.')
        .setStringSelectMenuComponent(
          new StringSelectMenuBuilder()
            .setCustomId('gender')
            .setPlaceholder('Choose one')
            .addOptions(GENDERS.map((gender) => ({ label: GENDER_LABELS[gender], value: gender }))),
        ),
      new LabelBuilder()
        .setLabel('Age')
        .setDescription('Used only to form pods. Never shown to your pod.')
        .setStringSelectMenuComponent(
          new StringSelectMenuBuilder()
            .setCustomId('age')
            .setPlaceholder('Choose your age range')
            .addOptions(AGE_BANDS.map((band, index) => ({ label: band, value: String(index) }))),
        ),
      new LabelBuilder()
        .setLabel('Interests')
        .setDescription('Pick up to five.')
        .setStringSelectMenuComponent(
          new StringSelectMenuBuilder()
            .setCustomId('interests')
            .setPlaceholder('Choose a few')
            .setMinValues(1)
            .setMaxValues(Math.min(5, settings.interests.length))
            .addOptions(settings.interests.map((interest) => ({ label: interest, value: interest }))),
        ),
      new LabelBuilder()
        .setLabel('I am 18 or older')
        .setDescription('This pilot is for adults only.')
        .setCheckboxComponent(new CheckboxBuilder().setCustomId('adult')),
    );
}

const roomLinks = (member: Member) => `Your room is <#${member.roomChannelId}> and your front desk is <#${member.deskChannelId}>.`;

const STAFF_CANNOT_JOIN = {
  content:
    'Staff accounts cannot join a pod, because an administrator can see every room. Use a second, ordinary account to take part.',
  flags: MessageFlags.Ephemeral,
} as const;

// Names are handed out to one person at a time in each server, so two people signing up
// together are never shown the same one.
const offering = serialQueue();

/** Every name Discord shows for this person. A nickname must not lead back to any of them. */
function discordNamesOf(interaction: ButtonInteraction<'cached'> | ModalSubmitInteraction<'cached'>): string[] {
  return [
    interaction.user.username,
    interaction.user.globalName,
    interaction.member.nickname,
    interaction.member.displayName,
  ].filter((own): own is string => typeof own === 'string' && own.length > 0);
}

/**
 * Offer this person a new set of nicknames after the rounds in `kept`. Nothing in it is
 * taken, on offer to anyone else, or among the names they have already been shown.
 */
function offerRound(db: Db, member: Member, discordNames: string[], kept: string[][]): Promise<string[][]> {
  return offering(member.guildId, async () => {
    const seen = kept.flat();
    const offers = pickOffers([...(await unavailableNicknames(db, member.guildId)), ...seen], discordNames, Math.random);
    const rounds = [...kept, offers];
    await setNicknameOffers(db, member.id, rounds);
    return rounds;
  });
}

/** The last step of signing up: five nicknames as buttons, and a button for five others while any refreshes are left. */
function nicknameChoice(rounds: string[][], note?: string) {
  const current = rounds.at(-1) ?? [];
  const left = Math.max(0, MAX_REFRESHES - (rounds.length - 1));
  if (current.length === 0) {
    return { content: 'No nicknames are free at the moment. Please tell staff, then press **Get started** again.', components: [] };
  }
  const content = [
    ...(note ? [note] : []),
    '**Last step: pick your nickname.** It is the only name your pod sees, and nobody else can have the same one.',
    left > 0
      ? `Not keen on these? You can ask for five others ${left} more time${left === 1 ? '' : 's'}.`
      : 'These are your last five, so pick one of them.',
  ].join('\n');
  const names = new ActionRowBuilder<ButtonBuilder>().addComponents(
    current.map((name) => new ButtonBuilder().setCustomId(`${INTAKE_NICK_PREFIX}${name}`).setLabel(name).setStyle(ButtonStyle.Secondary)),
  );
  const refresh = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(INTAKE_NICK_REFRESH).setLabel(`Show five others (${left} left)`).setStyle(ButtonStyle.Primary),
  );
  return { content, components: left > 0 ? [names, refresh] : [names] };
}

/** Whether this person has answered the form and is now choosing a nickname. */
const isChoosingNickname = (member: Member | undefined): member is Member =>
  member !== undefined && !member.signedUp && !member.removed && member.gender !== null && member.nicknameOffers.length > 0;

/** "Get started" was pressed in the shared channel. Everything said back is visible only to that person. */
export async function handleIntakeStart(interaction: ButtonInteraction<'cached'>, db: Db): Promise<void> {
  if (!canTakePart(interaction.member)) {
    await interaction.reply(STAFF_CANNOT_JOIN);
    return;
  }
  const member = await memberByUser(db, interaction.guildId, interaction.user.id);
  if (member?.removed) {
    await interaction.reply({ content: 'Staff removed you from the pilot, so you cannot sign up again.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (member?.signedUp) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    // Looking the record up this way clears the mark that they had left the server, in case the
    // bot missed them coming back. Their rooms are put back, and they are placed like anyone else.
    await ensureMember(db, interaction.guildId, interaction.user.id);
    await ensureRooms(interaction.guild, db, member);
    await settlePods(interaction.guild, db);
    const current = await memberByUser(db, interaction.guildId, interaction.user.id);
    await interaction.editReply(`You are already signed up as **${member.nickname}**. ${current ? roomLinks(current) : ''}`);
    return;
  }
  // The questions are answered once. Coming back shows the same nicknames, with no refreshes regained.
  if (isChoosingNickname(member)) {
    await interaction.reply({ ...nicknameChoice(member.nicknameOffers), flags: MessageFlags.Ephemeral });
    return;
  }
  const { settings } = await getGuildSettings(db, interaction.guildId);
  await interaction.showModal(intakeModal(settings));
}

export async function handleIntakeForm(interaction: ModalSubmitInteraction<'cached'>, db: Db): Promise<void> {
  if (!canTakePart(interaction.member)) {
    await interaction.reply(STAFF_CANNOT_JOIN);
    return;
  }
  // Choosing nicknames to offer can take a moment, so the form is acknowledged first.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const { guild } = interaction;
  const { settings } = await getGuildSettings(db, guild.id);
  const retry = (problem: string) => interaction.editReply(`${problem} Press **Get started** to try again.`);

  const { fields } = interaction;
  if (!fields.getCheckbox('adult')) {
    await retry('This pilot is only for people aged 18 or older, so the box must be ticked to join.');
    return;
  }
  const gender = GENDERS.find((option) => option === fields.getStringSelectValues('gender')[0]);
  const ageBand = Number(fields.getStringSelectValues('age')[0]);
  // The list may have been edited while the form was open, so keep only choices that still exist.
  const interests = fields.getStringSelectValues('interests').filter((choice) => settings.interests.includes(choice));
  if (!gender || !Number.isInteger(ageBand) || !AGE_BANDS[ageBand] || interests.length === 0) {
    await retry('Something on the form did not come through.');
    return;
  }
  const record = await ensureMember(db, guild.id, interaction.user.id);
  if (record.removed) {
    await interaction.editReply('Staff removed you from the pilot, so you cannot sign up again.');
    return;
  }
  if (record.signedUp) {
    await interaction.editReply(`You are already signed up as **${record.nickname}**.`);
    return;
  }
  await saveIntakeForm(db, record.id, { gender, ageBand, interests });
  // Sending the form twice does not hand out a second set of nicknames.
  const rounds = record.nicknameOffers.length > 0 ? record.nicknameOffers : await offerRound(db, record, discordNamesOf(interaction), []);
  await interaction.editReply(nicknameChoice(rounds));
}

const START_AGAIN = { content: 'Press **Get started** to sign up.', components: [] };

/** "Show five others" was pressed: a new set of nicknames, while any refreshes are left. */
export async function handleNicknameRefresh(interaction: ButtonInteraction<'cached'>, db: Db): Promise<void> {
  const member = await memberByUser(db, interaction.guildId, interaction.user.id);
  if (!isChoosingNickname(member)) {
    await interaction.update(START_AGAIN);
    return;
  }
  const used = member.nicknameOffers.length - 1;
  const rounds =
    used >= MAX_REFRESHES
      ? member.nicknameOffers
      : await offerRound(db, member, discordNamesOf(interaction), member.nicknameOffers);
  await interaction.update(nicknameChoice(rounds));
}

/** A nickname was picked: the sign-up is complete, and the member's two rooms are made. */
export async function handleNicknamePick(interaction: ButtonInteraction<'cached'>, db: Db): Promise<void> {
  if (!canTakePart(interaction.member)) {
    await interaction.reply(STAFF_CANNOT_JOIN);
    return;
  }
  const { guild } = interaction;
  const record = await memberByUser(db, guild.id, interaction.user.id);
  if (record?.signedUp) {
    await interaction.update({ content: `You are already signed up as **${record.nickname}**.`, components: [] });
    return;
  }
  if (!isChoosingNickname(record) || record.gender === null || record.ageBand === null || record.interests === null) {
    await interaction.update(START_AGAIN);
    return;
  }
  const nickname = interaction.customId.slice(INTAKE_NICK_PREFIX.length);
  // Only a name from the set on screen now can be picked, not one from before a refresh.
  if (!record.nicknameOffers.at(-1)?.includes(nickname)) {
    await interaction.update(nicknameChoice(record.nicknameOffers, 'Those names have changed. These are your current ones.'));
    return;
  }
  // Making two rooms takes longer than Discord waits for an answer, so acknowledge first.
  await interaction.deferUpdate();
  const saved = await completeIntake(db, record, {
    nickname,
    avatar: record.id % AVATARS.length,
    gender: record.gender,
    ageBand: record.ageBand,
    interests: record.interests,
  });
  if (!saved) {
    // Someone else got it first, which staff renaming a member can cause. This set is replaced, at no cost.
    const rounds = await offerRound(db, record, discordNamesOf(interaction), record.nicknameOffers.slice(0, -1));
    await interaction.editReply(nicknameChoice(rounds, `**${nickname}** has just been taken.`));
    return;
  }

  const signedUp = await memberByUser(db, guild.id, interaction.user.id);
  if (!signedUp) throw new Error('The sign-up was saved but could not be read back.');
  await ensureRooms(guild, db, signedUp);
  const member = (await memberByUser(db, guild.id, interaction.user.id)) ?? signedUp;
  await interaction.editReply({ content: `You are in as **${nickname}**. ${roomLinks(member)}`, components: [] });

  // The last two questions wait at the front desk, where they stay until answered.
  const desk = await fetchRoom(guild, member.deskChannelId);
  await desk?.send({
    content: 'Pick the colour your pod sees beside your name.',
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(INTAKE_AVATAR)
          .setPlaceholder('Choose a colour')
          .addOptions(AVATARS.map((colour, index) => ({ label: colour, value: String(index) }))),
      ),
    ],
  });
  await desk?.send({
    content: `One question before your pod opens: **How often do you feel lonely?** ${PRIVACY_NOTE}`,
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(BASELINE_LONELY)
          .setPlaceholder('Choose one')
          .addOptions(LONELY_ANSWERS.map((answer, index) => ({ label: answer, value: String(index + 1) }))),
      ),
    ],
  });

  const totals = await counts(db, guild.id);
  await notifyStaff(guild, db, `Sign-up ${totals.signedUp}: **${nickname}**.`);
  if (totals.signedUp === VARY_SIZE_AT) {
    await notifyStaff(
      guild,
      db,
      `**${VARY_SIZE_AT} people have signed up.** Pods opened from now on can be a different size: change it with \`/pilot set pod_size\`.`,
    );
  }
  // The first pods open when the launch number is reached. After that a free seat is taken
  // straight away and a full waiting room becomes a pod. Every count updates.
  await settlePods(guild, db);
}

const NOT_YOUR_DESK = { content: 'Only the member this front desk belongs to can do that.', flags: MessageFlags.Ephemeral } as const;

async function deskMember(db: Db, channelId: string | null, userId: string): Promise<Member | undefined> {
  const member = channelId ? await memberByDesk(db, channelId) : undefined;
  return member?.userId === userId ? member : undefined;
}

export async function handleAvatarPick(interaction: StringSelectMenuInteraction<'cached'>, db: Db): Promise<void> {
  const member = await deskMember(db, interaction.channelId, interaction.user.id);
  const avatar = Number(interaction.values[0]);
  if (!member || !AVATARS[avatar]) {
    await interaction.reply(NOT_YOUR_DESK);
    return;
  }
  await setAvatar(db, member.id, avatar);
  await interaction.update({ content: `Your colour is ${AVATARS[avatar].toLowerCase()}.`, components: [] });
}

export async function handleBaselineAnswer(interaction: StringSelectMenuInteraction<'cached'>, db: Db): Promise<void> {
  const member = await deskMember(db, interaction.channelId, interaction.user.id);
  const value = Number(interaction.values[0]);
  if (!member || !Number.isInteger(value) || value < 1 || value > LONELY_ANSWERS.length) {
    await interaction.reply(NOT_YOUR_DESK);
    return;
  }
  // Scored 1 (never) to 5 (often or always).
  await saveAnswer(db, { memberId: member.id, survey: 'baseline', period: 0, question: 'lonely', value });
  await interaction.update({ content: 'Thank you. Your answer is saved.', components: [] });
}
