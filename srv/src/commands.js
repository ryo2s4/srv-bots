'use strict';

const { SlashCommandBuilder } = require('discord.js');

function builder(name, description) {
  return new SlashCommandBuilder().setName(name).setDescription(description).setDMPermission(false);
}

const commands = [
  builder('status', 'Show SRV host status (CPU, memory, disk, temps, bots)'),

  builder('mc', 'Show or control a Minecraft server')
    .addStringOption((o) => o.setName('server').setDescription('Minecraft server (leave empty for overview)').setAutocomplete(true))
    .addStringOption((o) =>
      o
        .setName('action')
        .setDescription('Action to perform (default: status)')
        .addChoices(
          { name: 'Status', value: 'status' },
          { name: 'Start', value: 'start' },
          { name: 'Stop', value: 'stop' },
          { name: 'Restart', value: 'restart' }
        )
    ),

  builder('console', 'Send a command to a running Minecraft server console')
    .addStringOption((o) => o.setName('server').setDescription('Minecraft server').setAutocomplete(true)),

  builder('backup', 'List, create, or restore Minecraft backups')
    .addStringOption((o) => o.setName('server').setDescription('Minecraft server').setAutocomplete(true))
    .addStringOption((o) =>
      o
        .setName('action')
        .setDescription('Backup action (default: list)')
        .addChoices(
          { name: 'List', value: 'list' },
          { name: 'Create', value: 'create' },
          { name: 'Restore', value: 'restore' }
        )
    )
    .addStringOption((o) => o.setName('file').setDescription('Backup file to restore').setAutocomplete(true))
    .addStringOption((o) => o.setName('note').setDescription('Note for a new backup (max 120 chars)').setMaxLength(120)),

  builder('bots', 'Show Discord bots, restart one, or view logs')
    .addStringOption((o) =>
      o
        .setName('action')
        .setDescription('Bot action (default: status)')
        .addChoices(
          { name: 'Status', value: 'status' },
          { name: 'Restart', value: 'restart' },
          { name: 'Logs', value: 'logs' }
        )
    )
    .addStringOption((o) => o.setName('bot').setDescription('Bot name').setAutocomplete(true)),

  builder('control', 'Open a temporary, private Cloudflare tunnel to the srv-agent admin UI')
    .addStringOption((o) =>
      o
        .setName('action')
        .setDescription('Tunnel action (default: start)')
        .addChoices(
          { name: 'Start', value: 'start' },
          { name: 'Status', value: 'status' },
          { name: 'Stop', value: 'stop' }
        )
    )
    .addIntegerOption((o) =>
      o.setName('minutes').setDescription('Session lifetime in minutes (1-30, default 10)').setMinValue(1).setMaxValue(30)
    ),

  // Discord slash command names cannot contain dots, so ryouko2s.watch is exposed as ryouko2s-watch.
  builder('ryouko2s-watch', 'Get a working ryouko2s.watch link (creates a tunnel if needed)'),
];

function commandData() {
  return commands.map((c) => c.toJSON());
}

module.exports = { commands, commandData };
