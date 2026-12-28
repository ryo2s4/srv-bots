'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { TunnelManager, extractQuickTunnelUrl } = require('../src/tunnel');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSpawn({ url = 'https://fake-tunnel.trycloudflare.com', mode = 'ok' } = {}) {
  const calls = [];
  const spawnImpl = (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.killSignals = [];
    child.killed = false;
    child.kill = (signal) => {
      child.killed = true;
      child.killSignals.push(signal);
      if (child.exitCode === null && child.signalCode === null) {
        child.signalCode = signal;
        setImmediate(() => child.emit('exit', null, signal));
      }
      return true;
    };
    calls.push({ bin, args, opts, child });
    setImmediate(() => {
      if (mode === 'spawn_error') {
        child.emit('error', new Error('ENOENT'));
        return;
      }
      if (mode === 'exit_early') {
        child.stderr.write('\u001b[31mfailed to authenticate\u001b[0m\n');
        child.exitCode = 1;
        child.emit('exit', 1, null);
        return;
      }
      if (mode === 'no_url') return;
      const line = `INF |  ${url}  |\n`;
      child.stderr.write(line.slice(0, 15));
      setTimeout(() => child.stderr.write(line.slice(15)), 5);
    });
    return child;
  };
  return { spawnImpl, calls };
}

function makeGates() {
  const gates = [];
  const createGate = (opts) => {
    const gate = {
      opts,
      closed: false,
      listed: false,
      async listen(port, host) {
        gate.listed = true;
        gate.listenArgs = [port, host];
        return { host, port: 45678 };
      },
      async close() {
        gate.closed = true;
      },
    };
    gates.push(gate);
    return gate;
  };
  return { gates, createGate };
}

function makeLogger() {
  const logs = { info: [], warn: [], error: [] };
  return {
    logs,
    logger: {
      info: (msg) => logs.info.push(String(msg)),
      warn: (msg) => logs.warn.push(String(msg)),
      error: (msg) => logs.error.push(String(msg)),
    },
  };
}

function makeManager(overrides = {}) {
  const spawn = makeSpawn(overrides.spawn);
  const gates = makeGates();
  const { logs, logger } = makeLogger();
  const manager = new TunnelManager({
    agentUrl: 'http://127.0.0.1:8787',
    cloudflaredBin: '/home/test/.local/bin/cloudflared',
    spawnImpl: spawn.spawnImpl,
    createGate: gates.createGate,
    logger,
    startTimeoutMs: 200,
    killGraceMs: 50,
    ...overrides.manager,
  });
  return { manager, spawn, gates: gates.gates, logs };
}

test('extractQuickTunnelUrl parses cloudflared log lines strictly', () => {
  assert.equal(
    extractQuickTunnelUrl('2026-12-27T00:00:00Z INF |  https://cave-compaq-follow.trycloudflare.com  |'),
    'https://cave-compaq-follow.trycloudflare.com'
  );
  assert.equal(
    extractQuickTunnelUrl('2026-12-28T16:43:48Z INF |  https://longer-ten-excerpt-venice.z1.trycloudflare.com  |'),
    'https://longer-ten-excerpt-venice.z1.trycloudflare.com'
  );
  assert.equal(extractQuickTunnelUrl('first https://a-b.trycloudflare.com then https://c-d.trycloudflare.com'), 'https://c-d.trycloudflare.com');
  assert.equal(extractQuickTunnelUrl('HTTPS://ABC-D.TRYCLOUDFLARE.COM'), 'https://abc-d.trycloudflare.com');
  assert.equal(extractQuickTunnelUrl('https://x.z1.trycloudflare.com.evil.example'), null);
  assert.equal(extractQuickTunnelUrl('https://x.trycloudflare.com.evil.example'), null);
  assert.equal(extractQuickTunnelUrl('https://evil-trycloudflare.com'), null);
  assert.equal(extractQuickTunnelUrl('no url here'), null);
  assert.equal(extractQuickTunnelUrl(null), null);
});

