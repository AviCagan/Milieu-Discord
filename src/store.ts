import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { RelayMode } from './config.js';

/** One member's private copy of the pod. Only that member and the bot can see it. */
export interface Room {
  channelId: string;
  memberId: string;
  podName: string;
  avatarUrl: string;
}

export interface Pod {
  guildId: string;
  categoryId: string;
  rooms: Room[];
  mode: RelayMode;
  ageRestricted: boolean;
  automodRuleId: string | null;
}

/** Where one copy of a voice note lives. */
export interface NoteCopy {
  channelId: string;
  messageId: string;
}

const MAX_LINKED_NOTES = 500;

export class Store {
  private pods = new Map<string, Pod>();
  // Every copy of a note, the sender's original included, keyed by each copy's message id.
  private links = new Map<string, NoteCopy[]>();
  private linkOrder: NoteCopy[][] = [];

  /** Pass null to keep everything in memory (tests). */
  constructor(private readonly file: string | null) {
    if (!file) return;
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as { pods?: Pod[] };
      for (const pod of saved.pods ?? []) this.pods.set(pod.guildId, pod);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  getPod(guildId: string): Pod | undefined {
    return this.pods.get(guildId);
  }

  setPod(pod: Pod): void {
    this.pods.set(pod.guildId, pod);
    this.save();
  }

  deletePod(guildId: string): void {
    this.pods.delete(guildId);
    this.save();
  }

  findRoom(channelId: string): { pod: Pod; room: Room } | undefined {
    for (const pod of this.pods.values()) {
      const room = pod.rooms.find((candidate) => candidate.channelId === channelId);
      if (room) return { pod, room };
    }
    return undefined;
  }

  /** Remember that these messages are the same note, so a reaction on one can reach the rest. */
  linkNote(copies: NoteCopy[]): void {
    for (const copy of copies) this.links.set(copy.messageId, copies);
    this.linkOrder.push(copies);
    while (this.linkOrder.length > MAX_LINKED_NOTES) {
      for (const copy of this.linkOrder.shift() ?? []) this.links.delete(copy.messageId);
    }
  }

  /** The other copies of the note this message belongs to. */
  otherCopies(messageId: string): NoteCopy[] {
    return (this.links.get(messageId) ?? []).filter((copy) => copy.messageId !== messageId);
  }

  private save(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ pods: [...this.pods.values()] }, null, 2));
    renameSync(tmp, this.file);
  }
}
