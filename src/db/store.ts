import type { AgeRecipe, GenderRecipe, PlannedPod } from '../matching.js';
import { mergeSettings, type Gender, type Settings } from '../settings.js';
import type { Db, Row } from './client.js';

/** Where a person's sign-up voice note is, how long it is, and the note it became when it was last played to a pod. */
export interface Hello {
  channelId: string;
  messageId: string;
  seconds: number;
  noteId: number | null;
}

export interface Member {
  id: number;
  guildId: string;
  userId: string;
  /** Their pod room: where voice notes are sent and heard. */
  roomChannelId: string | null;
  /** Their front desk: where the bot talks to them alone. */
  deskChannelId: string | null;
  /** The message shown in their room while they wait for a pod. */
  waitingMessageId: string | null;
  nickname: string | null;
  avatar: number | null;
  gender: Gender | null;
  ageBand: number | null;
  interests: string[] | null;
  signedUp: boolean;
  /** Moved out of their pod for going quiet, and not placed again until they say they are back. */
  inactive: boolean;
  /** Removed by staff for good: not placed in a pod again. */
  removed: boolean;
  /** How many times staff have removed them from a pod. */
  removals: number;
  /** The member of staff who sits in every pod under this nickname. They hold no ordinary seat. */
  host: boolean;
  /** The voice note they recorded to finish signing up, which each pod they join is played. */
  hello: Hello | null;
  /** Whether they have answered the welcome questions at their front desk. */
  welcomeAnswered: boolean;
  /**
   * The nicknames offered to them while they sign up, one list per round. The last is the one
   * they are choosing from; it is empty once they have signed up.
   */
  nicknameOffers: string[][];
}

interface MemberRow extends Row {
  id: number;
  guild_id: string;
  user_id: string;
  room_channel_id: string | null;
  desk_channel_id: string | null;
  waiting_message_id: string | null;
  nickname: string | null;
  avatar: number | null;
  gender: Gender | null;
  age_band: number | null;
  interests: string[] | null;
  signed_up_at: Date | null;
  inactive_since: Date | null;
  removed_at: Date | null;
  removals: number;
  host: boolean;
  hello_channel_id: string | null;
  hello_message_id: string | null;
  hello_seconds: number | null;
  hello_note_id: number | null;
  welcome_answered_at: Date | null;
  nickname_offers: unknown;
}

const toMember = (row: MemberRow): Member => ({
  id: row.id,
  guildId: row.guild_id,
  userId: row.user_id,
  roomChannelId: row.room_channel_id,
  deskChannelId: row.desk_channel_id,
  waitingMessageId: row.waiting_message_id,
  nickname: row.nickname,
  avatar: row.avatar,
  gender: row.gender,
  ageBand: row.age_band,
  interests: row.interests,
  signedUp: row.signed_up_at !== null,
  inactive: row.inactive_since !== null,
  removed: row.removed_at !== null,
  removals: row.removals,
  host: row.host,
  hello:
    row.hello_channel_id && row.hello_message_id
      ? { channelId: row.hello_channel_id, messageId: row.hello_message_id, seconds: Number(row.hello_seconds ?? 0), noteId: row.hello_note_id }
      : null,
  welcomeAnswered: row.welcome_answered_at !== null,
  nicknameOffers: Array.isArray(row.nickname_offers)
    ? row.nickname_offers.filter((round): round is string[] => Array.isArray(round) && round.every((name) => typeof name === 'string'))
    : [],
});

// ---- Settings ----

export interface GuildSettings {
  staffChannelId: string | null;
  /** The shared channel at the top where people sign up and read the rules. */
  intakeChannelId: string | null;
  /** The shared channel that says what the project is. */
  aboutChannelId: string | null;
  /** The staff-only channel where reports are posted and settled. */
  reportsChannelId: string | null;
  /** The Discord role given to members who have been moved out for going quiet. */
  inactiveRoleId: string | null;
  /** The Discord account of the host, who sits in every pod. Kept through a reset. */
  hostUserId: string | null;
  /** The three days someone has to sign up are never counted from before this moment. */
  signUpClockFrom: Date | null;
  /** The invite link sent to people who leave, so they can come back. */
  inviteUrl: string | null;
  settings: Settings;
  lastDigestOn: string | null;
}

export async function getGuildSettings(db: Db, guildId: string): Promise<GuildSettings> {
  const [row] = await db.query<{
    staff_channel_id: string | null;
    intake_channel_id: string | null;
    about_channel_id: string | null;
    reports_channel_id: string | null;
    inactive_role_id: string | null;
    host_user_id: string | null;
    sign_up_clock_from: Date | string | null;
    invite_url: string | null;
    overrides: unknown;
    last_digest_on: string | null;
  }>('select * from guild_settings where guild_id = $1', [guildId]);
  return {
    staffChannelId: row?.staff_channel_id ?? null,
    intakeChannelId: row?.intake_channel_id ?? null,
    aboutChannelId: row?.about_channel_id ?? null,
    reportsChannelId: row?.reports_channel_id ?? null,
    inactiveRoleId: row?.inactive_role_id ?? null,
    hostUserId: row?.host_user_id ?? null,
    signUpClockFrom: row?.sign_up_clock_from ? new Date(row.sign_up_clock_from) : null,
    inviteUrl: row?.invite_url ?? null,
    settings: mergeSettings(row?.overrides),
    lastDigestOn: row?.last_digest_on ?? null,
  };
}

// Each of these saves its value whether or not the server has a settings row yet.
export async function setFrontChannels(db: Db, guildId: string, intakeId: string, aboutId: string): Promise<void> {
  await db.query(
    `insert into guild_settings (guild_id, intake_channel_id, about_channel_id) values ($1, $2, $3)
     on conflict (guild_id) do update
       set intake_channel_id = excluded.intake_channel_id, about_channel_id = excluded.about_channel_id`,
    [guildId, intakeId, aboutId],
  );
}

export async function setReportsChannel(db: Db, guildId: string, channelId: string): Promise<void> {
  await db.query(
    `insert into guild_settings (guild_id, reports_channel_id) values ($1, $2)
     on conflict (guild_id) do update set reports_channel_id = excluded.reports_channel_id`,
    [guildId, channelId],
  );
}

