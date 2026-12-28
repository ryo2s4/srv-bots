'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { WatchLinkManager } = require('../src/watch');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const LOCAL = 'http://127.0.0.1:8788/';
const PUBLIC = ['https://ryouko2s.watch', 'https://ryouko2s.com'];
const QUICK_ONE = 'https://quick-one.trycloudflare.com';
const QUICK_TWO = 'https://quick-two.trycloudflare.com';

function makeSpawn({ urls = [QUICK_ONE], mode = 'ok', urlDelayMs = 0 } = {}) {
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
    const index = calls.length;
    calls.push({ bin, args, opts, child });
    const fire = () => {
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
      const url = urls[Math.min(index, urls.length - 1)];
      child.stderr.write(`INF |  ${url}  |\n`);
    };
    if (urlDelayMs > 0) setTimeout(fire, urlDelayMs);
    else setImmediate(fire);
    return child;
  };
  return { calls, spawnImpl };
}

function makeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const href = String(url);
    calls.push({ url: href, opts });
    const result = await handler(href, calls.length);
    if (result instanceof Error) throw result;
    if (typeof result === 'number') return new Response('', { status: result });
    return result;
  };
  return { calls, fetchImpl };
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

function makeManager({ fetchImpl, spawnOpts, managerOpts = {} } = {}) {
  const spawn = makeSpawn(spawnOpts);
  const { logs, logger } = makeLogger();
  const manager = new WatchLinkManager({
    targetUrl: 'http://127.0.0.1:8788',
    publicUrls: PUBLIC,
    cloudflaredBin: '/home/test/.local/bin/cloudflared',
    fetchImpl,
    spawnImpl: spawn.spawnImpl,
    logger,
    startTimeoutMs: 200,
    probeTimeoutMs: 100,
    readyTimeoutMs: 200,
    readyPollMs: 5,
    killGraceMs: 30,
    ...managerOpts,
  });
  return { manager, spawn, logs };
}

test('WatchLinkManager uses a working public tunnel without spawning cloudflared', async () => {
  const fetch = makeFetch((url) => {
    if (url === LOCAL) return 200;
    if (url === `${PUBLIC[1]}/`) return 200;
    if (url === `${PUBLIC[0]}/`) return new Error('ENOTFOUND');
    return 404;
  });
  const { manager, spawn, logs } = makeManager({ fetchImpl: fetch.fetchImpl });
  const result = await manager.resolve();
  assert.deepEqual(result, {
    url: PUBLIC[1],
    source: 'public',
    reused: true,
    created: false,
    state: 'active',
  });
  assert.equal(spawn.calls.length, 0);
  assert.equal(manager.status().state, 'idle');
  assert.deepEqual(fetch.calls.map((c) => c.url), [LOCAL, `${PUBLIC[0]}/`, `${PUBLIC[1]}/`]);
  assert.ok(logs.info.some((line) => line.includes(`using existing public tunnel ${PUBLIC[1]}`)));
  assert.ok(!logs.warn.some((line) => line.includes('quick tunnel')));
});

test('WatchLinkManager throws without spawning when the local watch site is down', async () => {
  const fetch = makeFetch((url) => (url === LOCAL ? new Error('ECONNREFUSED') : 200));
  const { manager, spawn } = makeManager({ fetchImpl: fetch.fetchImpl });
  await assert.rejects(manager.resolve(), /Local watch site \(http:\/\/127\.0\.0\.1:8788\) is not responding: ECONNREFUSED/);
  assert.equal(fetch.calls.length, 1);
  assert.equal(spawn.calls.length, 0);
  assert.equal(manager.status().state, 'idle');
});

