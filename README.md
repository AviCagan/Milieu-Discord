# Milieu Discord bot

Voice-note pods on Discord: small private groups that talk only by voice note, each member under a nickname instead of their Discord profile.

## How it works

A member sees four channels, top to bottom:

| Channel | Who sees it | What it is for |
| --- | --- | --- |
| `rules-and-intake` | Everyone | The sign-up button, with the rules written underneath by staff |
| `what-is-milieu` | Everyone | A short description and links, written by staff |
| `waiting-room`, then `pod-warm-lantern` | Only that member and the bot | A waiting room with a live count of the people waiting. When their pod opens it takes the pod's name, and they record voice notes here and hear their pod-mates' |
| `front-desk` | Only that member and the bot | Everything between the member and the bot: reporting someone, check-ins and reminders |

A voice note recorded in a pod room is copied into each pod-mate's pod room as a voice note under the sender's nickname. Pod-mates never share a text channel, so a note does not lead to a profile.

Each pod is given a cosy name of its own, such as "Pod: Warm Lantern". It heads the pod card, names the room, and appears beside the pod's number in staff messages.

Everyone can see the two shared channels, so their member list shows who is in the server. Discord has no setting to hide that list. It does not show who has which nickname or who is in which pod.

Live voice calls are not offered, because a Discord voice channel always shows the accounts of the people in it.

Each member uses two channels, and Discord allows 500 a server, so one server holds about 240 members.

## What is built

- **Sign-up.** The form asks for gender (male, female or other), age range, interests, a nickname and an 18+ box. The member's two rooms are then created, and a colour for their avatar and one baseline question wait at their front desk.
- **Waiting room.** Until the first pods open, a member's room shows how many people have signed up out of the number needed. After that it shows how many are waiting for the next pod. It updates as people come and go.
- **First pods.** `/pilot open-pods` places everyone waiting into pods once the launch number has signed up. Half the pods are single-gender and half mixed, chosen at random. Mixed pods are balanced. Half of each kind aim for a narrow age range.
- **After the first pods.** Nothing more needs running. Someone waiting takes a seat that frees up in a pod they fit, and when a full pod's worth of people are waiting they become a new pod.
- **Pods.** Voice notes are relayed between pod-mates. Typed messages and notes over the limit are removed. Emoji reactions are mirrored. A pinned pod card shows who is in the pod and when each last spoke.
- **Prompts.** Staff send a typed or recorded prompt to every pod or to one, now or after a delay.
- **Quiet members.** A member is nudged at their front desk after two and three days without a note. After five days they are moved out of the pod into a waiting room and given the `inactive` role, and their seat is offered to someone waiting. Pressing **I'm back** there lifts the role and puts them in line for a seat again.
- **Combining pods.** When pods have lost members and nobody is waiting to fill the seats, pods whose members add up to exactly one full pod are joined into a new pod with a new name. Everyone keeps their room. Pods are not joined if the result would break the balance rule or put two people together who have a block between them.
- **Check-ins.** Each member gets a four-question check-in every week. The week-two check-in also asks which pod-mates they would most like to stay with; the answers are recorded and summarised for staff, and move nobody. Staff can post an exit survey.
- **Reports.** A member presses **Report a member** at their front desk, picks the pod-mate, picks which of that person's recent voice notes it is about (or none), and can add a few words. The report appears in the staff-only `reports` channel with a copy of the voice note and three buttons: **Warn** sends the member a private warning, **Remove** takes them out of the pilot and offers their seat to someone waiting, and **Dismiss** closes it. The reporter is told it was reviewed. The pod is never told who reported or why; if the member is removed, their pod-mates see only that they are no longer in the pod.
- **Block.** Reacting to a note with 🔇 stops notes passing between the two members. The pod is not told; staff are.
- **Staff tools.** Sign-ups, blocks, moves and new or combined pods are announced in the staff channel, a digest of each pod's activity and check-ins is posted daily, and settings are changed from Discord.

