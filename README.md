# Milieu Discord bot

Voice-note pods on Discord: small private groups that talk only by voice note, each member under a nickname instead of their Discord profile.

## How it works

A member sees four channels, top to bottom:

| Channel | Who sees it | What it is for |
| --- | --- | --- |
| `rules-and-intake` | Everyone | The sign-up button, with the rules written underneath by staff |
| `what-is-milieu` | Everyone | A short description and links, written by staff |
| `waiting-room`, then `your-pod` | Only that member and the bot | A waiting room that says pods will start soon. When their pod opens the room is renamed, and they record voice notes here and hear their pod-mates' |
| `front-desk` | Only that member and the bot | Everything between the member and the bot: reporting someone, check-ins and reminders. Its pinned message says how to talk, react to a note, mute someone and report someone |

A voice note recorded in a pod room is copied into each pod-mate's pod room as a voice note under the sender's nickname. Pod-mates never share a text channel, so a note does not lead to a profile.

Members just see "your pod": every pod room is called `your-pod`. Each pod also has a number picked at random from 520 to 599. It is the room's description, and it is what staff messages and commands use, as "Pod 547". No two open pods share a number; a number can be used again once its pod has closed.

Everyone can see the two shared channels, so their member list shows who is in the server. Discord has no setting to hide that list. It does not show who has which nickname or who is in which pod.

Live voice calls are not offered, because a Discord voice channel always shows the accounts of the people in it.

Each member uses two channels, and Discord allows 500 a server, so one server holds about 240 members.

## What is built

