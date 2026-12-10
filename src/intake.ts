import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  RadioGroupBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type Guild,
  type MessageCreateOptions,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { Db } from './db/client.js';
import {
  completeIntake,
  counts,
  ensureMember,
  getGuildSettings,
  memberById,
  memberByUser,
  saveAnswer,
  saveIntakeForm,
  setAvatar,
  setHello,
  setNickname,
  setWaitingMessage,
  type Member,
} from './db/store.js';
import { LONELY_OPTIONS } from './checkins.js';
import { helloInvite } from './hello.js';
import { canTakePart, ensureRooms } from './members.js';
import { AVATAR_COUNT, AVATAR_SHEET, COLOURS, PICTURES, PICTURE_EMOJI, avatarOf, avatarParts, avatarStrip, cleanName } from './nicknames.js';
import { pinging } from './notify.js';
import { settlePods } from './placement.js';
import { fetchRoom } from './rooms.js';
import { AGE_BANDS, GENDERS, type Gender, type Settings } from './settings.js';
import { notifyStaff } from './staff.js';
import { TRANSCRIPT_NOTICE, transcriptsOn } from './transcripts.js';
import { INACTIVE_AFTER_DAYS, SIGN_UP_WITHIN_DAYS } from './waiting.js';
import { PRIVACY_NOTE } from './wording.js';

// The number of sign-ups at which staff are reminded they can start varying pod size.
const VARY_SIZE_AT = 100;

export const INTAKE_START = 'intake:start';
export const INTAKE_FORM = 'intake:form';
/** The button and the short form for choosing a different name, when the one typed cannot be used. */
export const INTAKE_NAME = 'intake:name';
export const INTAKE_NAME_FORM = 'intake:name-form';
/** A picture button and a colour button: each prefix is followed by the number of the one chosen. */
export const INTAKE_PICTURE_PREFIX = 'intake:picture:';
export const INTAKE_COLOUR_PREFIX = 'intake:colour:';
export const INTAKE_PICTURE_AGAIN = 'intake:picture-again';

const GENDER_LABELS: Record<Gender, string> = { man: 'Male', woman: 'Female', other: 'Other' };

/** What everyone is told before they sign up about staying in a pod. */
export const STAY_ACTIVE =
  `Pods are for people who take part. Anyone who has not signed up within ${SIGN_UP_WITHIN_DAYS} days of joining, ` +
  `or who goes ${INACTIVE_AFTER_DAYS} days without a voice note in their pod, is removed from the server. You are always welcome back.`;

/** The sign-up message at the top of the shared rules-and-intake channel. */
export function intakeMessage(): MessageCreateOptions {
  return {
    content: [
      '**Join a pod.** A pod is a small group that talks only by voice note. ' +
        'Your pod never sees your Discord profile, only the first name or nickname you give and the picture you pick.',
      '',
      'Press **Get started** to answer a few quick questions and pick a picture. Then you record one short voice note to say hello, ' +
        'and you are in: your pod hears it when you join. Two private rooms appear below: a waiting room that becomes your pod, ' +
        'and a front desk that is just you and the bot.',
      '',
      STAY_ACTIVE,
      '',
      // People are told before they record anything, if what they record is written out and kept.
      transcriptsOn() ? `${PRIVACY_NOTE} ${TRANSCRIPT_NOTICE}` : PRIVACY_NOTE,
    ].join('\n'),
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(INTAKE_START).setLabel('Get started').setStyle(ButtonStyle.Primary),
      ),
    ],
  };
}

const nameInput = () =>
  new LabelBuilder()
    .setLabel('Your first name, or a nickname you go by')
    .setDescription('This is what your pod calls you. Letters only.')
    .setTextInputComponent(new TextInputBuilder().setCustomId('name').setStyle(TextInputStyle.Short).setMinLength(2).setMaxLength(20).setRequired(true));

function intakeModal(settings: Settings): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(INTAKE_FORM)
    .setTitle('Join a pod')
    .addLabelComponents(
      nameInput(),
      new LabelBuilder()
        .setLabel('Age')
        .setDescription('You must be 18 or older to join. Used only to form pods, and never shown to your pod.')
        .setStringSelectMenuComponent(
          new StringSelectMenuBuilder()
            .setCustomId('age')
            .setPlaceholder('Choose your age range')
            .addOptions(AGE_BANDS.map((band, index) => ({ label: band, value: String(index) }))),
        ),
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
        .setLabel('Interests')
        .setDescription('Optional. Pick up to five.')
        .setStringSelectMenuComponent(
          new StringSelectMenuBuilder()
            .setCustomId('interests')
            .setPlaceholder('Choose a few, or leave empty')
            .setRequired(false)
            .setMinValues(0)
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
    );
}

