'use strict';

const COLORS = Object.freeze({
  green: 0x57f287,
  yellow: 0xfee75c,
  red: 0xed4245,
  blurple: 0x5865f2,
  grey: 0x99aab5,
});

const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const MAX_FIELD = 1024;

function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_RE, '');
}

function n(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function formatBytes(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return '—';
  if (num < 1024) return `${Math.round(num)} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let v = num / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)} ${units[i]}`;
}

function formatPercent(value, digits = 1) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return '—';
  return `${num.toFixed(digits)}%`;
}

function formatUptime(totalSeconds) {
  const s = Math.max(0, Math.floor(n(totalSeconds)));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const parts = [];
  if (days) parts.push(`${days}d`);
  if (hours || days) parts.push(`${hours}h`);
  parts.push(`${minutes}m`);
  return parts.join(' ');
}

function truncate(text, max, suffix = '…') {
  const s = String(text ?? '');
  const limit = Math.max(0, Number(max) || 0);
  if (s.length <= limit) return s;
  if (limit <= suffix.length) return s.slice(0, limit);
  return s.slice(0, limit - suffix.length) + suffix;
}

function field(name, value, inline = false) {
  let v = String(value ?? '').trim();
  if (!v) v = '—';
  return { name: truncate(name, 256) || '—', value: truncate(v, MAX_FIELD), inline };
}

