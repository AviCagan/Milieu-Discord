import { ChannelType, MessageFlags, type Guild, type GuildMember, type Message } from 'discord.js';

/**
 * A stand-in for a Discord server, just detailed enough to drive the bot's own logic in tests.
 * It records what the bot posts, so a test can check what each member would have seen.
 */

export interface Posted {
  id: string;
  content: string;
  /** Set when the message was posted through a webhook, i.e. as a relayed voice note. */
  via?: { username: string; avatarURL: string; voiceNote: boolean };
  pinned: boolean;
  deleted: boolean;
  reactions: string[];
  /** The labels of the buttons under the message. */
  buttons: string[];
  /** The labels of the choices in a drop-down list under the message. */
  options: string[];
}

/** The labels of the choices in the drop-down lists in a message's rows of components. */
export function optionLabels(components: unknown): string[] {
  if (!Array.isArray(components)) return [];
  return components.flatMap((row: { toJSON?: () => unknown }) => {
    const plain = (row.toJSON ? row.toJSON() : row) as { components?: { type: number; options?: { label: string }[] }[] };
    return (plain.components ?? []).flatMap((part) => (part.type === 3 ? (part.options ?? []).map((option) => option.label) : []));
  });
}

/** The labels of the buttons in a message's rows of components. */
export function buttonLabels(components: unknown): string[] {
  if (!Array.isArray(components)) return [];
  return components.flatMap((row: { toJSON?: () => unknown }) => {
    const plain = (row.toJSON ? row.toJSON() : row) as { components?: { type: number; label?: string }[] };
    return (plain.components ?? []).flatMap((part) => (part.type === 2 && part.label ? [part.label] : []));
  });
}

let nextId = 1000;
const newId = () => String((nextId += 1));

export class FakeRoom {
  readonly id = newId();
  readonly posts: Posted[] = [];
  /** The bot, as the room sees it. */
  get client() {
    return { user: { id: this.server.botId } };
  }
  /** Messages people posted here, so the bot can look one up again (a recorded prompt, say). */
  readonly fromPeople = new Map<string, Message>();
  deleted = false;
  private hook: { owner: { id: string }; token: string; send: (payload: Record<string, unknown>) => Promise<Posted> } | null =
    null;

  constructor(
    private readonly server: FakeServer,
    readonly parentId: string | null,
    readonly overwrites: unknown[],
    public name = 'channel',
    /** A text channel unless told otherwise. */
    readonly type: ChannelType = ChannelType.GuildText,
  ) {}

  private post(content: string, via?: Posted['via'], buttons: string[] = [], options: string[] = []): Posted {
    const posted: Posted = { id: newId(), content, pinned: false, deleted: false, reactions: [], buttons, options, ...(via ? { via } : {}) };
    this.posts.push(posted);
    return posted;
  }

  private handle(posted: Posted) {
    return {
      id: posted.id,
      pin: async () => void (posted.pinned = true),
      delete: async () => void (posted.deleted = true),
    };
  }

  /** What a member would currently see in this room. */
  get visible(): Posted[] {
    return this.posts.filter((posted) => !posted.deleted);
  }

  /** Make an invite link to this channel, as Discord does when the bot is allowed to. */
  createInvite = async () => {
    if (!this.server.canCreateInvites) throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
    const code = `room${this.id}`;
    const invite = { code, url: `https://discord.gg/${code}`, maxAge: 0, maxUses: 0, temporary: false, channelId: this.id };
    this.server.invites.push(invite);
    return invite;
  };

  send = async (message: string | { content?: string; components?: unknown }) =>
    typeof message === 'string'
      ? this.handle(this.post(message))
      : this.handle(this.post(message.content ?? '', undefined, buttonLabels(message.components), optionLabels(message.components)));

