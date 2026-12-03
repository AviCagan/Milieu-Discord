import type { AgeRecipe, GenderRecipe, PlannedPod } from '../matching.js';
import { mergeSettings, type Gender, type Settings } from '../settings.js';
import type { Db, Row } from './client.js';

export interface Member {
  id: number;
  guildId: string;
  userId: string;
  /** Their pod room: where voice notes are sent and heard. */
  roomChannelId: string | null;
  /** Their front desk: where the bot talks to them alone. */
  deskChannelId: string | null;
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
  desk_channel_id: string | null;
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
  deskChannelId: row.desk_channel_id,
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
  /** The shared channel at the top where people sign up and read the rules. */
  intakeChannelId: string | null;
  /** The shared channel that says what the project is. */
  aboutChannelId: string | null;
  settings: Settings;
  lastDigestOn: string | null;
}

export async function getGuildSettings(db: Db, guildId: string): Promise<GuildSettings> {
  const [row] = await db.query<{
    staff_channel_id: string | null;
    intake_channel_id: string | null;
    about_channel_id: string | null;
    overrides: unknown;
    last_digest_on: string | null;
  }>('select * from guild_settings where guild_id = $1', [guildId]);
  return {
    staffChannelId: row?.staff_channel_id ?? null,
    intakeChannelId: row?.intake_channel_id ?? null,
    aboutChannelId: row?.about_channel_id ?? null,
    settings: mergeSettings(row?.overrides),
    lastDigestOn: row?.last_digest_on ?? null,
  };
}

