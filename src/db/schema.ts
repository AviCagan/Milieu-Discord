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
    name: '004_layout_and_calls',
    statements: [
      // Each member now has two private rooms: their pod room and a front desk for everything else.
      `alter table members add column desk_channel_id text`,
      `create unique index members_desk on members (desk_channel_id)`,
      // The two channels everyone sees at the top of the server.
      `alter table guild_settings add column intake_channel_id text`,
      `alter table guild_settings add column about_channel_id text`,
      `create table calls (
        id integer generated always as identity primary key,
        pod_id integer not null references pods (id),
        requested_by integer not null references members (id),
        channel_id text not null,
        hours smallint not null,
        opened_at timestamptz not null,
        closes_at timestamptz not null,
        closed_at timestamptz
      )`,
      `create unique index calls_one_open_per_pod on calls (pod_id) where closed_at is null`,
      `create table member_reports (
        id integer generated always as identity primary key,
        reporter_id integer not null references members (id),
        reported_id integer not null references members (id),
        pod_id integer not null references pods (id),
        details text not null,
        created_at timestamptz not null default now()
      )`,
      `alter table calls enable row level security`,
      `alter table member_reports enable row level security`,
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
