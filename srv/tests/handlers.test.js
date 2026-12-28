'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags } = require('discord.js');
const { createHandlers } = require('../src/handlers');
const { ConfirmStore } = require('../src/confirm');

const GUILD = '223456789012345678';
const OWNER = '323456789012345678';
const OTHER_OWNER = '423456789012345678';
const OUTSIDER = '523456789012345678';

const STATUS = {
  ok: true,
  ts: '2026-12-27T00:00:00.000Z',
  host: { hostname: 'ARCHYISO2', uptimeSec: 3600, load: [0.1, 0.2, 0.3] },
  cpu: { usagePct: 1.5 },
  mem: { used: 1024, total: 2048, usagePct: 50 },
  disk: { used: 1024, total: 2048, usagePct: 50 },
  temps: [{ celsius: 40, label: 'pkg' }],
  bots: [
    { name: 'luna', active: 'active', sub: 'running', pid: 1 },
    { name: 'srv', active: 'active', sub: 'running', pid: 2 },
  ],
};

const SERVERS = [
  {
    name: 'home',
    loader: 'paper',
    version: '26.2',
    active: 'active',
    sub: 'running',
    online: true,
    playerCount: 1,
    maxPlayers: 20,
    players: ['Steve'],
    port: 25565,
    publicAddr: 'lr-example.tun.ply.gg',
    memory: '4G',
    cpuPct: 4.5,
    memoryBytes: 2 * 1024 ** 3,
    restarts: 0,
  },
];

const BACKUPS = [
  { name: 'home-20261227-010203.tar.gz', size: 2048, modTime: 1798333323000, note: 'before update' },
];

function makeAgent() {
  const calls = [];
  return {
    calls,
    async getStatus(opts) {
      calls.push(['getStatus', opts]);
      return STATUS;
    },
    async getMinecraft(opts) {
      calls.push(['getMinecraft', opts]);
      return { ok: true, servers: SERVERS };
    },
    async getMinecraftInfo(name) {
      calls.push(['getMinecraftInfo', name]);
      return { ok: true, name, backups: BACKUPS.length };
    },
    async findServer(name) {
      calls.push(['findServer', name]);
      return SERVERS.find((s) => s.name === name) || null;
    },
    async mcAction(name, action) {
      calls.push(['mcAction', name, action]);
      return { ok: true };
    },
    async mcLogs(name, lines) {
      calls.push(['mcLogs', name, lines]);
      return { ok: true, lines: 'server log line' };
    },
    async mcCommand(name, command) {
      calls.push(['mcCommand', name, command]);
      return { ok: true, output: 'There are 0 of a max of 20 players online.' };
    },
    async mcBackups(name) {
      calls.push(['mcBackups', name]);
      return { ok: true, backups: BACKUPS };
    },
    async mcBackup(name, note) {
      calls.push(['mcBackup', name, note]);
      return { ok: true, backup: `${name}-20261227-010204.tar.gz`, size: 2048, note };
    },
    async mcRestore(name, file) {
      calls.push(['mcRestore', name, file]);
      return {
        ok: true,
        restore: {
          backup: file,
          wasRunning: true,
          restarted: true,
          safety: `${name}-20261227-010205.tar.gz`,
        },
      };
    },
    async botAction(name, action) {
      calls.push(['botAction', name, action]);
      return { ok: true };
    },
    async botLogs(name, lines) {
      calls.push(['botLogs', name, lines]);
      return { ok: true, lines: 'bot log line' };
    },
  };
}

class FakeTunnel {
  constructor() {
    this.snapshot = { state: 'idle' };
    this.starts = [];
    this.stops = [];
  }

  async start(minutes) {
    this.starts.push(minutes);
    const alreadyActive = this.snapshot.state === 'active';
    if (!alreadyActive) {
      this.snapshot = {
        state: 'active',
        url: 'https://fake-tunnel.trycloudflare.com/__srv_auth?t=session-token',
        expiresAt: Date.now() + minutes * 60000,
        startedAt: Date.now(),
        minutes,
      };
    }
    return { alreadyActive, ...this.snapshot };
  }

  async stop(reason) {
    this.stops.push(reason);
    const wasActive = this.snapshot.state === 'active';
    this.snapshot = { state: 'idle' };
    return wasActive;
  }

