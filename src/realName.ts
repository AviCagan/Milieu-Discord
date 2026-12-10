import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type Guild,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { Db } from './db/client.js';
import { getGuildSettings, podRoster, setNickname, type Member } from './db/store.js';
import { deskOwner } from './desk.js';
import { ALL_NICKNAMES, cleanName } from './nicknames.js';
import { tellAtDesk } from './notify.js';
import { refreshPodCards } from './podCard.js';
import { fetchRoom } from './rooms.js';
import { notifyStaff } from './staff.js';
import { refreshWaitingRooms } from './waiting.js';

/**
 * People who signed up before names were typed have a made-up one, such as "Silver Goose".
 * They are asked, at their front desk, for the first name or nickname they go by. They can
 * change it once, from a made-up name to a real one; after that it is for staff to change.
 */

export const DESK_NAME = 'desk:name';
export const DESK_NAME_FORM = 'desk:name-form';

const MADE_UP = new Set(ALL_NICKNAMES.map((name) => name.toLowerCase()));

/** Whether this is one of the names people were given before they could type their own. */
export const isMadeUpName = (nickname: string | null): boolean => nickname !== null && MADE_UP.has(nickname.toLowerCase());

/** Ask a member at their front desk for the name they go by. Returns false if they could not be asked. */
export function askForName(guild: Guild, db: Db, member: Member): Promise<boolean> {
  return tellAtDesk(guild, db, member.deskChannelId, {
    content:
      `**One change for you.** Pods now use first names, because names like **${member.nickname}** were hard to tell apart. ` +
      'Press **Choose my name** and give the first name or nickname you go by. Nothing else changes: your pod stays as it is.',
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(DESK_NAME).setLabel('Choose my name').setStyle(ButtonStyle.Primary),
      ),
    ],
  });
}

const NOT_YOUR_DESK = { content: 'Only the member this front desk belongs to can do that.', flags: MessageFlags.Ephemeral } as const;
const alreadyNamed = (nickname: string | null) =>
  ({ content: `You already go by **${nickname}**. If it needs changing, ask staff.`, flags: MessageFlags.Ephemeral }) as const;

/** "Choose my name" was pressed at a front desk: the short form with only the name on it. */
export async function handleDeskNameStart(interaction: ButtonInteraction<'cached'>, db: Db): Promise<void> {
  const owner = await deskOwner(db, interaction.channelId, interaction.user.id);
  if (!owner) {
    await interaction.reply(NOT_YOUR_DESK);
    return;
  }
  if (!isMadeUpName(owner.member.nickname)) {
    await interaction.reply(alreadyNamed(owner.member.nickname));
    return;
  }
  await interaction.showModal(
    new ModalBuilder()
      .setCustomId(DESK_NAME_FORM)
      .setTitle('Your name')
      .addLabelComponents(
        new LabelBuilder()
          .setLabel('Your first name, or a nickname you go by')
          .setDescription('This is what your pod calls you from now on. Letters only.')
          .setTextInputComponent(new TextInputBuilder().setCustomId('name').setStyle(TextInputStyle.Short).setMinLength(2).setMaxLength(20).setRequired(true)),
      ),
  );
}

/** The name form was sent in from a front desk: the member goes by that name from now on. */
export async function handleDeskNameForm(interaction: ModalSubmitInteraction<'cached'>, db: Db): Promise<void> {
  const owner = await deskOwner(db, interaction.channelId, interaction.user.id);
  if (!owner) {
    await interaction.reply(NOT_YOUR_DESK);
    return;
  }
  const { member } = owner;
  if (!isMadeUpName(member.nickname)) {
    await interaction.reply(alreadyNamed(member.nickname));
    return;
  }
  // Updating the pod's cards can take a moment, so the form is acknowledged first.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const name = cleanName(interaction.fields.getTextInputValue('name'), interaction.user.username ? [interaction.user.username] : []);
  if ('problem' in name) {
    await interaction.editReply(`${name.problem} Press **Choose my name** to try another.`);
    return;
  }
  if (!(await setNickname(db, member, name.nickname))) {
    await interaction.editReply(
      `Someone here already goes by **${name.nickname}**. Press **Choose my name** and add an initial, like “${name.nickname} M”, or use a nickname.`,
    );
    return;
  }

  const { guild } = interaction;
  if (owner.seat) {
    const { settings } = await getGuildSettings(db, guild.id);
    await refreshPodCards(guild, db, owner.seat.podId, settings.noteCapSeconds);
    // Their pod is told, so nobody wonders who the new name is.
    for (const mate of await podRoster(db, owner.seat.podId)) {
      if (mate.memberId === member.id) continue;
      const room = await fetchRoom(guild, mate.roomChannelId);
      await room
        ?.send({ content: `**${member.nickname}** now goes by **${name.nickname}**.`, allowedMentions: { parse: [] } })
        .catch(() => undefined);
    }
  } else {
    await refreshWaitingRooms(guild, db);
  }
  await interaction.editReply(`From now on your pod knows you as **${name.nickname}**. Voice notes you have already sent keep the old name.`);
  await notifyStaff(guild, db, `**${member.nickname}** now goes by **${name.nickname}**.`);
}
