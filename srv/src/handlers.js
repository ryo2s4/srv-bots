'use strict';

const { ActionRowBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const ui = require('./ui');
const fmt = require('./format');
const { BACKUP_RE, SERVER_NAME_RE, BOT_NAME_RE } = require('./agent');

const CONFIRM_TTL_MS = 120000;
const PAST_TENSE = { start: 'Started', stop: 'Stopped', restart: 'Restarted' };

function createHandlers({ config, agent, tunnel, watchLink, confirms, logger = console }) {
  function isAllowed(interaction) {
    if (!config.ownerIds.has(interaction.user?.id)) return false;
    if (!interaction.guildId) return false; // DMs are never allowed
    if (config.guildId && interaction.guildId !== config.guildId) return false;
    return true;
  }

  async function replyError(interaction, title, err) {
    try {
      const payload = ui.errorPayload(title, err);
      if (interaction.deferred || interaction.replied) await interaction.editReply(payload);
      else await interaction.reply(ui.ephemeral(payload));
    } catch (e) {
      logger.warn?.(`[srv] failed to deliver error reply: ${e.message}`);
    }
  }

  async function handleInteraction(interaction) {
    if (!isAllowed(interaction)) {
      if (interaction.isAutocomplete()) {
        await interaction.respond([]).catch(() => {});
        return;
      }
      await interaction.reply(ui.ephemeral({ content: 'Not authorized.' })).catch(() => {});
      return;
    }
    if (interaction.isAutocomplete()) {
      await handleAutocomplete(interaction);
      return;
    }
    try {
      if (interaction.isChatInputCommand()) await handleCommand(interaction);
      else if (interaction.isButton()) await handleButton(interaction);
      else if (interaction.isStringSelectMenu()) await handleSelect(interaction);
      else if (interaction.isModalSubmit()) await handleModal(interaction);
    } catch (err) {
      logger.error?.(`[srv] interaction failed: ${err.message}`);
      try {
        if (interaction.replied || interaction.deferred) {
          await interaction.followUp(ui.ephemeral({ content: 'Unexpected error — check the bot journal.' }));
        } else {
          await interaction.reply(ui.ephemeral({ content: 'Unexpected error — check the bot journal.' }));
        }
      } catch {
        // interaction likely expired
      }
    }
  }

  async function handleCommand(interaction) {
    switch (interaction.commandName) {
      case 'status':
        await handleStatusCommand(interaction);
        break;
      case 'mc':
        await handleMcCommand(interaction);
        break;
      case 'console':
        await handleConsoleCommand(interaction);
        break;
      case 'backup':
        await handleBackupCommand(interaction);
        break;
      case 'bots':
        await handleBotsCommand(interaction);
        break;
      case 'control':
        await handleControlCommand(interaction);
        break;
      case 'ryouko2s-watch':
        await handleWatchCommand(interaction);
        break;
      default:
        await interaction.reply(ui.ephemeral({ content: 'Unknown command.' }));
    }
  }

  async function handleStatusCommand(interaction) {
    await interaction.deferReply(ui.ephemeral({}));
    try {
      const data = await agent.getStatus();
      await interaction.editReply(ui.statusPayload(data));
    } catch (err) {
      await replyError(interaction, 'Status failed', err);
    }
  }

  async function resolveServerName(nameOpt) {
    const data = await agent.getMinecraft();
    const servers = Array.isArray(data?.servers) ? data.servers : [];
    let server = null;
    if (nameOpt) {
      if (!SERVER_NAME_RE.test(nameOpt)) throw new Error('Invalid Minecraft server name.');
      server = servers.find((s) => s.name === nameOpt) || null;
      if (!server) throw new Error(`Minecraft server "${nameOpt}" was not found.`);
    } else if (servers.length === 1) {
      server = servers[0];
    } else if (!servers.length) {
      throw new Error('No Minecraft servers configured.');
    } else {
      throw new Error(`Specify a server: ${servers.map((s) => s.name).join(', ')}`);
    }
    return { server, servers };
  }

  async function loadServerInfo(name) {
    let info = null;
    try {
      info = await agent.getMinecraftInfo(name);
    } catch {
      // info only adds backup count; still render the card
    }
    return info;
  }

  async function fetchMcCardPayload(name, extra = '') {
    const { server } = await resolveServerName(name);
    const info = await loadServerInfo(server.name);
    return ui.mcCardPayload(server, { info, extra });
  }

  async function handleMcCommand(interaction) {
    await interaction.deferReply(ui.ephemeral({}));
    try {
      const nameOpt = interaction.options.getString('server');
      const action = interaction.options.getString('action') || 'status';
      if (!nameOpt && action === 'status') {
        const data = await agent.getMinecraft();
        const servers = Array.isArray(data?.servers) ? data.servers : [];
        if (servers.length !== 1) {
          await interaction.editReply(ui.mcOverviewPayload(servers));
          return;
        }
        const info = await loadServerInfo(servers[0].name);
        await interaction.editReply(ui.mcCardPayload(servers[0], { info }));
        return;
      }
      const { server } = await resolveServerName(nameOpt);
      if (action === 'status') {
        const info = await loadServerInfo(server.name);
        await interaction.editReply(ui.mcCardPayload(server, { info }));
        return;
      }
      if (action === 'start') {
        await agent.mcAction(server.name, 'start');
        const payload = await fetchMcCardPayload(server.name, `✅ Start requested for **${server.name}**.`);
        await interaction.editReply(payload);
        return;
      }
      const id = createMcActionConfirm(interaction, server.name, action);
      await interaction.editReply(mcActionConfirmPayload(id, server.name, action));
    } catch (err) {
      await replyError(interaction, 'Minecraft action failed', err);
    }
  }

  function mcActionConfirmPayload(id, name, action) {
    const label = action === 'stop' ? 'Stop' : 'Restart';
    const emoji = action === 'stop' ? '⏹️' : '🔄';
    const desc =
      action === 'stop'
        ? `This stops **${name}** gracefully. Players will be disconnected.`
        : `This restarts **${name}** gracefully. Players will be disconnected.`;
    return ui.confirmPayload(id, `${label} ${name}?`, desc, `${emoji} ${label}`);
  }

  function createMcActionConfirm(interaction, name, action) {
    return confirms.create({
      kind: 'mc-action',
      payload: { server: name, action },
      userId: interaction.user.id,
      guildId: interaction.guildId,
      ttlMs: CONFIRM_TTL_MS,
    });
  }

  async function promptMcAction(interaction, name, action) {
    if (!interaction.deferred && !interaction.replied) await interaction.deferReply(ui.ephemeral({}));
    try {
      if (!SERVER_NAME_RE.test(name)) throw new Error('Invalid Minecraft server name.');
      const server = await agent.findServer(name);
      if (!server) throw new Error(`Minecraft server "${name}" was not found.`);
      const id = createMcActionConfirm(interaction, name, action);
      await interaction.editReply(mcActionConfirmPayload(id, name, action));
    } catch (err) {
      await replyError(interaction, `${action === 'stop' ? 'Stop' : 'Restart'} failed — ${name}`, err);
    }
  }

  function consoleModal(name) {
    return new ModalBuilder()
      .setCustomId(`console:submit:${name}`)
      .setTitle(fmt.truncate(`Console — ${name}`, 45))
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('command')
            .setLabel('Command')
            .setPlaceholder('list, say hello, whitelist add …')
            .setStyle(TextInputStyle.Short)
            .setRequired(true)
            .setMaxLength(512)
        )
      );
  }

  async function handleConsoleCommand(interaction) {
    try {
      const nameOpt = interaction.options.getString('server');
      const { server } = await resolveServerName(nameOpt);
      await interaction.showModal(consoleModal(server.name));
    } catch (err) {
      await interaction.reply(ui.ephemeral(ui.errorPayload('Console unavailable', err))).catch(() => {});
    }
  }

  async function handleBackupCommand(interaction) {
    await interaction.deferReply(ui.ephemeral({}));
    try {
      const action = interaction.options.getString('action') || 'list';
      const { server } = await resolveServerName(interaction.options.getString('server'));
      if (action === 'list') {
        const data = await agent.mcBackups(server.name);
        await interaction.editReply(ui.backupListPayload(server.name, data.backups));
        return;
      }
      if (action === 'create') {
        const note = interaction.options.getString('note') || '';
        const result = await agent.mcBackup(server.name, note);
        await interaction.editReply(ui.backupCreatedPayload(server.name, result));
        return;
      }
      const file = interaction.options.getString('file');
      if (!file) throw new Error('Choose a backup file to restore.');
      if (!BACKUP_RE.test(file) || !file.startsWith(`${server.name}-`)) {
        throw new Error('Invalid backup file for this server.');
      }
      const backups = await agent.mcBackups(server.name);
      const match = (Array.isArray(backups.backups) ? backups.backups : []).find((b) => b.name === file);
      if (!match) throw new Error(`Backup not found: ${file}`);
      const id = confirms.create({
        kind: 'backup-restore',
        payload: { server: server.name, file },
        userId: interaction.user.id,
        guildId: interaction.guildId,
        ttlMs: CONFIRM_TTL_MS,
      });
      const desc =
        `Restore \`${file}\` (${fmt.formatBytes(match.size)}) to **${server.name}**?\n\n` +
        'The server will be stopped, current files replaced, and restarted if it was running. ' +
        'A safety backup of the current state is created first.';
      await interaction.editReply(ui.confirmPayload(id, `Restore ${server.name}?`, desc, '♻️ Restore backup'));
    } catch (err) {
      await replyError(interaction, 'Backup failed', err);
    }
  }

  async function getBots() {
    const data = await agent.getStatus();
    return { data, bots: Array.isArray(data?.bots) ? data.bots : [] };
  }

  function pickBot(bots, nameOpt) {
    if (nameOpt) {
      if (!BOT_NAME_RE.test(nameOpt)) throw new Error('Invalid bot name.');
      const found = bots.find((b) => b.name === nameOpt);
      if (!found) throw new Error(`Bot "${nameOpt}" was not found.`);
      return found;
    }
    if (bots.length === 1) return bots[0];
    if (!bots.length) throw new Error('No Discord bots found.');
    throw new Error(`Specify a bot: ${bots.map((b) => b.name).join(', ')}`);
  }

  async function handleBotsCommand(interaction) {
    await interaction.deferReply(ui.ephemeral({}));
    try {
      const action = interaction.options.getString('action') || 'status';
      const { data, bots } = await getBots();
      if (action === 'status') {
        await interaction.editReply(ui.botsPayload(data));
        return;
      }
      const bot = pickBot(bots, interaction.options.getString('bot')).name;
      if (action === 'logs') {
        const res = await agent.botLogs(bot, 40);
        await interaction.editReply(ui.botLogsPayload(bot, res.lines));
        return;
      }
      const id = confirms.create({
        kind: 'bot-restart',
        payload: { bot },
        userId: interaction.user.id,
        guildId: interaction.guildId,
        ttlMs: CONFIRM_TTL_MS,
      });
      const desc =
        bot === config.botName
          ? `Restart **${bot}** (SRV itself)? The bot will disconnect briefly and reconnect.`
          : `Restart **${bot}**? It will be offline for a few seconds.`;
      await interaction.editReply(ui.confirmPayload(id, `Restart ${bot}?`, desc, '🔄 Restart bot'));
    } catch (err) {
      await replyError(interaction, 'Bot action failed', err);
    }
  }

  async function handleControlCommand(interaction) {
    await interaction.deferReply(ui.ephemeral({}));
    try {
      const action = interaction.options.getString('action') || 'start';
      if (action === 'start') {
        const minutes = interaction.options.getInteger('minutes') ?? config.defaultControlMinutes;
        const res = await tunnel.start(minutes);
        await interaction.editReply(ui.controlPayload(tunnel.status(), { alreadyActive: res.alreadyActive }));
        return;
      }
      if (action === 'status') {
        await interaction.editReply(ui.controlPayload(tunnel.status()));
        return;
      }
      const stopped = await tunnel.stop('command');
      if (stopped) {
        await interaction.editReply(
          ui.simplePayload('🔒 Control tunnel closed', 'The temporary link no longer works.', { color: fmt.COLORS.green })
        );
      } else {
        await interaction.editReply(ui.simplePayload('No control tunnel open', 'Nothing to close.', { color: fmt.COLORS.grey }));
      }
    } catch (err) {
      await replyError(interaction, 'Control tunnel failed', err);
    }
  }

  async function handleWatchCommand(interaction) {
    await interaction.deferReply(ui.ephemeral({}));
    try {
      if (!watchLink || typeof watchLink.resolve !== 'function') {
        throw new Error('Watch link service is not configured.');
      }
      const result = await watchLink.resolve();
      await interaction.editReply(ui.watchLinkPayload(result));
    } catch (err) {
      await replyError(interaction, 'ryouko2s.watch link failed', err);
    }
  }

  async function handleButton(interaction) {
    const parts = interaction.customId.split(':');
    const root = parts[0];
    if (root === 'confirm') {
      await handleConfirm(interaction, parts[1]);
      return;
    }
    if (root === 'cancel') {
      await handleCancel(interaction, parts[1]);
      return;
    }
    if (root === 'status' && parts[1] === 'refresh') {
      await interaction.deferUpdate().catch(() => {});
      try {
        const data = await agent.getStatus();
        await interaction.editReply(ui.statusPayload(data));
      } catch (err) {
        await replyError(interaction, 'Status failed', err);
      }
      return;
    }
    if (root === 'ctl') {
      if (parts[1] === 'status') {
        await interaction.deferUpdate().catch(() => {});
        await interaction.editReply(ui.controlPayload(tunnel.status()));
        return;
      }
      if (parts[1] === 'stop') {
        await interaction.deferUpdate().catch(() => {});
        try {
          const stopped = await tunnel.stop('button');
          if (stopped) {
            await interaction.editReply(
              ui.simplePayload('🔒 Control tunnel closed', 'The temporary link no longer works.', { color: fmt.COLORS.green })
            );
          } else {
            await interaction.editReply(ui.simplePayload('No control tunnel open', 'Nothing to close.', { color: fmt.COLORS.grey }));
          }
        } catch (err) {
          await replyError(interaction, 'Control tunnel failed', err);
        }
        return;
      }
    }
    if (root === 'mc') {
      const sub = parts[1];
      const name = parts[2];
      if (!SERVER_NAME_RE.test(name || '')) {
        await interaction.reply(ui.ephemeral({ content: 'Invalid server control.' })).catch(() => {});
        return;
      }
      if (sub === 'refresh') {
        await interaction.deferUpdate().catch(() => {});
        try {
          await interaction.editReply(await fetchMcCardPayload(name));
        } catch (err) {
          await replyError(interaction, `Refresh failed — ${name}`, err);
        }
        return;
      }
      if (sub === 'start') {
        await interaction.deferUpdate().catch(() => {});
        try {
          await interaction.editReply(
            ui.simplePayload(`⏳ Starting ${name}…`, 'Waiting for srv-agent…', { color: fmt.COLORS.yellow })
          );
          await agent.mcAction(name, 'start');
          await interaction.editReply(await fetchMcCardPayload(name, `✅ Start requested for **${name}**.`));
        } catch (err) {
          await replyError(interaction, `Start failed — ${name}`, err);
        }
        return;
      }
      if (sub === 'stop' || sub === 'restart') {
        await promptMcAction(interaction, name, sub);
        return;
      }
      if (sub === 'console') {
        try {
          await interaction.showModal(consoleModal(name));
        } catch (err) {
          await replyError(interaction, 'Console unavailable', err);
        }
        return;
      }
      if (sub === 'logs') {
        await interaction.deferReply(ui.ephemeral({}));
        try {
          const res = await agent.mcLogs(name, 40);
          await interaction.editReply(ui.mcLogsPayload(name, res.lines));
        } catch (err) {
          await replyError(interaction, `Logs failed — ${name}`, err);
        }
        return;
      }
      if (sub === 'logsrefresh') {
        await interaction.deferUpdate().catch(() => {});
        try {
          const res = await agent.mcLogs(name, 40);
          await interaction.editReply(ui.mcLogsPayload(name, res.lines));
        } catch (err) {
          await replyError(interaction, `Logs failed — ${name}`, err);
        }
        return;
      }
    }
    if (root === 'backup' && parts[1] === 'list') {
      const name = parts[2];
      if (!SERVER_NAME_RE.test(name || '')) {
        await interaction.reply(ui.ephemeral({ content: 'Invalid server control.' })).catch(() => {});
        return;
      }
      await interaction.deferUpdate().catch(() => {});
      try {
        const data = await agent.mcBackups(name);
        await interaction.editReply(ui.backupListPayload(name, data.backups));
      } catch (err) {
        await replyError(interaction, `Backups failed — ${name}`, err);
      }
      return;
    }
    if (root === 'bots') {
      if (parts[1] === 'refresh') {
        await interaction.deferUpdate().catch(() => {});
        try {
          const data = await agent.getStatus();
          await interaction.editReply(ui.botsPayload(data));
        } catch (err) {
          await replyError(interaction, 'Bots refresh failed', err);
        }
        return;
      }
      if (parts[1] === 'logs') {
        const bot = parts[2];
        if (!BOT_NAME_RE.test(bot || '')) {
          await interaction.reply(ui.ephemeral({ content: 'Invalid bot control.' })).catch(() => {});
          return;
        }
        await interaction.deferUpdate().catch(() => {});
        try {
          const res = await agent.botLogs(bot, 40);
          await interaction.editReply(ui.botLogsPayload(bot, res.lines));
        } catch (err) {
          await replyError(interaction, `Bot logs failed — ${bot}`, err);
        }
        return;
      }
    }
    await interaction.reply(ui.ephemeral({ content: 'This control is no longer available.' })).catch(() => {});
  }

  async function handleSelect(interaction) {
    if (interaction.customId !== 'mc:pick') {
      await interaction.reply(ui.ephemeral({ content: 'This control is no longer available.' })).catch(() => {});
      return;
    }
    const name = interaction.values?.[0];
    if (!SERVER_NAME_RE.test(name || '')) {
      await interaction.reply(ui.ephemeral({ content: 'Invalid server selection.' })).catch(() => {});
      return;
    }
    await interaction.deferUpdate().catch(() => {});
    try {
      await interaction.editReply(await fetchMcCardPayload(name));
    } catch (err) {
      await replyError(interaction, `Minecraft status failed — ${name}`, err);
    }
  }

  async function handleModal(interaction) {
    const parts = interaction.customId.split(':');
    if (parts[0] !== 'console' || parts[1] !== 'submit' || !SERVER_NAME_RE.test(parts[2] || '')) {
      await interaction.reply(ui.ephemeral({ content: 'Invalid console request.' })).catch(() => {});
      return;
    }
    const name = parts[2];
    let command = '';
    try {
      command = interaction.fields.getTextInputValue('command').trim();
    } catch {
      command = '';
    }
    await interaction.deferReply(ui.ephemeral({}));
    try {
      const res = await agent.mcCommand(name, command);
      const data = {
        title: `💻 Console — ${name}`,
        color: fmt.COLORS.blurple,
        description: fmt.codeBlock(res.output || '', 3300),
        fields: [{ name: 'Command', value: fmt.truncate('`' + command.replace(/`/g, '\\`') + '`', 1000) }],
      };
      await interaction.editReply({ embeds: [ui.toEmbed(data)] });
    } catch (err) {
      await replyError(interaction, `Console failed — ${name}`, err);
    }
  }

  async function handleConfirm(interaction, id) {
    const actor = { userId: interaction.user.id, guildId: interaction.guildId };
    if (!/^[0-9a-f]{16}$/.test(id || '')) {
      await interaction.reply(ui.ephemeral({ content: 'Invalid confirmation.' })).catch(() => {});
      return;
    }
    const result = confirms.take(id, actor);
    await interaction.deferUpdate().catch(() => {});
    if (!result.ok) {
      const message =
        result.reason === 'forbidden'
          ? 'This confirmation belongs to another user.'
          : 'This confirmation expired — run the command again.';
      await interaction.editReply(ui.errorPayload('Confirmation unavailable', new Error(message))).catch(() => {});
      return;
    }
    const entry = result.entry;

    if (entry.kind === 'mc-action') {
      const { server, action } = entry.payload;
      try {
        await agent.mcAction(server, action);
        const label = PAST_TENSE[action] || action;
        await interaction.editReply(await fetchMcCardPayload(server, `✅ ${label} **${server}**.`));
      } catch (err) {
        await replyError(interaction, `${PAST_TENSE[action] || action} failed — ${server}`, err);
      }
      return;
    }

    if (entry.kind === 'backup-restore') {
      const { server, file } = entry.payload;
      try {
        const response = await agent.mcRestore(server, file);
        await interaction.editReply(ui.restoreResultPayload(server, response));
      } catch (err) {
        await replyError(interaction, `Restore failed — ${server}`, err);
      }
      return;
    }

    if (entry.kind === 'bot-restart') {
      const { bot } = entry.payload;
      if (bot === config.botName) {
        try {
          await interaction.editReply(
            ui.simplePayload('🔄 Restarting SRV…', 'SRV will reconnect in a few seconds. Run `/status` afterwards.', {
              color: fmt.COLORS.yellow,
            })
          );
          setTimeout(() => {
            agent.botAction(config.botName, 'restart').catch((err) => {
              logger.warn?.(`[srv] self-restart request ended: ${err.message}`);
            });
          }, 400).unref?.();
        } catch (err) {
          logger.warn?.(`[srv] self-restart message failed: ${err.message}`);
        }
        return;
      }
      try {
        await agent.botAction(bot, 'restart');
        const extra = `✅ Restart requested for **${bot}**.`;
        let data = null;
        try {
          data = await agent.getStatus();
        } catch {
          // show a simple confirmation if status refresh fails
        }
        if (data) await interaction.editReply(ui.botsPayload(data, extra));
        else await interaction.editReply(ui.simplePayload('✅ Restart requested', extra, { color: fmt.COLORS.green }));
      } catch (err) {
        await replyError(interaction, `Restart failed — ${bot}`, err);
      }
      return;
    }

    await interaction
      .editReply(ui.errorPayload('Unknown action', new Error('This confirmation is no longer supported.')))
      .catch(() => {});
  }

  async function handleCancel(interaction, id) {
    if (!/^[0-9a-f]{16}$/.test(id || '')) {
      await interaction.reply(ui.ephemeral({ content: 'Invalid confirmation.' })).catch(() => {});
      return;
    }
    const result = confirms.take(id, { userId: interaction.user.id, guildId: interaction.guildId });
    await interaction.deferUpdate().catch(() => {});
    if (!result.ok) {
      const message =
        result.reason === 'forbidden'
          ? 'This confirmation belongs to another user.'
          : 'This confirmation already expired.';
      await interaction.editReply(ui.errorPayload('Confirmation unavailable', new Error(message))).catch(() => {});
      return;
    }
    await interaction
      .editReply(ui.simplePayload('Cancelled', 'No action was taken.', { color: fmt.COLORS.grey }))
      .catch(() => {});
  }

  async function handleAutocomplete(interaction) {
    let choices = [];
    try {
      const focused = interaction.options.getFocused(true);
      const query = String(focused.value || '').toLowerCase();
      if (interaction.commandName === 'bots' && focused.name === 'bot') {
        const data = await agent.getStatus({ timeoutMs: 2000 });
        choices = (Array.isArray(data?.bots) ? data.bots : []).map((b) => ({
          name: `${b.name} — ${b.active || '?'}/${b.sub || '?'}`,
          value: b.name,
        }));
      } else if (focused.name === 'server') {
        const data = await agent.getMinecraft({ timeoutMs: 2000 });
        choices = (Array.isArray(data?.servers) ? data.servers : []).map((s) => ({
          name: `${s.name} — ${s.active === 'active' ? 'running' : 'stopped'}`,
          value: s.name,
        }));
      } else if (interaction.commandName === 'backup' && focused.name === 'file') {
        let serverName = interaction.options.getString('server');
        if (!serverName) {
          const list = await agent.getMinecraft({ timeoutMs: 1500 });
          const servers = Array.isArray(list?.servers) ? list.servers : [];
          if (servers.length === 1) serverName = servers[0].name;
        }
        if (serverName && SERVER_NAME_RE.test(serverName)) {
          const data = await agent.mcBackups(serverName, { timeoutMs: 2000 });
          choices = (Array.isArray(data?.backups) ? data.backups : []).slice(0, 25).map((b) => ({
            name: `${b.name} (${fmt.formatBytes(b.size)})`,
            value: b.name,
          }));
        }
      }
      choices = choices
        .filter((c) => c.value.toLowerCase().includes(query) || c.name.toLowerCase().includes(query))
        .slice(0, 25);
    } catch (err) {
      logger.warn?.(`[srv] autocomplete failed: ${err.message}`);
      choices = [];
    }
    await interaction.respond(choices).catch(() => {});
  }

  return { handleInteraction };
}

module.exports = { createHandlers };