  messages = {
    edit: async (id: string, message: { content: string; components?: unknown }) => {
      const posted = this.posts.find((candidate) => candidate.id === id && !candidate.deleted);
      if (!posted) throw new Error('Unknown Message');
      posted.content = message.content;
      if (message.components !== undefined) {
        posted.buttons = buttonLabels(message.components);
        posted.options = optionLabels(message.components);
      }
      return this.handle(posted);
    },
    delete: async (id: string) => {
      const posted = this.posts.find((candidate) => candidate.id === id);
      if (posted) posted.deleted = true;
    },
    react: async (id: string, emoji: string) => {
      this.posts.find((candidate) => candidate.id === id)?.reactions.push(emoji);
    },
    fetch: async (query: string | { limit: number }) => {
      // A relayed voice note can be fetched again by id, as when staff are sent the note a report is about.
      const relayed = typeof query === 'string' ? this.posts.find((posted) => posted.id === query && !posted.deleted) : undefined;
      if (relayed) {
        const voice = relayed.via?.voiceNote ?? false;
        return {
          id: relayed.id,
          flags: { has: (flag: number) => voice && flag === MessageFlags.IsVoiceMessage },
          attachments: {
            first: () =>
              voice ? { url: 'data:audio/ogg;base64,T2dnUw==', name: 'voice-message.ogg', duration: 10, waveform: 'AAAA' } : undefined,
          },
        } as unknown as Message;
      }
      if (typeof query !== 'string') {
        const botPosts = this.visible.map((posted): [string, Message] => [
          posted.id,
          {
            id: posted.id,
            author: { id: this.server.botId, bot: true },
            webhookId: posted.via ? 'webhook' : null,
            content: posted.content,
            createdTimestamp: 0,
            flags: { has: () => false },
            delete: async () => void (posted.deleted = true),
          } as unknown as Message,
        ]);
        // Messages that have been removed are no longer listed.
        const stillThere = [...this.fromPeople].filter(([, message]) => !(message as unknown as { removed?: boolean }).removed);
        return new Map([...stillThere, ...botPosts]);
      }
      const found = this.fromPeople.get(query);
      if (!found) throw new Error('Unknown Message');
      return found;
    },
  };

  /** The channel's description, which Discord calls its topic. */
  topic: string | null = null;

  setName = async (name: string) => {
    this.name = name;
    return this;
  };

  edit = async (changes: { name?: string; topic?: string | null }) => {
    if (changes.name !== undefined) this.name = changes.name;
    if (changes.topic !== undefined) this.topic = changes.topic;
    return this;
  };

  fetchWebhooks = async () => ({ find: () => this.hook ?? undefined });

  /** Delete this room's webhook behind the bot's back, as staff tidying up integrations might. */
  breakWebhook(): void {
    if (!this.hook) return;
    this.hook.send = async () => {
      throw new Error('Unknown Webhook');
    };
    this.hook = null;
  }

  createWebhook = async () => {
    this.hook = {
      owner: { id: this.server.botId },
      token: 'in-memory-only',
      send: async (payload) =>
        this.post('', {
          username: String(payload.username),
          avatarURL: String(payload.avatarURL),
          voiceNote: payload.flags === MessageFlags.IsVoiceMessage,
        }),
    };
    return this.hook;
  };

  delete = async () => {
    this.deleted = true;
    this.server.channels.delete(this.id);
  };

  isTextBased = () => true;
}

class FakeCategory {
  readonly type = ChannelType.GuildCategory;
  readonly id = newId();
  constructor(
    private readonly server: FakeServer,
    readonly name: string,
  ) {}
  readonly parentId = null;
  get children() {
    const size = [...this.server.channels.values()].filter(
      (channel) => channel instanceof FakeRoom && channel.parentId === this.id,
    ).length;
    return { cache: { size } };
  }
  delete = async () => {
    this.server.channels.delete(this.id);
  };
}

