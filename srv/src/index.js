'use strict';

require('dotenv').config();

const { Client, GatewayIntentBits, Events, ActivityType } = require('discord.js');
const { loadConfig } = require('./config');
const { AgentClient } = require('./agent');
const { TunnelManager } = require('./tunnel');
const { WatchLinkManager } = require('./watch');
const { ConfirmStore } = require('./confirm');
const { commandData } = require('./commands');
const { createHandlers } = require('./handlers');

const logger = console;

let config;
try {
  config = loadConfig(process.env);
} catch (err) {
  logger.error(`[srv] ${err.message}`);
  process.exit(1);
}

const agent = new AgentClient({ baseUrl: config.agentUrl });
const tunnel = new TunnelManager({
  agentUrl: config.agentUrl,
  cloudflaredBin: config.cloudflaredBin,
  defaultMinutes: config.defaultControlMinutes,
  maxMinutes: config.maxControlMinutes,
  logger,
});
const confirms = new ConfirmStore();
const watchLink = new WatchLinkManager({
  targetUrl: config.watchTargetUrl,
  publicUrls: config.watchPublicUrls,
  cloudflaredBin: config.cloudflaredBin,
  logger,
});
const handlers = createHandlers({ config, agent, tunnel, watchLink, confirms, logger });
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

function inviteUrl() {
  const params = new URLSearchParams({
    client_id: config.clientId,
    permissions: '18432',
    integration_type: '0',
    scope: 'bot applications.commands',
  });
  if (config.guildId) params.set('guild_id', config.guildId);
  return `https://discord.com/oauth2/authorize?${params.toString()}`;
}

let registering = null;
let retryTimer = null;

async function registerCommands() {
  if (registering) return registering;
  registering = (async () => {
    try {
      const data = commandData();
      if (config.guildId) {
        await client.application.commands.set(data, config.guildId);
        logger.info(`[srv] registered ${data.length} commands in guild ${config.guildId}`);
        if (!client.guilds.cache.has(config.guildId)) {
          logger.warn(`[srv] SRV is not in guild ${config.guildId} yet — invite it: ${inviteUrl()}`);
        }
      } else {
        await client.application.commands.set(data);
        logger.info(`[srv] registered ${data.length} commands globally (owner-only)`);
        if (client.guilds.cache.size === 0) {
          logger.info(`[srv] invite SRV to a Discord server: ${inviteUrl()}`);
        }
      }
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    } catch (err) {
      logger.error(`[srv] command registration failed: ${err.message}`);
      logger.error(`[srv] invite SRV to a server: ${inviteUrl()}`);
      if (!retryTimer) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          registerCommands().catch(() => {});
        }, 60000);
        retryTimer.unref?.();
      }
    } finally {
      registering = null;
    }
  })();
  return registering;
}

client.once(Events.ClientReady, async () => {
  logger.info(`[srv] logged in as ${client.user.tag} (${client.user.id})`);
  client.user.setPresence({
    status: 'online',
    activities: [{ name: 'srv-agent', type: ActivityType.Watching }],
  });
  await registerCommands();
});

client.on(Events.GuildCreate, (guild) => {
  logger.info(`[srv] joined guild ${guild.id} (${guild.name})`);
  if (config.guildId && guild.id === config.guildId) registerCommands().catch(() => {});
});

client.on(Events.InteractionCreate, (interaction) => {
  handlers.handleInteraction(interaction).catch((err) => {
    logger.error(`[srv] unhandled interaction error: ${err.message}`);
  });
});

client.on(Events.Warn, (msg) => logger.warn(`[srv] discord warn: ${msg}`));
client.on(Events.Error, (err) => logger.error(`[srv] discord error: ${err.message}`));

let shuttingDown = false;
async function shutdown(signal, code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`[srv] shutting down (${signal})`);
  try {
    await tunnel.stop('shutdown');
  } catch (err) {
    logger.warn(`[srv] tunnel shutdown failed: ${err.message}`);
  }
  try {
    await watchLink.stop('shutdown');
  } catch (err) {
    logger.warn(`[srv] watch tunnel shutdown failed: ${err.message}`);
  }
  try {
    confirms.stop();
  } catch {
    // ignore
  }
  try {
    await client.destroy();
  } catch {
    // ignore
  }
  process.exit(code);
}

process.on('SIGINT', () => {
  shutdown('SIGINT').catch(() => process.exit(0));
});
process.on('SIGTERM', () => {
  shutdown('SIGTERM').catch(() => process.exit(0));
});
process.on('exit', () => {
  tunnel.forceKillSync();
  watchLink.forceKillSync();
});
process.on('unhandledRejection', (reason) => {
  logger.error(`[srv] unhandled rejection: ${reason?.stack || reason}`);
});
process.on('uncaughtException', (err) => {
  logger.error(`[srv] uncaught exception: ${err?.stack || err}`);
  shutdown('uncaughtException', 1).catch(() => process.exit(1));
});

client.login(config.token).catch((err) => {
  logger.error(`[srv] Discord login failed: ${err.message}`);
  process.exit(1);
});
