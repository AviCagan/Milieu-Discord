import type { Db } from './client.js';

/**
 * Each migration is a list of single statements, applied once, in order, inside a transaction.
 * Never edit a migration that has shipped; add a new one.
 *
 * Every table has row level security switched on with no policies. The bot connects as the
 * table owner, which is not affected, while a hosted database's public API gets no access.
 */
const MIGRATIONS: { name: string; statements: string[] }[] = [
  {
    name: '001_initial',
    statements: [
      `create table guild_settings (
        guild_id text primary key,
        staff_channel_id text,
        overrides jsonb not null default '{}',
        last_digest_on text
      )`,
      `create table members (
        id integer generated always as identity primary key,
        guild_id text not null,
        user_id text not null,
        room_channel_id text,
        pod_name text,
        avatar smallint,
        gender text check (gender in ('man', 'woman', 'other')),
        age_band smallint,
        interests jsonb,
        adult_confirmed_at timestamptz,
        signed_up_at timestamptz,
        left_at timestamptz,
        created_at timestamptz not null default now(),
        unique (guild_id, user_id)
      )`,
      `create unique index members_pod_name on members (guild_id, lower(pod_name))`,
      `create unique index members_room on members (room_channel_id)`,
      `create table pods (
        id integer generated always as identity primary key,
        guild_id text not null,
        gender_recipe text not null check (gender_recipe in ('men', 'women', 'other', 'mixed')),
        age_recipe text not null check (age_recipe in ('narrow', 'any')),
        opened_at timestamptz not null default now(),
        closed_at timestamptz
      )`,
      `create table seats (
        id integer generated always as identity primary key,
        pod_id integer not null references pods (id),
        member_id integer not null references members (id),
        card_message_id text,
        joined_at timestamptz not null default now(),
        left_at timestamptz,
        left_reason text
      )`,
      `create unique index seats_one_open_per_member on seats (member_id) where left_at is null`,
      `create index seats_pod on seats (pod_id)`,
      `create table notes (
        id integer generated always as identity primary key,
        pod_id integer not null references pods (id),
        seat_id integer not null references seats (id),
        member_id integer not null references members (id),
        seconds real not null,
        delivered smallint not null,
        failed smallint not null,
        sent_at timestamptz not null
      )`,
      `create index notes_pod_time on notes (pod_id, sent_at)`,
      `create index notes_member_time on notes (member_id, sent_at)`,
      `create table note_copies (
        message_id text primary key,
        note_id integer not null references notes (id) on delete cascade,
        channel_id text not null
      )`,
      `create index note_copies_note on note_copies (note_id)`,
      `create table answers (
        member_id integer not null references members (id),
        survey text not null,
        period integer not null,
        question text not null,
        value smallint not null,
        answered_at timestamptz not null default now(),
        primary key (member_id, survey, period, question)
      )`,
      `alter table guild_settings enable row level security`,
      `alter table members enable row level security`,
      `alter table pods enable row level security`,
      `alter table seats enable row level security`,
      `alter table notes enable row level security`,
      `alter table note_copies enable row level security`,
      `alter table answers enable row level security`,
    ],
  },
  {
    name: '002_prompts_and_habit_loop',
    statements: [
      // How many seats a pod has, so a freed seat can be told from a full pod.
      `alter table pods add column size smallint`,
      `update pods set size = (select count(*) from seats where seats.pod_id = pods.id)`,
      `alter table pods alter column size set not null`,
      `alter table seats add column nudges_sent smallint not null default 0`,
      `alter table seats add column inactive_since timestamptz`,
      `create table prompts (
        id integer generated always as identity primary key,
        guild_id text not null,
        pod_id integer references pods (id),
        body text,
        voice_channel_id text,
        voice_message_id text,
        send_at timestamptz not null,
        sent_at timestamptz,
        rooms_reached integer,
        created_by text not null,
        created_at timestamptz not null default now()
      )`,
      `create index prompts_due on prompts (send_at) where sent_at is null`,
      `create table votes (
        id integer generated always as identity primary key,
        seat_id integer not null references seats (id),
        opened_at timestamptz not null,
        closes_at timestamptz not null,
        outcome text check (outcome in ('replaced', 'kept', 'cancelled'))
      )`,
      `create unique index votes_one_open_per_seat on votes (seat_id) where outcome is null`,
      `create table ballots (
        vote_id integer not null references votes (id) on delete cascade,
        member_id integer not null references members (id),
        channel_id text not null,
        message_id text not null,
        choice text check (choice in ('keep', 'replace')),
        primary key (vote_id, member_id)
      )`,
      `alter table prompts enable row level security`,
      `alter table votes enable row level security`,
      `alter table ballots enable row level security`,
    ],
  },
  {
    name: '003_checkins_and_safety',
    statements: [
      `alter table pods add column last_checkin_week integer not null default 0`,
      // Which pod an answer was about, so a pod's check-ins can be read together.
      `alter table answers add column pod_id integer references pods (id)`,
      `create table reports (
        id integer generated always as identity primary key,
        note_id integer not null references notes (id),
        reporter_id integer not null references members (id),
        created_at timestamptz not null default now()
      )`,
      `create table blocks (
        blocker_id integer not null references members (id),
        blocked_id integer not null references members (id),
        created_at timestamptz not null default now(),
        primary key (blocker_id, blocked_id)
      )`,
      `alter table reports enable row level security`,
      `alter table blocks enable row level security`,
    ],
  },
  {
    // Written so it is safe on a database that already has these columns.
    name: '004_layout',
    statements: [
      // Each member now has two private rooms: their pod room and a front desk for everything else.
      `alter table members add column if not exists desk_channel_id text`,
      `create unique index if not exists members_desk on members (desk_channel_id)`,
      // The two channels everyone sees at the top of the server.
      `alter table guild_settings add column if not exists intake_channel_id text`,
      `alter table guild_settings add column if not exists about_channel_id text`,
      `create table if not exists member_reports (
        id integer generated always as identity primary key,
        reporter_id integer not null references members (id),
        reported_id integer not null references members (id),
        pod_id integer not null references pods (id),
        details text not null,
        created_at timestamptz not null default now()
      )`,
      `alter table member_reports enable row level security`,
    ],
  },
  {
    name: '005_pod_names_and_waiting_rooms',
    statements: [
      // A member's alias is now called their nickname, because each pod has a name of its own.
      `alter table members rename column pod_name to nickname`,
      `alter index members_pod_name rename to members_nickname`,
      `alter table pods add column name text`,
      `update pods set name = 'Pod ' || id where name is null`,
      `alter table pods alter column name set not null`,
      `create unique index pods_name on pods (guild_id, lower(name))`,
      // The message in a member's waiting room that shows the live sign-up count.
      `alter table members add column waiting_message_id text`,
    ],
  },
  {
    name: '006_reports_inactivity_and_combining',
    statements: [
      // A member who goes quiet is moved out of their pod and marked inactive until they return.
      `alter table members add column inactive_since timestamptz`,
      // Set when staff remove someone from the pilot; they are not placed in a pod again.
      `alter table members add column removed_at timestamptz`,
      `alter table guild_settings add column reports_channel_id text`,
      `alter table guild_settings add column inactive_role_id text`,
      // The replace vote, reporting by reaction and calls are no longer part of the bot.
      `drop table ballots`,
      `drop table votes`,
      `drop table reports`,
      `drop table if exists calls`,
      `alter table seats drop column inactive_since`,
      // A report names a pod-mate and, usually, one of their voice notes, and staff settle it.
      `alter table member_reports add column note_id integer references notes (id)`,
      `alter table member_reports add column status text not null default 'open'
         check (status in ('open', 'warned', 'removed', 'dismissed'))`,
      `alter table member_reports add column handled_by text`,
      `alter table member_reports add column handled_at timestamptz`,
      `alter table member_reports add column card_message_id text`,
      // At the two-week check-in a member can name the pod-mates they would most like to stay with.
      `create table keep_picks (
        member_id integer not null references members (id),
        picked_id integer not null references members (id),
        pod_id integer not null references pods (id),
        picked_at timestamptz not null default now(),
        primary key (member_id, picked_id, pod_id)
      )`,
      `alter table keep_picks enable row level security`,
    ],
  },
  {
    name: '007_remove_from_server',
    statements: [
      // Staff can now remove someone from their pod only, or from the server as well.
      `alter table member_reports drop constraint member_reports_status_check`,
      `alter table member_reports add constraint member_reports_status_check
         check (status in ('open', 'warned', 'removed', 'kicked', 'dismissed'))`,
    ],
  },
  {
    name: '008_answers_per_pod',
    statements: [
      // An answer used to be keyed by member and week alone, so answering "week 1" in a second
      // pod replaced the answer given in the first. Each pod now keeps its own.
      `alter table answers drop constraint answers_pkey`,
      `create unique index answers_one_per_pod on answers (member_id, survey, period, question, (coalesce(pod_id, 0)))`,
    ],
  },
  {
    name: '009_nickname_offers',
    statements: [
      // The nicknames a person has been offered while signing up: a list of rounds, the last
      // being the one on screen. Names in it are kept back from everyone else until they choose.
      `alter table members add column nickname_offers jsonb`,
    ],
  },
  {
    name: '010_checkin_reminders',
    statements: [
      // When a pod's latest check-in was posted, and the last week a reminder went out for,
      // so that people who have not answered are reminded once, a day later.
      `alter table pods add column last_checkin_at timestamptz`,
      `alter table pods add column last_reminder_week integer not null default 0`,
    ],
  },
  {
    name: '011_pod_numbers',
    statements: [
      // A pod is now known by a number from a small range, so a number is free again once its
      // pod has closed. Only open pods need to differ.
      `drop index pods_name`,
      `create unique index pods_open_name on pods (guild_id, lower(name)) where closed_at is null`,
    ],
  },
  {
    name: '012_second_chance_and_history',
    statements: [
      // How many times staff have removed this member from a pod. The first time they are placed
      // in a different pod; after that they are not placed again.
      `alter table members add column removals smallint not null default 0`,
      // When a report led to a warning, kept even if the report is later settled another way.
      `alter table member_reports add column warned_at timestamptz`,
      `update member_reports set warned_at = handled_at where status = 'warned'`,
    ],
  },
  {
    name: '013_sign_up_nudges',
    statements: [
      // Who has been sent the one reminder to finish signing up, so nobody is sent it twice.
      // Kept apart from members, because most of these people never signed up at all.
      `create table intake_nudges (
        guild_id text not null,
        user_id text not null,
        nudged_at timestamptz not null,
        reached boolean not null,
        primary key (guild_id, user_id)
      )`,
      `alter table intake_nudges enable row level security`,
    ],
  },
  {
    name: '014_daily_prompts',
    statements: [
      // The staff's ordered list of prompts. Every pod works through it at its own pace.
      // A prompt taken off the list keeps its row, so what each pod was sent stays on record.
      `create table daily_prompts (
        id integer generated always as identity primary key,
        guild_id text not null,
        body text not null,
        position integer not null,
        created_by text not null,
        created_at timestamptz not null default now(),
        removed_at timestamptz
      )`,
      `create index daily_prompts_order on daily_prompts (guild_id, position) where removed_at is null`,
      `alter table daily_prompts enable row level security`,
      // Which prompts a pod has had, and when. A pod is never sent the same one twice.
      `create table pod_prompts (
        pod_id integer not null references pods (id),
        prompt_id integer not null references daily_prompts (id),
        sent_at timestamptz not null,
        rooms_reached integer,
        primary key (pod_id, prompt_id)
      )`,
      `alter table pod_prompts enable row level security`,
    ],
  },
  {
    name: '015_host',
    statements: [
      // The host: one member of staff who sits in every pod under an ordinary nickname, to get
      // people talking. Who it is is a setting, so it outlasts a reset.
      `alter table guild_settings add column host_user_id text`,
      `alter table members add column host boolean not null default false`,
      // The host's seat in a pod is an extra one: it does not take a member's place. The host
      // has a room of their own for each pod, kept on the seat, since a member has only one room.
      `alter table seats add column host boolean not null default false`,
      `alter table seats add column room_channel_id text`,
      `drop index seats_one_open_per_member`,
      `create unique index seats_one_open_per_member on seats (member_id) where left_at is null and not host`,
      `create unique index seats_one_host_per_pod on seats (pod_id) where left_at is null and host`,
      `create unique index seats_room on seats (room_channel_id)`,
    ],
  },
  {
    name: '016_filling_pods',
    statements: [
      // When a pod first had every seat taken. A pod can now open with seats free and fill as
      // people sign up; until it has, this is empty. Every pod before this change opened full.
      `alter table pods add column filled_at timestamptz`,
      `update pods set filled_at = opened_at`,
    ],
  },
  {
    name: '017_hello_and_examples',
    statements: [
      // The voice note a person records to finish signing up. It is played to each pod they
      // join. Where the recording is, how long it is, and the note it became when last shared.
      `alter table members add column hello_channel_id text`,
      `alter table members add column hello_message_id text`,
      `alter table members add column hello_seconds real`,
      `alter table members add column hello_note_id integer references notes (id) on delete set null`,
      // An example answer shown with a prompt, so nobody is stuck for what to say.
      `alter table daily_prompts add column example text`,
    ],
  },
  {
    name: '018_sign_up_again',
    statements: [
      // Set when staff have everyone sign up again with a new form. The person's record, and
      // with it any reports and removals, is kept; this marks that their sign-up was taken back.
      `alter table members add column restarted_at timestamptz`,
    ],
  },
  {
    name: '019_removal_for_not_taking_part',
    statements: [
      // Someone who has not signed up within three days of joining is removed from the server.
      // The three days are never counted from before this rule existed, so nobody who was
      // already here is removed without the same notice as everyone else.
      `alter table guild_settings add column sign_up_clock_from timestamptz not null default now()`,
      // When the last reminder before removal was sent, so that removal always follows it by a day.
      `alter table intake_nudges add column last_call_at timestamptz`,
    ],
  },
  {
    name: '020_transcripts_and_recaps',
    statements: [
      // What was said in a voice note, written out by the transcriber that staff run. A note
      // is settled once it has a transcript or has been given up on, and while one is being
      // worked on it is held for a few minutes so it is not handed out twice.
      `alter table notes add column transcript text`,
      `alter table notes add column transcribed_at timestamptz`,
      `alter table notes add column transcript_claimed_at timestamptz`,
      `create index notes_untranscribed on notes (id) where transcribed_at is null`,
      // Notes from before transcribing was turned on are left alone.
      `alter table guild_settings add column transcripts_from timestamptz`,
      // A short account of what a pod has been talking about, for someone who joins it.
      `create table pod_recaps (
        pod_id integer primary key references pods (id),
        body text not null,
        upto_note_id integer not null,
        written_at timestamptz not null
      )`,
      `alter table pod_recaps enable row level security`,
      `alter table pods add column recap_wanted_at timestamptz`,
      `alter table pods add column recap_claimed_at timestamptz`,
      // Newcomers who are to be shown their pod's recap as soon as it is written.
      `create table recap_waiting (
        pod_id integer not null references pods (id),
        member_id integer not null references members (id),
        asked_at timestamptz not null,
        primary key (pod_id, member_id)
      )`,
      `alter table recap_waiting enable row level security`,
    ],
  },
  {
    name: '021_departures',
    statements: [
      // Everyone who has left the server or been removed from it, and whether the bot could
      // reach them afterwards to ask why. A reply they send the bot is passed to staff.
      `create table departures (
        id integer generated always as identity primary key,
        guild_id text not null,
        user_id text not null,
        left_at timestamptz not null,
        how text not null check (how in ('left', 'quiet', 'never signed up')),
        reached boolean not null
      )`,
      `create index departures_user on departures (user_id, left_at desc)`,
      `alter table departures enable row level security`,
      // An invite link staff have chosen, or one the bot made, for asking people back.
      `alter table guild_settings add column invite_url text`,
    ],
  },
  {
    name: '022_earlier_sign_up_reminders',
    statements: [
      // Two reminders now come before the six-hour one: ten minutes and an hour after joining.
      // A row can begin with either of them, so the six-hour reminder's time may be empty.
      `alter table intake_nudges alter column nudged_at drop not null`,
      `alter table intake_nudges add column welcome_at timestamptz`,
      `alter table intake_nudges add column hour_at timestamptz`,
    ],
  },
  {
    name: '023_welcome_questions_and_one_time_tasks',
    statements: [
      // A few written questions at the front desk after signing up, about what people want from
      // the pilot. When they were asked, when they answered, and what they said.
      `alter table members add column welcome_asked_at timestamptz`,
      `alter table members add column welcome_answered_at timestamptz`,
      `create table welcome_answers (
        member_id integer not null references members (id),
        question text not null,
        answer text not null,
        answered_at timestamptz not null,
        primary key (member_id, question)
      )`,
      `alter table welcome_answers enable row level security`,
      // Changes staff asked for that the bot makes once, when it next starts, in each server.
      `create table one_time_tasks (
        name text not null,
        guild_id text not null,
        done_at timestamptz not null,
        primary key (name, guild_id)
      )`,
      `alter table one_time_tasks enable row level security`,
    ],
  },
];

export async function migrate(db: Db): Promise<string[]> {
  await db.query(
    `create table if not exists schema_migrations (
      name text primary key,
      applied_at timestamptz not null default now()
    )`,
  );
  await db.query('alter table schema_migrations enable row level security');
  const done = new Set((await db.query<{ name: string }>('select name from schema_migrations')).map((row) => row.name));

  const applied: string[] = [];
  for (const migration of MIGRATIONS) {
    if (done.has(migration.name)) continue;
    await db.transaction(async (tx) => {
      for (const statement of migration.statements) await tx.query(statement);
      await tx.query('insert into schema_migrations (name) values ($1)', [migration.name]);
    });
    applied.push(migration.name);
  }
  return applied;
}
