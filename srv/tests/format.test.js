'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fmt = require('../src/format');

test('formatBytes formats binary units safely', () => {
  assert.equal(fmt.formatBytes(0), '0 B');
  assert.equal(fmt.formatBytes(1023), '1023 B');
  assert.equal(fmt.formatBytes(1024), '1.00 KiB');
  assert.equal(fmt.formatBytes(1536), '1.50 KiB');
  assert.equal(fmt.formatBytes(5 * 1024 * 1024 * 1024), '5.00 GiB');
  assert.equal(fmt.formatBytes(-1), '—');
  assert.equal(fmt.formatBytes('nope'), '—');
});

test('formatPercent and formatUptime handle edge values', () => {
  assert.equal(fmt.formatPercent(12.345), '12.3%');
  assert.equal(fmt.formatPercent(-1), '—');
  assert.equal(fmt.formatPercent(undefined), '—');
  assert.equal(fmt.formatUptime(0), '0m');
  assert.equal(fmt.formatUptime(59), '0m');
  assert.equal(fmt.formatUptime(3600), '1h 0m');
  assert.equal(fmt.formatUptime(90061), '1d 1h 1m');
});

test('truncate and codeBlock respect limits and neutralize backtick fences', () => {
  assert.equal(fmt.truncate('abcdef', 4), 'abc…');
  assert.equal(fmt.truncate('abcd', 4), 'abcd');
  const block = fmt.codeBlock('a```b', 100);
  assert.ok(block.startsWith('```\n') && block.endsWith('\n```'));
  assert.ok(!block.slice(4, -4).includes('```'));
  assert.ok(fmt.codeBlock('x'.repeat(1000), 100).length <= 100);
  assert.equal(fmt.codeBlock('', 100), '```\n(no output)\n```');
  assert.ok(!fmt.codeBlock('\u001b[31mred\u001b[0m').includes('\u001b'));
});

function statusSample() {
  return {
    ok: true,
    ts: '2026-12-27T00:00:00Z',
    host: { hostname: 'ARCHYISO2', uptimeSec: 90061, load: [0.1, 0.2, 0.3] },
    cpu: { usagePct: 12.34 },
    mem: { used: 4 * 1024 ** 3, total: 8 * 1024 ** 3, usagePct: 50 },
    disk: { used: 25 * 1024 ** 3, total: 100 * 1024 ** 3, usagePct: 25 },
    temps: [{ celsius: 30, label: 'pkg' }, { celsius: 45.5, label: 'core' }],
    bots: [
      { name: 'luna', active: 'active', sub: 'running', pid: 1 },
      { name: 'srv', active: 'active', sub: 'running', pid: 2 },
    ],
  };
}

test('statusEmbedData summarizes host health', () => {
  const data = fmt.statusEmbedData(statusSample());
  assert.match(data.title, /ARCHYISO2/);
  assert.equal(data.color, fmt.COLORS.green);
  const map = Object.fromEntries(data.fields.map((f) => [f.name, f.value]));
  assert.equal(map.CPU, '12.3%');
  assert.equal(map['Hottest temp'], '45.5°C (core)');
  assert.equal(map.Uptime, '1d 1h 1m');
  assert.match(map.Bots, /luna/);
  assert.match(map.Bots, /srv/);
  assert.equal(data.timestamp, '2026-12-27T00:00:00Z');
});

test('statusEmbedData turns yellow when a bot is down', () => {
  const sample = statusSample();
  sample.bots[1] = { name: 'srv', active: 'failed', sub: 'failed' };
  const data = fmt.statusEmbedData(sample);
  assert.equal(data.color, fmt.COLORS.yellow);
  assert.match(data.fields.at(-1).value, /❌ srv/);
});

test('mcServerEmbedData handles running and stopped servers', () => {
  const running = {
    name: 'home', loader: 'paper', version: '26.2', active: 'active', sub: 'running',
    online: true, playerCount: 1, maxPlayers: 20, players: ['Steve'], port: 25565,
    publicAddr: 'x.tun.ply.gg', memory: '4G', cpuPct: 4.5, memoryBytes: 2 * 1024 ** 3, restarts: 0,
  };
  const data = fmt.mcServerEmbedData(running, { info: { backups: 3 }, extra: '✅ Started' });
  assert.equal(data.color, fmt.COLORS.green);
  assert.equal(data.description, '✅ Started');
  const map = Object.fromEntries(data.fields.map((f) => [f.name, f.value]));
  assert.match(map.State, /Online/);
  assert.match(map.Players, /1\/20/);
  assert.match(map.Players, /Steve/);
  assert.equal(map.Backups, '3');

  const stopped = { ...running, active: 'inactive', sub: 'dead', online: false };
  const stoppedData = fmt.mcServerEmbedData(stopped);
  assert.equal(stoppedData.color, fmt.COLORS.grey);
  assert.match(stoppedData.fields[0].value, /Stopped/);
});