/** The short form for a different name. */
const nameModal = () => new ModalBuilder().setCustomId(INTAKE_NAME_FORM).setTitle('Your name').addLabelComponents(nameInput());

/** Why the name typed cannot be used, with a button to try another. Everything else on the form is kept. */
function nameChoice(problem: string) {
  return {
    content: `${problem}\nYour other answers are saved. Press **Choose a name** to try another.`,
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(INTAKE_NAME).setLabel('Choose a name').setStyle(ButtonStyle.Primary),
      ),
    ],
  };
}

const roomLinks = (member: Member) => `Your room is <#${member.roomChannelId}> and your front desk is <#${member.deskChannelId}>.`;

const STAFF_CANNOT_JOIN = {
  content:
    'Staff accounts cannot join a pod, because an administrator can see every room. Use a second, ordinary account to take part.',
  flags: MessageFlags.Ephemeral,
} as const;

const HOST_CANNOT_JOIN = {
  content: 'You are hosting the pods here, so there is nothing for you to sign up for. Your rooms are under **Hosting**.',
  flags: MessageFlags.Ephemeral,
} as const;

const BUTTONS_PER_ROW = 5;

/** Lay buttons out in rows of five, which is as many as Discord allows in one row. */
function inRows(buttons: ButtonBuilder[]): ActionRowBuilder<ButtonBuilder>[] {
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let start = 0; start < buttons.length; start += BUTTONS_PER_ROW) {
    rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(start, start + BUTTONS_PER_ROW)));
  }
  return rows;
}

/** The step after the form: every picture on one sheet, and a button for each. */
function pictureChoice(withEmoji: boolean) {
  return {
    content: '**Pick your picture.** It appears beside your voice notes, where a profile picture would be. Tap one.',
    files: [new AttachmentBuilder(AVATAR_SHEET, { name: 'pictures.png' })],
    components: inRows(
      PICTURES.map((name, index) => {
        const button = new ButtonBuilder().setCustomId(`${INTAKE_PICTURE_PREFIX}${index}`).setLabel(name).setStyle(ButtonStyle.Secondary);
        const emoji = PICTURE_EMOJI[index];
        return withEmoji && emoji ? button.setEmoji(emoji) : button;
      }),
    ),
  };
}

/** Then the colour: the chosen picture shown in each one, and a button for each. */
function colourChoice(picture: number) {
  return {
    content: `**Now pick a colour for your ${PICTURES[picture]?.toLowerCase()}.** Tap one.`,
    files: [new AttachmentBuilder(avatarStrip(picture), { name: 'colours.png' })],
    components: inRows([
      ...COLOURS.map((name, index) =>
        new ButtonBuilder().setCustomId(`${INTAKE_COLOUR_PREFIX}${index}`).setLabel(name).setStyle(ButtonStyle.Secondary),
      ),
      new ButtonBuilder().setCustomId(INTAKE_PICTURE_AGAIN).setLabel('Change picture').setStyle(ButtonStyle.Primary),
    ]),
  };
}

/**
 * Show the pictures. The buttons carry an emoji each; if Discord refuses one, they are shown
 * again with names only, because signing up must not stop over a decoration.
 */
async function showPictures(send: (message: ReturnType<typeof pictureChoice>) => Promise<unknown>): Promise<void> {
  try {
    await send(pictureChoice(true));
  } catch (error) {
    console.error('Could not show the picture buttons with emoji, so they are shown without:', error);
    await send(pictureChoice(false));
  }
}

/** Whether this person has answered the form and not yet finished signing up. The host never signs up. */
const isSigningUp = (member: Member | undefined): member is Member =>
  member !== undefined && !member.signedUp && !member.removed && !member.host && member.gender !== null;

/**
 * Whether this person has done everything but record their hello: they have a name and a
 * room to record it in. The voice note they post there completes their sign-up.
 */
export const owesHello = (member: Member | undefined): boolean =>
  isSigningUp(member) && member.nickname !== null && member.roomChannelId !== null;

/** Where someone who owes only their hello is sent to record it. */
const recordHello = (member: Member) =>
  `**One last step.** Record a short voice note in <#${member.roomChannelId}> to say hello, and you are in. It tells you what to say.`;

