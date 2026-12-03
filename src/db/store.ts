import type { AgeRecipe, GenderRecipe, PlannedPod } from '../matching.js';
import { mergeSettings, type Gender, type Settings } from '../settings.js';
import type { Db, Row } from './client.js';

export interface Member {
  id: number;
  guildId: string;
  userId: string;
  roomChannelId: string | null;
  podName: string | null;
  avatar: number | null;
  gender: Gender | null;
  ageBand: number | null;
  interests: string[] | null;
  signedUp: boolean;
}

interface MemberRow extends Row {
  id: number;
  guild_id: string;
  user_id: string;
  room_channel_id: string | null;
  pod_name: string | null;
  avatar: number | null;
  gender: Gender | null;
  age_band: number | null;
  interests: string[] | null;
  signed_up_at: Date | null;
}

const toMember = (row: MemberRow): Member => ({
  id: row.id,
  guildId: row.guild_id,
  userId: row.user_id,
  roomChannelId: row.room_channel_id,
  podName: row.pod_name,
  avatar: row.avatar,
  gender: row.gender,
  ageBand: row.age_band,
  interests: row.interests,
  signedUp: row.signed_up_at !== null,
});

// ---- Settings ----

export interface GuildSettings {
  staffChannelId: string | null;
  settings: Settings;
  lastDigestOn: string | null;
}

export async function getGuildSettings(db: Db, guildId: string): Promise<GuildSettings> {
  const [row] = await db.query<{ staff_channel_id: string | null; overrides: unknown; last_digest_on: string | null }>(
    'select staff_channel_id, overrides, last_digest_on from guild_settings where guild_id = $1',
    [guildId],
  );
  return {
    staffChannelId: row?.staff_channel_id ?? null,
    settings: mergeSettings(row?.overrides),
    lastDigestOn: row?.last_digest_on ?? null,
  };
}

export async function setStaffChannel(db: Db, guildId: string, channelId: string): Promise<void> {
  await db.query(
    `insert into guild_settings (guild_id, staff_channel_id) values ($1, $2)
     on conflict (guild_id) do update set staff_channel_id = excluded.staff_channel_id`,
    [guildId, channelId],
  );
}

/** Save changed settings on top of whatever was saved before. */
export async function saveSettings(db: Db, guildId: string, changes: Partial<Settings>): Promise<void> {
  await db.query(
    `insert into guild_settings (guild_id, overrides) values ($1, $2::jsonb)
     on conflict (guild_id) do update set overrides = guild_settings.overrides || excluded.overrides`,
    [guildId, JSON.stringify(changes)],
  );
}

export async function setLastDigestOn(db: Db, guildId: string, day: string): Promise<void> {
  await db.query('update guild_settings set last_digest_on = $2 where guild_id = $1', [guildId, day]);
}

export async function guildsWithStaffChannel(db: Db): Promise<string[]> {
  const rows = await db.query<{ guild_id: string }>(
    'select guild_id from guild_settings where staff_channel_id is not null',
  );
  return rows.map((row) => row.guild_id);
}

// ---- Members ----

/** The member's record, created on first sight. Coming back after leaving clears the "left" mark. */
export async function ensureMember(db: Db, guildId: string, userId: string): Promise<Member> {
  const [row] = await db.query<MemberRow>(
    `insert into members (guild_id, user_id) values ($1, $2)
     on conflict (guild_id, user_id) do update set left_at = null
     returning *`,
    [guildId, userId],
  );
  if (!row) throw new Error('Could not create the member record.');
  return toMember(row);
}

export async function memberByRoom(db: Db, channelId: string): Promise<Member | undefined> {
  const [row] = await db.query<MemberRow>('select * from members where room_channel_id = $1', [channelId]);
  return row && toMember(row);
}

export async function memberByUser(db: Db, guildId: string, userId: string): Promise<Member | undefined> {
  const [row] = await db.query<MemberRow>('select * from members where guild_id = $1 and user_id = $2', [
    guildId,
    userId,
  ]);
  return row && toMember(row);
}

export async function setRoom(db: Db, memberId: number, channelId: string | null): Promise<void> {
  await db.query('update members set room_channel_id = $2 where id = $1', [memberId, channelId]);
}

export interface IntakeAnswers {
  podName: string;
  avatar: number;
  gender: Gender;
  ageBand: number;
  interests: string[];
}

/** Save the sign-up form. Returns false if another member already has that pod name. */
export async function completeIntake(db: Db, member: Member, answers: IntakeAnswers): Promise<boolean> {
  const rows = await db.query(
    `update members set
       pod_name = $3, avatar = $4, gender = $5, age_band = $6, interests = $7::jsonb,
       adult_confirmed_at = now(), signed_up_at = now()
     where id = $1 and not exists (
       select 1 from members other
       where other.guild_id = $2 and lower(other.pod_name) = lower($3) and other.id <> $1
     )
     returning id`,
    [
      member.id,
      member.guildId,
      answers.podName,
      answers.avatar,
      answers.gender,
      answers.ageBand,
      JSON.stringify(answers.interests),
    ],
  );
  return rows.length === 1;
}