export class FakeServer {
  readonly id = `server-${newId()}`;
  readonly botId = 'bot';
  readonly channels = new Map<string, FakeRoom | FakeCategory>();
  readonly people = new Map<string, { admin: boolean; bot: boolean; roles: Set<string> }>();
  /** Roles the bot has made, by id. */
  readonly roles = new Map<string, string>();
  /** The names of the server's AutoMod rules. */
  readonly automodRules = new Set<string>();
  /** People the bot is not allowed to remove from the server, as when its role is below theirs. */
  readonly unkickable = new Set<string>();
  /** Everyone the bot has removed from the server. */
  readonly kicked: string[] = [];
  /** When each person joined the server. */
  readonly joinedAt = new Map<string, Date>();
  /** Every direct message the bot has sent. */
  readonly dms: { userId: string; content: string }[] = [];
  /** People who do not accept direct messages from the server's members. */
  readonly dmsClosed = new Set<string>();
  /** Set while Discord is refusing new direct messages because the bot is opening them too fast. */
  dmsTooFast = false;
  /** Whether the bot has the Create Invite permission. */
  canCreateInvites = false;
  /** People who are in another server with the bot, so it can still message them after they leave this one. */
  readonly sharesAnotherServer = new Set<string>();
  /** The server's invite links. */
  readonly invites: { code: string; url: string; maxAge: number; maxUses: number; temporary: boolean; channelId: string | null }[] = [];

  /** A channel made by hand, such as the staff channel. */
  addRoom(): FakeRoom {
    const room = new FakeRoom(this, null, []);
    this.channels.set(room.id, room);
    return room;
  }

  room(id: string | null | undefined): FakeRoom {
    const channel = id ? this.channels.get(id) : undefined;
    if (!(channel instanceof FakeRoom)) throw new Error(`No room ${id}`);
    return channel;
  }

  /** The names of the roles this person holds. */
  rolesOf(userId: string): string[] {
    return [...(this.people.get(userId)?.roles ?? [])].map((id) => this.roles.get(id) ?? id);
  }

  /** Every channel of this name that still exists. */
  named(name: string): FakeRoom[] {
    return [...this.channels.values()].filter(
      (channel): channel is FakeRoom => channel instanceof FakeRoom && channel.name === name,
    );
  }

  get categories(): FakeCategory[] {
    return [...this.channels.values()].filter((channel): channel is FakeCategory => channel instanceof FakeCategory);
  }

  get guild(): Guild {
    const server = this;
    const guild = {
      id: this.id,
      name: 'Test server',
      client: {
        user: { id: this.botId },
        users: {
          // A direct message by account id. Discord only lets a bot message someone who shares a
          // server with it, so once a person has left this one it fails, unless they share another.
          send: async (userId: string, message: string | { content: string }) => {
            const reachable = server.people.has(userId) || server.sharesAnotherServer.has(userId);
            if (!reachable || server.dmsClosed.has(userId)) {
              throw Object.assign(new Error('Cannot send messages to this user'), { code: 50007 });
            }
            server.dms.push({ userId, content: typeof message === 'string' ? message : message.content });
          },
        },
      },
      vanityURLCode: null,
      invites: {
        fetch: async () => new Map(server.invites.map((invite) => [invite.code, invite])),
      },
      roles: {
        everyone: { id: 'everyone' },
        fetch: async (id: string) =>
          server.roles.has(id)
            ? {
                id,
                name: server.roles.get(id),
                delete: async () => {
                  server.roles.delete(id);
                  for (const person of server.people.values()) person.roles.delete(id);
                },
              }
            : null,
        create: async (options: { name: string }) => {
          const id = newId();
          server.roles.set(id, options.name);
          return { id, name: options.name };
        },
      },
      channels: {
        cache: { find: (test: (channel: unknown) => boolean) => [...server.channels.values()].find(test) },
        // One channel when asked by id, every channel otherwise, as Discord does.
        fetch: async (id?: string) => {
          if (id === undefined) return new Map(server.channels);
          const channel = server.channels.get(id);
          if (!channel) throw new Error('Unknown Channel');
          return channel;
        },
        create: async (options: { name: string; type: ChannelType; parent?: string; topic?: string; permissionOverwrites: unknown[] }) => {
          const channel =
            options.type === ChannelType.GuildCategory
              ? new FakeCategory(server, options.name)
              : new FakeRoom(server, options.parent ?? null, options.permissionOverwrites, options.name, options.type);
          if (channel instanceof FakeRoom && options.topic !== undefined) channel.topic = options.topic;
          server.channels.set(channel.id, channel);
          return channel;
        },
      },
      autoModerationRules: {
        fetch: async () =>
          new Map([...server.automodRules].map((name) => [name, { name, delete: async () => void server.automodRules.delete(name) }])),
      },
      members: {
        // One member when asked by id, everyone otherwise, as Discord does.
        fetch: async (userId?: string) =>
          userId
            ? server.member(userId)
            : new Map([...server.people.keys()].map((id) => [id, server.member(id)])),
      },
    };
    return guild as unknown as Guild;
  }