/** "Get started" was pressed in the shared channel. Everything said back is visible only to that person. */
export async function handleIntakeStart(interaction: ButtonInteraction<'cached'>, db: Db): Promise<void> {
  if (!canTakePart(interaction.member)) {
    await interaction.reply(STAFF_CANNOT_JOIN);
    return;
  }
  const member = await memberByUser(db, interaction.guildId, interaction.user.id);
  if (member?.host) {
    await interaction.reply(HOST_CANNOT_JOIN);
    return;
  }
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
  // The questions are answered once. Coming back picks up at the step they had reached.
  if (isSigningUp(member)) {
    if (member.nickname === null) {
      await interaction.reply({ ...nameChoice('You still need a name.'), flags: MessageFlags.Ephemeral });
    } else if (member.roomChannelId !== null) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      // Their room is put back if it has gone, with the invitation to record in it.
      await interaction.editReply(recordHello(await roomForHello(interaction.guild, db, member)));
    } else {
      await showPictures((message) => interaction.reply({ ...message, flags: MessageFlags.Ephemeral }));
    }
    return;
  }
  const { settings } = await getGuildSettings(db, interaction.guildId);
  await interaction.showModal(intakeModal(settings));
}

/**
 * Keep the name someone typed, if it can be used and nobody here has it. Returns why not,
 * or null once it is theirs.
 */
async function takeName(db: Db, member: Member, raw: string, username: string): Promise<string | null> {
  const name = cleanName(raw, username ? [username] : []);
  if ('problem' in name) return name.problem;
  if (!(await setNickname(db, member, name.nickname))) {
    return `Someone here already goes by **${name.nickname}**. Add an initial, like “${name.nickname} M”, or use a nickname.`;
  }
  return null;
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
  const gender = GENDERS.find((option) => option === fields.getStringSelectValues('gender')[0]);
  const ageBand = Number(fields.getStringSelectValues('age')[0]);
  // Interests are optional. The list may have been edited while the form was open, so only choices that still exist are kept.
  const interests = fields.getStringSelectValues('interests').filter((choice) => settings.interests.includes(choice));
  const lonely = Number(fields.getRadioGroup('lonely', true));
  const lonelyAnswered = LONELY_OPTIONS.some((option) => option.value === lonely);
  if (!gender || !Number.isInteger(ageBand) || !AGE_BANDS[ageBand] || !lonelyAnswered) {
    await retry('Something on the form did not come through.');
    return;
  }
  const record = await ensureMember(db, guild.id, interaction.user.id);
  if (record.removed) {
    await interaction.editReply('Staff removed you from the pilot, so you cannot sign up again.');
    return;
  }
  // Made the host while the form was open.
  if (record.host) {
    await interaction.editReply(HOST_CANNOT_JOIN.content);
    return;
  }
  if (record.signedUp) {
    await interaction.editReply(`You are already signed up as **${record.nickname}**.`);
    return;
  }
  // Every age on the form is 18 or over, so choosing one is the confirmation that they are an adult.
  await saveIntakeForm(db, record.id, { gender, ageBand, interests });
  // Scored 1 (never) to 5 (often or always), the same as in the weekly check-in and the exit survey.
  await saveAnswer(db, { memberId: record.id, survey: 'baseline', period: 0, question: 'lonely', value: lonely });
  // A picture is set at random first, so nobody ends up without one whatever happens next.
  if (record.avatar === null) await setAvatar(db, record.id, Math.floor(Math.random() * AVATAR_COUNT));

  const problem = await takeName(db, record, fields.getTextInputValue('name'), interaction.user.username);
  if (problem) {
    await interaction.editReply(nameChoice(problem));
    return;
  }
  await showPictures((message) => interaction.editReply(message));
}

/** "Choose a name" was pressed: the short form with only the name on it. */
export async function handleNameStart(interaction: ButtonInteraction<'cached'>, db: Db): Promise<void> {
  const member = await memberByUser(db, interaction.guildId, interaction.user.id);
  if (!isSigningUp(member)) {
    await interaction.update(START_AGAIN);
    return;
  }
  await interaction.showModal(nameModal());
}

/** The short name form was sent in: on to the pictures if the name can be used. */
export async function handleNameForm(interaction: ModalSubmitInteraction<'cached'>, db: Db): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const member = await memberByUser(db, interaction.guildId, interaction.user.id);
  if (!isSigningUp(member)) {
    await interaction.editReply(START_AGAIN);
    return;
  }
  const problem = await takeName(db, member, interaction.fields.getTextInputValue('name'), interaction.user.username);
  if (problem) {
    await interaction.editReply(nameChoice(problem));
    return;
  }
  await showPictures((message) => interaction.editReply(message));
}

