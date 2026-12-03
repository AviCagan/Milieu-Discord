# Milieu Discord bot

Voice-note pods on Discord: small private groups that talk only by voice note, each member under a nickname instead of their Discord profile.

## How it works

A member sees four channels, top to bottom:

| Channel | Who sees it | What it is for |
| --- | --- | --- |
| `rules-and-intake` | Everyone | The sign-up button, with the rules written underneath by staff |
| `what-is-milieu` | Everyone | A short description and links, written by staff |
| `waiting-room`, then `pod-warm-lantern` | Only that member and the bot | A waiting room with a live count of sign-ups. When their pod opens it takes the pod's name, and they record voice notes here and hear their pod-mates' |
| `front-desk` | Only that member and the bot | Everything between the member and the bot: reporting someone, check-ins, reminders and votes |

A voice note recorded in a pod room is copied into each pod-mate's pod room as a voice note under the sender's nickname. Pod-mates never share a text channel, so a note does not lead to a profile.

Each pod is given a cosy name of its own, such as "Pod: Warm Lantern". It heads the pod card, names the room, and appears beside the pod's number in staff messages.

Everyone can see the two shared channels, so their member list shows who is in the server. Discord has no setting to hide that list. It does not show who has which nickname or who is in which pod.

Live voice calls are not offered, because a Discord voice channel always shows the accounts of the people in it.

Each member uses two channels, and Discord allows 500 a server, so one server holds about 240 members.

## What is built

- **Sign-up.** The form asks for gender (male, female or other), age range, interests, a nickname and an 18+ box. The member's two rooms are then created, and a colour for their avatar and one baseline question wait at their front desk.
- **Waiting room.** Until a member's pod opens, their room shows how many people have signed up out of the number needed, and updates as each person joins. Once pods are running it shows how many are waiting for the next one.
- **Matching.** `/pilot open-pods` places the people waiting into pods. Half the pods are single-gender and half mixed, chosen at random. Mixed pods are balanced. Half of each kind aim for a narrow age range.
- **Pods.** Voice notes are relayed between pod-mates. Typed messages and notes over the limit are removed. Emoji reactions are mirrored. A pinned pod card shows who is in the pod and when each last spoke.
- **Prompts.** Staff send a typed or recorded prompt to every pod or to one, now or after a delay.
- **Quiet members.** A member is nudged at their front desk after two and three days without a note. After a week they show as inactive and their pod-mates vote; if all of them vote Replace within two days, the seat goes to the best fit on the waiting list. A note from the member cancels the vote.
- **Check-ins.** Each member gets a four-question check-in every week, and staff can post an exit survey.
- **Report and block.** A member reports someone from their front desk, or reacts to a note with 🚩 to send that note to staff, or with 🔇 to stop hearing that person. None of this is shown to the pod.
- **Staff tools.** Sign-ups, reports and votes are announced in the staff channel, a digest of each pod's activity and check-ins is posted daily, and settings are changed from Discord.

Not built yet: the day-14 "keep" picks. For now staff close a pod that has gone flat with `/pilot close-pod`, and `/pilot open-pods` matches its members again.

## Set up

You need Node 20 or newer and a Postgres database.

1. In the [Discord Developer Portal](https://discord.com/developers/applications), create an application, open **Bot**, and reset the token to copy it.
2. On the same page, under **Privileged Gateway Intents**, turn on **Server Members Intent** and **Message Content Intent**.
3. In the Discord server, remove the default channels, set the system messages channel to none, and create a private channel for staff. Once the bot has joined (step 5), add it to that channel.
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

7. In the staff channel, run `/pilot setup` and pick that channel. The bot creates `rules-and-intake`, with the sign-up button, and `what-is-milieu`.
8. Write the rules under the sign-up button, and the description and links in `what-is-milieu`. Members cannot post in either.

The token and the database connection string are passwords. They live only in `.env`, which git ignores.

Administrators cannot join a pod. An administrator can see every channel, so they could not be anonymous in one; someone who runs the pilot and wants to take part needs a second, ordinary account.

## Staff commands

Only administrators can use these.

| Command | What it does |
| --- | --- |
| `/pilot setup` | Sets the staff channel and creates the two shared channels |
| `/pilot status` | Shows sign-ups, pods and the current settings |
| `/pilot open-pods` | Matches the people waiting into pods and opens them |
| `/pilot prompt` | Sends a prompt to every pod or one. Type it, or record a voice note in the staff channel first and leave the text empty |
| `/pilot digest` | Shows the activity digest now |
| `/pilot exit-survey` | Posts the end-of-pilot survey at every seated member's front desk |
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
| `src/members.ts` | A member's two rooms, and tidying up when they leave |
| `src/rooms.ts` | Creating each kind of channel with the right permissions |
| `src/intake.ts` | The sign-up button and form |
| `src/desk.ts` | The front desk and reporting a member |
| `src/matching.ts` | Placing people into pods, and choosing who takes a freed seat |
| `src/pods.ts` | Opening the pods the matcher planned, and filling freed seats |
| `src/relay.ts` | Relaying voice notes and mirroring reactions |
| `src/podCard.ts` | The pinned pod card |
| `src/podNames.ts` | Generating each pod's name |
| `src/nicknames.ts` | Checking a member's nickname, and avatar colours |
| `src/waiting.ts` | The waiting room's live count |
| `src/prompts.ts` | Sending prompts |
| `src/habit.ts` | Nudges, the inactive mark and the replace vote |
| `src/checkins.ts` | The weekly check-in and the exit survey |
| `src/safety.ts` | Report and block |
| `src/staff.ts` | Staff channel messages and the digest |
| `src/settings.ts` | Settings staff can change, and their limits |
| `src/webhooks.ts` | Posting a voice note under a nickname |
| `src/db/` | The database connection, tables and queries |
