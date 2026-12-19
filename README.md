# Milieu Discord bot

Voice-note pods on Discord: small private groups that talk only by voice note, each member under a first name or nickname and a picture instead of their Discord profile.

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

- **Sign-up.** Everything is asked while signing up, and nothing is left for the front desk. First a form: the first name or nickname their pod will call them, age range (every choice is 18 or over), gender (male, female or other), interests, which are optional, and how often they feel lonely. The name is letters only, at least two of them, in one or two words; it is checked for anything offensive, may not be the person's Discord username, and no two people here can have the same one (the second Jake becomes Jake M). A name that cannot be used is asked for again on its own, and the other answers are kept. Then a profile picture, tapped from 20 pictures and then one of six colours, which completes the sign-up and makes their two private rooms. No voice note is needed to join. **Hello, optional.** The waiting room offers a short voice note to say hello (by default their name, where they are from and a food they love, with an example). Someone who records one is heard by each pod they join straight away; recording again replaces it, and if their room is ever replaced their hello is put in the new one. Staff change the wording with `/pilot hello`. People who stopped at the voice note when it was still needed are signed up when the bot starts, and told at their front desk.
- **Sign-up reminder.** Anyone who joined the server at least six hours ago and has not finished signing up gets one direct message from the bot with a link to the sign-up channel. It is sent once ever per person, and never to staff accounts, bots or people staff removed. A direct message is used because these people have no front desk yet. Someone whose direct messages are closed cannot be reached and is not tried again. At most five are sent every ten minutes, because Discord slows down a bot that opens many direct messages at once. Staff are told how many were sent.
- **Waiting room.** Until a member is in a pod, their room says that pods will start soon, once there are enough people. It gives no numbers: members are not told how many have signed up or how many are needed. Staff see the counts in the staff channel and with `/pilot status`.
- **First pods.** When the launch number of people have signed up, everyone waiting is placed into pods and the pods open, without staff doing anything. Half the pods are single-gender and half mixed, chosen at random. Mixed pods are balanced. Half of each kind aim for a narrow age range. Anyone left over after the full pods starts a pod as described next.
- **After the first pods.** People wait in their waiting room until there are enough of them to start a new pod together: a full pod's worth, 6, which the `pod_starts_at` setting sets. Nobody is put into a pod that is already running, so nobody arrives alone in a conversation that is already going; a free seat in a running pod is left empty. A new pod is matched as at launch (single-gender or a balanced mix), and the members of a pod staff closed are not simply put back together. Both can be changed: `refill_seats:1` gives a free seat to someone waiting who fits the pod, and a `pod_starts_at` below the pod size starts a pod with that many people, which then fills as more sign up (the first members decide its kind, and one man and one woman are never started as a pair). A pod that is still filling shows as such in the staff channel and the digest.
- **A fresh start that keeps what works.** `/pilot fresh-start` is for when sign-up has changed and one or two pods are going well. Staff name the pods to keep. Those stay exactly as they are: the same members together, the same rooms, everything that was said. Every other pod is closed, and everyone who signed up the old way has their sign-up taken back, so they sign up again with the new form; they get one direct message saying so. Their record is kept, so reports and removals still show. Anyone who had already signed up the new way is only placed again. Members of a kept pod who still have a made-up name are asked at their front desk for the first name they go by, which they can set once, and their pod is told. Nobody is removed from the server. Run without `server_name`, the command only shows what it would do.
- **Transcripts and recaps.** When staff run a transcriber (see below), every voice note sent from then on is written out and kept, and each pod has a short recap of what it has been talking about. Someone who joins a pod is shown the recap at their front desk: straight away if the one on hand is up to date, and otherwise a minute or two later, when a new one has been written. A recap is also rewritten after every ten more notes, so one is usually ready. While this is on, the sign-up message and every pod card say that voice notes are transcribed automatically on the organisers' own computer and kept, and that an AI, Anthropic's Claude, writes the recaps. Erasing a member takes what they said out of the transcripts and drops any recap that drew on it. With no transcriber set up, none of this happens.
- **Welcome questions.** Right after signing up, each person finds three written questions at their front desk: what they are hoping to get out of this, what would keep them coming back to their pod, and how they heard about us. They press **Answer** and write in a form, skipping any they like; it gives them something to do while they wait for a pod, and their waiting room points them to it until they have. Only staff read the answers: each set is posted in the staff channel, and they are columns in the members spreadsheet from `/pilot export`. Answering again replaces what they wrote. People already waiting when the questions were added are asked once, when the bot starts. The questions are `WELCOME_QUESTIONS` in `src/welcome.ts`.
- **Taking turns.** One person can send two voice notes in a row. A third is held back, and they are told why, until someone else in the pod has spoken or half an hour has passed since their last. Their hello does not count, and the host is exempt. Both numbers are settings (`notes_in_a_row`, where 0 means no limit, and `cooldown_minutes`).
- **Joining a pod that is already talking.** Someone who takes a seat in an open pod is first played the pod's 20 most recent voice notes, oldest first, under the names of the people who sent them, so they arrive in a conversation and not an empty room. Then the pod is played their hello, and they are welcomed, with the pod's latest daily prompt to answer if it has had one. Only notes from people who are in the pod now are played: not those of anyone who has left or been removed. Each replayed note counts as a copy like any other, so reactions, mute, reports and erasing all work on it. The pod card tells every member that someone who joins later hears the pod's recent notes. A host put into pods that are already talking is played the same.
- **Pods.** Voice notes are relayed between pod-mates. Typed messages, links and notes over the limit are removed, and so is anything a staff account posts in a member's room. If the bot cannot remove a message, it says so in the staff channel. At start-up and every ten minutes the bot also goes back over each room: a typed message it missed is removed, and a voice note it missed, for example while it was restarting, is passed on late. Emoji reactions are mirrored. A pinned pod card shows who is in the pod and when each last spoke.
- **Daily prompts.** Staff keep one ordered list of prompts. Once a day, at the hour staff have set (`prompt_hour_utc`), every pod gets the first prompt on the list that it has not had, so each pod works through the list at its own pace: a pod that opens a day later is a day behind. A new pod gets the first prompt on the list the moment it opens, under the message that it is open, and its next at the daily hour, unless that comes within 12 hours of the first, when it waits a day. Each prompt can carry an example answer, shown under it, so nobody is stuck for what to say. Staff can add to the list, reorder it, reword a prompt or take one off at any time. A pod always gets the first prompt in the list's current order that it has not had, so nothing is sent twice and nothing new is skipped. A pod that has had the whole list waits, staff are told, and it carries on when more are added. Pods that are combined carry on from where they had got to, without repeats.
- **Host.** Staff can put one of the team in every pod to get people talking: `/pilot host on`. To the pod they are one more pod-mate, with a first name and a picture like anyone's, and nothing says they are staff. Give the name with `name`; left out, a made-up one is used, which stands out among first names. They are an extra voice: a pod still has its full number of members besides them, and a freed seat still goes to someone waiting. The host has a room for each pod, named `pod-547` after it, under a **Hosting** category only they can see; what the pod says arrives there, and a voice note they record there goes to that pod under their nickname. They join every new pod as it opens, and a pod made by combining others. The host is left out of everything that measures members: the counts, the digest, the export, check-ins, nudges and inactivity. A member can mute or report them like any pod-mate; staff see on the report that it is the host, and cannot remove them through it. `/pilot host off` takes them out of every pod.
- **Extra prompts.** Staff can also send a one-off typed or recorded prompt to every pod or to one, now or after a delay. It does not touch the daily list.
- **Quiet members.** A member is nudged at their front desk after two days without a note, and after four days with a nudge that says they will be moved out of their pod the next day. After five days they are moved out of the pod into a waiting room and given the `inactive` role, and their seat is offered to someone waiting; their pod is told they have gone quiet. Nobody is removed from the server for going quiet. Their front desk tells them, with an **I'm back** button, and the waiting room has the same button. Pressing it lifts the role and places them in a pod that has room. Someone who has sent more than 10 voice notes in their current pod is never moved out for going quiet: they get the first nudge, but not the one that warns of the move. The number is the `keep_after_notes` setting, and 0 turns it off.
- **People who leave.** When someone leaves the server of their own accord, the staff channel says who they were (their name in the pilot and their Discord username) and where they were: in which pod by number, in the waiting room, part-way through signing up, or not signed up. The bot also messages them to ask why they left, with an invite link back in case it was a mistake, and anything they reply is passed to the staff channel. Discord only lets a bot message someone who shares a server with it, so once a person has left this one the message usually cannot reach them; staff are told when it could not. People staff remove for their behaviour are not invited back. The link is the one set with `/pilot invite`, or else a lasting invite the server already has, or one the bot makes (it needs the Create Invite permission for that). Bots leaving are not mentioned.
- **People who never sign up.** Someone who joins the server and does not finish signing up is sent direct messages: a welcome with how to sign up ten minutes after joining, a nudge an hour after, and a last reminder six hours after. Nobody is removed for not signing up. Each message fits where they stopped: someone who answered the form is told how close they are. Nobody is sent two messages within 45 minutes, so people who were already here when a reminder was added get it once, and not in a burst; the hour nudge is skipped for anyone who has had the six-hour reminder already. Someone whose direct messages are closed is sent no more reminders. The bot checks every other minute.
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

   `https://discord.com/oauth2/authorize?client_id=APPLICATION_ID&scope=bot+applications.commands&permissions=4011261889608819`