test('TunnelManager starts one tunnel, reports status, and stops cleanly', async () => {
  const { manager, spawn, gates, logs } = makeManager();
  try {
    const started = await manager.start(5);
    assert.equal(started.alreadyActive, false);
    assert.equal(started.state, 'active');
    assert.equal(started.minutes, 5);
    assert.ok(started.url.startsWith('https://fake-tunnel.trycloudflare.com/__srv_auth?t='));

    assert.equal(gates.length, 1);
    assert.equal(gates[0].opts.upstreamHost, '127.0.0.1');
    assert.equal(gates[0].opts.upstreamPort, 8787);
    assert.equal(gates[0].opts.cookieSecure, true);
    assert.equal(gates[0].opts.ttlSec, 300);
    assert.equal(spawn.calls.length, 1);
    assert.equal(spawn.calls[0].bin, '/home/test/.local/bin/cloudflared');
    assert.deepEqual(spawn.calls[0].args, ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:45678']);
    assert.deepEqual(spawn.calls[0].opts, { stdio: ['ignore', 'pipe', 'pipe'] });

    const token = new URL(started.url).searchParams.get('t');
    assert.equal(gates[0].opts.token, token);
    assert.ok(token.length >= 32);
    assert.ok(started.remainingMs > 0 && started.remainingMs <= 5 * 60000);
    const allLogs = [...logs.info, ...logs.warn, ...logs.error].join('\n');
    assert.ok(!allLogs.includes(token), 'session token must never be logged');
    assert.match(allLogs, /fake-tunnel\.trycloudflare\.com/);

    const again = await manager.start(5);
    assert.equal(again.alreadyActive, true);
    assert.equal(again.url, started.url);
    assert.equal(spawn.calls.length, 1);
    assert.equal(gates.length, 1);

    assert.equal(await manager.stop('test'), true);
    assert.equal(gates[0].closed, true);
    assert.ok(spawn.calls[0].child.killSignals.includes('SIGTERM'));
    assert.equal(manager.status().state, 'idle');
    assert.equal(await manager.stop('test'), false);
    assert.ok(logs.info.some((line) => line.includes('tunnel closed (test)')));
  } finally {
    await manager.stop('cleanup');
  }
});

test('TunnelManager validates minutes before spawning anything', async () => {
  const { manager, spawn, gates } = makeManager();
  for (const bad of [0, 31, 1.5, 'abc', -2]) {
    await assert.rejects(manager.start(bad), /minutes must be an integer between 1 and 30/);
  }
  assert.equal(spawn.calls.length, 0);
  assert.equal(gates.length, 0);
  assert.equal(manager.status().state, 'idle');
});

test('TunnelManager auto-expires the tunnel and closes the gate', async () => {
  const { manager, spawn, gates, logs } = makeManager({ manager: { minuteMs: 60 } });
  try {
    const started = await manager.start(2);
    assert.equal(started.alreadyActive, false);
    assert.equal(started.minutes, 2);
    assert.ok(started.remainingMs > 0 && started.remainingMs <= 120);
    await sleep(250);
    assert.equal(manager.status().state, 'idle');
    assert.equal(gates[0].closed, true);
    assert.ok(spawn.calls[0].child.killSignals.length >= 1);
    assert.ok(logs.info.some((line) => line.includes('tunnel expired')));
  } finally {
    await manager.stop('cleanup');
  }
});

test('TunnelManager cleans up when cloudflared fails before reporting a URL', async () => {
  const early = makeManager({ spawn: { mode: 'exit_early' } });
  await assert.rejects(early.manager.start(5), (err) => {
    assert.match(err.message, /exited before the tunnel was ready/);
    assert.match(err.message, /failed to authenticate/);
    assert.ok(!err.message.includes('\u001b'));
    return true;
  });
  assert.equal(early.gates.length, 1);
  assert.equal(early.gates[0].closed, true);
  assert.equal(early.manager.status().state, 'idle');

  const spawnErr = makeManager({ spawn: { mode: 'spawn_error' } });
  await assert.rejects(spawnErr.manager.start(5), /failed to start cloudflared: ENOENT/);
  assert.equal(spawnErr.gates[0].closed, true);
  assert.equal(spawnErr.manager.status().state, 'idle');

  const noUrl = makeManager({ spawn: { mode: 'no_url' }, manager: { startTimeoutMs: 60 } });
  await assert.rejects(noUrl.manager.start(5), /did not report a tunnel URL in time/);
  assert.equal(noUrl.gates[0].closed, true);
  assert.ok(noUrl.spawn.calls[0].child.killSignals.includes('SIGTERM'));
  assert.equal(noUrl.manager.status().state, 'idle');
});

test('TunnelManager stops the tunnel when cloudflared exits unexpectedly', async () => {
  const { manager, spawn, gates, logs } = makeManager();
  try {
    await manager.start(5);
    const child = spawn.calls[0].child;
    child.exitCode = 1;
    child.emit('exit', 1, null);
    await sleep(60);
    assert.equal(manager.status().state, 'idle');
    assert.equal(gates[0].closed, true);
    assert.ok(logs.warn.some((line) => line.includes('exited unexpectedly')));
    assert.ok(logs.info.some((line) => line.includes('tunnel closed (cloudflared_exit)')));
  } finally {
    await manager.stop('cleanup');
  }
});

test('TunnelManager can cancel a tunnel that is still starting', async () => {
  const { manager, spawn, gates } = makeManager({ spawn: { mode: 'no_url' }, manager: { startTimeoutMs: 5000 } });
  const pending = manager.start(5).then(
    () => ({ ok: true }),
    (err) => ({ ok: false, err })
  );
  await sleep(20);
  assert.equal(manager.status().state, 'starting');
  const stopped = await manager.stop('cancel');
  const result = await pending;
  assert.equal(stopped, false);
  assert.equal(result.ok, false);
  assert.match(result.err.message, /exited before the tunnel was ready/);
  assert.equal(gates[0].closed, true);
  assert.ok(spawn.calls[0].child.killSignals.includes('SIGTERM'));
  assert.equal(manager.status().state, 'idle');
});
