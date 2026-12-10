import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Guild } from 'discord.js';
import type { Db } from './db/client.js';
import {
  claimPendingNotes,
  claimPendingRecaps,
  copiesOf,
  noteToTranscribe,
  saveRecap,
  saveTranscript,
  startTranscribing,
} from './db/store.js';
import { loadNote } from './history.js';
import { deliverRecap, transcriptSaved } from './transcripts.js';

/**
 * The transcriber's way in. A separate program, which staff run, writes out voice notes and
 * writes each pod's recap. It has no way to be called from outside, so it calls the bot:
 * it asks which notes are waiting, fetches each one's audio, and sends back the words.
 *
 * Every request but the health check must carry the secret token as `Authorization: Bearer …`.
 * The token is set in the bot's environment and is never written anywhere else.
 */

export interface ApiOptions {
  /** The secret every request must carry. */
  token: string;
  db: Db;
  /** The server with this id, if the bot is in it. */
  guildOf: (guildId: string) => Guild | undefined;
  now?: () => Date;
}

const MAX_BODY_BYTES = 64 * 1024;
const MAX_TRANSCRIPT = 5000;
const MAX_RECAP = 1500;
const DEFAULT_NOTES = 10;
const MAX_NOTES = 25;

class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// Compared by digest, so the time it takes says nothing about how much of a guess was right.
const digest = (text: string) => createHash('sha256').update(text).digest();

function authorized(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization ?? '';
  return header.startsWith('Bearer ') && timingSafeEqual(digest(header.slice('Bearer '.length)), digest(token));
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Refusal(413, 'That is more than this accepts in one request.');
    chunks.push(chunk as Buffer);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Reported below.
  }
  throw new Refusal(400, 'Send a JSON object.');
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

const textOf = (body: Record<string, unknown>, limit: number): string => {
  if (typeof body.text !== 'string') throw new Refusal(400, 'Give the words as "text".');
  const text = body.text.trim();
  if (text.length > limit) throw new Refusal(400, `"text" can be at most ${limit} characters.`);
  return text;
};

async function route(request: IncomingMessage, response: ServerResponse, options: ApiOptions): Promise<void> {
  const { db, guildOf } = options;
  const now = options.now?.() ?? new Date();
  const url = new URL(request.url ?? '/', 'http://bot');
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method ?? 'GET';

  // The host checks this to see that the bot is up. It says nothing else.
  if (method === 'GET' && path === '/health') return sendJson(response, 200, { ok: true });
  if (!authorized(request, options.token)) throw new Refusal(401, 'This needs the token, as "Authorization: Bearer …".');

  // Notes waiting to be written out. Each is held for ten minutes, so asking again does not hand out the same ones.
  if (method === 'GET' && path === '/v1/notes/pending') {
    const asked = Number(url.searchParams.get('limit') ?? DEFAULT_NOTES);
    const limit = Number.isInteger(asked) ? Math.min(Math.max(asked, 1), MAX_NOTES) : DEFAULT_NOTES;
    // Transcribing starts, for each server, the first time the transcriber asks. Notes from before then are left alone.
    await startTranscribing(db, now);
    const notes = await claimPendingNotes(db, limit, now);
    return sendJson(response, 200, {
      notes: notes.map((note) => ({
        id: note.id,
        pod: note.podId,
        podNumber: note.podName,
        by: note.nickname,
        seconds: note.seconds,
        sentAt: note.sentAt.toISOString(),
        audio: `/v1/notes/${note.id}/audio`,
      })),
    });
  }

  const noteMatch = /^\/v1\/notes\/(\d+)\/(audio|transcript)$/.exec(path);
  if (noteMatch) {
    const noteId = Number(noteMatch[1]);
    const note = await noteToTranscribe(db, noteId);
    if (!note) throw new Refusal(404, 'There is no such note.');

    // One note's audio: an Ogg file with Opus sound, as Discord records voice notes.
    if (method === 'GET' && noteMatch[2] === 'audio') {
      const guild = guildOf(note.guildId);
      const audio = guild ? await loadNote(guild, await copiesOf(db, noteId)) : null;
      if (!audio) {
        // Every copy of it has gone from Discord, so it can never be written out. It is not offered again.
        await saveTranscript(db, noteId, null, now);
        throw new Refusal(404, 'The audio of that note is no longer in Discord. It will not be offered again.');
      }
      response.writeHead(200, { 'content-type': 'audio/ogg', 'content-length': audio.data.length });
      response.end(audio.data);
      return;
    }

    // The words of one note. Sending them twice is harmless. An empty text means nothing was said.
    if (method === 'POST' && noteMatch[2] === 'transcript') {
      const podId = await saveTranscript(db, noteId, textOf(await readJson(request), MAX_TRANSCRIPT), now);
      if (podId !== undefined) await transcriptSaved(db, podId, now);
      return sendJson(response, 200, { ok: true });
    }
  }

  // Recaps that are wanted: for each pod, what it has said since its last recap.
  if (method === 'GET' && path === '/v1/recaps/pending') {
    const recaps = await claimPendingRecaps(db, now);
    return sendJson(response, 200, {
      recaps: recaps.map((recap) => ({
        pod: recap.podId,
        podNumber: recap.podName,
        previous: recap.previous,
        upto: recap.upto,
        notes: recap.notes.map((note) => ({ by: note.nickname, sentAt: note.sentAt.toISOString(), text: note.text })),
      })),
    });
  }

  // One pod's recap. `upto` is the number that came with the request for it.
  const recapMatch = /^\/v1\/pods\/(\d+)\/recap$/.exec(path);
  if (method === 'POST' && recapMatch) {
    const body = await readJson(request);
    const text = textOf(body, MAX_RECAP);
    if (!text) throw new Refusal(400, 'A recap needs some words.');
    if (typeof body.upto !== 'number' || !Number.isInteger(body.upto)) throw new Refusal(400, 'Give "upto", the number that came with the request for this recap.');
    const saved = await saveRecap(db, Number(recapMatch[1]), text, body.upto, now);
    if (!saved) throw new Refusal(404, 'There is no such open pod.');
    const guild = guildOf(saved.guildId);
    if (guild) await deliverRecap(guild, db, saved.desks, text);
    return sendJson(response, 200, { ok: true, shownTo: saved.desks.length });
  }

  throw new Refusal(404, 'There is nothing at that address.');
}

/** The API as a server, ready to be told which port to listen on. */
export function createApi(options: ApiOptions): Server {
  return createServer((request, response) => {
    route(request, response, options).catch((error: unknown) => {
      if (error instanceof Refusal) return sendJson(response, error.status, { error: error.message });
      console.error('The transcriber API failed on a request:', error);
      if (!response.headersSent) sendJson(response, 500, { error: 'Something went wrong on the bot’s side.' });
      else response.end();
    });
  });
}
