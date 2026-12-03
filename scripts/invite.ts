import 'dotenv/config';
import { OAuth2Scopes, PermissionsBitField } from 'discord.js';
import { INVITE_PERMISSIONS } from '../src/permissions.js';

const clientId = process.env.DISCORD_CLIENT_ID;
if (!clientId) {
  console.error('DISCORD_CLIENT_ID is not set. Add the application ID to .env.');
  process.exit(1);
}

const url = new URL('https://discord.com/oauth2/authorize');
url.searchParams.set('client_id', clientId);
url.searchParams.set('scope', [OAuth2Scopes.Bot, OAuth2Scopes.ApplicationsCommands].join(' '));
url.searchParams.set('permissions', new PermissionsBitField(INVITE_PERMISSIONS).bitfield.toString());

console.log(url.toString());