test('mcOverviewEmbedData lists servers and handles empty list', () => {
  const empty = fmt.mcOverviewEmbedData([]);
  assert.match(empty.description, /No Minecraft servers/);
  const overview = fmt.mcOverviewEmbedData([
    { name: 'home', loader: 'paper', version: '26.2', active: 'active', sub: 'running', playerCount: 2, maxPlayers: 20 },
  ]);
  assert.equal(overview.fields.length, 1);
  assert.match(overview.fields[0].name, /home/);
  assert.match(overview.fields[0].value, /2\/20/);
});

test('backup and restore embeds include expected details', () => {
  const list = fmt.backupListEmbedData('home', [
    { name: 'home-20261227-010203.tar.gz', size: 10 * 1024 * 1024, modTime: 1798333323000, note: 'before update' },
  ]);
  assert.match(list.description, /before update/);
  assert.equal(list.footer, '1 backup');
  const empty = fmt.backupListEmbedData('home', []);
  assert.match(empty.description, /No backups/);
  const created = fmt.backupCreatedEmbedData('home', { backup: 'home-1.tar.gz', size: 2048, note: 'hi' });
  assert.equal(created.color, fmt.COLORS.green);
  const restored = fmt.restoreResultEmbedData('home', { restore: { backup: 'home-1.tar.gz', wasRunning: true, restarted: true, safety: 'home-2.tar.gz' } });
  assert.equal(restored.fields.length, 4);
});

test('botsEmbedData and controlEmbedData represent state', () => {
  const bots = fmt.botsEmbedData(statusSample());
  assert.equal(bots.color, fmt.COLORS.green);
  assert.equal(bots.fields.length, 2);
  const active = fmt.controlEmbedData(
    { state: 'active', url: 'https://x.trycloudflare.com/__srv_auth?t=secret', expiresAt: 100000, minutes: 10 },
    { now: 1000 }
  );
  assert.match(active.description, /https:\/\/x\.trycloudflare\.com/);
  assert.match(active.fields[0].value, /<t:100:t>/);
  const idle = fmt.controlEmbedData({ state: 'idle' });
  assert.match(idle.description, /No control tunnel/);
  const starting = fmt.controlEmbedData({ state: 'starting' });
  assert.match(starting.description, /Starting/);
});

test('watchLinkEmbedData describes public, started, and reused tunnel links', () => {
  const publicLink = fmt.watchLinkEmbedData({
    url: 'https://ryouko2s.watch',
    source: 'public',
    reused: true,
    created: false,
  });
  assert.equal(publicLink.title, '🌐 ryouko2s.watch');
  assert.equal(publicLink.color, fmt.COLORS.green);
  assert.match(publicLink.description, /https:\/\/ryouko2s\.watch/);
  assert.match(publicLink.description, /existing Cloudflare tunnel/);
  assert.match(publicLink.fields.map((f) => f.value).join(' '), /Working tunnel/);

  const started = fmt.watchLinkEmbedData({
    url: 'https://fresh.trycloudflare.com',
    source: 'quick',
    reused: false,
    created: true,
  });
  assert.match(started.description, /https:\/\/fresh\.trycloudflare\.com/);
  assert.match(started.description, /No working tunnel was found/);
  assert.match(started.fields.map((f) => f.value).join(' '), /Quick tunnel started/);

  const reused = fmt.watchLinkEmbedData({
    url: 'https://fresh.trycloudflare.com',
    source: 'quick',
    reused: true,
    created: false,
  });
  assert.match(reused.description, /still working/);
  assert.match(reused.fields.map((f) => f.value).join(' '), /Quick tunnel active/);
});

test('error and confirm embeds truncate user-facing text', () => {
  const err = fmt.errorEmbedData('Failed', new Error('x'.repeat(3000)));
  assert.ok(err.description.length <= 1900);
  assert.equal(err.color, fmt.COLORS.red);
  const confirm = fmt.confirmEmbedData('Stop home?', 'Server will stop.', 'Stop');
  assert.match(confirm.description, /Server will stop/);
  const quiet = fmt.mcLogsEmbedData('home', 'line1\nline2');
  assert.match(quiet.description, /line1/);
});