/** A picture was tapped: keep it, and ask for its colour. */
export async function handlePicturePick(interaction: ButtonInteraction<'cached'>, db: Db): Promise<void> {
  const member = await memberByUser(db, interaction.guildId, interaction.user.id);
  const picture = Number(interaction.customId.slice(INTAKE_PICTURE_PREFIX.length));
  if (!isSigningUp(member) || PICTURES[picture] === undefined) {
    await interaction.update({ ...START_AGAIN, attachments: [] });
    return;
  }
  await setAvatar(db, member.id, avatarOf(picture, avatarParts(member.avatar ?? 0).colour));
  // The sheet of pictures gives way to this one picture in each colour.
  await interaction.update({ ...colourChoice(picture), attachments: [] });
}

/** "Change picture" was tapped: back to the pictures. */
export async function handlePictureAgain(interaction: ButtonInteraction<'cached'>, db: Db): Promise<void> {
  const member = await memberByUser(db, interaction.guildId, interaction.user.id);
  if (!isSigningUp(member)) {
    await interaction.update({ ...START_AGAIN, attachments: [] });
    return;
  }
  await showPictures((message) => interaction.update({ ...message, attachments: [] }));
}

/**
 * Make sure someone who owes their hello has the room to record it in, with the invitation
 * posted there. Returns their record with the rooms on it.
 */
async function roomForHello(guild: Guild, db: Db, member: Member): Promise<Member> {
  const had = await fetchRoom(guild, member.roomChannelId);
  await ensureRooms(guild, db, member, undefined, true);
  const current = (await memberById(db, member.id)) ?? member;
  if (!had) {
    const { settings } = await getGuildSettings(db, guild.id);
    const room = await fetchRoom(guild, current.roomChannelId);
    // The mention takes them to the room, where the last step is waiting. Once they have signed
    // up, this same message becomes the waiting room's, so the room is not left with both.
    const posted = await room?.send(pinging(current.userId, helloInvite(settings))).catch((error) => {
      console.error('Could not post the hello invitation:', error);
      return null;
    });
    if (posted) await setWaitingMessage(db, current.id, posted.id);
  }
  return current;
}

/**
 * A colour was tapped: the picture is settled. Their two rooms are made, and the last step is
 * to record a hello in the first of them.
 */
export async function handleColourPick(interaction: ButtonInteraction<'cached'>, db: Db): Promise<void> {
  const member = await memberByUser(db, interaction.guildId, interaction.user.id);
  const colour = Number(interaction.customId.slice(INTAKE_COLOUR_PREFIX.length));
  if (!isSigningUp(member) || COLOURS[colour] === undefined) {
    await interaction.update({ ...START_AGAIN, attachments: [] });
    return;
  }
  if (member.nickname === null) {
    await interaction.update({ ...nameChoice('You still need a name.'), attachments: [] });
    return;
  }
  // Making two rooms takes longer than Discord waits for an answer, so acknowledge first.
  await interaction.deferUpdate();
  await setAvatar(db, member.id, avatarOf(avatarParts(member.avatar ?? 0).picture, colour));
  const ready = await roomForHello(interaction.guild, db, member);
  await interaction.editReply({ content: recordHello(ready), components: [], attachments: [] });
}

const START_AGAIN = { content: 'Press **Get started** to sign up.', components: [] };

/**
 * Complete a sign-up. `hello` is the voice note the person has just recorded in their room;
 * it is kept so each pod they join can be played it. Staff are told, and the person is placed.
 * Returns false if they could not be signed up, which means someone else took their name meanwhile.
 */
export async function finishSignUp(
  guild: Guild,
  db: Db,
  member: Member,
  hello: { channelId: string; messageId: string; seconds: number } | null,
): Promise<boolean> {
  if (member.nickname === null || member.gender === null || member.ageBand === null) return false;
  const saved = await completeIntake(db, member, {
    nickname: member.nickname,
    avatar: member.avatar ?? member.id % AVATAR_COUNT,
    gender: member.gender,
    ageBand: member.ageBand,
    interests: member.interests ?? [],
  });
  if (!saved) return false;
  if (hello) await setHello(db, member.id, hello);

  const signedUp = (await memberById(db, member.id)) ?? member;
  await ensureRooms(guild, db, signedUp);
  const totals = await counts(db, guild.id);
  await notifyStaff(guild, db, `Sign-up ${totals.signedUp}: **${member.nickname}**.`);
  if (totals.signedUp === VARY_SIZE_AT) {
    await notifyStaff(
      guild,
      db,
      `**${VARY_SIZE_AT} people have signed up.** Pods opened from now on can be a different size: change it with \`/pilot set pod_size\`.`,
    );
  }
  // The first pods open when the launch number is reached. After that a free seat is taken
  // straight away, and two people waiting start a pod. Every waiting room is brought up to date.
  await settlePods(guild, db);
  return true;
}