export async function setFrontChannels(db: Db, guildId: string, intakeId: string, aboutId: string): Promise<void> {
  await db.query('update guild_settings set intake_channel_id = $2, about_channel_id = $3 where guild_id = $1', [
    guildId,
    intakeId,
    aboutId,
  ]);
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

export async function memberByDesk(db: Db, channelId: string): Promise<Member | undefined> {
  const [row] = await db.query<MemberRow>('select * from members where desk_channel_id = $1', [channelId]);
  return row && toMember(row);
}

export async function setRoom(db: Db, memberId: number, channelId: string | null): Promise<void> {
  await db.query('update members set room_channel_id = $2 where id = $1', [memberId, channelId]);
}

export async function setDesk(db: Db, memberId: number, channelId: string | null): Promise<void> {
  await db.query('update members set desk_channel_id = $2 where id = $1', [memberId, channelId]);
}

/** Everyone who has signed up and is still in the server, for putting their rooms back if any are missing. */
export async function signedUpMembers(db: Db, guildId: string): Promise<Member[]> {
  const rows = await db.query<MemberRow>(
    'select * from members where guild_id = $1 and signed_up_at is not null and left_at is null order by id',
    [guildId],
  );
  return rows.map(toMember);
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
  await db.query(
    'update members set left_at = now(), room_channel_id = null, desk_channel_id = null where id = $1',
    [memberId],
  );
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
      'insert into pods (guild_id, gender_recipe, age_recipe, size) values ($1, $2, $3, $4) returning id',
      [guildId, pod.genderRecipe, pod.ageRecipe, pod.members.length],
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
  userId: string;
  podName: string;
  avatar: number;
  roomChannelId: string | null;
  deskChannelId: string | null;
  cardMessageId: string | null;
  lastNoteAt: Date | null;
  /** Set once the member has gone a week without a note. */
  inactive: boolean;
}

export async function podRoster(db: Db, podId: number): Promise<PodMate[]> {
  const rows = await db.query<{
    seat_id: number;
    member_id: number;
    user_id: string;
    pod_name: string;
    avatar: number;
    room_channel_id: string | null;
    desk_channel_id: string | null;
    card_message_id: string | null;
    last_note_at: Date | string | null;
    inactive: boolean;
  }>(
    `select s.id as seat_id, m.id as member_id, m.user_id, m.pod_name, m.avatar, m.room_channel_id,
       m.desk_channel_id, s.card_message_id,
       s.inactive_since is not null as inactive,
       (select max(n.sent_at) from notes n where n.seat_id = s.id) as last_note_at
     from seats s join members m on m.id = s.member_id
     where s.pod_id = $1 and s.left_at is null
     order by s.joined_at, s.id`,
    [podId],
  );
  return rows.map((row) => ({
    seatId: row.seat_id,
    memberId: row.member_id,
    userId: row.user_id,
    podName: row.pod_name,
    avatar: row.avatar,
    roomChannelId: row.room_channel_id,
    deskChannelId: row.desk_channel_id,
    cardMessageId: row.card_message_id,
    lastNoteAt: row.last_note_at === null ? null : new Date(row.last_note_at),
    inactive: row.inactive,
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
  answer: { memberId: number; survey: string; period: number; question: string; value: number; podId?: number },
): Promise<void> {
  await db.query(
    `insert into answers (member_id, survey, period, question, value, pod_id) values ($1, $2, $3, $4, $5, $6)
     on conflict (member_id, survey, period, question)
     do update set value = excluded.value, pod_id = excluded.pod_id, answered_at = now()`,
    [answer.memberId, answer.survey, answer.period, answer.question, answer.value, answer.podId ?? null],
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

// ---- Freed seats ----

export interface PodWithSpace {
  podId: number;
  genderRecipe: GenderRecipe;
  ageRecipe: AgeRecipe;
  /** Seats still to fill. */
  free: number;
  /** Who is seated now, as the matcher sees them. */
  members: { id: number; gender: Gender; ageBand: number; interests: string[] }[];
  /** Everyone who has ever sat in this pod; they are not offered the seat again. */
  everSeated: number[];
}

/** Open pods that have fewer members than seats, oldest pod first. */
export async function podsWithSpace(db: Db, guildId: string): Promise<PodWithSpace[]> {
  const pods = await db.query<{ id: number; gender_recipe: GenderRecipe; age_recipe: AgeRecipe; size: number }>(
    `select p.id, p.gender_recipe, p.age_recipe, p.size from pods p
     where p.guild_id = $1 and p.closed_at is null
       and (select count(*) from seats s where s.pod_id = p.id and s.left_at is null) < p.size
     order by p.id`,
    [guildId],
  );
  const result: PodWithSpace[] = [];
  for (const pod of pods) {
    const seats = await db.query<{
      member_id: number;
      open: boolean;
      gender: Gender;
      age_band: number;
      interests: string[];
    }>(
      `select s.member_id, s.left_at is null as open, m.gender, m.age_band, m.interests
       from seats s join members m on m.id = s.member_id where s.pod_id = $1`,
      [pod.id],
    );
    const members = seats
      .filter((seat) => seat.open)
      .map((seat) => ({ id: seat.member_id, gender: seat.gender, ageBand: seat.age_band, interests: seat.interests }));
    result.push({
      podId: pod.id,
      genderRecipe: pod.gender_recipe,
      ageRecipe: pod.age_recipe,
      free: pod.size - members.length,
      members,
      everSeated: seats.map((seat) => seat.member_id),
    });
  }
  return result;
}

export async function seatMember(db: Db, podId: number, memberId: number): Promise<void> {
  await db.query('insert into seats (pod_id, member_id) values ($1, $2)', [podId, memberId]);
}

// ---- Quiet members ----

export interface SeatActivity {
  seatId: number;
  podId: number;
  memberId: number;
  podName: string;
  deskChannelId: string | null;
  /** The later of joining the pod and the last note sent in it. */
  lastActiveAt: Date;
  nudgesSent: number;
  inactive: boolean;
  voteOpen: boolean;
  /** When this seat's most recent vote closed or will close. */
  lastVoteClosesAt: Date | null;
}

export async function seatActivity(db: Db, guildId: string): Promise<SeatActivity[]> {
  const rows = await db.query<{
    seat_id: number;
    pod_id: number;
    member_id: number;
    pod_name: string;
    desk_channel_id: string | null;
    last_active_at: Date | string;
    nudges_sent: number;
    inactive: boolean;
    vote_open: boolean;
    last_vote_closes_at: Date | string | null;
  }>(
    `select s.id as seat_id, s.pod_id, s.member_id, m.pod_name, m.desk_channel_id, s.nudges_sent,
       s.inactive_since is not null as inactive,
       greatest(s.joined_at, coalesce((select max(n.sent_at) from notes n where n.seat_id = s.id), s.joined_at)) as last_active_at,
       exists (select 1 from votes v where v.seat_id = s.id and v.outcome is null) as vote_open,
       (select max(v.closes_at) from votes v where v.seat_id = s.id) as last_vote_closes_at
     from seats s join members m on m.id = s.member_id join pods p on p.id = s.pod_id
     where p.guild_id = $1 and p.closed_at is null and s.left_at is null
     order by s.id`,
    [guildId],
  );
  return rows.map((row) => ({
    seatId: row.seat_id,
    podId: row.pod_id,
    memberId: row.member_id,
    podName: row.pod_name,
    deskChannelId: row.desk_channel_id,
    lastActiveAt: new Date(row.last_active_at),
    nudgesSent: row.nudges_sent,
    inactive: row.inactive,
    voteOpen: row.vote_open,
    lastVoteClosesAt: row.last_vote_closes_at === null ? null : new Date(row.last_vote_closes_at),
  }));
}

export async function setNudgesSent(db: Db, seatId: number, count: number): Promise<void> {
  await db.query('update seats set nudges_sent = $2 where id = $1', [seatId, count]);
}

export async function markInactive(db: Db, seatId: number, now: Date): Promise<void> {
  await db.query('update seats set inactive_since = $2 where id = $1', [seatId, now]);
}

/** A note was sent: forget any nudges and the inactive mark. Returns true if there was anything to forget. */
export async function clearQuiet(db: Db, seatId: number): Promise<boolean> {
  const rows = await db.query(
    `update seats set nudges_sent = 0, inactive_since = null
     where id = $1 and (nudges_sent > 0 or inactive_since is not null) returning id`,
    [seatId],
  );
  return rows.length > 0;
}

// ---- Replace votes ----

export async function openVote(db: Db, seatId: number, now: Date, closesAt: Date): Promise<number> {
  const [row] = await db.query<{ id: number }>(
    'insert into votes (seat_id, opened_at, closes_at) values ($1, $2, $3) returning id',
    [seatId, now, closesAt],
  );
  if (!row) throw new Error('Could not open the vote.');
  return row.id;
}

export async function addBallot(db: Db, voteId: number, memberId: number, copy: NoteCopy): Promise<void> {
  await db.query('insert into ballots (vote_id, member_id, channel_id, message_id) values ($1, $2, $3, $4)', [
    voteId,
    memberId,
    copy.channelId,
    copy.messageId,
  ]);
}

/** Record a choice. Returns false if the vote is over or this member has no ballot in it. */
export async function castBallot(db: Db, voteId: number, memberId: number, choice: 'keep' | 'replace'): Promise<boolean> {
  const rows = await db.query(
    `update ballots set choice = $3
     where vote_id = $1 and member_id = $2
       and exists (select 1 from votes v where v.id = $1 and v.outcome is null)
     returning member_id`,
    [voteId, memberId, choice],
  );
  return rows.length > 0;
}

export interface Vote {
  voteId: number;
  seatId: number;
  closesAt: Date;
  outcome: 'replaced' | 'kept' | 'cancelled' | null;
  ballots: { memberId: number; channelId: string; messageId: string; choice: 'keep' | 'replace' | null }[];
}

async function loadVotes(db: Db, where: string, params: unknown[]): Promise<Vote[]> {
  const votes = await db.query<{ id: number; seat_id: number; closes_at: Date | string; outcome: Vote['outcome'] }>(
    `select v.id, v.seat_id, v.closes_at, v.outcome from votes v ${where} order by v.id`,
    params,
  );
  const result: Vote[] = [];
  for (const vote of votes) {
    const ballots = await db.query<{ member_id: number; channel_id: string; message_id: string; choice: 'keep' | 'replace' | null }>(
      'select member_id, channel_id, message_id, choice from ballots where vote_id = $1 order by member_id',
      [vote.id],
    );
    result.push({
      voteId: vote.id,
      seatId: vote.seat_id,
      closesAt: new Date(vote.closes_at),
      outcome: vote.outcome,
      ballots: ballots.map((ballot) => ({
        memberId: ballot.member_id,
        channelId: ballot.channel_id,
        messageId: ballot.message_id,
        choice: ballot.choice,
      })),
    });
  }
  return result;
}

export async function getVote(db: Db, voteId: number): Promise<Vote | undefined> {
  return (await loadVotes(db, 'where v.id = $1', [voteId]))[0];
}

export async function openVoteForSeat(db: Db, seatId: number): Promise<Vote | undefined> {
  return (await loadVotes(db, 'where v.seat_id = $1 and v.outcome is null', [seatId]))[0];
}

/** Votes still open whose time has run out. */
export async function expiredVotes(db: Db, guildId: string, now: Date): Promise<Vote[]> {
  return loadVotes(
    db,
    `join seats s on s.id = v.seat_id join pods p on p.id = s.pod_id
     where p.guild_id = $1 and v.outcome is null and v.closes_at <= $2`,
    [guildId, now],
  );
}

/** Settle a vote. Returns false if it was already settled, so it is never acted on twice. */
export async function closeVote(db: Db, voteId: number, outcome: NonNullable<Vote['outcome']>): Promise<boolean> {
  const rows = await db.query('update votes set outcome = $2 where id = $1 and outcome is null returning id', [
    voteId,
    outcome,
  ]);
  return rows.length > 0;
}

export async function seatMemberId(db: Db, seatId: number): Promise<{ memberId: number; podId: number } | undefined> {
  const [row] = await db.query<{ member_id: number; pod_id: number }>(
    'select member_id, pod_id from seats where id = $1',
    [seatId],
  );
  return row && { memberId: row.member_id, podId: row.pod_id };
}

export async function memberById(db: Db, memberId: number): Promise<Member | undefined> {
  const [row] = await db.query<MemberRow>('select * from members where id = $1', [memberId]);
  return row && toMember(row);
}

// ---- Prompts ----

export interface Prompt {
  id: number;
  guildId: string;
  /** Null sends to every pod. */
  podId: number | null;
  body: string | null;
  /** Where the staff member's recorded prompt is, for a spoken prompt. */
  voice: NoteCopy | null;
}

export async function addPrompt(
  db: Db,
  prompt: Omit<Prompt, 'id'> & { sendAt: Date; createdBy: string },
): Promise<number> {
  const [row] = await db.query<{ id: number }>(
    `insert into prompts (guild_id, pod_id, body, voice_channel_id, voice_message_id, send_at, created_by)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [
      prompt.guildId,
      prompt.podId,
      prompt.body,
      prompt.voice?.channelId ?? null,
      prompt.voice?.messageId ?? null,
      prompt.sendAt,
      prompt.createdBy,
    ],
  );
  if (!row) throw new Error('Could not save the prompt.');
  return row.id;
}

export async function duePrompts(db: Db, guildId: string, now: Date): Promise<Prompt[]> {
  const rows = await db.query<{
    id: number;
    guild_id: string;
    pod_id: number | null;
    body: string | null;
    voice_channel_id: string | null;
    voice_message_id: string | null;
  }>('select * from prompts where guild_id = $1 and sent_at is null and send_at <= $2 order by send_at, id', [
    guildId,
    now,
  ]);
  return rows.map((row) => ({
    id: row.id,
    guildId: row.guild_id,
    podId: row.pod_id,
    body: row.body,
    voice:
      row.voice_channel_id && row.voice_message_id
        ? { channelId: row.voice_channel_id, messageId: row.voice_message_id }
        : null,
  }));
}

/** Claim a prompt for sending. Returns false if it was already sent, so it never goes out twice. */
export async function markPromptSent(db: Db, promptId: number, now: Date): Promise<boolean> {
  const rows = await db.query('update prompts set sent_at = $2 where id = $1 and sent_at is null returning id', [
    promptId,
    now,
  ]);
  return rows.length > 0;
}

export async function setPromptReach(db: Db, promptId: number, roomsReached: number): Promise<void> {
  await db.query('update prompts set rooms_reached = $2 where id = $1', [promptId, roomsReached]);
}

/**
 * One room for everyone seated in a pod, or in every open pod: their pod rooms, for things
 * the whole pod hears, or their front desks, for things said to each member alone.
 */
export async function seatedRooms(
  db: Db,
  guildId: string,
  podId: number | null,
  which: 'pod' | 'desk' = 'pod',
): Promise<string[]> {
  const column = which === 'pod' ? 'room_channel_id' : 'desk_channel_id';
  const rows = await db.query<{ channel_id: string }>(
    `select m.${column} as channel_id from seats s
     join members m on m.id = s.member_id join pods p on p.id = s.pod_id
     where p.guild_id = $1 and p.closed_at is null and s.left_at is null
       and m.${column} is not null and ($2::int is null or p.id = $2::int)
     order by p.id, s.id`,
    [guildId, podId],
  );
  return rows.map((row) => row.channel_id);
}

export async function podExists(db: Db, guildId: string, podId: number): Promise<boolean> {
  const rows = await db.query('select 1 from pods where guild_id = $1 and id = $2 and closed_at is null', [guildId, podId]);
  return rows.length > 0;
}

// ---- Check-ins ----

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Open pods that have passed into a new week since their last check-in went out. */
export async function podsDueCheckin(db: Db, guildId: string, now: Date): Promise<{ podId: number; week: number }[]> {
  const pods = await db.query<{ id: number; opened_at: Date | string; last_checkin_week: number }>(
    'select id, opened_at, last_checkin_week from pods where guild_id = $1 and closed_at is null order by id',
    [guildId],
  );
  return pods
    .map((pod) => ({
      podId: pod.id,
      week: Math.floor((now.getTime() - new Date(pod.opened_at).getTime()) / WEEK_MS),
      last: pod.last_checkin_week,
    }))
    .filter((pod) => pod.week > pod.last)
    .map(({ podId, week }) => ({ podId, week }));
}

export async function setCheckinWeek(db: Db, podId: number, week: number): Promise<void> {
  await db.query('update pods set last_checkin_week = $2 where id = $1', [podId, week]);
}

export interface CheckinSummary {
  podId: number;
  week: number;
  /** How many members answered. */
  answered: number;
  /** Average score, 1 to 5, for each question. */
  averages: Record<string, number>;
}

/** Each open pod's most recent weekly check-in, averaged across the members who answered. */
export async function latestCheckins(db: Db, guildId: string): Promise<CheckinSummary[]> {
  const rows = await db.query<{ pod_id: number; week: number; question: string; average: number; answered: number }>(
    `select a.pod_id, a.period as week, a.question, avg(a.value)::float8 as average, count(*)::int as answered
     from answers a join pods p on p.id = a.pod_id
     where p.guild_id = $1 and p.closed_at is null and a.survey = 'weekly'
       and a.period = (select max(b.period) from answers b where b.pod_id = a.pod_id and b.survey = 'weekly')
     group by a.pod_id, a.period, a.question
     order by a.pod_id, a.question`,
    [guildId],
  );
  const summaries = new Map<number, CheckinSummary>();
  for (const row of rows) {
    const summary = summaries.get(row.pod_id) ?? { podId: row.pod_id, week: row.week, answered: 0, averages: {} };
    summary.answered = Math.max(summary.answered, row.answered);
    summary.averages[row.question] = Number(row.average);
    summaries.set(row.pod_id, summary);
  }
  return [...summaries.values()];
}

// ---- Report and block ----

export interface NoteSource {
  noteId: number;
  podId: number;
  senderId: number;
  senderPodName: string;
}

/** Which note a message is a copy of, and who sent it. */
export async function noteByCopy(db: Db, messageId: string): Promise<NoteSource | undefined> {
  const [row] = await db.query<{ id: number; pod_id: number; member_id: number; pod_name: string }>(
    `select n.id, n.pod_id, n.member_id, m.pod_name
     from note_copies c join notes n on n.id = c.note_id join members m on m.id = n.member_id
     where c.message_id = $1`,
    [messageId],
  );
  return row && { noteId: row.id, podId: row.pod_id, senderId: row.member_id, senderPodName: row.pod_name };
}

export async function addReport(db: Db, noteId: number, reporterId: number): Promise<void> {
  await db.query('insert into reports (note_id, reporter_id) values ($1, $2)', [noteId, reporterId]);
}

/** Returns false if this block already existed. */
export async function addBlock(db: Db, blockerId: number, blockedId: number): Promise<boolean> {
  const rows = await db.query(
    'insert into blocks (blocker_id, blocked_id) values ($1, $2) on conflict do nothing returning blocker_id',
    [blockerId, blockedId],
  );
  return rows.length > 0;
}

/** Everyone this member must not hear and who must not hear them: a block cuts both ways. */
export async function blockedWith(db: Db, memberId: number): Promise<Set<number>> {
  const rows = await db.query<{ other: number }>(
    `select blocked_id as other from blocks where blocker_id = $1
     union select blocker_id as other from blocks where blocked_id = $1`,
    [memberId],
  );
  return new Set(rows.map((row) => row.other));
}

// ---- Closing a pod ----

/** Close a pod and end every seat in it. Returns the members who were seated. */
export async function closePod(db: Db, guildId: string, podId: number): Promise<Member[] | undefined> {
  return db.transaction(async (tx) => {
    const closed = await tx.query(
      'update pods set closed_at = now() where guild_id = $1 and id = $2 and closed_at is null returning id',
      [guildId, podId],
    );
    if (closed.length === 0) return undefined;
    const members = await tx.query<MemberRow>(
      `select m.* from seats s join members m on m.id = s.member_id
       where s.pod_id = $1 and s.left_at is null order by s.id`,
      [podId],
    );
    await tx.query(
      `update seats set left_at = now(), left_reason = 'pod closed' where pod_id = $1 and left_at is null`,
      [podId],
    );
    await tx.query(`update votes set outcome = 'cancelled' where outcome is null and seat_id in (select id from seats where pod_id = $1)`, [podId]);
    return members.map(toMember);
  });
}

// ---- Calls ----

export interface Call {
  callId: number;
  podId: number;
  channelId: string;
  closesAt: Date;
}

interface CallRow extends Row {
  id: number;
  pod_id: number;
  channel_id: string;
  closes_at: Date | string;
}

const toCall = (row: CallRow): Call => ({
  callId: row.id,
  podId: row.pod_id,
  channelId: row.channel_id,
  closesAt: new Date(row.closes_at),
});

export async function activeCall(db: Db, podId: number): Promise<Call | undefined> {
  const [row] = await db.query<CallRow>('select * from calls where pod_id = $1 and closed_at is null', [podId]);
  return row && toCall(row);
}

/** Record a newly opened call. Returns false if the pod already has one open. */
export async function recordCall(
  db: Db,
  call: { podId: number; requestedBy: number; channelId: string; hours: number; openedAt: Date; closesAt: Date },
): Promise<boolean> {
  const rows = await db.query(
    `insert into calls (pod_id, requested_by, channel_id, hours, opened_at, closes_at)
     select $1, $2, $3, $4, $5, $6
     where not exists (select 1 from calls where pod_id = $1 and closed_at is null)
     returning id`,
    [call.podId, call.requestedBy, call.channelId, call.hours, call.openedAt, call.closesAt],
  );
  return rows.length > 0;
}

/** Calls whose time is up. */
export async function dueCalls(db: Db, guildId: string, now: Date): Promise<Call[]> {
  const rows = await db.query<CallRow>(
    `select c.* from calls c join pods p on p.id = c.pod_id
     where p.guild_id = $1 and c.closed_at is null and c.closes_at <= $2 order by c.id`,
    [guildId, now],
  );
  return rows.map(toCall);
}

/** Mark a call closed. Returns false if it already was, so it is never closed twice. */
export async function closeCall(db: Db, callId: number, now: Date): Promise<boolean> {
  const rows = await db.query('update calls set closed_at = $2 where id = $1 and closed_at is null returning id', [
    callId,
    now,
  ]);
  return rows.length > 0;
}

// ---- Reports made at the front desk ----

export async function addMemberReport(
  db: Db,
  report: { reporterId: number; reportedId: number; podId: number; details: string },
): Promise<void> {
  await db.query('insert into member_reports (reporter_id, reported_id, pod_id, details) values ($1, $2, $3, $4)', [
    report.reporterId,
    report.reportedId,
    report.podId,
    report.details,
  ]);
}
