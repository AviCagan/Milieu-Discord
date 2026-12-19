import { Client, Events, GatewayIntentBits, MessageFlags, Partials, type Guild, type Interaction } from 'discord.js';
import {
  CHECKIN_FORM_PREFIX,
  CHECKIN_PREFIX,
  EXIT_FORM,
  EXIT_START,
  KEEP_PICK,
  handleKeepPick,
  handleSurveyForm,
  handleSurveyStart,
} from './checkins.js';
import { createApi } from './api.js';
import { handleHelp, handlePilot, helpCommand, pilotCommand } from './commands.js';
import { loadConfig } from './config.js';
import { handleDirectMessage } from './departures.js';
import { DESK_REPORT } from './desk.js';
import { connect } from './db/client.js';
import { migrate } from './db/schema.js';
import { counts, getGuildSettings, guildsWithStaffChannel, setLastDigestOn } from './db/store.js';
import {
  INTAKE_COLOUR_PREFIX,
  INTAKE_FORM,
  INTAKE_NAME,
  INTAKE_NAME_FORM,
  INTAKE_PICTURE_AGAIN,
  INTAKE_PICTURE_PREFIX,
  INTAKE_START,
  handleColourPick,
  handleIntakeForm,
  finishWaitingSignUps,
  handleIntakeStart,
  handleNameForm,
  handleNameStart,
  handlePictureAgain,
  handlePicturePick,
} from './intake.js';
import { handleBack, runHabitSweep } from './habit.js';
import { handleJoin, handleLeave, syncRooms } from './members.js';
import { PROMPTS_FORM_PREFIX, handlePromptsForm } from './promptList.js';
import { sendDailyPrompts, sendDuePrompts } from './prompts.js';
import { DESK_NAME, DESK_NAME_FORM, handleDeskNameForm, handleDeskNameStart } from './realName.js';
import { catchUpRooms, handleRoomMessage, mirrorReaction } from './relay.js';
import {
  REPORT_ACT_PREFIX,
  REPORT_FORM_PREFIX,
  REPORT_NOTE_PREFIX,
  REPORT_WHO,
  handleReportAction,
  handleReportForm,
  handleReportNote,
  handleReportStart,
  handleReportWho,
} from './reports.js';
import { handleBlockReaction, handleBlockReactionRemoved } from './safety.js';
import { runOneTimeTasks } from './oneTime.js';
import { refreshIntakeMessage } from './setup.js';
import { WELCOME_ANSWER, WELCOME_FORM, askWaitingMembers, handleWelcomeForm, handleWelcomeStart } from './welcome.js';
import { nudgeUnfinishedSignUps } from './signUpNudge.js';
import { setTranscripts } from './transcripts.js';
import { buildDigest, notifyStaff } from './staff.js';
import { BACK_BUTTON } from './waiting.js';

const config = loadConfig();
const db = connect(config.databaseUrl, config.databaseCaFile);
const applied = await migrate(db);
if (applied.length > 0) console.log(`Database updated: ${applied.join(', ')}.`);
// Voice notes are transcribed only when a token is set for the transcriber.
setTranscripts(config.transcriptApiToken !== null);

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMessageReactions,
    // For replies from people the bot has messaged, such as someone asked why they left.
    GatewayIntentBits.DirectMessages,
  ],
  // A direct message arrives in a channel the bot may not have seen yet, so channels can be partial.
  partials: [Partials.Message, Partials.Reaction, Partials.GuildMember, Partials.Channel],
});

/** Has `/pilot setup` been run here? Until then the bot leaves the server alone. */
async function isSetUp(guildId: string): Promise<boolean> {
  return (await getGuildSettings(db, guildId)).staffChannelId !== null;
}

/** Run an event handler so that one failure is logged and never takes the bot down. */
function guarded(what: string, task: () => Promise<void>): void {
  task().catch((error) => console.error(`Could not ${what}:`, error));
}

async function registerCommands(guild: Guild): Promise<void> {
  await guild.commands.set([pilotCommand, helpCommand]);
}

