import type { ActionRowBuilder, Guild, MessageActionRowComponentBuilder } from 'discord.js';
import type { Db } from './db/client.js';
import { memberByDesk } from './db/store.js';
import { fetchRoom } from './rooms.js';

/**
 * A message that @mentions one person, and nobody else, at its start. A mention is what makes
 * Discord notify someone, whatever their notification settings for the server.
 */
export function pinging(userId: string, content: string) {
  return { content: `<@${userId}> ${content}`, allowedMentions: { users: [userId] } };
}

/**
 * Post at a member's front desk, @mentioning them so they are notified. Returns false if the
 * desk is gone or the message could not be posted.
 */
export async function tellAtDesk(
  guild: Guild,
  db: Db,
  deskChannelId: string | null,
  message: string | { content: string; components?: ActionRowBuilder<MessageActionRowComponentBuilder>[] },
): Promise<boolean> {
  const desk = await fetchRoom(guild, deskChannelId);
  if (!desk) return false;
  const owner = await memberByDesk(db, desk.id);
  const { content, components } = typeof message === 'string' ? { content: message, components: undefined } : message;
  const body = owner ? pinging(owner.userId, content) : { content, allowedMentions: { parse: [] } };
  return desk
    .send({ ...body, ...(components ? { components } : {}) })
    .then(() => true)
    .catch((error) => {
      console.error(`Could not post at front desk ${desk.id}:`, error);
      return false;
    });
}