Every push to `main` deploys the new version. The token and the database address stay in Railway's variables and are never put in the repository.

## The transcriber

Transcripts and recaps are written by a separate program, the transcriber, which staff run themselves. The bot does no speech-to-text and calls no outside service. The transcriber cannot be reached from outside, so it calls the bot, over HTTPS, with a secret token.

This repository has one, in `transcriber/`. To turn it on, follow [Run the transcriber](#run-the-transcriber).

Every request but the health check must carry `Authorization: Bearer <token>`. Bodies and answers are JSON. An error comes back as `{ "error": "…" }` with a 400, 401 or 404.

| Request | What it does |
| --- | --- |
| `GET /health` | `{ "ok": true }`. No token needed. For the host to check that the bot is up |
| `GET /v1/notes/pending?limit=10` | The voice notes waiting to be written out, oldest first, 25 at most: `{ "notes": [{ "id", "pod", "podNumber", "by", "seconds", "sentAt", "audio" }] }`. `by` is the sender's name in the pod and `audio` is the path to fetch. Each note returned is held for ten minutes, so asking again does not return it; one that is never finished comes back after that. Transcribing starts the first time this is asked, and notes from before then are left alone |
| `GET /v1/notes/{id}/audio` | The note's audio, an Ogg file with Opus sound, 60 seconds at most. A 404 means every copy has gone from Discord; the note is then given up on and not offered again |
| `POST /v1/notes/{id}/transcript` | Body `{ "text": "what was said" }`, 5000 characters at most. An empty text means nothing was said. Sending the same note twice is harmless |
| `GET /v1/recaps/pending` | The recaps that are wanted: `{ "recaps": [{ "pod", "podNumber", "previous", "upto", "notes": [{ "by", "sentAt", "text" }] }] }`. `notes` is what the pod has said since its last recap, 60 notes at most, and `previous` is that last recap, or null. Each is held for ten minutes. A pod is listed when someone has joined it and its recap is out of date, or ten more notes have been written out since the last one |
| `POST /v1/pods/{pod}/recap` | Body `{ "text": "two to four sentences", "upto": 123 }`, where `upto` is the number that came with the request. The bot keeps it and shows it to whoever was waiting for it. Answers `{ "ok": true, "shownTo": 1 }` |

A transcriber's loop, every minute or so: ask for pending notes; for each, fetch the audio, write it out and post the words; then ask for pending recaps and post one for each.

## Run the transcriber

The transcriber in `transcriber/` runs on the organisers' own Windows PC and costs nothing to run. It writes out each voice note on that PC with [whisper.cpp](https://github.com/ggml-org/whisper.cpp), in whatever language it was said in. It writes each pod's recap with Claude Haiku, through Claude Code signed in to the organiser's own Claude subscription, so the transcripts a recap is written from go to Anthropic. Once a minute it asks the bot for waiting notes and, one at a time, fetches the audio, turns it into a WAV with ffmpeg, writes it out with Whisper and sends back the words. Then it writes and sends the recaps that are wanted.

The transcripts are strangers' words, so Claude Code is started for each recap with no tools, no MCP servers and none of the PC's own Claude Code settings or hooks, from an empty folder of its own. Whatever a voice note says, the most it can change is the words of the recap. The flags are in one place, `ClaudeFlags` in `transcriber/MilieuTranscriber/Tools.cs`, and the transcriber checks at start-up that Claude Code accepts them.

### In Railway, for the bot

1. Make a secret of at least 32 random characters yourself, for example with a password manager's generator. You type it on the PC as well, and nowhere else: it is never written in chat, in the repository or in a log.
2. Open the bot's service, go to **Variables**, and add:

   | Variable | Value |
   | --- | --- |
   | `TRANSCRIPT_API_TOKEN` | The secret |
   | `PORT` | `8080` |

3. In the service's **Settings → Networking**, press **Generate Domain** and give it port 8080. The PC is outside Railway, so it reaches the bot at this address, over HTTPS only.
4. Press **Deploy**. The logs show `The transcriber's API is listening on port 8080.`, and the domain's `/health` answers `{"ok":true}`.

### On the PC

The PC needs Claude Code installed and signed in (run `claude` once and sign in). It needs no administrator rights and nothing else installed.

1. Download `MilieuTranscriber-win-x64.zip`, unzip it, and in that folder run:

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\install-brain.ps1
   ```

   It puts everything in `%USERPROFILE%\MilieuTranscriber`. It downloads whisper.cpp, the multilingual `base` Whisper model and a static ffmpeg, each pinned to one version and checked against a hash written in the script, and stops if one does not match. It writes the config, asks for the secret, checks that everything works, and registers a scheduled task that starts the transcriber when you sign in, at below-normal priority, and starts it again if it stops. Running it again updates the program and keeps the config, the secret and the logs. `-Model base-q5_1` picks a smaller model, and `-Uninstall` removes it all.
2. When it asks for the secret, paste the `TRANSCRIPT_API_TOKEN` from Railway. Nothing shows as you type. It is kept encrypted for your Windows user, with Windows' DPAPI, in `data\bot-secret.dpapi`, and never in the config. To change it later:

   ```powershell
   & "$env:USERPROFILE\MilieuTranscriber\MilieuTranscriber.cmd" --set-secret
   ```

3. The config is `%USERPROFILE%\MilieuTranscriber\app\transcriber.json`. The installer fills it in; `transcriber/transcriber.example.json` shows it. After changing it, run `Stop-ScheduledTask -TaskName 'Milieu Transcriber'` and then `Start-ScheduledTask -TaskName 'Milieu Transcriber'`.

   | Setting | What it is |
   | --- | --- |
   | `BOT_API_URL` | The bot's address, which must start with `https://` |
   | `FFMPEG_PATH`, `WHISPER_CLI_PATH`, `WHISPER_MODEL_PATH`, `CLAUDE_PATH` | Where ffmpeg, whisper-cli, the Whisper model and Claude Code are |
   | `CLAUDE_MODEL` | The model recaps are written with: `haiku` unless changed |
   | `POLL_SECONDS` | Seconds between cycles: 60 unless changed |
   | `WHISPER_THREADS` | How many CPU threads Whisper uses |
   | `NOTE_TIMEOUT_SECONDS`, `RECAP_TIMEOUT_SECONDS` | How long one note or one recap may take before it is stopped: 600 and 180 unless changed |
   | `DATA_DIR`, `LOG_DIR` | Where the secret, the temporary audio and the logs go |

4. `MilieuTranscriber.cmd --check` checks the tools, Claude Code and the bot, and `--once` runs a single cycle. The logs, one file a day kept for two weeks, are in `%USERPROFILE%\MilieuTranscriber\logs`. They hold counts, note and pod numbers and status, never what anyone said.

What it does when something goes wrong:

- A note's audio and WAV are deleted as soon as it has been written out, or has failed.
- A note that Whisper fails on three times in a row is sent an empty transcript, so it is not offered forever. Before counting a failure, the transcriber tries ffmpeg and Whisper on a second of silence: if that fails too, the tools are broken, not the note, so nothing is counted and it waits.
- A recap that Claude fails on three times in a row is sent as a plain line telling the newcomer to listen in their pod room. If Claude Code does not answer a test question either, recaps wait and nothing is counted.
- A 429, a 5xx or no answer from the bot ends the cycle, and each next one waits longer, up to 15 minutes. A 401 means the secret on the PC is not the bot's; the log says to run `--set-secret`.

To work on it, you need the .NET 10 SDK:

```bash
cd transcriber && dotnet run --project MilieuTranscriber.Tests
```

```bash
cd transcriber && dotnet publish MilieuTranscriber -c Release -r win-x64 --self-contained -p:PublishSingleFile=true -o publish
```

The second makes `MilieuTranscriber.exe`, one file that needs no .NET installed. Zip it with `install-brain.ps1` to make the download. The installer also takes a build that is `MilieuTranscriber.dll` (from `dotnet publish MilieuTranscriber -c Release -p:UseAppHost=false`); it then downloads .NET 10 for your user alone, into `%USERPROFILE%\MilieuTranscriber\dotnet`.

## Staff commands

Only administrators can use these.

| Command | What it does |
| --- | --- |
| `/help` | Lists every staff command and what it does |
| `/pilot setup` | Sets the staff channel and creates the two shared channels, the reports channel and the inactive role |
| `/pilot status` | Shows sign-ups, pods and the current settings |
| `/pilot open-pods` | Tries now to place the people waiting. Pods open by themselves, so this is rarely needed |
| `/pilot prompts list` | Shows the daily prompt list, how many of them each pod has had, and when each pod gets its next one |
| `/pilot prompts add` | Adds to the daily prompt list. Give `text` for one prompt, with `example` for an example answer to show under it, or leave `text` empty to paste several into a form, one on each line, each with its example after a `\|`. `position` puts them at that place in the list; without it they go at the end |
| `/pilot prompts move` | Moves the prompt at number `from` to number `to` |
| `/pilot prompts edit` | Changes the wording of a prompt, and its example if a new one is given. Pods that have had it are not sent it again |
| `/pilot prompts remove` | Takes a prompt off the list. Pods that have not had it never get it |
| `/pilot host on` | Makes someone the host: an extra voice in every pod, under an ordinary first name. `user` is who and `name` is what pods call them. They must be in the server and not signed up as a member. `/pilot status` shows who the host is |
| `/pilot host off` | Takes the host out of every pod and deletes their rooms. Each pod sees that the nickname is no longer in it |
| `/pilot prompt` | Sends an extra, one-off prompt to every pod, or to one by its number, outside the daily list. Type it, or record a voice note in the staff channel first and leave the text empty |
| `/pilot digest` | Shows the activity digest now |
| `/pilot export` | Downloads two spreadsheets: every form a member filled in, and every member with their pod, status and voice-note totals. Members appear under nicknames only |
| `/pilot exit-survey` | Posts the end-of-pilot survey at every seated member's front desk |
| `/pilot close-pod` | Closes a pod, named by its number. Its members go back to waiting rooms and are placed again automatically, but never as the same group: a new pod needs at least one person from outside the closed one |
| `/pilot who` | Looks up a nickname: the account behind it, where they are, reports and warnings, and how often they have been removed from a pod |
| `/pilot remove` | Removes a member from their pod without a report, with the same rule: a different pod the first time, no pod the second. Set `from_server` to remove them for good and from the server |
| `/pilot rename` | Gives a member a different name, typed by staff, by the same rules as at sign-up. Notes already sent keep the old name |
| `/pilot invite` | Shows the invite link sent to people who leave, or sets it with `link` |
| `/pilot hello` | Shows or changes the optional hello offered in the waiting room: `text` is the question and `example` an example answer |
| `/pilot restore` | Takes one removal back: it no longer counts, and someone who was out for good can be placed again |
| `/pilot unblock` | Lifts a block between two members |
| `/pilot regroup` | Closes every pod except the ones named in `keep_pods`, which stay exactly as they are; the members of the closed pods go back to waiting rooms and start new pods together. Nobody signs up again and nobody is removed. Without `server_name` it only shows what would happen; with the server's name typed, it does it |
| `/pilot fresh-start` | Has everyone sign up again with the new form, keeping the pods named in `keep_pods` exactly as they are. Without `server_name` it only shows what would happen; with the server's name typed, it does it. Nobody is removed from the server |
| `/pilot reset` | Starts the pilot again. See below |
| `/pilot erase` | Erases a member's personal data for good: their rooms, their voice notes in other rooms, their form and survey answers, and the link to their account |
| `/pilot set` | Changes pod size, the launch number, how many people start a new pod, the voice note limit or the digest hour |
| `/pilot interests` | Replaces the interests offered on the sign-up form |

| Setting | Default |
| --- | --- |
| Pod size | 6 |
| Sign-ups before the first pods open | 30 |
| People waiting who start a new pod after that | 6, a full pod |
| Free seats in running pods | Left empty (`refill_seats:0`) |
| Voice note limit | 60 seconds |
| Voice notes in a row | 2, then a wait of 30 minutes unless someone else speaks |
| Never moved out for going quiet after | More than 10 voice notes in their pod |
| Daily prompt | 15:00 UTC |
| Daily digest | 14:00 UTC |

Lowering `pods_open_at` to the number already signed up opens the first pods at once. `pod_starts_at` (6 unless changed) is how many people must be waiting to start a new pod after that, and `refill_seats` (0 unless changed) whether people waiting fill free seats in running pods.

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
| `src/departures.ts` | People who leave: telling staff, asking them why with a link back, and passing their replies on |
| `src/transcripts.ts` | Showing a newcomer their pod's recap, and asking for a new one when it is out of date |
| `src/api.ts` | The transcriber's API: handing out voice notes, and taking back transcripts and recaps |
| `transcriber/` | The transcriber, a separate Windows program with its own build and tests. See [Run the transcriber](#run-the-transcriber) |
| `src/welcome.ts` | The welcome questions at the front desk, and their answers |
| `src/oneTime.ts` | Changes staff asked for that the bot makes once, the next time it starts |
| `src/regroup.ts` | Closing every pod but the ones staff keep, so their members start new pods together |
| `src/restart.ts` | A fresh start that keeps the pods staff name and has everyone else sign up again |
| `src/realName.ts` | Asking members with a made-up name for the first name they go by |
| `src/members.ts` | A member's two rooms, and tidying up when they leave, are removed or are erased |
| `src/rooms.ts` | Creating each kind of channel with the right permissions |
| `src/intake.ts` | The sign-up button, the form with the person's name, the picture choice, and completing the sign-up |
| `src/hello.ts` | The optional hello: playing it to each pod someone joins |
| `src/desk.ts` | The front desk |
| `src/notify.ts` | Posting to a member with an @mention, so they are notified |
| `src/reports.ts` | Reporting a member, and the buttons staff settle a report with |
| `src/matching.ts` | Placing people into pods, and choosing who takes a freed seat |
| `src/pods.ts` | Opening the pods the matcher planned, filling freed seats and combining pods |
| `src/placement.ts` | Running those three, one change at a time, whenever who is seated or waiting changes |
| `src/relay.ts` | Relaying voice notes and mirroring reactions |
| `src/podCard.ts` | The pinned pod card |
| `src/podNames.ts` | Giving each pod its number |
| `src/nicknames.ts` | The checks on the name a person types, the profile pictures, and the made-up names used when a host is given none |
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
