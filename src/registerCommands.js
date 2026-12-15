import { pathToFileURL } from 'node:url';
import { DISCORD_COMMANDS } from './commands.js';
import { sanitizeSecret } from './mcpClient.js';

const DISCORD_API_BASE = 'https://discord.com/api/v10';

export async function registerDiscordCommands({
  applicationId = process.env.DISCORD_APPLICATION_ID,
  botToken = process.env.DISCORD_BOT_TOKEN,
  guildId = process.env.DISCORD_GUILD_ID,
  commands = DISCORD_COMMANDS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const appId = String(applicationId ?? '').trim();
  const token = String(botToken ?? '').trim();
  const guild = String(guildId ?? '').trim();

  if (!/^\d{15,22}$/.test(appId)) {
    throw new Error('DISCORD_APPLICATION_ID must be a valid Discord snowflake ID.');
  }
  if (!token || /[\u0000-\u001f\u007f\s]/.test(token)) {
    throw new Error('DISCORD_BOT_TOKEN is required and must not contain whitespace.');
  }
  if (guild && !/^\d{15,22}$/.test(guild)) {
    throw new Error('DISCORD_GUILD_ID must be a valid Discord snowflake ID when provided.');
  }

  const endpoint = guild
    ? `${DISCORD_API_BASE}/applications/${appId}/guilds/${guild}/commands`
    : `${DISCORD_API_BASE}/applications/${appId}/commands`;

  const res = await fetchImpl(endpoint, {
    method: 'PUT',
    headers: {
      Authorization: `Bot ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'aiboom-discord-bot/1.0.0 (+https://aiboom.ai)',
    },
    body: JSON.stringify(commands),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Discord command registration failed (HTTP ${res.status}): ${sanitizeSecret(text, token).slice(0, 300)}`);
  }

  const registered = text ? JSON.parse(text) : [];
  return {
    scope: guild ? `guild:${guild}` : 'global',
    count: Array.isArray(registered) ? registered.length : 0,
    commands: Array.isArray(registered) ? registered.map((c) => c.name) : [],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  registerDiscordCommands()
    .then((result) => {
      console.log(`Registered ${result.count} Discord slash commands (${result.scope}): ${result.commands.join(', ')}`);
    })
    .catch((err) => {
      console.error(sanitizeSecret(err?.message || String(err), process.env.DISCORD_BOT_TOKEN));
      process.exitCode = 1;
    });
}