  status() {
    return this.snapshot;
  }
}

function makeInteraction(kind, { userId = OWNER, guildId = GUILD, commandName = '', options = {}, customId = '', values = [], fields = {}, focused = { name: '', value: '' } } = {}) {
  const it = {
    guildId,
    user: { id: userId },
    commandName,
    customId,
    values,
    deferred: false,
    replied: false,
    deferredUpdate: false,
    edits: [],
    replyPayload: null,
    followUpPayload: null,
    modal: null,
    autocompleteChoices: null,
    deferOpts: null,
    options: {
      getString: (name) => options[name] ?? null,
      getInteger: (name) => options[name] ?? null,
      getFocused: () => focused,
    },
    fields: {
      getTextInputValue: (name) => fields[name] ?? '',
    },
    isAutocomplete: () => kind === 'autocomplete',
    isChatInputCommand: () => kind === 'command',
    isButton: () => kind === 'button',
    isStringSelectMenu: () => kind === 'select',
    isModalSubmit: () => kind === 'modal',
    async deferReply(opts = {}) {
      it.deferred = true;
      it.deferOpts = opts;
    },
    async editReply(payload) {
      it.deferred = false;
      it.replied = true;
      it.edits.push(payload);
      return payload;
    },
    async reply(payload) {
      it.replied = true;
      it.replyPayload = payload;
      return payload;
    },
    async followUp(payload) {
      it.followUpPayload = payload;
      return payload;
    },
    async deferUpdate() {
      it.deferred = true;
      it.deferredUpdate = true;
    },
    async showModal(modal) {
      it.modal = modal;
      it.replied = true;
    },
    async respond(choices) {
      it.autocompleteChoices = choices;
    },
  };
  return it;
}

function embed(payload) {
  const embeds = payload?.embeds || [];
  assert.ok(embeds.length >= 1, 'expected an embed');
  return typeof embeds[0].toJSON === 'function' ? embeds[0].toJSON() : embeds[0];
}

function setup(overrides = {}, deps = {}) {
  const agent = makeAgent();
  const tunnel = new FakeTunnel();
  const confirms = new ConfirmStore({ cleanupMs: 100000 });
  const config = {
    guildId: GUILD,
    ownerIds: new Set([OWNER, OTHER_OWNER]),
    botName: 'srv',
    defaultControlMinutes: 10,
    ...overrides,
  };
  const handlers = createHandlers({
    config,
    agent,
    tunnel,
    watchLink: deps.watchLink,
    confirms,
    logger: { info() {}, warn() {}, error() {} },
  });
  return { agent, tunnel, confirms, handlers };
}

class FakeWatchLink {
  constructor(results = []) {
    this.results = Array.isArray(results) ? results : [results];
    this.calls = 0;
  }

  async resolve() {
    this.calls += 1;
    const next = this.results[Math.min(this.calls - 1, this.results.length - 1)];
    if (next instanceof Error) throw next;
    return next;
  }
}

test('access control rejects outsiders, other guilds, and DMs before touching srv-agent', async () => {
  const { agent, confirms, handlers } = setup();
  try {
    for (const ctx of [
      { userId: OUTSIDER, guildId: GUILD },
      { userId: OWNER, guildId: '999999999999999999' },
      { userId: OWNER, guildId: null },
    ]) {
      const cmd = makeInteraction('command', { ...ctx, commandName: 'status' });
      await handlers.handleInteraction(cmd);
      assert.equal(cmd.replyPayload.content, 'Not authorized.');
      assert.equal(cmd.replyPayload.flags, MessageFlags.Ephemeral);

      const auto = makeInteraction('autocomplete', { ...ctx, commandName: 'mc', focused: { name: 'server', value: '' } });
      await handlers.handleInteraction(auto);
      assert.deepEqual(auto.autocompleteChoices, []);

      const button = makeInteraction('button', { ...ctx, customId: 'ctl:stop' });
      await handlers.handleInteraction(button);
      assert.equal(button.replyPayload.content, 'Not authorized.');
    }
    assert.equal(agent.calls.length, 0);

    const owner = makeInteraction('command', { commandName: 'status' });
    await handlers.handleInteraction(owner);
    assert.equal(owner.deferOpts.flags, MessageFlags.Ephemeral);
    assert.match(embed(owner.edits.at(-1)).title, /ARCHYISO2/);
    assert.deepEqual(agent.calls.map((c) => c[0]), ['getStatus']);
  } finally {
    confirms.stop();
  }
});

