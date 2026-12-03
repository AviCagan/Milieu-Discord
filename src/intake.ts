import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  CheckboxBuilder,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  RadioGroupBuilder,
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
  memberByUser,
  saveAnswer,
  saveIntakeForm,
  setAvatar,
  setNicknameOffers,
  unavailableNicknames,
  type Member,
} from './db/store.js';
import { LONELY_OPTIONS } from './checkins.js';
import { canTakePart, ensureRooms } from './members.js';
import { AVATAR_COUNT, AVATAR_SHEET, COLOURS, PICTURES, avatarName, avatarOf, avatarParts, pickOffers } from './nicknames.js';
import { settlePods } from './placement.js';
import { serialQueue } from './queue.js';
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
/** The step where a profile picture and its colour are chosen. */
export const INTAKE_PICTURE = 'intake:picture';
export const INTAKE_COLOUR = 'intake:colour';
export const INTAKE_LOOK_DONE = 'intake:look-done';

/** How many times a person can ask for a different set of nicknames. */
export const MAX_REFRESHES = 3;

const GENDER_LABELS: Record<Gender, string> = { man: 'Male', woman: 'Female', other: 'Other' };

/** The sign-up message at the top of the shared rules-and-intake channel. */
export function intakeMessage(): MessageCreateOptions {
  return {
    content: [
      '**Join a pod.** A pod is a small group that talks only by voice note. ' +
        'Your pod never sees your Discord profile, only the nickname you choose.',
      '',
      'Press **Get started** to answer five quick questions, then pick a picture and a nickname. Two private rooms then appear below: ' +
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
        .setLabel('How often do you feel lonely?')
        .setDescription('Private. We ask again later, to see whether pods help.')
        .setRadioGroupComponent(
          new RadioGroupBuilder()
            .setCustomId('lonely')
            .setRequired(true)
            .addOptions(LONELY_OPTIONS.map((option) => ({ label: option.label, value: String(option.value) }))),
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

/** The step after the form: every picture and colour on one sheet, a list for each, and a button to go on. */
function lookChoice(avatar: number, withSheet: boolean) {
  const { picture, colour } = avatarParts(avatar);
  return {
    content: [
      '**Pick your picture.** It appears beside your voice notes, where a profile picture would be.',
      `Yours is **${avatarName(avatar)}** at the moment. Change the picture or the colour below, then go on to your nickname.`,
    ].join('\n'),
    // The sheet is sent once and stays on the message while the lists are used.
    ...(withSheet ? { files: [new AttachmentBuilder(AVATAR_SHEET, { name: 'pictures.png' })] } : {}),
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(INTAKE_PICTURE)
          .setPlaceholder('Picture')
          .addOptions(PICTURES.map((name, index) => ({ label: `${index + 1}  ${name}`, value: String(index), default: index === picture }))),
      ),
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(INTAKE_COLOUR)
          .setPlaceholder('Colour')
          .addOptions(COLOURS.map((name, index) => ({ label: name, value: String(index), default: index === colour }))),
      ),
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(INTAKE_LOOK_DONE).setLabel('Next: pick a nickname').setStyle(ButtonStyle.Primary),
      ),
    ],
  };
}

/** Whether this person has answered the form and not yet finished signing up. */
const isSigningUp = (member: Member | undefined): member is Member =>
  member !== undefined && !member.signedUp && !member.removed && member.gender !== null;

/** Whether they have also chosen a picture, and are now choosing a nickname. */
const isChoosingNickname = (member: Member | undefined): member is Member => isSigningUp(member) && member.nicknameOffers.length > 0;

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
  // The questions are answered once. Coming back picks up at the same step, with no refreshes regained.
  if (isSigningUp(member)) {
    const step = member.nicknameOffers.length > 0 ? nicknameChoice(member.nicknameOffers) : lookChoice(member.avatar ?? 0, true);
    await interaction.reply({ ...step, flags: MessageFlags.Ephemeral });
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
  // Saving the answers can take a moment, so the form is acknowledged first.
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
  const lonely = Number(fields.getRadioGroup('lonely', true));
  const lonelyAnswered = LONELY_OPTIONS.some((option) => option.value === lonely);
  if (!gender || !Number.isInteger(ageBand) || !AGE_BANDS[ageBand] || interests.length === 0 || !lonelyAnswered) {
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
  // Scored 1 (never) to 5 (often or always), the same as in the weekly check-in and the exit survey.
  await saveAnswer(db, { memberId: record.id, survey: 'baseline', period: 0, question: 'lonely', value: lonely });
  // Sending the form twice does not hand out a second set of nicknames.
  if (record.nicknameOffers.length > 0) {
    await interaction.editReply(nicknameChoice(record.nicknameOffers));
    return;
  }
  // Everyone starts with a picture chosen at random, which they can keep or change.
  const avatar = record.avatar ?? Math.floor(Math.random() * AVATAR_COUNT);
  if (record.avatar === null) await setAvatar(db, record.id, avatar);
  await interaction.editReply(lookChoice(avatar, true));
}

/** A picture or a colour was chosen from the lists: keep it, and show what they now have. */
export async function handleLookPick(interaction: StringSelectMenuInteraction<'cached'>, db: Db): Promise<void> {
  const member = await memberByUser(db, interaction.guildId, interaction.user.id);
  const choice = Number(interaction.values[0]);
  if (!isSigningUp(member) || !Number.isInteger(choice)) {
    await interaction.update({ ...START_AGAIN, attachments: [] });
    return;
  }
  const now = avatarParts(member.avatar ?? 0);
  const avatar =
    interaction.customId === INTAKE_PICTURE && PICTURES[choice] !== undefined
      ? avatarOf(choice, now.colour)
      : interaction.customId === INTAKE_COLOUR && COLOURS[choice] !== undefined
        ? avatarOf(now.picture, choice)
        : (member.avatar ?? 0);
  await setAvatar(db, member.id, avatar);
  await interaction.update(lookChoice(avatar, false));
}

/** "Next" was pressed under the picture: on to the nickname, which is the last step. */
export async function handleLookDone(interaction: ButtonInteraction<'cached'>, db: Db): Promise<void> {
  const member = await memberByUser(db, interaction.guildId, interaction.user.id);
  if (!isSigningUp(member)) {
    await interaction.update({ ...START_AGAIN, attachments: [] });
    return;
  }
  const rounds = member.nicknameOffers.length > 0 ? member.nicknameOffers : await offerRound(db, member, discordNamesOf(interaction), []);
  // The sheet of pictures has done its job, so it comes off the message.
  await interaction.update({ ...nicknameChoice(rounds), attachments: [] });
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
    avatar: record.avatar ?? record.id % AVATAR_COUNT,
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