export async function setInactiveRole(db: Db, guildId: string, roleId: string): Promise<void> {
  await db.query(
    `insert into guild_settings (guild_id, inactive_role_id) values ($1, $2)
     on conflict (guild_id) do update set inactive_role_id = excluded.inactive_role_id`,
    [guildId, roleId],
  );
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

/** Point a member at a different room. Whatever was posted in the old one is forgotten with it. */
export async function setRoom(db: Db, memberId: number, channelId: string | null): Promise<void> {
  await db.query('update members set room_channel_id = $2, waiting_message_id = null where id = $1', [
    memberId,
    channelId,
  ]);
}

export async function setWaitingMessage(db: Db, memberId: number, messageId: string | null): Promise<void> {
  await db.query('update members set waiting_message_id = $2 where id = $1', [memberId, messageId]);
}

export async function setDesk(db: Db, memberId: number, channelId: string | null): Promise<void> {
  await db.query('update members set desk_channel_id = $2 where id = $1', [memberId, channelId]);
}

/** People who got as far as their rooms when signing up needed a hello, and never recorded it. */
export async function signedUpButUnfinished(db: Db, guildId: string): Promise<Member[]> {
  const rows = await db.query<MemberRow>(
    `select * from members
     where guild_id = $1 and signed_up_at is null and nickname is not null and gender is not null and age_band is not null
       and room_channel_id is not null and left_at is null and removed_at is null and not host
     order by id`,
    [guildId],
  );
  return rows.map(toMember);
}

/** The rooms of people who have done everything but record the hello that completes their sign-up. */
export async function helloRooms(db: Db, guildId: string): Promise<string[]> {
  const rows = await db.query<{ room_channel_id: string }>(
    `select room_channel_id from members
     where guild_id = $1 and signed_up_at is null and room_channel_id is not null and left_at is null and removed_at is null and not host`,
    [guildId],
  );
  return rows.map((row) => row.room_channel_id);
}

/** Everyone who has signed up and is still in the server, for putting their rooms back if any are missing. */
export async function signedUpMembers(db: Db, guildId: string): Promise<Member[]> {
  const rows = await db.query<MemberRow>(
    `select * from members
     where guild_id = $1 and signed_up_at is not null and left_at is null and removed_at is null order by id`,
    [guildId],
  );
  return rows.map(toMember);
}

export interface IntakeAnswers {
  nickname: string;
  avatar: number;
  gender: Gender;
  ageBand: number;
  interests: string[];
}

/** Keep the answers from the sign-up form while the person chooses a nickname. They are not signed up yet. */
export async function saveIntakeForm(
  db: Db,
  memberId: number,
  form: { gender: Gender; ageBand: number; interests: string[] },
): Promise<void> {
  await db.query('update members set gender = $2, age_band = $3, interests = $4::jsonb, adult_confirmed_at = now() where id = $1', [
    memberId,
    form.gender,
    form.ageBand,
    JSON.stringify(form.interests),
  ]);
}

/** Every nickname in this server that someone has, or that is on offer to someone still choosing. */
export async function unavailableNicknames(db: Db, guildId: string): Promise<string[]> {
  const rows = await db.query<{ name: string }>(
    `select nickname as name from members where guild_id = $1 and nickname is not null
     union
     select jsonb_array_elements_text(round) as name
     from members, jsonb_array_elements(nickname_offers) as round
     where guild_id = $1 and jsonb_typeof(nickname_offers) = 'array'`,
    [guildId],
  );
  return rows.map((row) => row.name);
}

export async function setNicknameOffers(db: Db, memberId: number, rounds: string[][]): Promise<void> {
  await db.query('update members set nickname_offers = $2::jsonb where id = $1', [memberId, JSON.stringify(rounds)]);
}

/** Finish signing up. Returns false if another member already has that nickname. */
export async function completeIntake(db: Db, member: Member, answers: IntakeAnswers): Promise<boolean> {
  const rows = await db.query(
    `update members set
       nickname = $3, avatar = $4, gender = $5, age_band = $6, interests = $7::jsonb,
       adult_confirmed_at = now(), signed_up_at = now(), nickname_offers = null
     where id = $1 and not exists (
       select 1 from members other
       where other.guild_id = $2 and lower(other.nickname) = lower($3) and other.id <> $1
     )
     returning id`,
    [
      member.id,
      member.guildId,
      answers.nickname,
      answers.avatar,
      answers.gender,
      answers.ageBand,
      JSON.stringify(answers.interests),
    ],
  );
  return rows.length === 1;
}

/** Give a member a different nickname. Returns false if another member already has it. */
export async function setNickname(db: Db, member: Member, nickname: string): Promise<boolean> {
  const rows = await db.query(
    `update members set nickname = $3
     where id = $1 and not exists (
       select 1 from members other
       where other.guild_id = $2 and lower(other.nickname) = lower($3) and other.id <> $1
     )
     returning id`,
    [member.id, member.guildId, nickname],
  );
  return rows.length === 1;
}

/** Keep where a person's sign-up voice note is. A new recording replaces the one before. */
export async function setHello(db: Db, memberId: number, hello: { channelId: string; messageId: string; seconds: number }): Promise<void> {
  await db.query(
    'update members set hello_channel_id = $2, hello_message_id = $3, hello_seconds = $4, hello_note_id = null where id = $1',
    [memberId, hello.channelId, hello.messageId, hello.seconds],
  );
}

/** The note a person's hello became when it was played to their pod, so its audio can be found again later. */
export async function setHelloNote(db: Db, memberId: number, noteId: number): Promise<void> {
  await db.query('update members set hello_note_id = $2 where id = $1', [memberId, noteId]);
}

export async function setAvatar(db: Db, memberId: number, avatar: number): Promise<void> {
  await db.query('update members set avatar = $2 where id = $1', [memberId, avatar]);
}

export async function markLeft(db: Db, memberId: number): Promise<void> {
  await db.query(
    'update members set left_at = now(), room_channel_id = null, desk_channel_id = null, waiting_message_id = null where id = $1',
    [memberId],
  );
}

// Someone who can be given a seat: signed up, still here, not removed, not inactive, and podless.
// The host is never given a member's seat.
const CAN_BE_PLACED = `m.signed_up_at is not null and m.left_at is null and m.removed_at is null
  and m.inactive_since is null and not m.host
  and not exists (select 1 from seats s where s.member_id = m.id and s.left_at is null)`;

/** Everyone ready to be placed in a pod, earliest sign-up first. */
export async function waitingMembers(db: Db, guildId: string): Promise<Member[]> {
  const rows = await db.query<MemberRow>(
    `select m.* from members m where m.guild_id = $1 and ${CAN_BE_PLACED} order by m.signed_up_at, m.id`,
    [guildId],
  );
  return rows.map(toMember);
}

/** Everyone whose room is a waiting room: those ready to be placed, and those marked inactive. */
export async function podlessMembers(db: Db, guildId: string): Promise<Member[]> {
  const rows = await db.query<MemberRow>(
    `select m.* from members m
     where m.guild_id = $1 and m.signed_up_at is not null and m.left_at is null and m.removed_at is null
       and not exists (select 1 from seats s where s.member_id = m.id and s.left_at is null)
     order by m.signed_up_at, m.id`,
    [guildId],
  );
  return rows.map(toMember);
}

export interface Counts {
  /** Everyone taking part: signed up, still in the server and not removed. */
  signedUp: number;
  /** Podless and ready to be placed. Members marked inactive are not counted. */
  waiting: number;
  seated: number;
  pods: number;
}

export async function counts(db: Db, guildId: string): Promise<Counts> {
  const [row] = await db.query<{ signed_up: number; waiting: number; seated: number; pods: number }>(
    `select
       (select count(*)::int from members
          where guild_id = $1 and signed_up_at is not null and left_at is null and removed_at is null) as signed_up,
       (select count(*)::int from members m where m.guild_id = $1 and ${CAN_BE_PLACED}) as waiting,
       (select count(*)::int from seats s join pods p on p.id = s.pod_id
          where p.guild_id = $1 and s.left_at is null and not s.host) as seated,
       (select count(*)::int from pods where guild_id = $1 and closed_at is null) as pods`,
    [guildId],
  );
  return { signedUp: row?.signed_up ?? 0, waiting: row?.waiting ?? 0, seated: row?.seated ?? 0, pods: row?.pods ?? 0 };
}

/** Whether pods have ever opened here. After that, new pods form by themselves as people arrive. */
export async function hasLaunched(db: Db, guildId: string): Promise<boolean> {
  return (await db.query('select 1 from pods where guild_id = $1 limit 1', [guildId])).length > 0;
}

export async function setInactive(db: Db, memberId: number, since: Date | null): Promise<void> {
  await db.query('update members set inactive_since = $2 where id = $1', [memberId, since]);
}

/** Why a seat ended when staff took someone out of a pod. They are not seated in that pod again. */
export const REMOVED_BY_STAFF = 'removed by staff';

/** Count one more removal from a pod, or with -1 take one back. Returns the new count. */
export async function countRemoval(db: Db, memberId: number, change: 1 | -1 = 1): Promise<number> {
  const [row] = await db.query<{ removals: number }>(
    'update members set removals = greatest(removals + $2, 0) where id = $1 returning removals',
    [memberId, change],
  );
  return row?.removals ?? 0;
}

/** Mark a member as removed by staff, or with null, let them take part again. */
export async function setRemoved(db: Db, memberId: number, at: Date | null): Promise<void> {
  await db.query('update members set removed_at = $2 where id = $1', [memberId, at]);
}

export async function memberByNickname(db: Db, guildId: string, nickname: string): Promise<Member | undefined> {
  const [row] = await db.query<MemberRow>('select * from members where guild_id = $1 and lower(nickname) = lower($2)', [
    guildId,
    nickname.trim(),
  ]);
  return row && toMember(row);
}

// ---- Pods and seats ----

export interface CreatedPod {
  podId: number;
  name: string;
  /** How many seats the pod has. It can open with fewer members than this, and fill later. */
  size: number;
  genderRecipe: GenderRecipe;
  ageRecipe: AgeRecipe;
  memberIds: number[];
}

/**
 * Save the matcher's plan, giving each pod the name at the same position in `names`. Each pod
 * has `podSize` seats; one planned with fewer members opens with seats free and fills later.
 * Call inside a transaction so a half-made pod never exists.
 */
export async function createPods(
  tx: Db,
  guildId: string,
  planned: PlannedPod[],
  names: string[],
  podSize: number,
): Promise<CreatedPod[]> {
  const created: CreatedPod[] = [];
  for (const [index, pod] of planned.entries()) {
    const name = names[index];
    if (!name) throw new Error('A pod was planned without a name.');
    const size = Math.max(podSize, pod.members.length);
    const [row] = await tx.query<{ id: number }>(
      `insert into pods (guild_id, gender_recipe, age_recipe, size, name, filled_at)
       values ($1, $2, $3, $4, $5, case when $6 then now() end) returning id`,
      [guildId, pod.genderRecipe, pod.ageRecipe, size, name, pod.members.length >= size],
    );
    if (!row) throw new Error('Could not create a pod.');
    for (const member of pod.members) {
      await tx.query('insert into seats (pod_id, member_id) values ($1, $2)', [row.id, member.id]);
    }
    created.push({
      podId: row.id,
      name,
      size,
      genderRecipe: pod.genderRecipe,
      ageRecipe: pod.ageRecipe,
      memberIds: pod.members.map((member) => member.id),
    });
  }
  return created;
}

/** The names of the pods open in this server, so no two open pods share one. */
export async function usedPodNames(db: Db, guildId: string): Promise<string[]> {
  const rows = await db.query<{ name: string }>('select name from pods where guild_id = $1 and closed_at is null', [guildId]);
  return rows.map((row) => row.name);
}

export async function podName(db: Db, podId: number): Promise<string> {
  const [row] = await db.query<{ name: string }>('select name from pods where id = $1', [podId]);
  if (!row) throw new Error(`There is no pod ${podId}.`);
  return row.name;
}

/** The member's seat in a pod. The host, who sits in every pod, has no seat in this sense. */
export async function openSeat(db: Db, memberId: number): Promise<{ seatId: number; podId: number } | undefined> {
  const [row] = await db.query<{ id: number; pod_id: number }>(
    'select id, pod_id from seats where member_id = $1 and left_at is null and not host',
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
  nickname: string;
  avatar: number;
  roomChannelId: string | null;
  deskChannelId: string | null;
  waitingMessageId: string | null;
  cardMessageId: string | null;
  lastNoteAt: Date | null;
  /** The host's extra seat. `roomChannelId` is then the host's room for this pod. */
  host: boolean;
  /** Whether they recorded a hello when they signed up, which a pod they join is played. */
  hasHello: boolean;
}

export async function podRoster(db: Db, podId: number): Promise<PodMate[]> {
  const rows = await db.query<{
    seat_id: number;
    member_id: number;
    user_id: string;
    nickname: string;
    avatar: number;
    room_channel_id: string | null;
    desk_channel_id: string | null;
    waiting_message_id: string | null;
    card_message_id: string | null;
    last_note_at: Date | string | null;
    host: boolean;
    has_hello: boolean;
  }>(
    `select s.id as seat_id, m.id as member_id, m.user_id, m.nickname, m.avatar,
       coalesce(s.room_channel_id, m.room_channel_id) as room_channel_id,
       m.desk_channel_id, m.waiting_message_id, s.card_message_id, s.host,
       m.hello_message_id is not null as has_hello,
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
    nickname: row.nickname,
    avatar: row.avatar,
    roomChannelId: row.room_channel_id,
    deskChannelId: row.desk_channel_id,
    waitingMessageId: row.waiting_message_id,
    cardMessageId: row.card_message_id,
    lastNoteAt: row.last_note_at === null ? null : new Date(row.last_note_at),
    host: row.host,
    hasHello: row.has_hello,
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
  note: {
    podId: number;
    seatId: number;
    memberId: number;
    seconds: number;
    failed: number;
    sentAt: Date;
    /** How many pod-mates it reached. Left out, it is every copy but the first, which is the sender's own. */
    delivered?: number;
  },
  copies: NoteCopy[],
): Promise<number> {
  return db.transaction(async (tx) => {
    const [row] = await tx.query<{ id: number }>(
      `insert into notes (pod_id, seat_id, member_id, seconds, delivered, failed, sent_at)
       values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [note.podId, note.seatId, note.memberId, note.seconds, note.delivered ?? copies.length - 1, note.failed, note.sentAt],
    );
    if (!row) throw new Error('Could not record the note.');
    for (const copy of copies) {
      await tx.query('insert into note_copies (message_id, note_id, channel_id) values ($1, $2, $3)', [
        copy.messageId,
        row.id,
        copy.channelId,
      ]);
    }
    return row.id;
  });
}

/** Every place a copy of this note lives. */
export async function copiesOf(db: Db, noteId: number): Promise<NoteCopy[]> {
  const rows = await db.query<{ channel_id: string; message_id: string }>(
    'select channel_id, message_id from note_copies where note_id = $1',
    [noteId],
  );
  return rows.map((row) => ({ channelId: row.channel_id, messageId: row.message_id }));
}

/**
 * How many voice notes this member has sent in a row in their pod, with nobody else speaking
 * in between, and when the last of them was. Their hello, which the bot played to the pod for
 * them, is not counted.
 */
export async function noteStreak(
  db: Db,
  podId: number,
  memberId: number,
  helloNoteId: number | null,
): Promise<{ count: number; lastAt: Date | null }> {
  const [row] = await db.query<{ streak: number; last_at: Date | string | null }>(
    `select count(*)::int as streak, max(n.sent_at) as last_at from notes n
     where n.pod_id = $1 and n.member_id = $2 and n.id <> $3
       and n.sent_at > coalesce(
         (select max(o.sent_at) from notes o where o.pod_id = $1 and o.member_id <> $2), '-infinity'::timestamptz)`,
    [podId, memberId, helloNoteId ?? 0],
  );
  return { count: row?.streak ?? 0, lastAt: row?.last_at ? new Date(row.last_at) : null };
}

/** A voice note sent in a pod before someone joined it, and every place a copy of it lives. */
export interface EarlierNote {
  noteId: number;
  nickname: string;
  avatar: number;
  copies: NoteCopy[];
}

/**
 * The latest voice notes in a pod that someone who has just joined has not heard, oldest
 * first. They are the notes of the people sitting in the pod now. Left out are the newcomer's
 * own, those of anyone they have a block with, and any that are already in their room.
 */