- **Sign-up.** Everything is asked while signing up, in three steps, and nothing is left for the front desk. First a form: gender (male, female or other), age range, interests, how often they feel lonely, and an 18+ box. Then a profile picture, with nothing to open or scroll: a sheet shows 20 pictures with a button for each, and tapping one shows it in 6 colours with a button for each. Then a nickname: five to choose from, such as "Amber Fox", with five others available up to three times. Nobody types their own. A nickname belongs to one person: it is never offered once someone has it, and two people choosing at the same time are never shown the same one. A name that could lead back to the person's Discord username or display name is never offered to them.
- **Sign-up reminder.** Anyone who joined the server at least six hours ago and has not finished signing up gets one direct message from the bot with a link to the sign-up channel. It is sent once ever per person, and never to staff accounts, bots or people staff removed. A direct message is used because these people have no front desk yet. Someone whose direct messages are closed cannot be reached and is not tried again. At most five are sent every ten minutes, because Discord slows down a bot that opens many direct messages at once. Staff are told how many were sent.
- **Waiting room.** Until a member is in a pod, their room says that pods will start soon, once there are enough people. It gives no numbers: members are not told how many have signed up or how many are needed. Staff see the counts in the staff channel and with `/pilot status`.
- **First pods.** When the launch number of people have signed up, everyone waiting is placed into pods and the pods open, without staff doing anything. Half the pods are single-gender and half mixed, chosen at random. Mixed pods are balanced. Half of each kind aim for a narrow age range. Anyone left over after the full pods starts a pod as described next.
- **After the first pods.** Pods keep opening, so nobody waits for a whole pod's worth of people. Someone waiting takes a free seat in a pod they fit. Otherwise, as soon as two people are waiting who can sit together, they start a pod: it opens straight away with the other seats free, and fills as more people sign up. Its first members decide its kind: people of one gender start a single-gender pod, which then takes only that gender, and a balanced mix starts a mixed pod, which stays balanced as it fills. Whichever group seats more of the people waiting is the one started. One man and one woman are never started as a pair; each waits for someone they can start with. A pod that is still filling shows as such in the staff channel and the digest, and is not flagged as quiet for being small. The starting number is the `pod_starts_at` setting; setting it to the pod size means pods only ever open full.
- **Joining a pod that is already talking.** Someone who takes a seat in an open pod is first played the pod's 20 most recent voice notes, oldest first, under the names of the people who sent them, so they arrive in a conversation and not an empty room. Then they are welcomed and asked to say hello, with the pod's latest daily prompt to answer if it has had one. Only notes from people who are in the pod now are played: not those of anyone who has left or been removed. Each replayed note counts as a copy like any other, so reactions, mute, reports and erasing all work on it. The pod card tells every member that someone who joins later hears the pod's recent notes. A host put into pods that are already talking is played the same.
- **Pods.** Voice notes are relayed between pod-mates. Typed messages, links and notes over the limit are removed, and so is anything a staff account posts in a member's room. If the bot cannot remove a message, it says so in the staff channel. At start-up and every ten minutes the bot also goes back over each room: a typed message it missed is removed, and a voice note it missed, for example while it was restarting, is passed on late. Emoji reactions are mirrored. A pinned pod card shows who is in the pod and when each last spoke.
- **Daily prompts.** Staff keep one ordered list of prompts. A pod gets the first prompt on the list the moment it opens and the next one every 24 hours after that, so each pod works through the list at its own pace: a pod that opens a day later is a day behind. Staff can add to the list, reorder it, reword a prompt or take one off at any time. A pod always gets the first prompt in the list's current order that it has not had, so nothing is sent twice and nothing new is skipped. A pod that has had the whole list waits, staff are told, and it carries on when more are added. Pods that are combined carry on from where they had got to, without repeats.
- **Host.** Staff can put one of the team in every pod to get people talking: `/pilot host on`. To the pod they are one more pod-mate, with a nickname and a picture like anyone's, and nothing says they are staff. They are an extra voice: a pod still has its full number of members besides them, and a freed seat still goes to someone waiting. The host has a room for each pod, named `pod-547` after it, under a **Hosting** category only they can see; what the pod says arrives there, and a voice note they record there goes to that pod under their nickname. They join every new pod as it opens, and a pod made by combining others. The host is left out of everything that measures members: the counts, the digest, the export, check-ins, nudges and inactivity. A member can mute or report them like any pod-mate; staff see on the report that it is the host, and cannot remove them through it. `/pilot host off` takes them out of every pod.
- **Extra prompts.** Staff can also send a one-off typed or recorded prompt to every pod or to one, now or after a delay. It does not touch the daily list.
- **Quiet members.** A member is nudged at their front desk after two and three days without a note. After five days they are moved out of the pod into a waiting room and given the `inactive` role, and their seat is offered to someone waiting. Pressing **I'm back** there lifts the role and puts them in line for a seat again.
- **Combining pods.** When pods have lost members and nobody is waiting to fill the seats, pods whose members add up to exactly one full pod are joined into a new pod with a new name. Everyone keeps their room. A pod that opened with seats free and has not filled yet is left out: it fills from sign-ups. Pods are not joined if the result would break the balance rule or put two people together who have a block between them.
- **Check-ins.** Each member gets a five-question check-in at their front desk every week: how active the pod is, whether they are enjoying it, whether they are making meaningful connections, whether they feel comfortable, and how often they felt lonely. Anyone who has not answered a day later is reminded once. Two weeks in, each member is also asked which pod-mates they would most like to stay with; two people who pick each other are kept together where the seats allow if they are ever placed again. Loneliness is also asked at sign-up and in the exit survey, in the same words, so the three can be compared. Staff can post an exit survey.
- **Reports.** A member presses **Report a member** at their front desk, picks the pod-mate, picks which of that person's recent voice notes it is about (or none), and can add a few words. The report appears in the staff-only `reports` channel with a copy of the voice note, and the staff channel gets a pointer to it. If the person has been reported before, both say so: how many earlier reports, how many warnings, whether they have been removed from a pod, and each earlier report with how it ended. Four buttons sit under the report. **Warn** sends the member a private warning. **Remove from pod** takes them out of their pod and offers the seat to someone waiting: the first time they are placed in a different pod, never the one they left and never with the person who reported them; the second time they are not placed again. **Remove from server** removes them for good and from the Discord server. **Dismiss** closes it. The reporter is told it was reviewed. The pod is never told who reported or why; if the member is removed, their pod-mates see only that they are no longer in the pod.
- **Mute.** Reacting to a note with 🔇 stops notes passing between the two members, and taking the reaction off lets them pass again. The pod is not told; staff are. While a mute stands, the two are never placed in the same pod again.
- **Staff tools.** Sign-ups, blocks, moves and new or combined pods are announced in the staff channel, a digest of each pod's activity and check-ins is posted daily, and settings are changed from Discord. `/pilot export` hands staff everything recorded as two spreadsheets.
- **Notifications.** Everything the bot posts at a member's front desk starts by @mentioning them, so Discord notifies them whatever their notification settings: warnings, check-ins, reminders, nudges and notices. So do the messages in their room when their pod opens, when they join one, and when two pods combine, and so does each daily prompt (except the first, which sits directly under the message that the pod is open). The host is mentioned when they join a pod, and not for each pod's daily prompt. One-off prompts and pod-mates' voice notes do not mention anyone.
- **Privacy line.** Wherever the bot asks a member about themselves, it says: "What you share is private and is only used to improve the experience." The wording is in `src/wording.ts`.