test('global mode allows the owner in any guild but still rejects outsiders and DMs', async () => {
  const { agent, confirms, handlers } = setup({ guildId: null });
  try {
    const ownerA = makeInteraction('command', { commandName: 'status', guildId: '888888888888888888' });
    await handlers.handleInteraction(ownerA);
    assert.equal(ownerA.deferOpts.flags, MessageFlags.Ephemeral);
    assert.match(embed(ownerA.edits.at(-1)).title, /ARCHYISO2/);

    const ownerB = makeInteraction('command', { commandName: 'mc', guildId: '777777777777777777' });
    await handlers.handleInteraction(ownerB);
    assert.match(embed(ownerB.edits.at(-1)).title, /Minecraft — home/);

    const outsider = makeInteraction('command', {
      commandName: 'status',
      userId: OUTSIDER,
      guildId: '888888888888888888',
    });
    await handlers.handleInteraction(outsider);
    assert.equal(outsider.replyPayload.content, 'Not authorized.');

    const dm = makeInteraction('command', { commandName: 'status', guildId: null });
    await handlers.handleInteraction(dm);
    assert.equal(dm.replyPayload.content, 'Not authorized.');

    assert.equal(agent.calls.filter((c) => c[0] === 'getStatus').length, 1);
  } finally {
    confirms.stop();
  }
});

test('/control is ephemeral, defaults to 10 minutes, passes explicit minutes, and closes via button', async () => {
  const { agent, tunnel, confirms, handlers } = setup();
  try {
    const startDefault = makeInteraction('command', { commandName: 'control', options: { action: 'start' } });
    await handlers.handleInteraction(startDefault);
    assert.equal(startDefault.deferOpts.flags, MessageFlags.Ephemeral);
    assert.deepEqual(tunnel.starts, [10]);
    const embedJson = embed(startDefault.edits.at(-1));
    assert.match(embedJson.description, /https:\/\/fake-tunnel\.trycloudflare\.com\/__srv_auth\?t=session-token/);
    const buttonIds = startDefault.edits.at(-1).components[0].components.map((b) => b.data.custom_id);
    assert.deepEqual(buttonIds, ['ctl:status', 'ctl:stop']);

    const startExplicit = makeInteraction('command', { commandName: 'control', options: { action: 'start', minutes: 5 } });
    await handlers.handleInteraction(startExplicit);
    assert.deepEqual(tunnel.starts, [10, 5]);
    assert.match(embed(startExplicit.edits.at(-1)).description, /already open/);

    const stop = makeInteraction('button', { customId: 'ctl:stop' });
    await handlers.handleInteraction(stop);
    assert.deepEqual(tunnel.stops, ['button']);
    assert.match(embed(stop.edits.at(-1)).title, /Control tunnel closed/);
    assert.equal(agent.calls.length, 0);
  } finally {
    confirms.stop();
  }
});