export async function earlierNotes(
  db: Db,
  podId: number,
  memberId: number,
  roomChannelId: string,
  limit: number,
): Promise<EarlierNote[]> {
  const rows = await db.query<{ id: number; nickname: string; avatar: number }>(
    `select n.id, m.nickname, m.avatar from notes n join members m on m.id = n.member_id
     where n.pod_id = $1 and n.member_id <> $2 and m.nickname is not null and m.avatar is not null
       and exists (select 1 from seats s where s.pod_id = n.pod_id and s.member_id = n.member_id and s.left_at is null)
       and not exists (
         select 1 from blocks b
         where (b.blocker_id = $2 and b.blocked_id = n.member_id) or (b.blocker_id = n.member_id and b.blocked_id = $2))
       and not exists (select 1 from note_copies c where c.note_id = n.id and c.channel_id = $3)
     order by n.sent_at desc, n.id desc limit $4`,
    [podId, memberId, roomChannelId, limit],
  );
  if (rows.length === 0) return [];
  const copies = await db.query<{ note_id: number; channel_id: string; message_id: string }>(
    'select note_id, channel_id, message_id from note_copies where note_id = any($1::int[])',
    [rows.map((row) => row.id)],
  );
  return rows.reverse().map((row) => ({
    noteId: row.id,
    nickname: row.nickname,
    avatar: row.avatar,
    copies: copies.filter((copy) => copy.note_id === row.id).map((copy) => ({ channelId: copy.channel_id, messageId: copy.message_id })),
  }));
}

/** Put on record one more copy of a note, such as the one replayed to someone who joined later. */
export async function addNoteCopy(db: Db, noteId: number, copy: NoteCopy): Promise<void> {
  await db.query('insert into note_copies (message_id, note_id, channel_id) values ($1, $2, $3) on conflict do nothing', [
    copy.messageId,
    noteId,
    copy.channelId,
  ]);
}