async function routeInteraction(interaction: Interaction): Promise<void> {
  if (!interaction.inCachedGuild()) return;
  if (interaction.isChatInputCommand() && interaction.commandName === pilotCommand.name) {
    await handlePilot(interaction, db);
  } else if (interaction.isChatInputCommand() && interaction.commandName === helpCommand.name) {
    await handleHelp(interaction);
  } else if (interaction.isButton() && interaction.customId === INTAKE_START) {
    await handleIntakeStart(interaction, db);
  } else if (interaction.isButton() && interaction.customId === INTAKE_NAME) {
    await handleNameStart(interaction, db);
  } else if (interaction.isModalSubmit() && interaction.customId === INTAKE_NAME_FORM) {
    await handleNameForm(interaction, db);
  } else if (interaction.isButton() && interaction.customId === BACK_BUTTON) {
    await handleBack(interaction, db);
  } else if (interaction.isButton() && interaction.customId === DESK_NAME) {
    await handleDeskNameStart(interaction, db);
  } else if (interaction.isModalSubmit() && interaction.customId === DESK_NAME_FORM) {
    await handleDeskNameForm(interaction, db);
  } else if (interaction.isButton() && interaction.customId === WELCOME_ANSWER) {
    await handleWelcomeStart(interaction, db);
  } else if (interaction.isModalSubmit() && interaction.customId === WELCOME_FORM) {
    await handleWelcomeForm(interaction, db);
  } else if (interaction.isButton() && interaction.customId === DESK_REPORT) {
    await handleReportStart(interaction, db);
  } else if (interaction.isStringSelectMenu() && interaction.customId === REPORT_WHO) {
    await handleReportWho(interaction, db, new Date());
  } else if (interaction.isStringSelectMenu() && interaction.customId.startsWith(REPORT_NOTE_PREFIX)) {
    await handleReportNote(interaction);
  } else if (interaction.isModalSubmit() && interaction.customId.startsWith(REPORT_FORM_PREFIX)) {
    await handleReportForm(interaction, db);
  } else if (interaction.isButton() && interaction.customId.startsWith(REPORT_ACT_PREFIX)) {
    await handleReportAction(interaction, db, new Date());
  } else if (interaction.isButton() && (interaction.customId.startsWith(CHECKIN_PREFIX) || interaction.customId === EXIT_START)) {
    await handleSurveyStart(interaction, db);
  } else if (
    interaction.isModalSubmit() &&
    (interaction.customId.startsWith(CHECKIN_FORM_PREFIX) || interaction.customId === EXIT_FORM)
  ) {
    await handleSurveyForm(interaction, db);
  } else if (interaction.isModalSubmit() && interaction.customId === INTAKE_FORM) {
    await handleIntakeForm(interaction, db);
  } else if (interaction.isModalSubmit() && interaction.customId.startsWith(PROMPTS_FORM_PREFIX)) {
    await handlePromptsForm(interaction, db);
  } else if (interaction.isStringSelectMenu() && interaction.customId === KEEP_PICK) {
    await handleKeepPick(interaction, db);
  } else if (interaction.isButton() && interaction.customId === INTAKE_PICTURE_AGAIN) {
    await handlePictureAgain(interaction, db);
  } else if (interaction.isButton() && interaction.customId.startsWith(INTAKE_PICTURE_PREFIX)) {
    await handlePicturePick(interaction, db);
  } else if (interaction.isButton() && interaction.customId.startsWith(INTAKE_COLOUR_PREFIX)) {
    await handleColourPick(interaction, db);
  }
}

/** Post the daily digest in each server once its hour has come, at most once a day. */
async function postDueDigests(now: Date): Promise<void> {
  const today = now.toISOString().slice(0, 10);
  for (const guildId of await guildsWithStaffChannel(db)) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) continue;
    const { settings, lastDigestOn } = await getGuildSettings(db, guildId);
    if (lastDigestOn === today || now.getUTCHours() < settings.digestHourUtc) continue;
    await setLastDigestOn(db, guildId, today);
    if ((await counts(db, guildId)).signedUp === 0) continue;
    await notifyStaff(guild, db, await buildDigest(db, guildId, now));
  }
}

const TICK_MS = 60 * 1000;
// The habit sweep and the digest check run on every tenth and fifth tick.
const SWEEP_EVERY_TICKS = 10;
const DIGEST_EVERY_TICKS = 5;
const NUDGE_EVERY_TICKS = 2;
let ticks = 0;

/** The once-a-minute heartbeat: send due prompts, one-off and daily, and at longer intervals check on quiet members and the digest. */
async function tick(): Promise<void> {
  ticks += 1;
  const now = new Date();
  for (const guildId of await guildsWithStaffChannel(db)) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) continue;
    guarded(`send prompts in ${guild.name}`, () => sendDuePrompts(guild, db, now));
    guarded(`send daily prompts in ${guild.name}`, () => sendDailyPrompts(guild, db, now));
    if (ticks % SWEEP_EVERY_TICKS === 0) {
      guarded(`check quiet members in ${guild.name}`, () => runHabitSweep(guild, db, now));
      guarded(`catch up on rooms in ${guild.name}`, () => catchUpRooms(guild, db, now));
    }
    // Every other minute, so the first reminder lands close to ten minutes after someone joins.
    if (ticks % NUDGE_EVERY_TICKS === 0) {
      guarded(`remind people in ${guild.name} to finish signing up`, async () => void (await nudgeUnfinishedSignUps(guild, db, now)));
    }
  }
  if (ticks % DIGEST_EVERY_TICKS === 0) await postDueDigests(now);
}

