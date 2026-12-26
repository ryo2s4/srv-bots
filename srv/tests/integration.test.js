'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { TunnelManager } = require('../src/tunnel');

function request(port, { path = '/', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('TunnelManager + ControlGate deliver a cookie-gated session end-to-end', async () => {
  const upstream = http.createServer((req, res) => {
    const body = JSON.stringify({ ok: true, path: req.url });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(body);
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;

  let fakeChild = null;
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = (signal) => {
      if (child.exitCode === null && child.signalCode === null) {
        child.signalCode = signal;
        setImmediate(() => child.emit('exit', null, signal));
      }
      return true;
    };
    fakeChild = child;
    setImmediate(() => {
      child.stderr.write('INF |  https://integration-test.trycloudflare.com  |\n');
    });
    return child;
  };

  const manager = new TunnelManager({
    agentUrl: `http://127.0.0.1:${upstreamPort}`,
    cloudflaredBin: 'fake-cloudflared',
    spawnImpl,
    startTimeoutMs: 2000,
    killGraceMs: 50,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    const started = await manager.start(5);
    assert.equal(started.state, 'active');
    assert.equal(started.alreadyActive, false);
    assert.ok(started.url.startsWith('https://integration-test.trycloudflare.com/__srv_auth?t='));

    const gatePort = manager.session.gate.server.address().port;
    const url = new URL(started.url);

    const denied = await request(gatePort, { path: '/api/status' });
    assert.equal(denied.status, 403);

    const auth = await request(gatePort, { path: `${url.pathname}${url.search}` });
    assert.equal(auth.status, 302);
    const cookie = String(auth.headers['set-cookie']).split(';')[0];
    assert.match(cookie, /^srv_gate=/);

    const allowed = await request(gatePort, { path: '/api/status', headers: { Cookie: cookie } });
    assert.equal(allowed.status, 200);
    const payload = JSON.parse(allowed.body);
    assert.equal(payload.ok, true);
    assert.equal(payload.path, '/api/status');

    assert.equal(await manager.stop('test'), true);
    assert.equal(fakeChild.signalCode, 'SIGTERM');
    await assert.rejects(request(gatePort, { path: '/api/status', headers: { Cookie: cookie } }));
  } finally {
    await manager.stop('cleanup');
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(() => resolve()));
  }
});