Someone staff remove stays in the Discord server but has no pod room and cannot sign up again. Removing them from the server itself is done by hand.

The `inactive` role is an ordinary Discord role, so it shows on that person's profile to anyone who opens it.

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

7. In the staff channel, run `/pilot setup` and pick that channel. The bot creates `rules-and-intake`, with the sign-up button, `what-is-milieu`, a `reports` channel that only administrators and the bot can see, and the `inactive` role.
8. Write the rules under the sign-up button, and the description and links in `what-is-milieu`. Members cannot post in either.

The token and the database connection string are passwords. They live only in `.env`, which git ignores.

Administrators cannot join a pod. An administrator can see every channel, so they could not be anonymous in one; someone who runs the pilot and wants to take part needs a second, ordinary account.

## Staff commands

Only administrators can use these.

| Command | What it does |
| --- | --- |
| `/pilot setup` | Sets the staff channel and creates the two shared channels, the reports channel and the inactive role |
| `/pilot status` | Shows sign-ups, pods and the current settings |
| `/pilot open-pods` | Opens the first pods. After that pods form by themselves, so this is rarely needed again |
| `/pilot prompt` | Sends a prompt to every pod or one. Type it, or record a voice note in the staff channel first and leave the text empty |
| `/pilot digest` | Shows the activity digest now |
| `/pilot exit-survey` | Posts the end-of-pilot survey at every seated member's front desk |
| `/pilot close-pod` | Closes a pod. Its members go back to waiting rooms and are placed again automatically |
| `/pilot who` | Looks up a nickname: the account behind it, where they are, and reports about them |
| `/pilot remove` | Removes a member from the pilot without a report |
| `/pilot unblock` | Lifts a block between two members |
| `/pilot erase` | Erases a member's personal data for good: their rooms, their voice notes in other rooms, their form and survey answers, and the link to their account |
| `/pilot set` | Changes pod size, the launch number, the voice note limit or the digest hour |
| `/pilot interests` | Replaces the interests offered on the sign-up form |

| Setting | Default |
| --- | --- |
| Pod size | 6 |
| Sign-ups before the first pods open | 30 |
| Voice note limit | 60 seconds |
| Daily digest | 14:00 UTC |

Staff are told when 100 people have signed up, the point agreed for trying other pod sizes. Changing `pod_size` then applies to pods opened from then on.

Only administrators can press the buttons under a report. To let other staff read the `reports` channel, add their role to it in Discord.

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
| `src/members.ts` | A member's two rooms, and tidying up when they leave, are removed or are erased |
| `src/rooms.ts` | Creating each kind of channel with the right permissions |
| `src/intake.ts` | The sign-up button and form |
| `src/desk.ts` | The front desk |
| `src/reports.ts` | Reporting a member, and the buttons staff settle a report with |
| `src/matching.ts` | Placing people into pods, and choosing who takes a freed seat |
| `src/pods.ts` | Opening the pods the matcher planned, filling freed seats and combining pods |
| `src/placement.ts` | Running those three, one change at a time, whenever who is seated or waiting changes |
| `src/relay.ts` | Relaying voice notes and mirroring reactions |
| `src/podCard.ts` | The pinned pod card |
| `src/podNames.ts` | Generating each pod's name |
| `src/nicknames.ts` | Checking a member's nickname, and avatar colours |
| `src/waiting.ts` | The waiting room's live count and the "I'm back" button |
| `src/prompts.ts` | Sending prompts |
| `src/habit.ts` | Nudges, and moving a member who stays quiet to a waiting room |
| `src/roles.ts` | The inactive role |
| `src/checkins.ts` | The weekly check-in, the stay-with picks and the exit survey |
| `src/safety.ts` | Blocking by reaction |
| `src/staff.ts` | Staff channel messages and the digest |
| `src/settings.ts` | Settings staff can change, and their limits |
| `src/webhooks.ts` | Posting a voice note under a nickname |
| `src/db/` | The database connection, tables and queries |
