# Milieu Discord bot

Voice-note pods on Discord: small private groups that talk only by voice note, each member under a pod name instead of their Discord profile.

This repo is at the **phone-test prototype** stage. It is a small working slice of the relay, built to answer a few questions on real phones before the full bot is written.

## How it works

Each member gets a private room that only they and the bot can see. When a member records a voice note in their room, the bot copies it into every pod-mate's room under the sender's pod name. Pod-mates never share a channel, so there is no profile to tap.

## What the prototype does

- `/pilot-test setup` creates one private room per tester, with a pinned pod card.
- Voice notes are relayed between the rooms in one of four ways (see the test below).
- Typed messages in a pod room are removed, and notes over the limit (10 minutes by default) are not passed on.
- Standard emoji reactions are mirrored between the copies of a note.
- `/pilot-test automod` turns Discord's own text block on or off.
- Rooms are age-restricted unless you say otherwise.

Not in the prototype yet: intake, matching, the activity log and digest, prompts, nudges, the replace vote and check-ins.

## Set up

You need Node 20 or newer.

1. In the [Discord Developer Portal](https://discord.com/developers/applications), create an application, open **Bot**, and reset the token to copy it.
2. On the same page, under **Privileged Gateway Intents**, turn on **Message Content Intent**.
3. Create a private test server. Delete or hide its default channels so an ordinary member sees no channel at all, and set **Server Settings > Overview > System Messages Channel** to none.
4. Copy `.env.example` to `.env` and fill in `DISCORD_TOKEN` and `DISCORD_CLIENT_ID` (the application ID).
5. Install and add the bot to the test server:

   ```bash
   npm install
   ```

   ```bash
   npm run invite
   ```

   Open the printed link and pick the test server.
6. Start the bot and leave it running:

   ```bash
   npm run dev
   ```

The token is a password. It lives only in `.env`, which git ignores.

## Run the phone test

You need three accounts in the test server:

- One **admin** account to run the commands. Desktop is fine.
- Two **ordinary** accounts on phones, ideally one iPhone and one Android. They must not be the owner or an administrator, because admins can see every channel and AutoMod never applies to them.

Run the commands from any channel the ordinary accounts cannot see.

| Step | Do this | Write down |
| --- | --- | --- |
| 1 | `/pilot-test setup` with the two ordinary accounts | Does each phone show exactly one room? |
| 2 | Open the room on each phone | Any age prompt or block? What did it ask for? Is iPhone different from Android? |
| 3 | Send a voice note from each phone in mode `webhook-voice` | On the other phone: does it play as a voice note or as a file? Does it show the pod name and avatar? What appears when you tap the name? |
| 4 | Repeat step 3 after `/pilot-test mode` for `bot-voice`, `forward` and `webhook-file` | The same three answers for each mode. Note any error the bot posts. |
| 5 | Type a text message in the room | Is it removed? Did the other phone see or get notified of anything? |
| 6 | `/pilot-test automod enabled:True`, then type text and send a voice note | Is the text stopped before it posts? Does the voice note still go through? |
| 7 | On an ordinary account, open the room's member list, then try an @mention and a search for the other tester's name | Who is listed? Can the other tester be found at all? |
| 8 | React to a note with an emoji | Does the reaction appear on the other phone? |
| 9 | Set `NOTE_CAP_SECONDS=20` in `.env`, restart, and send a 30-second note | Is it held back, with a reason shown to the sender? |
| 10 | `/pilot-test teardown` | Are the rooms gone? |

`/pilot-test status` shows the current mode and rooms at any time.

## Develop

```bash
npm run typecheck
```

```bash
npm test
```

```bash
npm run build
```

| File | What it holds |
| --- | --- |
| `src/index.ts` | Start-up and the message, reaction and command events |
| `src/relay.ts` | The four ways of carrying a note into a pod-mate's room |
| `src/rooms.ts` | Creating and deleting pod rooms and the pod card |
| `src/permissions.ts` | What members and the bot may do in a room, and the invite permissions |
| `src/commands.ts` | The `/pilot-test` command |
| `src/automod.ts` | The server-wide text block |
| `src/store.ts` | Pod state, saved to `data/state.json`, and the links between copies of a note |
| `src/voice.ts` | Voice-note detection, details and the length limit |

## Known limits

- One test pod per server.
- State is a local file, and the links used to mirror reactions are lost on restart.
- Removing a reaction is not mirrored.
- The note log is one JSON line per note on the console.