export async function setAvatar(db: Db, memberId: number, avatar: number): Promise<void> {
  await db.query('update members set avatar = $2 where id = $1', [memberId, avatar]);
}

export async function markLeft(db: Db, memberId: number): Promise<void> {
  await db.query('update members set left_at = now(), room_channel_id = null where id = $1', [memberId]);
}

/** Signed up, still in the server and not in a pod, earliest sign-up first. */
export async function waitingMembers(db: Db, guildId: string): Promise<Member[]> {
  const rows = await db.query<MemberRow>(
    `select m.* from members m
     where m.guild_id = $1 and m.signed_up_at is not null and m.left_at is null
       and not exists (select 1 from seats s where s.member_id = m.id and s.left_at is null)
     order by m.signed_up_at, m.id`,
    [guildId],
  );
  return rows.map(toMember);
}

export interface Counts {
  signedUp: number;
  waiting: number;
  seated: number;
  pods: number;
}

export async function counts(db: Db, guildId: string): Promise<Counts> {
  const [row] = await db.query<{ signed_up: number; seated: number; pods: number }>(
    `select
       (select count(*)::int from members where guild_id = $1 and signed_up_at is not null and left_at is null) as signed_up,
       (select count(*)::int from seats s join pods p on p.id = s.pod_id
          where p.guild_id = $1 and s.left_at is null) as seated,
       (select count(*)::int from pods where guild_id = $1 and closed_at is null) as pods`,
    [guildId],
  );
  const signedUp = row?.signed_up ?? 0;
  const seated = row?.seated ?? 0;
  return { signedUp, seated, waiting: signedUp - seated, pods: row?.pods ?? 0 };
}

// ---- Pods and seats ----

export interface CreatedPod {
  podId: number;
  genderRecipe: GenderRecipe;
  ageRecipe: AgeRecipe;
  memberIds: number[];
}

/** Save the matcher's plan. Call inside a transaction so a half-made pod never exists. */
export async function createPods(tx: Db, guildId: string, planned: PlannedPod[]): Promise<CreatedPod[]> {
  const created: CreatedPod[] = [];
  for (const pod of planned) {
    const [row] = await tx.query<{ id: number }>(
      'insert into pods (guild_id, gender_recipe, age_recipe) values ($1, $2, $3) returning id',
      [guildId, pod.genderRecipe, pod.ageRecipe],
    );
    if (!row) throw new Error('Could not create a pod.');
    for (const member of pod.members) {
      await tx.query('insert into seats (pod_id, member_id) values ($1, $2)', [row.id, member.id]);
    }
    created.push({
      podId: row.id,
      genderRecipe: pod.genderRecipe,
      ageRecipe: pod.ageRecipe,
      memberIds: pod.members.map((member) => member.id),
    });
  }
  return created;
}

export async function openSeat(db: Db, memberId: number): Promise<{ seatId: number; podId: number } | undefined> {
  const [row] = await db.query<{ id: number; pod_id: number }>(
    'select id, pod_id from seats where member_id = $1 and left_at is null',
    [memberId],
  );
  return row && { seatId: row.id, podId: row.pod_id };
}

/** End a member's seat. Returns the pod they were in, if any. */
export async function endSeat(db: Db, memberId: number, reason: string): Promise<number | undefined> {
  const [row] = await db.query<{ pod_id: number }>(
    `update seats set left_at = now(), left_reason = $2
     where member_id = $1 and left_at is null returning pod_id`,
    [memberId, reason],
  );
  return row?.pod_id;
}

/** Everyone currently seated in a pod, in the order they joined. */
export interface PodMate {
  seatId: number;
  memberId: number;
  podName: string;
  avatar: number;
  roomChannelId: string | null;
  cardMessageId: string | null;
  lastNoteAt: Date | null;
}

export async function podRoster(db: Db, podId: number): Promise<PodMate[]> {
  const rows = await db.query<{
    seat_id: number;
    member_id: number;
    pod_name: string;
    avatar: number;
    room_channel_id: string | null;
    card_message_id: string | null;
    last_note_at: Date | string | null;
  }>(
    `select s.id as seat_id, m.id as member_id, m.pod_name, m.avatar, m.room_channel_id, s.card_message_id,
       (select max(n.sent_at) from notes n where n.seat_id = s.id) as last_note_at
     from seats s join members m on m.id = s.member_id
     where s.pod_id = $1 and s.left_at is null
     order by s.joined_at, s.id`,
    [podId],
  );
  return rows.map((row) => ({
    seatId: row.seat_id,
    memberId: row.member_id,
    podName: row.pod_name,
    avatar: row.avatar,
    roomChannelId: row.room_channel_id,
    cardMessageId: row.card_message_id,
    lastNoteAt: row.last_note_at === null ? null : new Date(row.last_note_at),
  }));
}