function codeBlock(text, maxTotal = 3500) {
  let body = stripAnsi(text).replace(/\r\n/g, '\n').trimEnd();
  if (!body) body = '(no output)';
  body = body.replace(/```/g, '`\u200b``');
  const innerMax = Math.max(1, maxTotal - 8);
  if (body.length > innerMax) body = body.slice(0, innerMax - 1) + '…';
  return '```\n' + body + '\n```';
}

function timeTag(ms, style = 'f') {
  return `<t:${Math.floor(n(ms) / 1000)}:${style}>`;
}

function statusEmbedData(data, { now = Date.now() } = {}) {
  const botList = Array.isArray(data?.bots) ? data.bots : [];
  const bad = botList.filter((b) => b.active !== 'active' || b.sub !== 'running');
  const temps = Array.isArray(data?.temps) ? data.temps : [];
  let hottest = null;
  for (const t of temps) {
    const c = Number(t?.celsius);
    if (Number.isFinite(c) && (!hottest || c > hottest.c)) hottest = { c, label: t.label || 'temp' };
  }
  const host = data?.host || {};
  const mem = data?.mem || {};
  const disk = data?.disk || {};
  const load = Array.isArray(host.load) ? host.load.join(' / ') : '—';
  const botLines = botList.length
    ? botList
        .map((b) => `${b.active === 'active' && b.sub === 'running' ? '✅' : '❌'} ${b.name} (${b.active || '?'}/${b.sub || '?'})`)
        .join('\n')
    : 'No bots found';

  return {
    title: `🖥️ SRV — ${host.hostname || 'server'}`,
    color: bad.length === 0 ? COLORS.green : COLORS.yellow,
    fields: [
      field('CPU', formatPercent(data?.cpu?.usagePct), true),
      field('Load', load, true),
      field('Memory', `${formatBytes(mem.used)} / ${formatBytes(mem.total)} (${formatPercent(mem.usagePct)})`, true),
      field('Disk', `${formatBytes(disk.used)} / ${formatBytes(disk.total)} (${formatPercent(disk.usagePct)})`, true),
      field('Hottest temp', hottest ? `${hottest.c.toFixed(1)}°C (${hottest.label})` : '—', true),
      field('Uptime', formatUptime(host.uptimeSec), true),
      field('Bots', botLines),
    ],
    footer: 'srv-agent',
    timestamp: data?.ts || new Date(now).toISOString(),
  };
}

function mcState(server) {
  if (!server) return { icon: '❓', label: 'Not found', color: COLORS.red };
  const active = server.active === 'active' && server.sub === 'running';
  if (!active) return { icon: '⚪', label: `Stopped (${server.active || '?'}/${server.sub || '?'})`, color: COLORS.grey };
  if (server.online) return { icon: '🟢', label: 'Online', color: COLORS.green };
  return { icon: '🟡', label: 'Starting / no ping', color: COLORS.yellow };
}

function mcPlayersText(server) {
  if (!server || server.active !== 'active') return '—';
  const count = Number.isFinite(Number(server.playerCount)) ? Number(server.playerCount) : 0;
  const max = server.maxPlayers ?? '?';
  const sample = Array.isArray(server.players) ? server.players.filter(Boolean).slice(0, 20) : [];
  const names = sample.length ? `\n${sample.join(', ')}` : '';
  return truncate(`${count}/${max}${names}`, MAX_FIELD);
}

function mcServerEmbedData(server, { info = null, extra = '' } = {}) {
  const state = mcState(server);
  const fields = [
    field('State', `${state.icon} ${state.label}`, true),
    field('Version', server ? `${server.loader || '?'} ${server.version || ''}`.trim() : '—', true),
    field('Players', mcPlayersText(server), true),
    field('Port', server?.port ?? '—', true),
    field('Public address', server?.publicAddr || '—', true),
    field('Memory', server?.memory || '—', true),
  ];
  if (Number.isFinite(Number(server?.cpuPct))) fields.push(field('CPU', formatPercent(server.cpuPct), true));
  if (Number.isFinite(Number(server?.memoryBytes))) fields.push(field('RAM used', formatBytes(server.memoryBytes), true));
  if (Number.isFinite(Number(server?.restarts))) fields.push(field('Restarts', server.restarts, true));
  if (info && Number.isFinite(Number(info.backups))) fields.push(field('Backups', info.backups, true));
  return {
    title: `🎮 Minecraft — ${server?.name || 'unknown'}`,
    description: extra ? truncate(extra, 1000) : undefined,
    color: state.color,
    fields,
  };
}

function mcOverviewEmbedData(servers) {
  const list = Array.isArray(servers) ? servers : [];
  if (!list.length) {
    return {
      title: '🎮 Minecraft servers',
      description: 'No Minecraft servers configured.',
      color: COLORS.grey,
      fields: [],
    };
  }
  const fields = list.slice(0, 25).map((s) => {
    const st = mcState(s);
    const players = s.active === 'active' ? ` · 👥 ${s.playerCount ?? 0}/${s.maxPlayers ?? '?'}` : '';
    return field(`${st.icon} ${s.name}`, `${s.loader || '?'} ${s.version || ''}${players}`, true);
  });
  const anyOnline = list.some((s) => s.active === 'active');
  return {
    title: '🎮 Minecraft servers',
    color: anyOnline ? COLORS.green : COLORS.grey,
    fields,
  };
}

function mcLogsEmbedData(name, lines) {
  return {
    title: `📜 Console logs — ${name}`,
    description: codeBlock(lines, 3800),
    color: COLORS.grey,
  };
}

function botLogsEmbedData(name, lines) {
  return {
    title: `📜 Bot logs — ${name}`,
    description: codeBlock(lines, 3800),
    color: COLORS.grey,
  };
}

function backupListEmbedData(name, backups) {
  const list = Array.isArray(backups) ? backups : [];
  if (!list.length) {
    return {
      title: `💾 Backups — ${name}`,
      description: 'No backups yet. Use `/backup action:create` to make one.',
      color: COLORS.grey,
      footer: '0 backups',
    };
  }
  const shown = list.slice(0, 15);
  const lines = shown.map((b) => {
    const when = Number.isFinite(Number(b.modTime)) ? ` · ${timeTag(b.modTime, 'R')}` : '';
    const note = b.note ? ` — ${truncate(stripAnsi(b.note), 80)}` : '';
    return `• \`${b.name}\` · ${formatBytes(b.size)}${when}${note}`;
  });
  if (list.length > shown.length) lines.push(`… and ${list.length - shown.length} more`);
  return {
    title: `💾 Backups — ${name}`,
    description: truncate(lines.join('\n'), 3900),
    color: COLORS.blurple,
    footer: `${list.length} backup${list.length === 1 ? '' : 's'}`,
  };
}

function backupCreatedEmbedData(name, result) {
  return {
    title: '✅ Backup created',
    description: `Server: **${name}**`,
    color: COLORS.green,
    fields: [
      field('File', `\`${result?.backup || 'unknown'}\``),
      field('Size', formatBytes(result?.size), true),
      ...(result?.note ? [field('Note', truncate(stripAnsi(result.note), 500))] : []),
    ],
  };
}

function restoreResultEmbedData(name, response) {
  const r = response?.restore || {};
  const fields = [
    field('Restored backup', `\`${r.backup || 'unknown'}\``),
    field('Was running', r.wasRunning ? 'yes' : 'no', true),
    field('Restarted', r.restarted ? 'yes' : 'no', true),
  ];
  if (r.safety) fields.push(field('Safety backup', `\`${r.safety}\``));
  return {
    title: `✅ Restored — ${name}`,
    color: COLORS.green,
    fields,
  };
}

function botsEmbedData(data, { extra = '' } = {}) {
  const bots = Array.isArray(data?.bots) ? data.bots : [];
  const bad = bots.filter((b) => b.active !== 'active' || b.sub !== 'running');
  const fields = bots.length
    ? bots.map((b) => {
        const ok = b.active === 'active' && b.sub === 'running';
        return field(`${ok ? '🟢' : '🔴'} ${b.name}`, `${b.active || '?'}/${b.sub || '?'}${b.pid ? ` · PID ${b.pid}` : ''}`, true);
      })
    : [field('Bots', 'No bots found')];
  return {
    title: '🤖 Discord bots',
    description: extra ? truncate(extra, 1000) : undefined,
    color: bad.length === 0 ? COLORS.green : COLORS.yellow,
    fields,
  };
}

function controlEmbedData(snapshot, { now = Date.now(), alreadyActive = false, note = '' } = {}) {
  if (!snapshot || snapshot.state === 'idle') {
    return {
      title: '🔐 SRV control tunnel',
      description: 'No control tunnel is open.',
      color: COLORS.grey,
      fields: [field('Next step', 'Run `/control action:start` to create a temporary link to srv-agent.')],
    };
  }
  if (snapshot.state === 'starting') {
    return {
      title: '🔐 SRV control tunnel',
      description: '⏳ Starting a temporary Cloudflare quick tunnel…',
      color: COLORS.yellow,
      fields: [],
    };
  }
  const expiresMs = n(snapshot.expiresAt, now);
  const lines = [
    '**Open the srv-agent admin UI:**',
    snapshot.url,
    '',
    'Temporary Cloudflare quick tunnel, gated by a private cookie. Anyone with this link can control srv-agent until it is closed or expires.',
  ];
  if (alreadyActive) lines.push('', 'A tunnel is already open; showing the current session.');
  if (note) lines.push('', truncate(note, 500));
  const fields = [
    field('Expires', `${timeTag(expiresMs, 'R')} (${timeTag(expiresMs, 't')})`),
    field('Session length', `${snapshot.minutes ?? '?'} min`),
    field('Status', '🟢 Active', true),
  ];
  return {
    title: '🔐 SRV control tunnel',
    description: truncate(lines.join('\n'), 3500),
    color: COLORS.green,
    fields,
  };
}

function watchLinkEmbedData(result) {
  const url = String(result?.url || '');
  const isPublic = result?.source === 'public';
  const created = Boolean(result?.created);
  const reused = Boolean(result?.reused);
  const lines = ['**Open ryouko2s.watch:**', url, ''];
  const fields = [];
  if (isPublic) {
    lines.push('An existing Cloudflare tunnel is working — using the public address.');
    fields.push(field('Status', '🟢 Working tunnel', true));
    fields.push(field('Tunnel', 'Public domain', true));
  } else if (created) {
    lines.push('No working tunnel was found, so SRV started a temporary Cloudflare quick tunnel to the watch site.');
    fields.push(field('Status', '🟢 Quick tunnel started', true));
    fields.push(field('Tunnel', 'Temporary', true));
    fields.push(field('Stays online', 'While SRV is running', true));
  } else {
    lines.push('The temporary Cloudflare quick tunnel is still working — reusing it.');
    fields.push(field('Status', '🟢 Quick tunnel active', true));
    fields.push(field('Tunnel', 'Temporary (reused)', true));
  }
  return {
    title: '🌐 ryouko2s.watch',
    description: truncate(lines.join('\n'), 3500),
    color: COLORS.green,
    fields,
  };
}

function confirmEmbedData(title, description, confirmLabel = 'Confirm') {
  return {
    title: `⚠️ ${title}`,
    description: truncate(description, 1000),
    color: COLORS.yellow,
    fields: [field('Confirm', `Press **${confirmLabel}** within 2 minutes, or **Cancel**.`)],
  };
}

function errorEmbedData(title, err) {
  const msg = err && typeof err === 'object' ? err.message || String(err) : String(err ?? 'Unknown error');
  return {
    title: `❌ ${title}`,
    description: truncate(stripAnsi(msg), 1900),
    color: COLORS.red,
  };
}

module.exports = {
  COLORS,
  backupCreatedEmbedData,
  backupListEmbedData,
  botLogsEmbedData,
  botsEmbedData,
  codeBlock,
  confirmEmbedData,
  controlEmbedData,
  errorEmbedData,
  formatBytes,
  formatPercent,
  formatUptime,
  mcLogsEmbedData,
  mcOverviewEmbedData,
  mcServerEmbedData,
  mcState,
  restoreResultEmbedData,
  statusEmbedData,
  stripAnsi,
  timeTag,
  truncate,
  watchLinkEmbedData,
};