/** Which of these messages are on record as a voice note or a copy of one. */
export async function recordedMessages(db: Db, messageIds: string[]): Promise<Set<string>> {
  if (messageIds.length === 0) return new Set();
  const rows = await db.query<{ message_id: string }>('select message_id from note_copies where message_id = any($1::text[])', [
    messageIds,
  ]);
  return new Set(rows.map((row) => row.message_id));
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
     on conflict (member_id, survey, period, question, (coalesce(pod_id, 0)))
     do update set value = excluded.value, answered_at = now()`,
    [answer.memberId, answer.survey, answer.period, answer.question, answer.value, answer.podId ?? null],
  );
}

// ---- Digest ----

export interface PodActivity {
  podId: number;
  name: string;
  genderRecipe: GenderRecipe;
  ageRecipe: AgeRecipe;
  seated: number;
  /** How many seats the pod has. */
  size: number;
  /** Opened with seats free, and not every seat has been taken yet. */
  filling: boolean;
  notesLastDay: number;
  secondsLastDay: number;
  activeLastDay: number;
  activeLast3Days: number;
  activeLast7Days: number;
  lastNoteAt: Date | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Per-pod activity as of `now`. "Active" counts currently seated members who sent a note in
 * the window. The host is left out of every figure, so they show what members are doing.
 */
export async function podActivity(db: Db, guildId: string, now: Date): Promise<PodActivity[]> {
  const since = (days: number) => new Date(now.getTime() - days * DAY_MS);
  const memberNotes = 'notes n join seats ns on ns.id = n.seat_id and not ns.host';
  const active = (param: string) =>
    `(select count(distinct n.member_id)::int from notes n
        join seats s on s.id = n.seat_id and s.left_at is null and not s.host
        where n.pod_id = p.id and n.sent_at > ${param})`;
  const rows = await db.query<{
    id: number;
    name: string;
    gender_recipe: GenderRecipe;
    age_recipe: AgeRecipe;
    seated: number;
    size: number;
    filling: boolean;
    notes_1d: number;
    seconds_1d: number;
    active_1d: number;
    active_3d: number;
    active_7d: number;
    last_note_at: Date | string | null;
  }>(
    `select p.id, p.name, p.gender_recipe, p.age_recipe, p.size, p.filled_at is null as filling,
       (select count(*)::int from seats s where s.pod_id = p.id and s.left_at is null and not s.host) as seated,
       (select count(*)::int from ${memberNotes} where n.pod_id = p.id and n.sent_at > $2) as notes_1d,
       (select coalesce(sum(n.seconds), 0)::float8 from ${memberNotes} where n.pod_id = p.id and n.sent_at > $2) as seconds_1d,
       ${active('$2')} as active_1d,
       ${active('$3')} as active_3d,
       ${active('$4')} as active_7d,
       (select max(n.sent_at) from ${memberNotes} where n.pod_id = p.id) as last_note_at
     from pods p where p.guild_id = $1 and p.closed_at is null order by p.id`,
    [guildId, since(1), since(3), since(7)],
  );
  return rows.map((row) => ({
    podId: row.id,
    name: row.name,
    genderRecipe: row.gender_recipe,
    ageRecipe: row.age_recipe,
    seated: row.seated,
    size: row.size,
    filling: row.filling,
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
  /** Opened with seats free and never yet full, as opposed to a pod that was full and has lost members. */
  filling: boolean;
  /** Who is seated now, as the matcher sees them. */
  members: { id: number; gender: Gender; ageBand: number; interests: string[] }[];
  /** People staff removed from this pod, who are not to be seated in it again. */
  removed: number[];
}

/** Open pods that have fewer members than seats, oldest pod first. The host's extra seat is not counted. */
export async function podsWithSpace(db: Db, guildId: string): Promise<PodWithSpace[]> {
  const pods = await db.query<{ id: number; gender_recipe: GenderRecipe; age_recipe: AgeRecipe; size: number; filling: boolean }>(
    `select p.id, p.gender_recipe, p.age_recipe, p.size, p.filled_at is null as filling from pods p
     where p.guild_id = $1 and p.closed_at is null
       and (select count(*) from seats s where s.pod_id = p.id and s.left_at is null and not s.host) < p.size
     order by p.id`,
    [guildId],
  );
  const result: PodWithSpace[] = [];
  for (const pod of pods) {
    const seats = await db.query<{ member_id: number; gender: Gender; age_band: number; interests: string[] }>(
      `select s.member_id, m.gender, m.age_band, m.interests
       from seats s join members m on m.id = s.member_id
       where s.pod_id = $1 and s.left_at is null and not s.host order by s.id`,
      [pod.id],
    );
    const members = seats.map((seat) => ({
      id: seat.member_id,
      gender: seat.gender,
      ageBand: seat.age_band,
      interests: seat.interests,
    }));
    const removed = await db.query<{ member_id: number }>('select distinct member_id from seats where pod_id = $1 and left_reason = $2', [
      pod.id,
      REMOVED_BY_STAFF,
    ]);
    result.push({
      podId: pod.id,
      genderRecipe: pod.gender_recipe,
      ageRecipe: pod.age_recipe,
      free: pod.size - members.length,
      filling: pod.filling,
      members,
      removed: removed.map((row) => row.member_id),
    });
  }
  return result;
}

export async function seatMember(db: Db, podId: number, memberId: number): Promise<void> {
  await db.query('insert into seats (pod_id, member_id) values ($1, $2)', [podId, memberId]);
  // A pod that opened with seats free is done filling the first time every seat is taken.
  await db.query(
    `update pods p set filled_at = now()
     where p.id = $1 and p.filled_at is null
       and (select count(*) from seats s where s.pod_id = p.id and s.left_at is null and not s.host) >= p.size`,
    [podId],
  );
}

// ---- The host ----

/** Say who the host is, or with null that there is none. The member records follow. */
export async function setHostUser(db: Db, guildId: string, userId: string | null): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query(
      `insert into guild_settings (guild_id, host_user_id) values ($1, $2)
       on conflict (guild_id) do update set host_user_id = excluded.host_user_id`,
      [guildId, userId],
    );
    await tx.query('update members set host = (user_id = $2) where guild_id = $1 and host is distinct from (user_id = $2)', [
      guildId,
      userId ?? '',
    ]);
  });
}

/** Give the host's record the name and picture pods see. Returns false if someone else has that nickname. */
export async function makeHost(db: Db, member: Member, nickname: string, avatar: number): Promise<boolean> {
  const rows = await db.query(
    `update members set host = true, nickname = $3, avatar = $4, nickname_offers = null
     where id = $1 and not exists (
       select 1 from members other
       where other.guild_id = $2 and lower(other.nickname) = lower($3) and other.id <> $1
     )
     returning id`,
    [member.id, member.guildId, nickname, avatar],
  );
  return rows.length === 1;
}

/** The host's seat in a pod, with their room for it. */
export interface HostSeat {
  seatId: number;
  podId: number;
  podName: string;
  roomChannelId: string | null;
}

/** The host's seats in this server's open pods. */
export async function hostSeats(db: Db, guildId: string): Promise<HostSeat[]> {
  const rows = await db.query<{ id: number; pod_id: number; name: string; room_channel_id: string | null }>(
    `select s.id, s.pod_id, p.name, s.room_channel_id from seats s join pods p on p.id = s.pod_id
     where p.guild_id = $1 and p.closed_at is null and s.left_at is null and s.host order by p.id`,
    [guildId],
  );
  return rows.map((row) => ({ seatId: row.id, podId: row.pod_id, podName: row.name, roomChannelId: row.room_channel_id }));
}

/** Open pods the host is not sitting in. */
export async function podsWithoutHost(db: Db, guildId: string): Promise<number[]> {
  const rows = await db.query<{ id: number }>(
    `select p.id from pods p
     where p.guild_id = $1 and p.closed_at is null
       and not exists (select 1 from seats s where s.pod_id = p.id and s.left_at is null and s.host)
     order by p.id`,
    [guildId],
  );
  return rows.map((row) => row.id);
}

export async function addHostSeat(db: Db, podId: number, memberId: number, roomChannelId: string): Promise<void> {
  await db.query('insert into seats (pod_id, member_id, host, room_channel_id) values ($1, $2, true, $3)', [podId, memberId, roomChannelId]);
}

/** Point a host seat at a new room, when its room has gone missing. The pod card is posted afresh. */
export async function setHostRoom(db: Db, seatId: number, roomChannelId: string): Promise<void> {
  await db.query('update seats set room_channel_id = $2, card_message_id = null where id = $1 and host', [seatId, roomChannelId]);
}

/** End every seat the host holds. Returns the pods they were sitting in. */
export async function endHostSeats(db: Db, guildId: string, reason: string): Promise<number[]> {
  const rows = await db.query<{ pod_id: number }>(
    `update seats s set left_at = now(), left_reason = $2 from pods p
     where p.id = s.pod_id and p.guild_id = $1 and s.left_at is null and s.host returning s.pod_id`,
    [guildId, reason],
  );
  return rows.map((row) => row.pod_id);
}

/**
 * Host rooms that are no longer needed, because the seat has ended or the pod has closed.
 * They are forgotten here; the caller deletes the channels.
 */
export async function retireHostRooms(db: Db, guildId: string): Promise<string[]> {
  return db.transaction(async (tx) => {
    const rows = await tx.query<{ id: number; room_channel_id: string }>(
      `select s.id, s.room_channel_id from seats s join pods p on p.id = s.pod_id
       where p.guild_id = $1 and s.host and s.room_channel_id is not null and (s.left_at is not null or p.closed_at is not null)`,
      [guildId],
    );
    for (const row of rows) await tx.query('update seats set room_channel_id = null where id = $1', [row.id]);
    return rows.map((row) => row.room_channel_id);
  });
}

/** Whose room this is, when it is one of the host's: the host, and their seat in that room's pod. */
export async function hostSeatByRoom(db: Db, channelId: string): Promise<{ member: Member; seatId: number; podId: number } | undefined> {
  const [row] = await db.query<MemberRow & { seat_id: number; pod_id: number }>(
    `select m.*, s.id as seat_id, s.pod_id from seats s
     join members m on m.id = s.member_id join pods p on p.id = s.pod_id
     where s.room_channel_id = $1 and s.host and s.left_at is null and p.closed_at is null`,
    [channelId],
  );
  return row && { member: toMember(row), seatId: row.seat_id, podId: row.pod_id };
}

// ---- Quiet members ----

export interface SeatActivity {
  seatId: number;
  podId: number;
  memberId: number;
  nickname: string;
  deskChannelId: string | null;
  /** The later of joining the pod and the last note sent in it. */
  lastActiveAt: Date;
  nudgesSent: number;
  /** How many voice notes they have sent in this pod. */
  notesInPod: number;
}

export async function seatActivity(db: Db, guildId: string): Promise<SeatActivity[]> {
  const rows = await db.query<{
    seat_id: number;
    pod_id: number;
    member_id: number;
    nickname: string;
    desk_channel_id: string | null;
    last_active_at: Date | string;
    nudges_sent: number;
    notes_in_pod: number;
  }>(
    `select s.id as seat_id, s.pod_id, s.member_id, m.nickname, m.desk_channel_id, s.nudges_sent,
       greatest(s.joined_at, coalesce((select max(n.sent_at) from notes n where n.seat_id = s.id), s.joined_at)) as last_active_at,
       (select count(*)::int from notes n where n.pod_id = s.pod_id and n.member_id = s.member_id) as notes_in_pod
     from seats s join members m on m.id = s.member_id join pods p on p.id = s.pod_id
     where p.guild_id = $1 and p.closed_at is null and s.left_at is null and not s.host
     order by s.id`,
    [guildId],
  );
  return rows.map((row) => ({
    seatId: row.seat_id,
    podId: row.pod_id,
    memberId: row.member_id,
    nickname: row.nickname,
    deskChannelId: row.desk_channel_id,
    lastActiveAt: new Date(row.last_active_at),
    nudgesSent: row.nudges_sent,
    notesInPod: row.notes_in_pod,
  }));
}

export async function setNudgesSent(db: Db, seatId: number, count: number): Promise<void> {
  await db.query('update seats set nudges_sent = $2 where id = $1', [seatId, count]);
}

/** A note was sent, so any nudges are forgotten. */
export async function clearNudges(db: Db, seatId: number): Promise<void> {
  await db.query('update seats set nudges_sent = 0 where id = $1 and nudges_sent > 0', [seatId]);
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

// ---- The daily prompt list ----

/** One prompt on the staff's list. `position` counts from 1, which is how staff name it in a command. */
export interface DailyPrompt {
  id: number;
  position: number;
  body: string;
  /** An example answer shown with the prompt, if staff gave one. */
  example: string | null;
}

/** A prompt as staff add it. */
export interface NewPrompt {
  body: string;
  example: string | null;
}

/** The list, in the order pods get it. */
export async function dailyPrompts(db: Db, guildId: string): Promise<DailyPrompt[]> {
  return db.query<{ id: number; position: number; body: string; example: string | null }>(
    'select id, position, body, example from daily_prompts where guild_id = $1 and removed_at is null order by position, id',
    [guildId],
  );
}

/** Number the list 1, 2, 3 in the order given. */
async function saveOrder(tx: Db, ordered: { id: number }[]): Promise<void> {
  for (const [index, prompt] of ordered.entries()) {
    await tx.query('update daily_prompts set position = $2 where id = $1 and position <> $2', [prompt.id, index + 1]);
  }
}

/**
 * Add prompts to the list, together and in the order given: at `position`, moving later ones
 * down, or at the end when no position is given. Returns the position of the first one added.
 */
export async function addDailyPrompts(
  db: Db,
  guildId: string,
  prompts: NewPrompt[],
  position: number | null,
  createdBy: string,
): Promise<number> {
  return db.transaction(async (tx) => {
    const list: { id: number }[] = await dailyPrompts(tx, guildId);
    const at = Math.min(Math.max(position ?? list.length + 1, 1), list.length + 1);
    const added: { id: number }[] = [];
    for (const prompt of prompts) {
      const [row] = await tx.query<{ id: number }>(
        'insert into daily_prompts (guild_id, body, example, position, created_by) values ($1, $2, $3, 0, $4) returning id',
        [guildId, prompt.body, prompt.example, createdBy],
      );
      if (!row) throw new Error('Could not save the prompt.');
      added.push(row);
    }
    list.splice(at - 1, 0, ...added);
    await saveOrder(tx, list);
    return at;
  });
}

/** Wording compared loosely, so a prompt typed with curly or straight quotes is the same prompt. */
const sameWording = (text: string) =>
  text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Put these prompts at the top of the list, in the order given, with the rest of the list after
 * them. A prompt already on the list with the same wording is moved up, not added again, so a
 * pod that has had it is never sent it twice. Returns how many were added and how many moved.
 */
export async function putPromptsFirst(
  db: Db,
  guildId: string,
  prompts: NewPrompt[],
  createdBy: string,
): Promise<{ added: number; moved: number }> {
  return db.transaction(async (tx) => {
    const list = await dailyPrompts(tx, guildId);
    const first: { id: number }[] = [];
    let moved = 0;
    for (const prompt of prompts) {
      const same = list.find((had) => sameWording(had.body) === sameWording(prompt.body) && !first.some((one) => one.id === had.id));
      if (same) {
        first.push(same);
        moved += 1;
        continue;
      }
      const [row] = await tx.query<{ id: number }>(
        'insert into daily_prompts (guild_id, body, example, position, created_by) values ($1, $2, $3, 0, $4) returning id',
        [guildId, prompt.body, prompt.example, createdBy],
      );
      if (!row) throw new Error('Could not save the prompt.');
      first.push(row);
    }
    await saveOrder(tx, [...first, ...list.filter((had) => !first.some((one) => one.id === had.id))]);
    return { added: prompts.length - moved, moved };
  });
}

/** Move the prompt at one position to another. Returns it, or nothing if there is no such prompt. */
export async function moveDailyPrompt(db: Db, guildId: string, from: number, to: number): Promise<DailyPrompt | undefined> {
  return db.transaction(async (tx) => {
    const list = await dailyPrompts(tx, guildId);
    const moved = list[from - 1];
    if (!moved) return undefined;
    const rest = list.filter((prompt) => prompt.id !== moved.id);
    const at = Math.min(Math.max(to, 1), list.length);
    rest.splice(at - 1, 0, moved);
    await saveOrder(tx, rest);
    return { ...moved, position: at };
  });
}

/** Take the prompt at this position off the list. Pods that have not had it never will. */
export async function removeDailyPrompt(db: Db, guildId: string, position: number, now: Date): Promise<DailyPrompt | undefined> {
  return db.transaction(async (tx) => {
    const list = await dailyPrompts(tx, guildId);
    const removed = list[position - 1];
    if (!removed) return undefined;
    await tx.query('update daily_prompts set removed_at = $2 where id = $1', [removed.id, now]);
    await saveOrder(
      tx,
      list.filter((prompt) => prompt.id !== removed.id),
    );
    return removed;
  });
}

/**
 * Change the wording of the prompt at this position, and its example if one is given (null
 * takes the example away). Returns it as it was. Pods that have had it are not sent it again.
 */
export async function editDailyPrompt(
  db: Db,
  guildId: string,
  position: number,
  body: string,
  example?: string | null,
): Promise<DailyPrompt | undefined> {
  const before = (await dailyPrompts(db, guildId))[position - 1];
  if (!before) return undefined;
  await db.query('update daily_prompts set body = $2, example = $3 where id = $1', [
    before.id,
    body,
    example === undefined ? before.example : example,
  ]);
  return before;
}

/** The first prompt on the list that this pod has not had. */
export async function nextDailyPrompt(db: Db, guildId: string, podId: number): Promise<DailyPrompt | undefined> {
  const [row] = await db.query<{ id: number; position: number; body: string; example: string | null }>(
    `select d.id, d.position, d.body, d.example from daily_prompts d
     where d.guild_id = $1 and d.removed_at is null
       and not exists (select 1 from pod_prompts pp where pp.pod_id = $2 and pp.prompt_id = d.id)
     order by d.position, d.id limit 1`,
    [guildId, podId],
  );
  return row;
}

/**
 * Open pods with someone in them that are due a prompt: they were open before `openedBefore`,
 * the time the day's prompt goes out, there is a prompt on the list they have not had, and they
 * have been sent none since `since` (by default the same time).
 */
export async function podsDueDailyPrompt(db: Db, guildId: string, openedBefore: Date, since: Date = openedBefore): Promise<number[]> {
  const rows = await db.query<{ id: number }>(
    `select p.id from pods p
     where p.guild_id = $1 and p.closed_at is null and p.opened_at < $2
       and exists (select 1 from seats s where s.pod_id = p.id and s.left_at is null and not s.host)
       and not exists (select 1 from pod_prompts pp where pp.pod_id = p.id and pp.sent_at >= $3)
       and exists (
         select 1 from daily_prompts d
         where d.guild_id = p.guild_id and d.removed_at is null
           and not exists (select 1 from pod_prompts pp where pp.pod_id = p.id and pp.prompt_id = d.id)
       )
     order by p.id`,
    [guildId, openedBefore, since],
  );
  return rows.map((row) => row.id);
}

/**
 * Mark a prompt as this pod's, before it is sent, so it can never go out twice. Refused if
 * the pod has had this prompt, or has been sent any prompt since `since`.
 */
export async function claimDailyPrompt(db: Db, podId: number, promptId: number, now: Date, since: Date): Promise<boolean> {
  const rows = await db.query(
    `insert into pod_prompts (pod_id, prompt_id, sent_at)
     select $1::int, $2::int, $3::timestamptz
     where not exists (select 1 from pod_prompts where pod_id = $1::int and sent_at >= $4::timestamptz)
     on conflict do nothing returning pod_id`,
    [podId, promptId, now, since],
  );
  return rows.length > 0;
}

export async function setDailyPromptReach(db: Db, podId: number, promptId: number, roomsReached: number): Promise<void> {
  await db.query('update pod_prompts set rooms_reached = $3 where pod_id = $1 and prompt_id = $2', [podId, promptId, roomsReached]);
}

/** The last prompt from the daily list that this pod was sent, if it has had one. */
export async function latestDailyPrompt(db: Db, podId: number): Promise<NewPrompt | undefined> {
  const [row] = await db.query<{ body: string; example: string | null }>(
    `select d.body, d.example from pod_prompts pp join daily_prompts d on d.id = pp.prompt_id
     where pp.pod_id = $1 order by pp.sent_at desc, d.position desc limit 1`,
    [podId],
  );
  return row;
}

/** How far an open pod has got through the list. */
export interface PromptProgress {
  podId: number;
  name: string;
  /** The prompts this pod has had, including any since taken off the list. */
  had: Set<number>;
  lastSentAt: Date | null;
}

export async function promptProgress(db: Db, guildId: string): Promise<PromptProgress[]> {
  const pods = await db.query<{ id: number; name: string }>(
    'select id, name from pods where guild_id = $1 and closed_at is null order by name, id',
    [guildId],
  );
  const sent = await db.query<{ pod_id: number; prompt_id: number; sent_at: Date | string }>(
    `select pp.pod_id, pp.prompt_id, pp.sent_at from pod_prompts pp
     join pods p on p.id = pp.pod_id where p.guild_id = $1 and p.closed_at is null`,
    [guildId],
  );
  return pods.map((pod) => {
    const rows = sent.filter((row) => row.pod_id === pod.id);
    const times = rows.map((row) => new Date(row.sent_at).getTime());
    return {
      podId: pod.id,
      name: pod.name,
      had: new Set(rows.map((row) => row.prompt_id)),
      lastSentAt: times.length > 0 ? new Date(Math.max(...times)) : null,
    };
  });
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
  // The host hears what a pod hears, in their room for that pod. They have no front desk.
  const column = which === 'pod' ? 'coalesce(s.room_channel_id, m.room_channel_id)' : 'm.desk_channel_id';
  const rows = await db.query<{ channel_id: string }>(
    `select ${column} as channel_id from seats s
     join members m on m.id = s.member_id join pods p on p.id = s.pod_id
     where p.guild_id = $1 and p.closed_at is null and s.left_at is null
       and ${column} is not null and ($2::int is null or p.id = $2::int)
     order by p.id, s.id`,
    [guildId, podId],
  );
  return rows.map((row) => row.channel_id);
}

/** The open pod that goes by this number, which is how staff name a pod in a command. */
export async function openPodByName(db: Db, guildId: string, name: string): Promise<number | undefined> {
  const [row] = await db.query<{ id: number }>(
    'select id from pods where guild_id = $1 and lower(name) = lower($2) and closed_at is null',
    [guildId, name],
  );
  return row?.id;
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

export async function setCheckinWeek(db: Db, podId: number, week: number, now: Date): Promise<void> {
  await db.query('update pods set last_checkin_week = $2, last_checkin_at = $3 where id = $1', [podId, week, now]);
}

/** Pods whose latest check-in was posted at least `afterMs` ago and has not had its reminder yet. */
export async function podsDueReminder(db: Db, guildId: string, now: Date, afterMs: number): Promise<{ podId: number; week: number }[]> {
  const rows = await db.query<{ id: number; last_checkin_week: number }>(
    `select id, last_checkin_week from pods
     where guild_id = $1 and closed_at is null and last_checkin_week > last_reminder_week
       and last_checkin_at is not null and last_checkin_at <= $2
     order by id`,
    [guildId, new Date(now.getTime() - afterMs)],
  );
  return rows.map((row) => ({ podId: row.id, week: row.last_checkin_week }));
}

export async function setReminderWeek(db: Db, podId: number, week: number): Promise<void> {
  await db.query('update pods set last_reminder_week = $2 where id = $1', [podId, week]);
}

/** The front desks of the people in a pod who have not answered that week's check-in. */
export async function desksWithoutCheckin(db: Db, podId: number, week: number): Promise<string[]> {
  const rows = await db.query<{ desk_channel_id: string }>(
    `select m.desk_channel_id from seats s join members m on m.id = s.member_id
     where s.pod_id = $1 and s.left_at is null and m.desk_channel_id is not null
       and not exists (
         select 1 from answers a
         where a.member_id = m.id and a.survey = 'weekly' and a.period = $2 and a.pod_id = $1)
     order by s.id`,
    [podId, week],
  );
  return rows.map((row) => row.desk_channel_id);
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

// ---- Keep picks ----

/** Replace the pod-mates this member said they would most like to stay with. */
export async function saveKeepPicks(db: Db, memberId: number, podId: number, pickedIds: number[]): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query('delete from keep_picks where member_id = $1 and pod_id = $2', [memberId, podId]);
    for (const pickedId of new Set(pickedIds)) {
      if (pickedId === memberId) continue;
      await tx.query('insert into keep_picks (member_id, picked_id, pod_id) values ($1, $2, $3)', [memberId, pickedId, podId]);
    }
  });
}

export interface KeepPickSummary {
  podId: number;
  /** How many picks were made in the pod. */
  picks: number;
  /** Pairs who each picked the other. */
  mutualPairs: number;
}

/** Keep picks in each open pod, counting only people still seated in it. */
export async function keepPickSummaries(db: Db, guildId: string): Promise<KeepPickSummary[]> {
  const rows = await db.query<{ pod_id: number; picks: number; mutual: number }>(
    `select k.pod_id, count(*)::int as picks,
       count(*) filter (where k.member_id < k.picked_id and exists (
         select 1 from keep_picks r
         where r.pod_id = k.pod_id and r.member_id = k.picked_id and r.picked_id = k.member_id))::int as mutual
     from keep_picks k join pods p on p.id = k.pod_id
     where p.guild_id = $1 and p.closed_at is null
       and exists (select 1 from seats s where s.pod_id = k.pod_id and s.member_id = k.member_id and s.left_at is null)
       and exists (select 1 from seats s where s.pod_id = k.pod_id and s.member_id = k.picked_id and s.left_at is null)
     group by k.pod_id order by k.pod_id`,
    [guildId],
  );
  return rows.map((row) => ({ podId: row.pod_id, picks: row.picks, mutualPairs: row.mutual }));
}

/** Pairs of members who each picked the other, in any pod, as [lower id, higher id]. */
export async function mutualKeepPairs(db: Db, guildId: string): Promise<[number, number][]> {
  const rows = await db.query<{ a: number; b: number }>(
    `select distinct k.member_id as a, k.picked_id as b
     from keep_picks k join pods p on p.id = k.pod_id
     where p.guild_id = $1 and k.member_id < k.picked_id and exists (
       select 1 from keep_picks r
       where r.pod_id = k.pod_id and r.member_id = k.picked_id and r.picked_id = k.member_id)
     order by 1, 2`,
    [guildId],
  );
  return rows.map((row) => [row.a, row.b]);
}

// ---- Blocks ----

/** Who sent the note that this message is a copy of. */
export async function noteSender(db: Db, messageId: string): Promise<{ podId: number; senderId: number; nickname: string } | undefined> {
  const [row] = await db.query<{ pod_id: number; member_id: number; nickname: string }>(
    `select n.pod_id, n.member_id, m.nickname
     from note_copies c join notes n on n.id = c.note_id join members m on m.id = n.member_id
     where c.message_id = $1`,
    [messageId],
  );
  return row && { podId: row.pod_id, senderId: row.member_id, nickname: row.nickname };
}

/** Returns false if this block already existed. */
export async function addBlock(db: Db, blockerId: number, blockedId: number): Promise<boolean> {
  const rows = await db.query(
    'insert into blocks (blocker_id, blocked_id) values ($1, $2) on conflict do nothing returning blocker_id',
    [blockerId, blockedId],
  );
  return rows.length > 0;
}

/** Lift the block one member set on another. Returns false if they had not set one. */
export async function removeBlock(db: Db, blockerId: number, blockedId: number): Promise<boolean> {
  const rows = await db.query('delete from blocks where blocker_id = $1 and blocked_id = $2 returning blocker_id', [
    blockerId,
    blockedId,
  ]);
  return rows.length > 0;
}

/** Lift any block between two members, whichever of them set it. Returns how many were lifted. */
export async function removeBlocks(db: Db, a: number, b: number): Promise<number> {
  const rows = await db.query(
    `delete from blocks where (blocker_id = $1 and blocked_id = $2) or (blocker_id = $2 and blocked_id = $1)
     returning blocker_id`,
    [a, b],
  );
  return rows.length;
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

/** Every pair in this server with a block between them, whichever of the two set it. */
export async function blockedPairs(db: Db, guildId: string): Promise<[number, number][]> {
  const rows = await db.query<{ blocker_id: number; blocked_id: number }>(
    'select b.blocker_id, b.blocked_id from blocks b join members m on m.id = b.blocker_id where m.guild_id = $1',
    [guildId],
  );
  return rows.map((row) => [row.blocker_id, row.blocked_id]);
}

/**
 * For everyone whose latest seat ended because staff closed their pod: which pod that was.
 * Used so the same group is not simply put back together.
 */
export async function lastClosedPods(db: Db, guildId: string): Promise<Map<number, number>> {
  const rows = await db.query<{ member_id: number; pod_id: number; left_reason: string | null }>(
    `select distinct on (s.member_id) s.member_id, s.pod_id, s.left_reason
     from seats s join pods p on p.id = s.pod_id
     where p.guild_id = $1 order by s.member_id, s.id desc`,
    [guildId],
  );
  return new Map(rows.filter((row) => row.left_reason === 'pod closed').map((row) => [row.member_id, row.pod_id]));
}

/** Whether any two of these members have a block between them. */
export async function anyBlockAmong(db: Db, memberIds: number[]): Promise<boolean> {
  if (memberIds.length < 2) return false;
  const list = memberIds.map((id) => Number(id)).join(',');
  const rows = await db.query(`select 1 from blocks where blocker_id in (${list}) and blocked_id in (${list}) limit 1`);
  return rows.length > 0;
}

// ---- Closing a pod ----

/** Every copy of every voice note this member sent, wherever it was relayed. */
export async function noteCopiesBy(db: Db, memberId: number): Promise<NoteCopy[]> {
  const rows = await db.query<{ channel_id: string; message_id: string }>(
    `select c.channel_id, c.message_id from note_copies c join notes n on n.id = c.note_id
     where n.member_id = $1 order by c.channel_id`,
    [memberId],
  );
  return rows.map((row) => ({ channelId: row.channel_id, messageId: row.message_id }));
}

/** Close a pod and end every seat in it, the host's included. Returns the members who were seated. */
export async function closePod(db: Db, guildId: string, podId: number): Promise<Member[] | undefined> {
  return db.transaction(async (tx) => {
    const closed = await tx.query(
      'update pods set closed_at = now() where guild_id = $1 and id = $2 and closed_at is null returning id',
      [guildId, podId],
    );
    if (closed.length === 0) return undefined;
    const members = await tx.query<MemberRow>(
      `select m.* from seats s join members m on m.id = s.member_id
       where s.pod_id = $1 and s.left_at is null and not s.host order by s.id`,
      [podId],
    );
    await tx.query(
      `update seats set left_at = now(), left_reason = 'pod closed' where pod_id = $1 and left_at is null`,
      [podId],
    );
    return members.map(toMember);
  });
}

// ---- Reports ----

/** `removed` is out of their pod and not placed again; `kicked` is that and out of the server too. */
export type ReportStatus = 'open' | 'warned' | 'removed' | 'kicked' | 'dismissed';

export interface Report {
  reportId: number;
  podId: number;
  reporterId: number;
  reportedId: number;
  /** The voice note the report is about, if the member picked one. */
  noteId: number | null;
  details: string;
  status: ReportStatus;
  /** The report's message in the staff reports channel. */
  cardMessageId: string | null;
  handledBy: string | null;
}

interface ReportRow extends Row {
  id: number;
  pod_id: number;
  reporter_id: number;
  reported_id: number;
  note_id: number | null;
  details: string;
  status: ReportStatus;
  card_message_id: string | null;
  handled_by: string | null;
}

const toReport = (row: ReportRow): Report => ({
  reportId: row.id,
  podId: row.pod_id,
  reporterId: row.reporter_id,
  reportedId: row.reported_id,
  noteId: row.note_id,
  details: row.details,
  status: row.status,
  cardMessageId: row.card_message_id,
  handledBy: row.handled_by,
});

export async function addReport(
  db: Db,
  report: { reporterId: number; reportedId: number; podId: number; noteId: number | null; details: string },
): Promise<Report> {
  const [row] = await db.query<ReportRow>(
    `insert into member_reports (reporter_id, reported_id, pod_id, note_id, details)
     values ($1, $2, $3, $4, $5) returning *`,
    [report.reporterId, report.reportedId, report.podId, report.noteId, report.details],
  );
  if (!row) throw new Error('Could not save the report.');
  return toReport(row);
}

export async function getReport(db: Db, reportId: number): Promise<Report | undefined> {
  const [row] = await db.query<ReportRow>('select * from member_reports where id = $1', [reportId]);
  return row && toReport(row);
}

export async function setReportCard(db: Db, reportId: number, messageId: string): Promise<void> {
  await db.query('update member_reports set card_message_id = $2 where id = $1', [reportId, messageId]);
}

/**
 * Record what staff decided. A report can be warned once, and after that the member can still
 * be removed or the report dismissed; any of those closes it. Returns false if the step is not allowed, so two
 * staff pressing at once cannot both act.
 */
export async function settleReport(
  db: Db,
  reportId: number,
  status: Exclude<ReportStatus, 'open'>,
  handledBy: string,
  now: Date,
): Promise<boolean> {
  const from = status === 'warned' ? `('open')` : `('open', 'warned')`;
  const rows = await db.query(
    `update member_reports set status = $2, handled_by = $3, handled_at = $4,
       warned_at = case when $2 = 'warned' then $4 else warned_at end
     where id = $1 and status in ${from} returning id`,
    [reportId, status, handledBy, now],
  );
  return rows.length > 0;
}

/**
 * How many reports there have been about a member, and how many led to a warning. With
 * `beforeReportId`, only the reports made before that one are counted.
 */
export async function reportHistory(
  db: Db,
  memberId: number,
  beforeReportId: number | null = null,
): Promise<{ reports: number; warnings: number }> {
  const [row] = await db.query<{ reports: number; warnings: number }>(
    `select count(*)::int as reports, count(warned_at)::int as warnings
     from member_reports where reported_id = $1 and ($2::int is null or id < $2::int)`,
    [memberId, beforeReportId],
  );
  return { reports: row?.reports ?? 0, warnings: row?.warnings ?? 0 };
}

export interface PastReport {
  reportId: number;
  status: ReportStatus;
  /** Whether it led to a warning, even if it was settled another way afterwards. */
  warned: boolean;
  details: string;
  createdAt: Date;
}

/** The reports made about a member before this one, newest first, so staff can see what came before. */
export async function earlierReports(db: Db, memberId: number, beforeReportId: number, limit: number): Promise<PastReport[]> {
  const rows = await db.query<{ id: number; status: ReportStatus; warned_at: Date | null; details: string; created_at: Date | string }>(
    `select id, status, warned_at, details, created_at from member_reports
     where reported_id = $1 and id < $2 order by id desc limit ${Number(limit)}`,
    [memberId, beforeReportId],
  );
  return rows.map((row) => ({
    reportId: row.id,
    status: row.status,
    warned: row.warned_at !== null,
    details: row.details,
    createdAt: new Date(row.created_at),
  }));
}

export interface HeardNote {
  noteId: number;
  sentAt: Date;
  seconds: number;
  /** The copy of the note in the listener's own room. */
  messageId: string;
}

/** The latest notes one member sent, as they arrived in another member's room. */
export async function recentNotesHeard(db: Db, senderId: number, listenerRoomId: string, limit: number): Promise<HeardNote[]> {
  const rows = await db.query<{ id: number; sent_at: Date | string; seconds: number; message_id: string }>(
    `select n.id, n.sent_at, n.seconds, c.message_id
     from notes n join note_copies c on c.note_id = n.id and c.channel_id = $2
     where n.member_id = $1
     order by n.sent_at desc, n.id desc limit ${Number(limit)}`,
    [senderId, listenerRoomId],
  );
  return rows.map((row) => ({
    noteId: row.id,
    sentAt: new Date(row.sent_at),
    seconds: Number(row.seconds),
    messageId: row.message_id,
  }));
}


// ---- Combining pods ----

/** Close several pods and seat everyone from them in one new pod. Call inside a transaction. */
export async function combinePods(
  tx: Db,
  guildId: string,
  podIds: number[],
  pod: { name: string; genderRecipe: GenderRecipe; ageRecipe: AgeRecipe; size: number },
): Promise<number> {
  const list = podIds.map((id) => Number(id)).join(',');
  const members = await tx.query<{ member_id: number }>(
    // The host's seats end with the old pods. They are seated afresh in the new one, with a new room.
    `select member_id from seats where pod_id in (${list}) and left_at is null and not host order by pod_id, id`,
  );
  await tx.query(`update seats set left_at = now(), left_reason = 'pods combined' where pod_id in (${list}) and left_at is null`);
  await tx.query(`update pods set closed_at = now() where id in (${list})`);
  const [row] = await tx.query<{ id: number }>(
    'insert into pods (guild_id, gender_recipe, age_recipe, size, name, filled_at) values ($1, $2, $3, $4, $5, now()) returning id',
    [guildId, pod.genderRecipe, pod.ageRecipe, pod.size, pod.name],
  );
  if (!row) throw new Error('Could not create the combined pod.');
  for (const { member_id } of members) {
    await tx.query('insert into seats (pod_id, member_id) values ($1, $2)', [row.id, member_id]);
  }
  // The new pod carries on down the prompt list from where its pods had got to, so nobody is
  // sent a prompt they have already had.
  await tx.query(
    `insert into pod_prompts (pod_id, prompt_id, sent_at)
     select $1::int, prompt_id, max(sent_at) from pod_prompts where pod_id in (${list}) group by prompt_id`,
    [row.id],
  );
  return row.id;
}

// ---- Erasing a member's data ----

/**
 * Remove what identifies a person: their account, nickname, form answers and survey answers.
 * The record of how many notes a pod exchanged stays, with nothing left to say whose they were.
 */
export async function eraseMember(db: Db, memberId: number): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query(`update seats set left_at = now(), left_reason = 'data erased' where member_id = $1 and left_at is null`, [
      memberId,
    ]);
    await tx.query('delete from answers where member_id = $1', [memberId]);
    await tx.query('delete from blocks where blocker_id = $1 or blocked_id = $1', [memberId]);
    await tx.query('delete from keep_picks where member_id = $1 or picked_id = $1', [memberId]);
    // Where each copy of their voice notes lived. The count of notes stays.
    await tx.query('delete from note_copies where note_id in (select id from notes where member_id = $1)', [memberId]);
    // What they said, written out, goes too, and so does any recap that may repeat it.
    await tx.query('delete from pod_recaps where pod_id in (select pod_id from notes where member_id = $1 and transcript is not null)', [memberId]);
    await tx.query('update notes set transcript = null where member_id = $1', [memberId]);
    await tx.query('delete from recap_waiting where member_id = $1', [memberId]);
    await tx.query('delete from welcome_answers where member_id = $1', [memberId]);
    await tx.query(`update member_reports set details = '' where reporter_id = $1`, [memberId]);
    await tx.query(
      'delete from intake_nudges n using members m where m.id = $1 and n.guild_id = m.guild_id and n.user_id = m.user_id',
      [memberId],
    );
    await tx.query(
      `update members set
         user_id = 'erased-' || id, nickname = null, avatar = null, gender = null, age_band = null, interests = null,
         adult_confirmed_at = null, room_channel_id = null, desk_channel_id = null, waiting_message_id = null,
         hello_channel_id = null, hello_message_id = null, hello_seconds = null, hello_note_id = null,
         inactive_since = null, nickname_offers = null, left_at = coalesce(left_at, now())
       where id = $1`,
      [memberId],
    );
  });
}

// ---- The reminder to finish signing up ----

/** Where each person on record has got to with signing up, by their Discord account. */
export async function signUpProgress(
  db: Db,
  guildId: string,
): Promise<
  Map<string, { signedUp: boolean; removed: boolean; answeredForm: boolean; again: boolean; restartedAt: Date | null; roomId: string | null }>
> {
  const rows = await db.query<{
    user_id: string;
    signed_up: boolean;
    removed: boolean;
    answered: boolean;
    restarted_at: Date | string | null;
    room_channel_id: string | null;
  }>(
    `select user_id, signed_up_at is not null as signed_up, removed_at is not null as removed, gender is not null as answered, restarted_at,
       room_channel_id
     from members where guild_id = $1`,
    [guildId],
  );
  return new Map(
    rows.map((row) => [
      row.user_id,
      {
        signedUp: row.signed_up,
        removed: row.removed,
        answeredForm: row.answered,
        again: row.restarted_at !== null,
        restartedAt: row.restarted_at === null ? null : new Date(row.restarted_at),
        // Someone with a room who has not signed up has only their hello left to record.
        roomId: row.signed_up ? null : row.room_channel_id,
      },
    ]),
  );
}

/** The reminders to sign up, in the order they go out. The last one, before removal, is kept apart. */
export type SignUpReminder = 'welcome' | 'hour' | 'six';

/** When each reminder went to someone, and whether the latest got through. */
export interface RemindersSent {
  welcomeAt: Date | null;
  hourAt: Date | null;
  sixAt: Date | null;
  lastCallAt: Date | null;
  /** False once a message could not reach them, because their direct messages are closed. */
  reached: boolean;
}

/** For each person who has been sent any reminder to sign up: which, and when. */
export async function signUpReminders(db: Db, guildId: string): Promise<Map<string, RemindersSent>> {
  const rows = await db.query<{
    user_id: string;
    welcome_at: Date | string | null;
    hour_at: Date | string | null;
    nudged_at: Date | string | null;
    last_call_at: Date | string | null;
    reached: boolean;
  }>('select user_id, welcome_at, hour_at, nudged_at, last_call_at, reached from intake_nudges where guild_id = $1', [guildId]);
  const date = (value: Date | string | null) => (value === null ? null : new Date(value));
  return new Map(
    rows.map((row) => [
      row.user_id,
      { welcomeAt: date(row.welcome_at), hourAt: date(row.hour_at), sixAt: date(row.nudged_at), lastCallAt: date(row.last_call_at), reached: row.reached },
    ]),
  );
}

const REMINDER_COLUMN: Record<SignUpReminder, string> = { welcome: 'welcome_at', hour: 'hour_at', six: 'nudged_at' };

/** Put on record that someone was sent, or could not be sent, one of the reminders to sign up. */
export async function recordReminder(
  db: Db,
  guildId: string,
  userId: string,
  reminder: SignUpReminder,
  now: Date,
  reached: boolean,
): Promise<void> {
  const column = REMINDER_COLUMN[reminder];
  await db.query(
    `insert into intake_nudges (guild_id, user_id, ${column}, reached) values ($1, $2, $3, $4)
     on conflict (guild_id, user_id) do update set ${column} = excluded.${column}, reached = excluded.reached`,
    [guildId, userId, now, reached],
  );
}

/** Put on record that someone was sent, or could not be sent, the last reminder before removal. */
export async function recordLastCall(db: Db, guildId: string, userId: string, now: Date, reached: boolean): Promise<void> {
  await db.query(
    `insert into intake_nudges (guild_id, user_id, reached, last_call_at) values ($1, $2, $4, $3)
     on conflict (guild_id, user_id) do update set last_call_at = excluded.last_call_at`,
    [guildId, userId, now, reached],
  );
}

// ---- The welcome questions ----

/** Put on record that someone has been sent the welcome questions. */
export async function setWelcomeAsked(db: Db, memberId: number, now: Date): Promise<void> {
  await db.query('update members set welcome_asked_at = $2 where id = $1', [memberId, now]);
}

/** Keep someone's answers to the welcome questions. Answering again replaces what they said. */
export async function saveWelcomeAnswers(db: Db, memberId: number, answers: { question: string; answer: string }[], now: Date): Promise<void> {
  await db.transaction(async (tx) => {
    for (const { question, answer } of answers) {
      await tx.query(
        `insert into welcome_answers (member_id, question, answer, answered_at) values ($1, $2, $3, $4)
         on conflict (member_id, question) do update set answer = excluded.answer, answered_at = excluded.answered_at`,
        [memberId, question, answer, now],
      );
    }
    await tx.query('update members set welcome_answered_at = $2 where id = $1', [memberId, now]);
  });
}

/** Signed-up members waiting for a pod who have not been sent the welcome questions, nor answered them. */
export async function waitingWithoutWelcome(db: Db, guildId: string): Promise<Member[]> {
  const rows = await db.query<MemberRow>(
    `select m.* from members m
     where m.guild_id = $1 and m.signed_up_at is not null and m.left_at is null and m.removed_at is null and not m.host
       and m.welcome_asked_at is null and m.welcome_answered_at is null and m.desk_channel_id is not null
       and not exists (select 1 from seats s where s.member_id = m.id and s.left_at is null)
     order by m.id`,
    [guildId],
  );
  return rows.map(toMember);
}

// ---- Changes made once ----

/** Claim a one-time task for a server. Returns false if it has been done there already. */
export async function claimOneTimeTask(db: Db, name: string, guildId: string, now: Date): Promise<boolean> {
  const rows = await db.query(
    'insert into one_time_tasks (name, guild_id, done_at) values ($1, $2, $3) on conflict do nothing returning name',
    [name, guildId, now],
  );
  return rows.length > 0;
}

// ---- People who leave ----

export type DepartureHow = 'left' | 'quiet' | 'never signed up';

/** Put on record that someone left or was removed, and whether the bot could reach them to ask why. */
export async function recordDeparture(db: Db, guildId: string, userId: string, how: DepartureHow, reached: boolean, now: Date): Promise<void> {
  await db.query('insert into departures (guild_id, user_id, left_at, how, reached) values ($1, $2, $3, $4, $5)', [
    guildId,
    userId,
    now,
    how,
    reached,
  ]);
}

export async function setInviteUrl(db: Db, guildId: string, url: string | null): Promise<void> {
  await db.query(
    `insert into guild_settings (guild_id, invite_url) values ($1, $2)
     on conflict (guild_id) do update set invite_url = excluded.invite_url`,
    [guildId, url],
  );
}

/**
 * Which server a direct message to the bot is about: the one where this person most recently
 * left, was reminded to sign up, or started signing up. With it, who they were there.
 */
export async function directMessageContext(
  db: Db,
  userId: string,
): Promise<{ guildId: string; nickname: string | null; leftAt: Date | null } | undefined> {
  const [row] = await db.query<{ guild_id: string; at: Date | string }>(
    `select guild_id, at from (
       select guild_id, left_at as at from departures where user_id = $1
       union all select guild_id, greatest(welcome_at, hour_at, nudged_at, last_call_at) from intake_nudges where user_id = $1
       union all select guild_id, created_at from members where user_id = $1
     ) seen order by at desc limit 1`,
    [userId],
  );
  if (!row) return undefined;
  const [member] = await db.query<{ nickname: string | null }>('select nickname from members where guild_id = $1 and user_id = $2', [
    row.guild_id,
    userId,
  ]);
  const [left] = await db.query<{ left_at: Date | string }>(
    'select left_at from departures where guild_id = $1 and user_id = $2 order by left_at desc limit 1',
    [row.guild_id, userId],
  );
  return { guildId: row.guild_id, nickname: member?.nickname ?? null, leftAt: left ? new Date(left.left_at) : null };
}

// ---- Transcripts and recaps ----

/** How long a note or a recap that has been handed out is held, before it is handed out again. */
const CLAIM_MS = 10 * 60 * 1000;

/** Turn transcribing on for every server that does not have it yet. Only notes sent from then on are transcribed. */
export async function startTranscribing(db: Db, now: Date): Promise<void> {
  await db.query('update guild_settings set transcripts_from = $1 where transcripts_from is null', [now]);
}

/** A voice note waiting to be written out. */
export interface PendingNote {
  id: number;
  guildId: string;
  podId: number;
  podName: string;
  nickname: string | null;
  seconds: number;
  sentAt: Date;
}

/**
 * Hand out voice notes that have no transcript yet, oldest first, and hold them for a few
 * minutes so two requests are not given the same ones. One that is never finished is handed
 * out again later.
 */
export async function claimPendingNotes(db: Db, limit: number, now: Date): Promise<PendingNote[]> {
  const rows = await db.query<{
    id: number;
    guild_id: string;
    pod_id: number;
    name: string;
    nickname: string | null;
    seconds: number;
    sent_at: Date | string;
  }>(
    `with claimed as (
       update notes set transcript_claimed_at = $1 where id in (
         select n.id from notes n join pods p on p.id = n.pod_id join guild_settings g on g.guild_id = p.guild_id
         where n.transcribed_at is null and g.transcripts_from is not null and n.sent_at >= g.transcripts_from
           and (n.transcript_claimed_at is null or n.transcript_claimed_at < $2)
         order by n.id limit $3
       ) returning id
     )
     select n.id, p.guild_id, n.pod_id, p.name, m.nickname, n.seconds, n.sent_at
     from notes n join pods p on p.id = n.pod_id join members m on m.id = n.member_id
     where n.id in (select id from claimed) order by n.id`,
    [now, new Date(now.getTime() - CLAIM_MS), limit],
  );
  return rows.map((row) => ({
    id: row.id,
    guildId: row.guild_id,
    podId: row.pod_id,
    podName: row.name,
    nickname: row.nickname,
    seconds: Number(row.seconds),
    sentAt: new Date(row.sent_at),
  }));
}

/** Which server a note was sent in, for fetching its audio. Nothing for a note that is already settled or does not exist. */
export async function noteToTranscribe(db: Db, noteId: number): Promise<{ guildId: string; podId: number } | undefined> {
  const [row] = await db.query<{ guild_id: string; pod_id: number }>(
    'select p.guild_id, n.pod_id from notes n join pods p on p.id = n.pod_id where n.id = $1',
    [noteId],
  );
  return row && { guildId: row.guild_id, podId: row.pod_id };
}

/**
 * Keep what was said in a note, or with null mark it as one that cannot be written out, so it
 * is not handed out again. Sending the same transcript twice changes nothing. Returns the
 * note's pod, or nothing if there is no such note.
 */
export async function saveTranscript(db: Db, noteId: number, text: string | null, now: Date): Promise<number | undefined> {
  const [row] = await db.query<{ pod_id: number }>(
    'update notes set transcript = $2, transcribed_at = $3, transcript_claimed_at = null where id = $1 returning pod_id',
    [noteId, text, now],
  );
  return row?.pod_id;
}

/** A pod's recap, how many notes have been written out since it, and how many in all. */
export async function recapState(
  db: Db,
  podId: number,
): Promise<{ recap: string | null; newer: number; transcribed: number }> {
  const [row] = await db.query<{ body: string | null; newer: number; transcribed: number }>(
    `select r.body,
       (select count(*)::int from notes n where n.pod_id = $1 and n.transcript <> '' and n.id > coalesce(r.upto_note_id, 0)) as newer,
       (select count(*)::int from notes n where n.pod_id = $1 and n.transcript <> '') as transcribed
     from (select 1) one left join pod_recaps r on r.pod_id = $1`,
    [podId],
  );
  return { recap: row?.body ?? null, newer: row?.newer ?? 0, transcribed: row?.transcribed ?? 0 };
}

/** Ask for a pod's recap to be written. With a member, they are shown it at their front desk when it arrives. */
export async function wantRecap(db: Db, podId: number, memberId: number | null, now: Date): Promise<void> {
  await db.query('update pods set recap_wanted_at = coalesce(recap_wanted_at, $2) where id = $1', [podId, now]);
  if (memberId !== null) {
    await db.query('insert into recap_waiting (pod_id, member_id, asked_at) values ($1, $2, $3) on conflict do nothing', [podId, memberId, now]);
  }
}

/** A recap that is waiting to be written: what the pod said since its last one. */
export interface PendingRecap {
  podId: number;
  guildId: string;
  podName: string;
  /** The recap before this one, to carry on from. */
  previous: string | null;
  /** The latest note included. It is sent back with the recap, so the bot knows what the recap covers. */
  upto: number;
  notes: { nickname: string | null; sentAt: Date; text: string }[];
}

/** How many of a pod's latest notes go into a recap. */
const RECAP_NOTES = 60;

/** Hand out the recaps that are wanted and have something new to go on, and hold them for a few minutes. */
export async function claimPendingRecaps(db: Db, now: Date): Promise<PendingRecap[]> {
  const pods = await db.query<{ id: number; guild_id: string; name: string; previous: string | null; upto: number }>(
    `update pods p set recap_claimed_at = $1
     from (
       select p2.id, r.body as previous, coalesce(r.upto_note_id, 0) as upto
       from pods p2 left join pod_recaps r on r.pod_id = p2.id
       where p2.recap_wanted_at is not null and p2.closed_at is null
         and (p2.recap_claimed_at is null or p2.recap_claimed_at < $2)
         and exists (select 1 from notes n where n.pod_id = p2.id and n.transcript <> '' and n.id > coalesce(r.upto_note_id, 0))
     ) due
     where p.id = due.id returning p.id, p.guild_id, p.name, due.previous, due.upto`,
    [now, new Date(now.getTime() - CLAIM_MS)],
  );
  const result: PendingRecap[] = [];
  for (const pod of pods) {
    const notes = await db.query<{ id: number; nickname: string | null; sent_at: Date | string; transcript: string }>(
      `select * from (
         select n.id, m.nickname, n.sent_at, n.transcript from notes n join members m on m.id = n.member_id
         where n.pod_id = $1 and n.transcript <> '' and n.id > $2 order by n.id desc limit $3
       ) latest order by id`,
      [pod.id, pod.upto, RECAP_NOTES],
    );
    result.push({
      podId: pod.id,
      guildId: pod.guild_id,
      podName: pod.name,
      previous: pod.previous,
      upto: notes.at(-1)?.id ?? pod.upto,
      notes: notes.map((note) => ({ nickname: note.nickname, sentAt: new Date(note.sent_at), text: note.transcript })),
    });
  }
  return result.sort((a, b) => a.podId - b.podId);
}

/**
 * Keep a pod's recap. Returns the server it is in and the front desks of the newcomers who
 * were waiting for it, who are then no longer waiting; or nothing if there is no such open pod.
 */
export async function saveRecap(
  db: Db,
  podId: number,
  body: string,
  upto: number,
  now: Date,
): Promise<{ guildId: string; desks: string[] } | undefined> {
  return db.transaction(async (tx) => {
    const [pod] = await tx.query<{ guild_id: string }>(
      'update pods set recap_wanted_at = null, recap_claimed_at = null where id = $1 and closed_at is null returning guild_id',
      [podId],
    );
    if (!pod) return undefined;
    await tx.query(
      `insert into pod_recaps (pod_id, body, upto_note_id, written_at) values ($1, $2, $3, $4)
       on conflict (pod_id) do update set body = excluded.body, upto_note_id = excluded.upto_note_id, written_at = excluded.written_at`,
      [podId, body, upto, now],
    );
    const waiting = await tx.query<{ desk_channel_id: string | null }>(
      `delete from recap_waiting w using members m where w.pod_id = $1 and m.id = w.member_id returning m.desk_channel_id`,
      [podId],
    );
    return { guildId: pod.guild_id, desks: waiting.flatMap((row) => (row.desk_channel_id ? [row.desk_channel_id] : [])) };
  });
}

// ---- Signing up again ----

/** Open pods, by their numbers. */
export async function openPodNames(db: Db, guildId: string): Promise<{ podId: number; name: string }[]> {
  const rows = await db.query<{ id: number; name: string }>('select id, name from pods where guild_id = $1 and closed_at is null order by id', [
    guildId,
  ]);
  return rows.map((row) => ({ podId: row.id, name: row.name }));
}

/**
 * Everyone here who has signed up, or has started to: the people a fresh start is about.
 * Not the host, not anyone who has left, and not anyone staff removed for good, who stays removed.
 */
export async function everyoneSigningUp(db: Db, guildId: string): Promise<Member[]> {
  const rows = await db.query<MemberRow>(
    `select * from members
     where guild_id = $1 and left_at is null and removed_at is null and not host
       and (signed_up_at is not null or gender is not null or room_channel_id is not null)
     order by id`,
    [guildId],
  );
  return rows.map(toMember);
}

/**
 * Take back someone's sign-up, so that they sign up again from the start. What they answered,
 * their name, picture and hello go. Their record stays, and with it any reports, removals and
 * blocks, so staff still see what came before. They are due the reminders to sign up once more.
 * `restartedAt` is set when this is because sign-up changed for everyone, and is null when it
 * is one person losing their place.
 */
export async function takeBackSignUp(db: Db, memberId: number, restartedAt: Date | null): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query(`update seats set left_at = now(), left_reason = 'signing up again' where member_id = $1 and left_at is null and not host`, [
      memberId,
    ]);
    await tx.query(
      'delete from intake_nudges n using members m where m.id = $1 and n.guild_id = m.guild_id and n.user_id = m.user_id',
      [memberId],
    );
    await tx.query(
      `update members set
         signed_up_at = null, nickname = null, avatar = null, gender = null, age_band = null, interests = null,
         adult_confirmed_at = null, room_channel_id = null, desk_channel_id = null, waiting_message_id = null,
         inactive_since = null, nickname_offers = null,
         hello_channel_id = null, hello_message_id = null, hello_seconds = null, hello_note_id = null,
         welcome_asked_at = null, restarted_at = $2
       where id = $1`,
      [memberId, restartedAt],
    );
  });
}

// ---- Starting again ----

/** Every channel the bot has recorded for this server's members. */
export async function memberChannels(db: Db, guildId: string): Promise<string[]> {
  const rows = await db.query<{ room_channel_id: string | null; desk_channel_id: string | null }>(
    'select room_channel_id, desk_channel_id from members where guild_id = $1',
    [guildId],
  );
  const hostRooms = await db.query<{ room_channel_id: string }>(
    `select s.room_channel_id from seats s join pods p on p.id = s.pod_id
     where p.guild_id = $1 and s.room_channel_id is not null`,
    [guildId],
  );
  return [...rows.flatMap((row) => [row.room_channel_id, row.desk_channel_id]), ...hostRooms.map((row) => row.room_channel_id)].filter(
    (id): id is string => id !== null,
  );
}

/**
 * Forget everyone and everything that happened in this server: members, pods, notes, answers,
 * reports, blocks, one-off prompts and how far each pod had got down the daily prompt list.
 * The settings, who the host is, the daily prompt list itself, the staff channel and the two
 * shared channels are kept. Returns how many members were forgotten.
 */
export async function wipeGuild(db: Db, guildId: string): Promise<number> {
  return db.transaction(async (tx) => {
    const pods = 'select id from pods where guild_id = $1';
    const members = 'select id from members where guild_id = $1';
    // Ordered so that nothing is deleted while another row still points at it.
    await tx.query(`delete from keep_picks where pod_id in (${pods})`, [guildId]);
    await tx.query(`delete from member_reports where pod_id in (${pods})`, [guildId]);
    await tx.query(`delete from blocks where blocker_id in (${members}) or blocked_id in (${members})`, [guildId]);
    await tx.query(`delete from answers where member_id in (${members})`, [guildId]);
    await tx.query(`delete from welcome_answers where member_id in (${members})`, [guildId]);
    await tx.query(`delete from note_copies where note_id in (select id from notes where pod_id in (${pods}))`, [guildId]);
    await tx.query(`delete from notes where pod_id in (${pods})`, [guildId]);
    await tx.query('delete from prompts where guild_id = $1', [guildId]);
    await tx.query(`delete from pod_prompts where pod_id in (${pods})`, [guildId]);
    await tx.query(`delete from recap_waiting where pod_id in (${pods})`, [guildId]);
    await tx.query(`delete from pod_recaps where pod_id in (${pods})`, [guildId]);
    await tx.query(`delete from seats where pod_id in (${pods})`, [guildId]);
    await tx.query('delete from pods where guild_id = $1', [guildId]);
    const forgotten = await tx.query('delete from members where guild_id = $1 returning id', [guildId]);
    await tx.query(
      'update guild_settings set last_digest_on = null, reports_channel_id = null, inactive_role_id = null where guild_id = $1',
      [guildId],
    );
    // With no other server's rows left, numbering starts again, so the first pod is pod 1.
    const [left] = await tx.query<{ rows: number }>(
      'select (select count(*) from members)::int + (select count(*) from pods)::int + (select count(*) from prompts)::int as rows',
    );
    if (left?.rows === 0) {
      await tx.query(
        `truncate table keep_picks, member_reports, blocks, answers, welcome_answers, note_copies, notes, prompts, pod_prompts,
           recap_waiting, pod_recaps, seats, pods, members restart identity`,
      );
    }
    return forgotten.length;
  });
}

// ---- Export ----

export interface ExportedAnswer {
  nickname: string | null;
  podId: number | null;
  podName: string | null;
  survey: string;
  period: number;
  question: string;
  value: number;
  answeredAt: Date;
}

/** Every survey answer given in this server, for the spreadsheet staff can download. */
export async function exportAnswers(db: Db, guildId: string): Promise<ExportedAnswer[]> {
  const rows = await db.query<{
    nickname: string | null;
    pod_id: number | null;
    pod_name: string | null;
    survey: string;
    period: number;
    question: string;
    value: number;
    answered_at: Date | string;
  }>(
    `select m.nickname, a.pod_id, p.name as pod_name, a.survey, a.period, a.question, a.value, a.answered_at
     from answers a join members m on m.id = a.member_id left join pods p on p.id = a.pod_id
     where m.guild_id = $1
     order by lower(m.nickname), m.id, a.survey, a.period, a.pod_id, a.question`,
    [guildId],
  );
  return rows.map((row) => ({
    nickname: row.nickname,
    podId: row.pod_id,
    podName: row.pod_name,
    survey: row.survey,
    period: row.period,
    question: row.question,
    value: row.value,
    answeredAt: new Date(row.answered_at),
  }));
}

export interface ExportedMember {
  nickname: string;
  /** Their answers to the welcome questions, by question. */
  welcome: Record<string, string>;
  gender: Gender | null;
  ageBand: number | null;
  interests: string[];
  signedUpAt: Date;
  status: 'in a pod' | 'waiting' | 'inactive' | 'removed' | 'left';
  podId: number | null;
  podName: string | null;
  genderRecipe: GenderRecipe | null;
  ageRecipe: AgeRecipe | null;
  notes: number;
  audioSeconds: number;
  lastNoteAt: Date | null;
}

/** Everyone who has signed up in this server, with where they are now and how much they have spoken. */
export async function exportMembers(db: Db, guildId: string): Promise<ExportedMember[]> {
  const rows = await db.query<{
    nickname: string;
    gender: Gender | null;
    age_band: number | null;
    interests: string[] | null;
    signed_up_at: Date | string;
    left_at: Date | string | null;
    removed_at: Date | string | null;
    inactive_since: Date | string | null;
    pod_id: number | null;
    pod_name: string | null;
    gender_recipe: GenderRecipe | null;
    age_recipe: AgeRecipe | null;
    notes: number;
    audio_seconds: number;
    last_note_at: Date | string | null;
    welcome: Record<string, string> | string | null;
  }>(
    `select m.nickname, m.gender, m.age_band, m.interests, m.signed_up_at, m.left_at, m.removed_at, m.inactive_since,
       (select coalesce(json_object_agg(w.question, w.answer), '{}'::json) from welcome_answers w where w.member_id = m.id) as welcome,
       p.id as pod_id, p.name as pod_name, p.gender_recipe, p.age_recipe,
       (select count(*)::int from notes n where n.member_id = m.id) as notes,
       (select coalesce(sum(n.seconds), 0)::float8 from notes n where n.member_id = m.id) as audio_seconds,
       (select max(n.sent_at) from notes n where n.member_id = m.id) as last_note_at
     from members m
     left join seats s on s.member_id = m.id and s.left_at is null
     left join pods p on p.id = s.pod_id
     where m.guild_id = $1 and m.signed_up_at is not null and m.nickname is not null
     order by m.signed_up_at, m.id`,
    [guildId],
  );
  return rows.map((row) => ({
    nickname: row.nickname,
    // Some drivers hand back JSON as text.
    welcome: typeof row.welcome === 'string' ? (JSON.parse(row.welcome) as Record<string, string>) : (row.welcome ?? {}),
    gender: row.gender,
    ageBand: row.age_band,
    interests: row.interests ?? [],
    signedUpAt: new Date(row.signed_up_at),
    status: row.removed_at ? 'removed' : row.left_at ? 'left' : row.pod_id !== null ? 'in a pod' : row.inactive_since ? 'inactive' : 'waiting',
    podId: row.pod_id,
    podName: row.pod_name,
    genderRecipe: row.gender_recipe,
    ageRecipe: row.age_recipe,
    notes: row.notes,
    audioSeconds: Number(row.audio_seconds),
    lastNoteAt: row.last_note_at === null ? null : new Date(row.last_note_at),
  }));
}