test('WatchLinkManager starts a quick tunnel when no public tunnel works and reuses it while healthy', async () => {
  const fetch = makeFetch((url) => {
    if (url === LOCAL) return 200;
    if (url === `${QUICK_ONE}/`) return 200;
    return 503;
  });
  const { manager, spawn, logs } = makeManager({ fetchImpl: fetch.fetchImpl });
  try {
    const first = await manager.resolve();
    assert.equal(first.url, QUICK_ONE);
    assert.equal(first.source, 'quick');
    assert.equal(first.created, true);
    assert.equal(first.reused, false);
    assert.equal(first.state, 'active');

    assert.equal(spawn.calls.length, 1);
    assert.equal(spawn.calls[0].bin, '/home/test/.local/bin/cloudflared');
    assert.deepEqual(spawn.calls[0].args, ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:8788']);
    assert.deepEqual(spawn.calls[0].opts, { stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(manager.status().state, 'active');
    assert.equal(manager.status().url, QUICK_ONE);
    assert.ok(logs.info.some((line) => line.includes(`quick tunnel ready on ${QUICK_ONE}`)));

    const again = await manager.resolve();
    assert.deepEqual(again, { url: QUICK_ONE, source: 'quick', reused: true, created: false, state: 'active' });
    assert.equal(spawn.calls.length, 1);
    assert.ok(logs.info.some((line) => line.includes(`reusing quick tunnel ${QUICK_ONE}`)));
    assert.ok(!logs.info.some((line) => line.includes('__srv_auth')));

    assert.equal(await manager.stop('test'), true);
    assert.ok(spawn.calls[0].child.killSignals.includes('SIGTERM'));
    assert.equal(manager.status().state, 'idle');
    assert.equal(await manager.stop('test'), false);
    assert.ok(logs.info.some((line) => line.includes('quick tunnel closed (test)')));
  } finally {
    await manager.stop('cleanup');
  }
});

test('WatchLinkManager replaces a quick tunnel that stops responding', async () => {
  let quickOneChecks = 0;
  const fetch = makeFetch((url) => {
    if (url === LOCAL) return 200;
    if (url === `${QUICK_ONE}/`) {
      quickOneChecks += 1;
      return quickOneChecks === 1 ? 200 : 503;
    }
    if (url === `${QUICK_TWO}/`) return 200;
    return 503;
  });
  const { manager, spawn, logs } = makeManager({
    fetchImpl: fetch.fetchImpl,
    spawnOpts: { urls: [QUICK_ONE, QUICK_TWO] },
  });
  try {
    const first = await manager.resolve();
    assert.equal(first.url, QUICK_ONE);
    assert.equal(first.created, true);

    const second = await manager.resolve();
    assert.equal(second.url, QUICK_TWO);
    assert.equal(second.created, true);
    assert.equal(second.reused, false);
    assert.equal(spawn.calls.length, 2);
    assert.ok(spawn.calls[0].child.killSignals.includes('SIGTERM'));
    assert.ok(spawn.calls[1].child.killSignals.length === 0);
    assert.equal(manager.status().url, QUICK_TWO);
    assert.ok(logs.warn.some((line) => line.includes('existing quick tunnel is not reachable')));
  } finally {
    await manager.stop('cleanup');
  }
});

test('WatchLinkManager coalesces concurrent link requests into one quick tunnel', async () => {
  const fetch = makeFetch((url) => (url === LOCAL || url === `${QUICK_ONE}/` ? 200 : 503));
  const { manager, spawn } = makeManager({
    fetchImpl: fetch.fetchImpl,
    spawnOpts: { urlDelayMs: 40 },
  });
  try {
    const [a, b] = await Promise.all([manager.resolve(), manager.resolve()]);
    assert.equal(spawn.calls.length, 1);
    assert.equal(a.url, QUICK_ONE);
    assert.equal(b.url, QUICK_ONE);
    assert.equal([a, b].filter((r) => r.created).length, 1);
    assert.equal([a, b].filter((r) => r.reused).length, 1);
  } finally {
    await manager.stop('cleanup');
  }
});

test('WatchLinkManager cleans up failed quick tunnel starts', async () => {
  const cases = [
    ['exit_early', /exited before the tunnel was ready.*failed to authenticate/],
    ['spawn_error', /failed to start cloudflared: ENOENT/],
    ['no_url', /did not report a tunnel URL in time/],
  ];
  for (const [mode, pattern] of cases) {
    const fetch = makeFetch((url) => {
      if (url === LOCAL) return 200;
      return 503;
    });
    const { manager, spawn } = makeManager({
      fetchImpl: fetch.fetchImpl,
      spawnOpts: { mode },
      managerOpts: { startTimeoutMs: 40 },
    });
    await assert.rejects(manager.resolve(), pattern);
    assert.equal(manager.status().state, 'idle');
    if (mode === 'no_url') assert.ok(spawn.calls[0].child.killSignals.includes('SIGTERM'));
    assert.ok(!String(pattern).includes('\u001b'));
  }

  const fetch = makeFetch((url) => (url === LOCAL ? 200 : 503));
  const { manager, spawn, logs } = makeManager({
    fetchImpl: fetch.fetchImpl,
    managerOpts: { readyTimeoutMs: 30, readyPollMs: 5 },
  });
  await assert.rejects(manager.resolve(), /tunnel URL https:\/\/quick-one\.trycloudflare\.com did not respond/);
  assert.equal(manager.status().state, 'idle');
  assert.ok(spawn.calls[0].child.killSignals.includes('SIGTERM'));
  assert.ok(logs.warn.length === 0);
});

test('WatchLinkManager resets state when cloudflared exits unexpectedly and creates a new tunnel next time', async () => {
  const fetch = makeFetch((url) => {
    if (url === LOCAL) return 200;
    if (url === `${QUICK_ONE}/` || url === `${QUICK_TWO}/`) return 200;
    return 503;
  });
  const { manager, spawn, logs } = makeManager({
    fetchImpl: fetch.fetchImpl,
    spawnOpts: { urls: [QUICK_ONE, QUICK_TWO] },
  });
  try {
    await manager.resolve();
    const child = spawn.calls[0].child;
    child.exitCode = 1;
    child.emit('exit', 1, null);
    await sleep(60);
    assert.equal(manager.status().state, 'idle');
    assert.ok(logs.warn.some((line) => line.includes('cloudflared exited unexpectedly')));
    assert.ok(logs.info.some((line) => line.includes('quick tunnel closed (cloudflared_exit)')));

    const next = await manager.resolve();
    assert.equal(next.url, QUICK_TWO);
    assert.equal(next.created, true);
    assert.equal(spawn.calls.length, 2);
  } finally {
    await manager.stop('cleanup');
  }
});

test('WatchLinkManager validates configuration and can cancel a starting tunnel', async () => {
  assert.throws(() => new WatchLinkManager({ targetUrl: 'http://192.168.1.5:8788' }), /WATCH_TARGET_URL must point to loopback/);
  assert.throws(() => new WatchLinkManager({ publicUrls: ['ftp://example.com'] }), /WATCH_PUBLIC_URLS/);

  const fetch = makeFetch((url) => (url === LOCAL ? 200 : 503));
  const { manager, spawn } = makeManager({
    fetchImpl: fetch.fetchImpl,
    spawnOpts: { mode: 'no_url' },
    managerOpts: { startTimeoutMs: 5000 },
  });
  const pending = manager.resolve().then(
    () => ({ ok: true }),
    (err) => ({ ok: false, err })
  );
  await sleep(20);
  assert.equal(manager.status().state, 'starting');
  assert.equal(await manager.stop('cancel'), false);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(result.err.message, /exited before the tunnel was ready/);
  assert.ok(spawn.calls[0].child.killSignals.includes('SIGTERM'));
  assert.equal(manager.status().state, 'idle');
});