Someone removed from a pod for the second time stays in the Discord server but has no pod room, is not placed again and cannot sign up again. Someone removed from the server can come back with an invite link, but gets no rooms and cannot sign up; ban them in Discord to keep them out. `/pilot restore` takes one removal back.

The `inactive` role is an ordinary Discord role, so it shows on that person's profile to anyone who opens it.

## Set up

You need Node 22 and a Postgres database. To host it on Railway, follow [Deploy on Railway](#deploy-on-railway) in place of steps 4 and 6.

1. In the [Discord Developer Portal](https://discord.com/developers/applications), create an application, open **Bot**, and reset the token to copy it.
2. On the same page, under **Privileged Gateway Intents**, turn on **Server Members Intent** and **Message Content Intent**.
3. In the Discord server, remove the default channels, set the system messages channel to none, and create a private channel for staff. Once the bot has joined (step 5), add it to that channel.
4. Copy `.env.example` to `.env` and fill it in. For a hosted database, download its CA certificate and set `DATABASE_CA_FILE` to the file's path.
5. Install, then print the invite link and open it to add the bot to the server. If the bot was added before it could remove members, open the new link once more so it gains the Kick Members permission:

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

Profile pictures are the images in `assets/avatars`. Discord fetches a voice note's picture from a public web address, so they are served from this repository's public address on GitHub, which means that address appears in the link to each picture. To serve them from somewhere else, set `AVATAR_BASE_URL` to the folder's address. `python3 scripts/make-avatars.py` draws them again if the list of pictures or colours changes.

The token and the database connection string are passwords. They live only in `.env`, which git ignores.

Administrators cannot join a pod. An administrator can see every channel, so they could not be anonymous in one; someone who runs the pilot and wants to take part needs a second, ordinary account. The one exception is the host, who is in every pod on purpose and can be an administrator.

## Deploy on Railway

The bot needs no web address or port: it is a single always-on process and a database.

1. In Railway, create a project and choose **Deploy from GitHub repo**, then pick this repository. Railway builds it with `npm run build` and starts it with `npm start`. The first deploy fails until the variables below are set.
2. In the same project, add a **PostgreSQL** database. Leave it private.
3. Open the bot's service, go to **Variables**, and add:

   | Variable | Value |
   | --- | --- |
   | `DISCORD_TOKEN` | The bot token from the Discord Developer Portal |
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}`, where `Postgres` is the name of the database service |

   Leave `DATABASE_CA_FILE` unset: the bot and the database talk over Railway's private network.
4. Railway holds variable changes until you press **Deploy**. Press it.
5. Open the deployment's logs. A healthy start shows `Database updated: ...` and then `Ready as <bot name> in 1 server(s).`
6. Add the bot to the server with this link, putting the application ID from the Developer Portal in place of `APPLICATION_ID`:

   `https://discord.com/oauth2/authorize?client_id=APPLICATION_ID&scope=bot+applications.commands&permissions=4011261889608818`

Every push to `main` deploys the new version. The token and the database address stay in Railway's variables and are never put in the repository.

## Staff commands

Only administrators can use these.

| Command | What it does |
| --- | --- |
| `/help` | Lists every staff command and what it does |
| `/pilot setup` | Sets the staff channel and creates the two shared channels, the reports channel and the inactive role |
| `/pilot status` | Shows sign-ups, pods and the current settings |
| `/pilot open-pods` | Tries now to place the people waiting. Pods open by themselves, so this is rarely needed |
| `/pilot prompts list` | Shows the daily prompt list, how many of them each pod has had, and when each pod gets its next one |
| `/pilot prompts add` | Adds to the daily prompt list. Give `text` for one prompt, or leave it empty to paste several into a form, one on each line. `position` puts them at that place in the list; without it they go at the end |
| `/pilot prompts move` | Moves the prompt at number `from` to number `to` |
| `/pilot prompts edit` | Changes the wording of a prompt. Pods that have had it are not sent it again |
| `/pilot prompts remove` | Takes a prompt off the list. Pods that have not had it never get it |
| `/pilot host on` | Makes someone the host: an extra voice in every pod, under an ordinary nickname. `user` is who. They must be in the server and not signed up as a member. `/pilot status` shows who the host is |
| `/pilot host off` | Takes the host out of every pod and deletes their rooms. Each pod sees that the nickname is no longer in it |
| `/pilot prompt` | Sends an extra, one-off prompt to every pod, or to one by its number, outside the daily list. Type it, or record a voice note in the staff channel first and leave the text empty |
| `/pilot digest` | Shows the activity digest now |
| `/pilot export` | Downloads two spreadsheets: every form a member filled in, and every member with their pod, status and voice-note totals. Members appear under nicknames only |
| `/pilot exit-survey` | Posts the end-of-pilot survey at every seated member's front desk |
| `/pilot close-pod` | Closes a pod, named by its number. Its members go back to waiting rooms and are placed again automatically, but never as the same group: a new pod needs at least one person from outside the closed one |
| `/pilot who` | Looks up a nickname: the account behind it, where they are, reports and warnings, and how often they have been removed from a pod |
| `/pilot remove` | Removes a member from their pod without a report, with the same rule: a different pod the first time, no pod the second. Set `from_server` to remove them for good and from the server |
| `/pilot rename` | Gives a member a different nickname, typed by staff. It is refused if it is offensive, taken, or the member's Discord name. Notes already sent keep the old name |
| `/pilot restore` | Takes one removal back: it no longer counts, and someone who was out for good can be placed again |
| `/pilot unblock` | Lifts a block between two members |
| `/pilot reset` | Starts the pilot again. See below |
| `/pilot erase` | Erases a member's personal data for good: their rooms, their voice notes in other rooms, their form and survey answers, and the link to their account |
| `/pilot set` | Changes pod size, the launch number, how many people start a new pod, the voice note limit or the digest hour |
| `/pilot interests` | Replaces the interests offered on the sign-up form |

| Setting | Default |
| --- | --- |
| Pod size | 6 |
| Sign-ups before the first pods open | 30 |
| People waiting who start a new pod after that | 2 |
| Voice note limit | 60 seconds |
| Daily digest | 14:00 UTC |

Lowering `pods_open_at` to the number already signed up opens the first pods at once. `pod_starts_at` (2 unless changed) is how many people must be waiting to start a new pod after that.

### Starting again

`/pilot reset` takes the server back to the moment after setup, for example after a dry run. You confirm by typing the server's name. It:

- deletes every member's two rooms, the `Pods` categories and the `reports` channel, and makes a fresh `reports` channel;
- forgets every sign-up, pod, voice-note record, survey answer, report and block;
- keeps the settings, the daily prompt list, who the host is, the staff channel, and `rules-and-intake` and `what-is-milieu` with whatever is written in them;
- leaves people in the server, where they can sign up afresh;
- lists any channel the bot did not make, and leaves it alone.

It cannot be undone.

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
| `src/setup.ts` | Making the shared channels, the reports channel and the inactive role |
| `src/reset.ts` | Starting the pilot again |
| `src/members.ts` | A member's two rooms, and tidying up when they leave, are removed or are erased |
| `src/rooms.ts` | Creating each kind of channel with the right permissions |
| `src/intake.ts` | The sign-up button, the form, the picture choice and the nickname choice |
| `src/desk.ts` | The front desk |
| `src/notify.ts` | Posting to a member with an @mention, so they are notified |
| `src/reports.ts` | Reporting a member, and the buttons staff settle a report with |
| `src/matching.ts` | Placing people into pods, and choosing who takes a freed seat |
| `src/pods.ts` | Opening the pods the matcher planned, filling freed seats and combining pods |
| `src/placement.ts` | Running those three, one change at a time, whenever who is seated or waiting changes |
| `src/relay.ts` | Relaying voice notes and mirroring reactions |
| `src/podCard.ts` | The pinned pod card |
| `src/podNames.ts` | Giving each pod its number |
| `src/nicknames.ts` | The nicknames and profile pictures offered at sign-up, and the checks on a nickname staff type |
| `src/waiting.ts` | The waiting room's live count and the "I'm back" button |
| `src/prompts.ts` | Sending prompts: the daily one each pod is due, and one-off prompts |
| `src/promptList.ts` | The daily prompt list as staff see and change it |
| `src/host.ts` | The host: seating one of the team in every pod, and their room for each |
| `src/history.ts` | Playing a pod's recent voice notes to someone who has just joined it |
| `src/signUpNudge.ts` | The one reminder to people who joined but did not finish signing up |
| `src/habit.ts` | Nudges, and moving a member who stays quiet to a waiting room |
| `src/roles.ts` | The inactive role |
| `src/checkins.ts` | The weekly check-in and its reminder, the stay-with picks and the exit survey |
| `src/export.ts` | The spreadsheets staff can download |
| `src/safety.ts` | Muting by reaction, and un-muting by taking it off |
| `src/staff.ts` | Staff channel messages and the digest |
| `src/settings.ts` | Settings staff can change, and their limits |
| `src/webhooks.ts` | Posting a voice note under a nickname |
| `src/db/` | The database connection, tables and queries |
