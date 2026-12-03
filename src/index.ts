import { join } from 'node:path';
import {
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  type Guild,
  type Message,
  type MessageReaction,
  type PartialMessageReaction,
  type PartialUser,
  type User,
} from 'discord.js';
import { handlePilotTest, pilotTestCommand } from './commands.js';
import { loadConfig } from './config.js';
import { relayNote } from './relay.js';
import { Store } from './store.js';
import { exceedsCap, formatDuration, isVoiceNote, noteInfo } from './voice.js';

const config = loadConfig();
const store = new Store(join(config.dataDir, 'state.json'));

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMessageReactions,
  ],
  partials: [Partials.Message, Partials.Reaction],
});

const NOTICE_LIFETIME_MS = 10_000;

/** Tell a member something in their own room, then clear it so the room stays voice-only. */
async function notice(message: Message<true>, text: string): Promise<void> {
  const sent = await message.channel.send({ content: text, allowedMentions: { parse: [] } });
  setTimeout(() => void sent.delete().catch(() => undefined), NOTICE_LIFETIME_MS);
}

async function onMessage(message: Message): Promise<void> {
  if (!message.inGuild() || message.author.bot || message.webhookId) return;
  const found = store.findRoom(message.channelId);
  // Only the room's own member is relayed. Staff who can see the room are left alone.
  if (!found || message.author.id !== found.room.memberId) return;
  const { pod, room } = found;

  if (!isVoiceNote(message)) {
    await message.delete().catch(() => undefined);
    await notice(message, 'This pod is voice notes only. Hold the microphone button to record one.');
    return;
  }

  const info = noteInfo(message);
  if (!info) {
    await notice(message, 'That note arrived without its audio details, so it was not passed on. Please try again.');
    return;
  }

  if (exceedsCap(info.durationSeconds, config.noteCapSeconds)) {
    await message.delete().catch(() => undefined);
    await notice(
      message,
      `That note was ${formatDuration(info.durationSeconds)}. The limit is ` +
        `${formatDuration(config.noteCapSeconds)}, so it was not passed on.`,
    );
    return;
  }

  const targets = pod.rooms.filter((other) => other.channelId !== room.channelId);
  const result = await relayNote({ guild: message.guild, source: message, info, from: room, targets, mode: pod.mode });
  store.linkNote([{ channelId: message.channelId, messageId: message.id }, ...result.delivered]);

  // One line per note: the start of the activity log the pilot's numbers come from.
  console.log(
    JSON.stringify({
      event: 'note',
      at: message.createdAt.toISOString(),
      guild: message.guildId,
      member: room.memberId,
      seconds: info.durationSeconds,
      mode: pod.mode,
      delivered: result.delivered.length,
      failed: result.failures.length,
    }),
  );

  if (result.failures.length > 0) {
    // During the test the sender needs to see that a method failed, and why.
    const reasons = [...new Set(result.failures.map((failure) => failure.reason))].join('; ');
    await notice(message, `Mode \`${pod.mode}\` could not deliver to ${result.failures.length} room(s): ${reasons}`);
  }
}

async function onReactionAdd(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser,
): Promise<void> {
  if (user.id === client.user?.id) return;
  const copies = store.otherCopies(reaction.message.id);
  // Custom emoji belong to other servers and cannot be mirrored reliably, so only standard ones cross.
  if (copies.length === 0 || reaction.emoji.id !== null || reaction.emoji.name === null) return;

  for (const copy of copies) {
    const channel = await client.channels.fetch(copy.channelId).catch(() => null);
    if (!channel?.isTextBased()) continue;
    // The mirrored reaction is the bot's own, so it shows without saying who left it.
    await channel.messages.react(copy.messageId, reaction.emoji.name).catch(() => undefined);
  }
}

/** Register the command in one server. A server that refuses must not stop the bot. */
async function registerCommands(guild: Guild): Promise<void> {
  try {
    await guild.commands.set([pilotTestCommand]);
  } catch (error) {
    console.error(`Could not register commands in ${guild.name}:`, error);
  }
}

client.once(Events.ClientReady, async (ready) => {
  await Promise.all(ready.guilds.cache.map(registerCommands));
  console.log(`Ready as ${ready.user.tag} in ${ready.guilds.cache.size} server(s).`);
});

client.on(Events.GuildCreate, (guild) => void registerCommands(guild));

client.on(Events.InteractionCreate, (interaction) => {
  if (!interaction.isChatInputCommand() || !interaction.inCachedGuild()) return;
  if (interaction.commandName !== pilotTestCommand.name) return;
  handlePilotTest(interaction, store, config).catch(async (error) => {
    console.error('Command failed:', error);
    const text = `That did not work: ${error instanceof Error ? error.message : String(error)}`;
    await interaction.editReply(text).catch(() => undefined);
  });
});

client.on(Events.MessageCreate, (message) => {
  onMessage(message).catch((error) => console.error('Could not handle a message:', error));
});

client.on(Events.MessageReactionAdd, (reaction, user) => {
  onReactionAdd(reaction, user).catch((error) => console.error('Could not mirror a reaction:', error));
});

await client.login(config.token);