  join(userId: string, options: { admin?: boolean; bot?: boolean; at?: Date } = {}): GuildMember {
    this.people.set(userId, { admin: options.admin ?? false, bot: options.bot ?? false, roles: new Set() });
    this.joinedAt.set(userId, options.at ?? new Date());
    return this.member(userId);
  }

  member(userId: string): GuildMember {
    const person = this.people.get(userId);
    // The error Discord gives for someone who is not in the server.
    if (!person) throw Object.assign(new Error(`Unknown Member: ${userId}`), { code: 10007 });
    return {
      id: userId,
      guild: this.guild,
      user: { bot: person.bot },
      joinedTimestamp: this.joinedAt.get(userId)?.getTime() ?? null,
      // A direct message. The codes are the ones Discord gives for each refusal.
      send: async (content: string) => {
        if (this.dmsTooFast) throw Object.assign(new Error('You are opening direct messages too fast.'), { code: 40003 });
        if (this.dmsClosed.has(userId)) throw Object.assign(new Error('Cannot send messages to this user'), { code: 50007 });
        this.dms.push({ userId, content });
      },
      permissions: { has: () => person.admin },
      roles: {
        add: async (roleId: string) => void person.roles.add(roleId),
        remove: async (roleId: string) => void person.roles.delete(roleId),
      },
      kickable: !person.admin && !this.unkickable.has(userId),
      // Discord then tells the bot the person left; a test passes that on with `handleLeave`.
      kick: async () => {
        this.people.delete(userId);
        this.kicked.push(userId);
      },
    } as unknown as GuildMember;
  }

  /**
   * A message a member posts in a room. `voiceSeconds` makes it a voice note of that length,
   * and `at` sets when it was sent, so a test can move through days without waiting.
   */
  message(
    userId: string,
    room: FakeRoom,
    options: { voiceSeconds?: number; at?: Date; brokenAudio?: boolean } = {},
  ): Message & { removed: boolean } {
    const voice = options.voiceSeconds !== undefined;
    const createdAt = options.at ?? new Date();
    const message = {
      id: newId(),
      removed: false,
      inGuild: () => true,
      author: { id: userId, bot: false },
      webhookId: null,
      channelId: room.id,
      channel: room,
      guildId: this.id,
      guild: this.guild,
      createdAt,
      createdTimestamp: createdAt.getTime(),
      flags: { has: (flag: number) => voice && flag === MessageFlags.IsVoiceMessage },
      attachments: {
        first: () =>
          voice
            ? // A data: URL, so fetching the audio needs no network. The broken one is refused at once.
              {
                url: options.brokenAudio ? 'http://127.0.0.1:9/voice-message.ogg' : 'data:audio/ogg;base64,T2dnUw==',
                name: 'voice-message.ogg',
                duration: options.voiceSeconds,
                waveform: 'AAAA',
              }
            : undefined,
      },
      delete: async () => void (message.removed = true),
    };
    room.fromPeople.set(message.id, message as unknown as Message);
    return message as unknown as Message & { removed: boolean };
  }
}
