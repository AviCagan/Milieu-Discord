import type { ButtonInteraction, ModalSubmitInteraction } from 'discord.js';
import type { Db } from '../../src/db/client.js';
import { memberByUser, saveSettings, setFrontChannels, setReportsChannel, setStaffChannel } from '../../src/db/store.js';
import { handleIntakeForm, intakeMessage } from '../../src/intake.js';
import { createFrontChannels, createStaffChannel } from '../../src/rooms.js';
import type { FakeRoom, FakeServer } from './discord.js';

/** What the three story tests share: a server that has been set up, and people signing up in it. */

export interface Stage {
  server: FakeServer;
  db: Db;
  staff: FakeRoom;
  /** The staff-only channel where reports from members arrive. */
  reports: FakeRoom;
  /** The shared channel with the sign-up button. */
  intake: FakeRoom;
  about: FakeRoom;
}

/** Do what `/pilot setup` does: a staff channel, the two shared channels, the sign-up button and the reports channel. */
export async function setUp(server: FakeServer, db: Db, settings: { podSize: number; podsOpenAt: number }): Promise<Stage> {
  const staff = server.addRoom();
  await setStaffChannel(db, server.id, staff.id);
  await saveSettings(db, server.id, settings);
  const front = await createFrontChannels(server.guild);
  await front.intake.send(intakeMessage());
  await setFrontChannels(db, server.id, front.intake.id, front.about.id);
  const reports = await createStaffChannel(server.guild, 'reports');
  await setReportsChannel(db, server.id, reports.id);
  return {
    server,
    db,
    staff,
    reports: server.room(reports.id),
    intake: server.room(front.intake.id),
    about: server.room(front.about.id),
  };
}

export interface Form {
  nickname: string;
  gender: 'man' | 'woman' | 'other';
  adult?: boolean;
  /** The person's Discord username, which their nickname must not give away. */
  discordName?: string;
}

/** Fill in and submit the sign-up form as this person. Returns what they were told. */
export async function signUp(stage: Stage, userId: string, form: Form): Promise<string> {
  const { server, db, intake } = stage;
  let told = '';
  const say = async (message: string | { content: string }) => void (told = typeof message === 'string' ? message : message.content);
  await handleIntakeForm(
    {
      channelId: intake.id,
      user: { id: userId, ...(form.discordName ? { username: form.discordName } : {}) },
      member: server.member(userId),
      guildId: server.id,
      guild: server.guild,
      fields: {
        getCheckbox: () => form.adult ?? true,
        getStringSelectValues: (id: string) => ({ gender: [form.gender], age: ['1'], interests: ['Music', 'Books'] })[id] ?? [],
        getTextInputValue: () => form.nickname,
      },
      deferReply: async () => undefined,
      editReply: say,
      reply: say,
    } as unknown as ModalSubmitInteraction<'cached'>,
    db,
  );
  return told;
}

/** A member's pod room, where voice notes are sent and heard. */
export async function podRoomOf(stage: Stage, userId: string): Promise<FakeRoom> {
  return stage.server.room((await memberByUser(stage.db, stage.server.id, userId))?.roomChannelId);
}

/** A member's front desk, where the bot speaks to them alone. */
export async function deskOf(stage: Stage, userId: string): Promise<FakeRoom> {
  return stage.server.room((await memberByUser(stage.db, stage.server.id, userId))?.deskChannelId);
}

/** A button press at this member's front desk. Returns the last thing they were told, or the form they were shown. */
export async function press<T>(
  stage: Stage,
  userId: string,
  customId: string,
  handler: (interaction: ButtonInteraction<'cached'>, db: Db) => Promise<T>,
): Promise<{ told: string; components: number; choices: Choice[] }> {
  const desk = await deskOf(stage, userId);
  const seen = { told: '', components: 0, choices: [] as Choice[] };
  const say = async (message: string | { content?: string; components?: unknown[] }) => {
    seen.told = typeof message === 'string' ? message : (message.content ?? '');
    seen.components = typeof message === 'string' ? 0 : (message.components?.length ?? 0);
    seen.choices = typeof message === 'string' ? [] : choicesIn(message.components);
  };
  await handler(
    {
      customId,
      channelId: desk.id,
      user: { id: userId },
      member: stage.server.member(userId),
      guildId: stage.server.id,
      guild: stage.server.guild,
      reply: say,
      editReply: say,
      update: say,
      // A pop-up form: its title stands in for what the member was told.
      showModal: async (modal: { toJSON: () => { title: string; components: unknown[] } }) => {
        const form = modal.toJSON();
        seen.told = form.title;
        seen.components = form.components.length;
        seen.choices = choicesIn(form.components);
      },
      deferReply: async () => undefined,
      deferUpdate: async () => undefined,
    } as unknown as ButtonInteraction<'cached'>,
    stage.db,
  );
  return seen;
}

export interface Choice {
  label: string;
  value: string;
}

/** The options of the drop-down lists in a message or a pop-up form. */
export function choicesIn(components: unknown): Choice[] {
  const found: Choice[] = [];
  const walk = (part: unknown): void => {
    if (Array.isArray(part)) return part.forEach(walk);
    if (!part || typeof part !== 'object') return;
    const plain = ('toJSON' in part && typeof part.toJSON === 'function' ? part.toJSON() : part) as Record<string, unknown>;
    if (plain.type === 3 && Array.isArray(plain.options)) found.push(...(plain.options as Choice[]).map(({ label, value }) => ({ label, value })));
    walk(plain.components);
    walk(plain.component);
  };
  walk(components);
  return found;
}

export const lastPost = (room: FakeRoom) => room.visible.at(-1)?.content ?? '';
/** Everything the bot has posted in a room that is still showing, as one text. */
export const allPosts = (room: FakeRoom) => room.visible.map((post) => post.content).join('\n');
export const podCard = (room: FakeRoom) => room.visible.find((post) => post.content.startsWith('**Pod: '));
/** How many relayed voice notes are in a room. */
export const heard = (room: FakeRoom) => room.visible.filter((post) => post.via).length;
