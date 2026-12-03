import { Client, Events, GatewayIntentBits, MessageFlags, Partials, type Guild, type Interaction } from 'discord.js';
import { handlePilot, pilotCommand } from './commands.js';
import { loadConfig } from './config.js';
import { connect } from './db/client.js';
import { migrate } from './db/schema.js';
import { counts, getGuildSettings, guildsWithStaffChannel, setLastDigestOn } from './db/store.js';
import {
  BASELINE_LONELY,
  INTAKE_AVATAR,
  INTAKE_FORM,
  INTAKE_START,
  handleAvatarPick,
  handleBaselineAnswer,
  handleIntakeForm,
  handleIntakeStart,
} from './intake.js';
import { ensureRoom, handleLeave, syncRooms } from './members.js';
import { handleRoomMessage, mirrorReaction } from './relay.js';
import { buildDigest, notifyStaff } from './staff.js';

const config = loadConfig();
const db = connect(config.databaseUrl, config.databaseCaFile);
const applied = await migrate(db);
if (applied.length > 0) console.log(`Database updated: ${applied.join(', ')}.`);

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMessageReactions,
  ],
  partials: [Partials.Message, Partials.Reaction, Partials.GuildMember],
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
  await guild.commands.set([pilotCommand]);
}

async function routeInteraction(interaction: Interaction): Promise<void> {
  if (!interaction.inCachedGuild()) return;
  if (interaction.isChatInputCommand() && interaction.commandName === pilotCommand.name) {
    await handlePilot(interaction, db);
  } else if (interaction.isButton() && interaction.customId === INTAKE_START) {
    await handleIntakeStart(interaction, db);
  } else if (interaction.isModalSubmit() && interaction.customId === INTAKE_FORM) {
    await handleIntakeForm(interaction, db);
  } else if (interaction.isStringSelectMenu() && interaction.customId === INTAKE_AVATAR) {
    await handleAvatarPick(interaction, db);
  } else if (interaction.isStringSelectMenu() && interaction.customId === BASELINE_LONELY) {
    await handleBaselineAnswer(interaction, db);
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

const DIGEST_CHECK_MS = 5 * 60 * 1000;

client.once(Events.ClientReady, (ready) => {
  console.log(`Ready as ${ready.user.tag} in ${ready.guilds.cache.size} server(s).`);
  for (const guild of ready.guilds.cache.values()) {
    guarded(`register commands in ${guild.name}`, () => registerCommands(guild));
    // Catch up on anyone who joined while the bot was offline.
    guarded(`sync rooms in ${guild.name}`, async () => {
      if (await isSetUp(guild.id)) await syncRooms(guild, db);
    });
  }
  setInterval(() => guarded('post the digest', () => postDueDigests(new Date())), DIGEST_CHECK_MS);
});

client.on(Events.GuildCreate, (guild) => guarded('register commands', () => registerCommands(guild)));

client.on(Events.GuildMemberAdd, (member) =>
  guarded('set up a new member', async () => {
    if (await isSetUp(member.guild.id)) await ensureRoom(member, db);
  }),
);

client.on(Events.GuildMemberRemove, (member) =>
  guarded('tidy up after a member left', () => handleLeave(member.guild, member.id, db)),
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

client.on(Events.MessageCreate, (message) => guarded('handle a message', () => handleRoomMessage(message, db)));

client.on(Events.MessageReactionAdd, (reaction, user) =>
  guarded('mirror a reaction', () => mirrorReaction(reaction, user, db, client)),
);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void client.destroy().then(() => db.close()).finally(() => process.exit(0));
  });
}

await client.login(config.token);