test('/ryouko2s-watch is ephemeral, returns a link button, and reports public, new, and reused tunnels', async () => {
  const watchLink = new FakeWatchLink([
    { url: 'https://ryouko2s.watch', source: 'public', reused: true, created: false, state: 'active' },
    { url: 'https://fresh-one.trycloudflare.com', source: 'quick', reused: false, created: true, state: 'active' },
    { url: 'https://fresh-one.trycloudflare.com', source: 'quick', reused: true, created: false, state: 'active' },
  ]);
  const { agent, confirms, handlers } = setup({}, { watchLink });
  try {
    const publicCmd = makeInteraction('command', { commandName: 'ryouko2s-watch' });
    await handlers.handleInteraction(publicCmd);
    assert.equal(publicCmd.deferOpts.flags, MessageFlags.Ephemeral);
    assert.equal(watchLink.calls, 1);
    const publicEmbed = embed(publicCmd.edits.at(-1));
    assert.match(publicEmbed.title, /ryouko2s\.watch/);
    assert.match(publicEmbed.description, /https:\/\/ryouko2s\.watch/);
    const publicButton = publicCmd.edits.at(-1).components[0].components[0];
    assert.equal(publicButton.data.style, 5); // Link
    assert.equal(publicButton.data.url, 'https://ryouko2s.watch');
    assert.equal(publicButton.data.label, 'Open ryouko2s.watch');
    assert.equal(publicButton.data.custom_id, undefined);

    const createdCmd = makeInteraction('command', { commandName: 'ryouko2s-watch' });
    await handlers.handleInteraction(createdCmd);
    assert.equal(createdCmd.deferOpts.flags, MessageFlags.Ephemeral);
    assert.match(embed(createdCmd.edits.at(-1)).description, /No working tunnel was found/);
    assert.equal(createdCmd.edits.at(-1).components[0].components[0].data.url, 'https://fresh-one.trycloudflare.com');

    const reusedCmd = makeInteraction('command', { commandName: 'ryouko2s-watch' });
    await handlers.handleInteraction(reusedCmd);
    assert.match(embed(reusedCmd.edits.at(-1)).description, /still working/);
    assert.equal(watchLink.calls, 3);
    assert.equal(agent.calls.length, 0);
  } finally {
    confirms.stop();
  }
});

test('/ryouko2s-watch reports tunnel failures and is denied to outsiders', async () => {
  const watchLink = new FakeWatchLink([new Error('Local watch site is not responding'), new Error('should not be called')]);
  const { confirms, handlers } = setup({}, { watchLink });
  try {
    const failed = makeInteraction('command', { commandName: 'ryouko2s-watch' });
    await handlers.handleInteraction(failed);
    assert.equal(failed.deferOpts.flags, MessageFlags.Ephemeral);
    const failedEmbed = embed(failed.edits.at(-1));
    assert.match(failedEmbed.title, /ryouko2s\.watch link failed/);
    assert.equal(failedEmbed.color, 0xed4245);
    assert.match(failedEmbed.description, /Local watch site is not responding/);
    assert.equal(failed.edits.at(-1).components.length, 0);

    const outsider = makeInteraction('command', { commandName: 'ryouko2s-watch', userId: OUTSIDER });
    await handlers.handleInteraction(outsider);
    assert.equal(outsider.replyPayload.content, 'Not authorized.');
    assert.equal(outsider.replyPayload.flags, MessageFlags.Ephemeral);
    assert.equal(watchLink.calls, 1);

    const dm = makeInteraction('command', { commandName: 'ryouko2s-watch', guildId: null });
    await handlers.handleInteraction(dm);
    assert.equal(dm.replyPayload.content, 'Not authorized.');
    assert.equal(watchLink.calls, 1);

    const unconfigured = setup();
    try {
      const cmd = makeInteraction('command', { commandName: 'ryouko2s-watch' });
      await unconfigured.handlers.handleInteraction(cmd);
      assert.match(embed(cmd.edits.at(-1)).description, /Watch link service is not configured/);
    } finally {
      unconfigured.confirms.stop();
    }
  } finally {
    confirms.stop();
  }
});

test('Minecraft stop confirmation is actor-bound, one-time, and only acts on confirm', async () => {
  const { agent, confirms, handlers } = setup();
  try {
    const cmd = makeInteraction('command', {
      commandName: 'mc',
      options: { server: 'home', action: 'stop' },
    });
    await handlers.handleInteraction(cmd);
    assert.equal(cmd.deferOpts.flags, MessageFlags.Ephemeral);
    assert.ok(!agent.calls.some((c) => c[0] === 'mcAction'), 'stop must wait for confirmation');
    const confirmButton = cmd.edits.at(-1).components[0].components[0];
    assert.equal(confirmButton.data.style, 4); // Danger
    const confirmId = confirmButton.data.custom_id;
    assert.match(confirmId, /^confirm:[0-9a-f]{16}$/);

    const otherOwnerClick = makeInteraction('button', {
      userId: OTHER_OWNER,
      customId: confirmId,
    });
    await handlers.handleInteraction(otherOwnerClick);
    assert.match(embed(otherOwnerClick.edits.at(-1)).description, /belongs to another user/);
    assert.ok(!agent.calls.some((c) => c[0] === 'mcAction'));

    const ownerClick = makeInteraction('button', { customId: confirmId });
    await handlers.handleInteraction(ownerClick);
    assert.ok(agent.calls.some((c) => c[0] === 'mcAction' && c[1] === 'home' && c[2] === 'stop'));
    assert.match(embed(ownerClick.edits.at(-1)).description, /Stopped \*\*home\*\*/);

    const replay = makeInteraction('button', { customId: confirmId });
    await handlers.handleInteraction(replay);
    assert.match(embed(replay.edits.at(-1)).description, /expired/);
    assert.equal(agent.calls.filter((c) => c[0] === 'mcAction').length, 1);

    const logs = makeInteraction('button', { customId: 'mc:logs:home' });
    await handlers.handleInteraction(logs);
    assert.equal(logs.deferOpts.flags, MessageFlags.Ephemeral);
    assert.match(embed(logs.edits.at(-1)).description, /server log line/);
  } finally {
    confirms.stop();
  }
});