export async function setCardMessage(db: Db, seatId: number, messageId: string): Promise<void> {
  await db.query('update seats set card_message_id = $2 where id = $1', [seatId, messageId]);
}

// ---- Notes ----

export interface NoteCopy {
  channelId: string;
  messageId: string;
}

/** One row per voice note, plus where each copy of it lives (the sender's original included). */
export async function recordNote(
  db: Db,
  note: { podId: number; seatId: number; memberId: number; seconds: number; failed: number; sentAt: Date },
  copies: NoteCopy[],
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx.query<{ id: number }>(
      `insert into notes (pod_id, seat_id, member_id, seconds, delivered, failed, sent_at)
       values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [note.podId, note.seatId, note.memberId, note.seconds, copies.length - 1, note.failed, note.sentAt],
    );
    if (!row) throw new Error('Could not record the note.');
    for (const copy of copies) {
      await tx.query('insert into note_copies (message_id, note_id, channel_id) values ($1, $2, $3)', [
        copy.messageId,
        row.id,
        copy.channelId,
      ]);
    }
  });
}

/** The other copies of the note this message belongs to. */
export async function otherCopies(db: Db, messageId: string): Promise<NoteCopy[]> {
  const rows = await db.query<{ channel_id: string; message_id: string }>(
    `select c.channel_id, c.message_id from note_copies c
     where c.note_id = (select note_id from note_copies where message_id = $1) and c.message_id <> $1`,
    [messageId],
  );
  return rows.map((row) => ({ channelId: row.channel_id, messageId: row.message_id }));
}

// ---- Surveys ----

export async function saveAnswer(
  db: Db,
  answer: { memberId: number; survey: string; period: number; question: string; value: number },
): Promise<void> {
  await db.query(
    `insert into answers (member_id, survey, period, question, value) values ($1, $2, $3, $4, $5)
     on conflict (member_id, survey, period, question)
     do update set value = excluded.value, answered_at = now()`,
    [answer.memberId, answer.survey, answer.period, answer.question, answer.value],
  );
}

// ---- Digest ----

export interface PodActivity {
  podId: number;
  genderRecipe: GenderRecipe;
  ageRecipe: AgeRecipe;
  seated: number;
  notesLastDay: number;
  secondsLastDay: number;
  activeLastDay: number;
  activeLast3Days: number;
  activeLast7Days: number;
  lastNoteAt: Date | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Per-pod activity as of `now`. "Active" counts currently seated members who sent a note in the window. */
export async function podActivity(db: Db, guildId: string, now: Date): Promise<PodActivity[]> {
  const since = (days: number) => new Date(now.getTime() - days * DAY_MS);
  const active = (param: string) =>
    `(select count(distinct n.member_id)::int from notes n
        join seats s on s.id = n.seat_id and s.left_at is null
        where n.pod_id = p.id and n.sent_at > ${param})`;
  const rows = await db.query<{
    id: number;
    gender_recipe: GenderRecipe;
    age_recipe: AgeRecipe;
    seated: number;
    notes_1d: number;
    seconds_1d: number;
    active_1d: number;
    active_3d: number;
    active_7d: number;
    last_note_at: Date | string | null;
  }>(
    `select p.id, p.gender_recipe, p.age_recipe,
       (select count(*)::int from seats s where s.pod_id = p.id and s.left_at is null) as seated,
       (select count(*)::int from notes n where n.pod_id = p.id and n.sent_at > $2) as notes_1d,
       (select coalesce(sum(n.seconds), 0)::float8 from notes n where n.pod_id = p.id and n.sent_at > $2) as seconds_1d,
       ${active('$2')} as active_1d,
       ${active('$3')} as active_3d,
       ${active('$4')} as active_7d,
       (select max(n.sent_at) from notes n where n.pod_id = p.id) as last_note_at
     from pods p where p.guild_id = $1 and p.closed_at is null order by p.id`,
    [guildId, since(1), since(3), since(7)],
  );
  return rows.map((row) => ({
    podId: row.id,
    genderRecipe: row.gender_recipe,
    ageRecipe: row.age_recipe,
    seated: row.seated,
    notesLastDay: row.notes_1d,
    secondsLastDay: Number(row.seconds_1d),
    activeLastDay: row.active_1d,
    activeLast3Days: row.active_3d,
    activeLast7Days: row.active_7d,
    lastNoteAt: row.last_note_at === null ? null : new Date(row.last_note_at),
  }));
}
