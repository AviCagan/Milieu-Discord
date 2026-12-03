# Milieu Discord bot

Voice-note pods on Discord: small private groups that talk only by voice note, each member under a pod name instead of their Discord profile.

## How it works

Every member gets a private room that only they and the bot can see. They sign up there, and once pods open, their room becomes their pod: a voice note they record is copied into each pod-mate's room as a voice note under their pod name. Pod-mates never share a channel, so there is no profile to tap.

## What is built

- **Sign-up.** A new member's room opens with a form: gender, age range, interests, a pod name and an 18+ box. A colour for their avatar and one baseline question follow.
- **Matching.** `/pilot open-pods` places the people waiting into pods. Half the pods are single-gender and half mixed, chosen at random. Mixed pods are balanced. Half of each kind aim for a narrow age range.
- **Pods.** Voice notes are relayed between pod-mates. Typed messages and notes over the limit are removed. Emoji reactions are mirrored. A pinned pod card shows who is in the pod and when each last spoke.
- **Prompts.** Staff send a typed or recorded prompt to every pod or to one, now or after a delay.
- **Quiet members.** A member is nudged privately after two and three days without a note. After a week they show as inactive and their pod-mates vote; if all of them vote Replace within two days, the seat goes to the best fit on the waiting list. A note from the member cancels the vote.
- **Check-ins.** Each pod gets a four-question check-in every week, and staff can post an exit survey.
- **Report and block.** A member reacts to a note with 🚩 to send it to staff, or 🔇 to stop hearing that person. Neither is shown to the pod.
- **Staff tools.** Sign-ups, reports and votes are announced in the staff channel, a digest of each pod's activity and check-ins is posted daily, and settings are changed from Discord.

Not built yet: the day-14 "keep" picks. For now staff close a pod that has gone flat with `/pilot close-pod`, and `/pilot open-pods` matches its members again.

## Set up

You need Node 20 or newer and a Postgres database.

1. In the [Discord Developer Portal](https://discord.com/developers/applications), create an application, open **Bot**, and reset the token to copy it.
2. On the same page, under **Privileged Gateway Intents**, turn on **Server Members Intent** and **Message Content Intent**.
3. In the Discord server, make sure no channel is visible to everyone, set the system messages channel to none, and create a private channel for staff. Once the bot has joined (step 5), add it to that channel.
4. Copy `.env.example` to `.env` and fill it in. For a hosted database, download its CA certificate and set `DATABASE_CA_FILE` to the file's path.
5. Install, then print the invite link and open it to add the bot to the server:

   ```bash
   npm install
   ```

   ```bash
   npm run invite
   ```

6. Build and start the bot. It creates its database tables on first start.

   ```bash
   npm run build
   ```

   ```bash
   npm start
   ```

7. In the staff channel, run `/pilot setup` and pick that channel. Every ordinary member gets a private room, and so does everyone who joins later.

The token and the database connection string are passwords. They live only in `.env`, which git ignores.

Administrators are not given a room. An administrator can see every channel, so they could not be anonymous in a pod; someone who runs the pilot and wants to take part needs a second, ordinary account.

## Staff commands

Only administrators can use these.

| Command | What it does |
| --- | --- |
| `/pilot setup` | Sets the staff channel and gives every member a room |
| `/pilot status` | Shows sign-ups, pods and the current settings |
| `/pilot open-pods` | Matches the people waiting into pods and opens them |
| `/pilot prompt` | Sends a prompt to every pod or one. Type it, or record a voice note in the staff channel first and leave the text empty |
| `/pilot digest` | Shows the activity digest now |
| `/pilot exit-survey` | Posts the end-of-pilot survey in every seated member's room |
| `/pilot close-pod` | Closes a pod and puts its members back on the waiting list |
| `/pilot set` | Changes pod size, the launch number, the voice note limit or the digest hour |
| `/pilot interests` | Replaces the interests offered on the sign-up form |

| Setting | Default |
| --- | --- |
| Pod size | 6 |
| Sign-ups before the first pods open | 30 |
| Voice note limit | 60 seconds |
| Daily digest | 14:00 UTC |

After the first pods have opened, `/pilot open-pods` forms a new pod whenever a full pod's worth of people is waiting.

## Develop

```bash
npm run typecheck
```

```bash
npm test
```

The tests use an in-process Postgres, so nothing needs installing. To run them against a real server, set `TEST_DATABASE_URL`; its `public` schema is wiped first.

| File | What it holds |
| --- | --- |
| `src/index.ts` | Start-up, event wiring and the once-a-minute timer |
| `src/commands.ts` | The `/pilot` staff command |
| `src/members.ts` | Giving members rooms, and tidying up when they leave |
| `src/intake.ts` | The welcome message and sign-up form |
| `src/matching.ts` | Placing people into pods, and choosing who takes a freed seat |
| `src/pods.ts` | Opening the pods the matcher planned, and filling freed seats |
| `src/relay.ts` | Relaying voice notes and mirroring reactions |
| `src/podCard.ts` | The pinned pod card |
| `src/prompts.ts` | Sending prompts |
| `src/habit.ts` | Nudges, the inactive mark and the replace vote |
| `src/checkins.ts` | The weekly check-in and the exit survey |
| `src/safety.ts` | Report and block |
| `src/staff.ts` | Staff channel messages and the digest |
| `src/settings.ts` | Settings staff can change, and their limits |
| `src/webhooks.ts` | Posting a voice note under a pod name |
| `src/db/` | The database connection, tables and queries |
