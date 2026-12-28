'use strict';

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  StringSelectMenuBuilder,
} = require('discord.js');
const fmt = require('./format');

function toEmbed(data) {
  const embed = new EmbedBuilder();
  if (data.title) embed.setTitle(fmt.truncate(data.title, 256));
  if (data.description) embed.setDescription(fmt.truncate(data.description, 4096));
  if (Number.isFinite(data.color)) embed.setColor(data.color);
  if (Array.isArray(data.fields) && data.fields.length) embed.addFields(data.fields.slice(0, 25));
  if (data.footer) embed.setFooter({ text: fmt.truncate(data.footer, 2048) });
  if (data.timestamp) {
    const d = new Date(data.timestamp);
    if (!Number.isNaN(d.getTime())) embed.setTimestamp(d);
  }
  return embed;
}

function ephemeral(payload = {}) {
  return { ...payload, flags: MessageFlags.Ephemeral };
}

function button(customId, label, style = ButtonStyle.Secondary, disabled = false) {
  return new ButtonBuilder()
    .setCustomId(customId)
    .setLabel(fmt.truncate(label, 80))
    .setStyle(style)
    .setDisabled(Boolean(disabled));
}

function row(...components) {
  return new ActionRowBuilder().addComponents(...components.flat());
}

function simplePayload(title, description, { color = fmt.COLORS.blurple, components = [] } = {}) {
  const data = { title, description, color };
  return { embeds: [toEmbed(data)], components };
}

function errorPayload(title, err) {
  return { embeds: [toEmbed(fmt.errorEmbedData(title, err))], components: [] };
}

function statusPayload(data) {
  return {
    embeds: [toEmbed(fmt.statusEmbedData(data))],
    components: [row(button('status:refresh', '🔄 Refresh'))],
  };
}

function mcCardPayload(server, { info = null, extra = '' } = {}) {
  const name = server.name;
  const active = server.active === 'active';
  const embed = toEmbed(fmt.mcServerEmbedData(server, { info, extra }));
  return {
    embeds: [embed],
    components: [
      row(
        button(`mc:start:${name}`, '▶️ Start', ButtonStyle.Success, active),
        button(`mc:stop:${name}`, '⏹️ Stop', ButtonStyle.Danger, !active),
        button(`mc:restart:${name}`, '🔄 Restart', ButtonStyle.Secondary, !active)
      ),
      row(
        button(`mc:refresh:${name}`, '🔄 Refresh'),
        button(`mc:console:${name}`, '💻 Console', ButtonStyle.Primary, !active),
        button(`mc:logs:${name}`, '📜 Logs')
      ),
    ],
  };
}

function mcOverviewPayload(servers) {
  const list = Array.isArray(servers) ? servers : [];
  const embed = toEmbed(fmt.mcOverviewEmbedData(list));
  if (!list.length) return { embeds: [embed], components: [] };
  const select = new StringSelectMenuBuilder()
    .setCustomId('mc:pick')
    .setPlaceholder('Select a Minecraft server')
    .addOptions(
      list.slice(0, 25).map((s) => {
        const st = fmt.mcState(s);
        return {
          label: fmt.truncate(`${st.icon} ${s.name}`, 100),
          description: fmt.truncate(`${s.loader || '?'} ${s.version || ''} · ${st.label}`, 100),
          value: s.name,
        };
      })
    );
  return { embeds: [embed], components: [row(select)] };
}

function mcLogsPayload(name, lines) {
  return {
    embeds: [toEmbed(fmt.mcLogsEmbedData(name, lines))],
    components: [
      row(
        button(`mc:logsrefresh:${name}`, '🔄 Refresh logs'),
        button(`mc:refresh:${name}`, '🖥️ Server card')
      ),
    ],
  };
}

function botLogsPayload(name, lines) {
  return {
    embeds: [toEmbed(fmt.botLogsEmbedData(name, lines))],
    components: [row(button(`bots:logs:${name}`, '🔄 Refresh logs'))],
  };
}

function backupListPayload(name, backups) {
  return {
    embeds: [toEmbed(fmt.backupListEmbedData(name, backups))],
    components: [row(button(`backup:list:${name}`, '🔄 Refresh'))],
  };
}

function backupCreatedPayload(name, result) {
  return {
    embeds: [toEmbed(fmt.backupCreatedEmbedData(name, result))],
    components: [row(button(`backup:list:${name}`, '💾 View backups'))],
  };
}

function restoreResultPayload(name, response) {
  return {
    embeds: [toEmbed(fmt.restoreResultEmbedData(name, response))],
    components: [row(button(`backup:list:${name}`, '💾 View backups'))],
  };
}

function botsPayload(data, extra = '') {
  return {
    embeds: [toEmbed(fmt.botsEmbedData(data, { extra }))],
    components: [row(button('bots:refresh', '🔄 Refresh'))],
  };
}

function confirmPayload(id, title, description, confirmLabel) {
  return {
    embeds: [toEmbed(fmt.confirmEmbedData(title, description, confirmLabel))],
    components: [
      row(
        button(`confirm:${id}`, confirmLabel, ButtonStyle.Danger),
        button(`cancel:${id}`, 'Cancel', ButtonStyle.Secondary)
      ),
    ],
  };
}

function controlPayload(snapshot, opts = {}) {
  const interactive = snapshot && (snapshot.state === 'active' || snapshot.state === 'starting');
  return {
    embeds: [toEmbed(fmt.controlEmbedData(snapshot, opts))],
    components: interactive
      ? [row(button('ctl:status', '🔄 Refresh'), button('ctl:stop', '⛔ Close tunnel', ButtonStyle.Danger))]
      : [],
  };
}

function watchLinkPayload(result) {
  const payload = { embeds: [toEmbed(fmt.watchLinkEmbedData(result))], components: [] };
  if (result?.url) {
    payload.components = [
      row(new ButtonBuilder().setLabel('Open ryouko2s.watch').setStyle(ButtonStyle.Link).setURL(result.url)),
    ];
  }
  return payload;
}

module.exports = {
  backupCreatedPayload,
  backupListPayload,
  botLogsPayload,
  botsPayload,
  confirmPayload,
  controlPayload,
  ephemeral,
  errorPayload,
  mcCardPayload,
  mcLogsPayload,
  mcOverviewPayload,
  restoreResultPayload,
  simplePayload,
  statusPayload,
  toEmbed,
  watchLinkPayload,
};