client.once(Events.ClientReady, (ready) => {
  console.log(`Ready as ${ready.user.tag} in ${ready.guilds.cache.size} server(s).`);
  if (config.warning) {
    console.error(config.warning);
    for (const guild of ready.guilds.cache.values()) guarded(`warn staff in ${guild.name}`, () => notifyStaff(guild, db, config.warning ?? ''));
  }
  if (config.transcriptApiToken !== null) {
    createApi({ token: config.transcriptApiToken, db, guildOf: (guildId) => client.guilds.cache.get(guildId) }).listen(config.port, () =>
      console.log(`The transcriber's API is listening on port ${config.port}.`),
    );
  }
  for (const guild of ready.guilds.cache.values()) {
    guarded(`register commands in ${guild.name}`, () => registerCommands(guild));
    // Put back any member rooms that went missing while the bot was offline, then catch up on them.
    guarded(`sync rooms in ${guild.name}`, async () => {
      if (!(await isSetUp(guild.id))) return;
      await syncRooms(guild, db);
      // Anyone left part-way when signing up needed a voice note is signed up now that it does not.
      await finishWaitingSignUps(guild, db);
      // Changes staff asked for that the bot makes once, such as a regroup.
      await runOneTimeTasks(guild, db);
      // Everyone waiting for a pod who has not had the welcome questions gets them.
      await askWaitingMembers(guild, db);
      // A new version of the bot can change how sign-up works, and what the sign-up message says with it.
      await refreshIntakeMessage(guild, db).catch((error) => console.error(`Could not refresh the sign-up message in ${guild.name}:`, error));
      // Whatever was posted in members' rooms while the bot was offline is dealt with now.
      await catchUpRooms(guild, db, new Date());
    });
  }
  setInterval(() => guarded('run the minute tick', tick), TICK_MS);
});

// Without a listener, an error event from the connection would stop the bot.
client.on(Events.Error, (error) => console.error('Discord connection error:', error));

client.on(Events.GuildCreate, (guild) => guarded('register commands', () => registerCommands(guild)));

client.on(Events.GuildMemberAdd, (member) =>
  guarded('welcome back a returning member', async () => {
    if (await isSetUp(member.guild.id)) await handleJoin(member, db);
  }),
);

client.on(Events.GuildMemberRemove, (member) =>
  guarded('tidy up after a member left', async () => {
    if (!(await isSetUp(member.guild.id))) return;
    await handleLeave(member.guild, member.id, db, { username: member.user?.username ?? null, bot: member.user?.bot ?? false });
  }),
);

client.on(Events.InteractionCreate, (interaction) => {
  routeInteraction(interaction).catch(async (error) => {
    console.error('Interaction failed:', error);
    if (!interaction.isRepliable()) return;
    const content = `That did not work: ${error instanceof Error ? error.message : String(error)}`;
    // Whether a reply has started decides which call Discord accepts.
    if (interaction.deferred || interaction.replied) await interaction.editReply({ content }).catch(() => undefined);
    else await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => undefined);
  });
});

client.on(Events.MessageCreate, (message) =>
  guarded('handle a message', async () => {
    // A direct message, such as a reply from someone asked why they left, goes to staff.
    if (!message.inGuild()) {
      await handleDirectMessage(message, db, (guildId) => client.guilds.cache.get(guildId));
      return;
    }
    await handleRoomMessage(message, db);
  }),
);

client.on(Events.MessageReactionAdd, (reaction, user) =>
  guarded('handle a reaction', async () => {
    const guild = reaction.message.guildId ? client.guilds.cache.get(reaction.message.guildId) : undefined;
    // A block reaction is acted on and never copied to the rest of the pod.
    if (guild && user.id !== client.user?.id && (await handleBlockReaction(reaction, user, guild, db))) return;
    await mirrorReaction(reaction, user, db, client);
  }),
);

client.on(Events.MessageReactionRemove, (reaction, user) =>
  guarded('handle a reaction being taken off', async () => {
    const guild = reaction.message.guildId ? client.guilds.cache.get(reaction.message.guildId) : undefined;
    // Taking the mute reaction off lifts the mute. Other reactions are left as they were mirrored.
    if (guild && user.id !== client.user?.id) await handleBlockReactionRemoved(reaction, user, guild, db);
  }),
);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void client.destroy().then(() => db.close()).finally(() => process.exit(0));
  });
}

await client.login(config.token);