test('console command shows a modal and reports captured output', async () => {
  const { agent, confirms, handlers } = setup();
  try {
    const cmd = makeInteraction('command', { commandName: 'console', options: { server: 'home' } });
    await handlers.handleInteraction(cmd);
    assert.ok(cmd.modal);
    const modalJson = cmd.modal.toJSON();
    assert.equal(modalJson.custom_id, 'console:submit:home');
    assert.match(modalJson.title, /Console — home/);

    const submit = makeInteraction('modal', {
      customId: 'console:submit:home',
      fields: { command: '  list  ' },
    });
    await handlers.handleInteraction(submit);
    assert.equal(submit.deferOpts.flags, MessageFlags.Ephemeral);
    assert.ok(agent.calls.some((c) => c[0] === 'mcCommand' && c[1] === 'home' && c[2] === 'list'));
    const out = embed(submit.edits.at(-1));
    assert.match(out.title, /Console — home/);
    assert.match(out.description, /There are 0 of a max of 20 players online\./);
  } finally {
    confirms.stop();
  }
});

test('backup restore requires confirmation and only restores a backup that belongs to the server', async () => {
  const { agent, confirms, handlers } = setup();
  try {
    const bad = makeInteraction('command', {
      commandName: 'backup',
      options: { server: 'home', action: 'restore', file: 'other-20261227-010203.tar.gz' },
    });
    await handlers.handleInteraction(bad);
    assert.match(embed(bad.edits.at(-1)).title, /Backup failed/);
    assert.ok(!agent.calls.some((c) => c[0] === 'mcRestore'));

    const missing = makeInteraction('command', {
      commandName: 'backup',
      options: { server: 'home', action: 'restore', file: 'home-20260101-000000.tar.gz' },
    });
    await handlers.handleInteraction(missing);
    assert.match(embed(missing.edits.at(-1)).description, /Backup not found/);
    assert.ok(!agent.calls.some((c) => c[0] === 'mcRestore'));

    const restore = makeInteraction('command', {
      commandName: 'backup',
      options: { server: 'home', action: 'restore', file: BACKUPS[0].name },
    });
    await handlers.handleInteraction(restore);
    assert.ok(!agent.calls.some((c) => c[0] === 'mcRestore'), 'restore must wait for confirmation');
    const confirmId = restore.edits.at(-1).components[0].components[0].data.custom_id;

    const confirm = makeInteraction('button', { customId: confirmId });
    await handlers.handleInteraction(confirm);
    assert.ok(agent.calls.some((c) => c[0] === 'mcRestore' && c[1] === 'home' && c[2] === BACKUPS[0].name));
    assert.match(embed(confirm.edits.at(-1)).title, /Restored — home/);

    const restoreToCancel = makeInteraction('command', {
      commandName: 'backup',
      options: { server: 'home', action: 'restore', file: BACKUPS[0].name },
    });
    await handlers.handleInteraction(restoreToCancel);
    const cancelId = restoreToCancel.edits.at(-1).components[0].components[0].data.custom_id;
    const cancel = makeInteraction('button', { customId: cancelId.replace('confirm:', 'cancel:') });
    await handlers.handleInteraction(cancel);
    assert.match(embed(cancel.edits.at(-1)).title, /Cancelled/);
    assert.equal(agent.calls.filter((c) => c[0] === 'mcRestore').length, 1);
  } finally {
    confirms.stop();
  }
});
