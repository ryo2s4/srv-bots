'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { ControlGate, parseCookies, stripGateCookie, tokenEqual } = require('../src/gate');

const TOKEN = 'gate-token-0123456789abcdef0123456789abcdef';

function request(port, { path = '/', method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function makeUpstream() {
  const seen = [];
  const sockets = new Set();
  let upgradeReq = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-Upstream': 'yes',
        'Cache-Control': 'public, max-age=999',
      });
      res.end(JSON.stringify({ ok: true, url: req.url, method: req.method, cookie: req.headers.cookie || null, body }));
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (req, socket) => {
    upgradeReq = { url: req.url, headers: req.headers };
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (data) => socket.write(data));
    socket.on('error', () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        seen,
        getUpgradeReq: () => upgradeReq,
        close: () => {
          for (const s of sockets) s.destroy();
          server.closeAllConnections?.();
          return new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}

test('cookie helpers and timing-safe token compare', () => {
  assert.deepEqual(parseCookies('a=1; srv_gate=xyz; b=2'), { a: '1', srv_gate: 'xyz', b: '2' });
  assert.equal(stripGateCookie('a=1; srv_gate=xyz; b=2'), 'a=1; b=2');
  assert.equal(stripGateCookie('srv_gate=xyz'), undefined);
  assert.equal(tokenEqual('abc', 'abc'), true);
  assert.equal(tokenEqual('abc', 'abd'), false);
  assert.equal(tokenEqual('abc', 'abcd'), false);
});

test('ControlGate gates HTTP, forwards requests, strips gate cookie, and closes', async () => {
  const upstream = await makeUpstream();
  const gate = new ControlGate({ token: TOKEN, upstreamPort: upstream.port, ttlSec: 600, cookieSecure: true });
  await gate.listen();
  const port = gate.server.address().port;
  try {
    const denied = await request(port, { path: '/api/status' });
    assert.equal(denied.status, 403);
    assert.match(denied.body, /private/i);
    assert.equal(denied.headers['cache-control'], 'no-store');
    assert.equal(denied.headers['referrer-policy'], 'no-referrer');
    assert.equal(upstream.seen.length, 0);

    const wrongCookie = await request(port, { path: '/api/status', headers: { Cookie: 'srv_gate=wrong' } });
    assert.equal(wrongCookie.status, 403);
    assert.equal(upstream.seen.length, 0);

    const badAuth = await request(port, { path: '/__srv_auth?t=wrong' });
    assert.equal(badAuth.status, 403);
    assert.equal(badAuth.headers['set-cookie'], undefined);

    const auth = await request(port, { path: `/__srv_auth?t=${encodeURIComponent(TOKEN)}` });
    assert.equal(auth.status, 302);
    assert.equal(auth.headers.location, '/');
    const cookie = String(auth.headers['set-cookie']);
    assert.match(cookie, new RegExp(`srv_gate=${TOKEN}`));
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(cookie, /Max-Age=600/);
    assert.match(cookie, /Path=\//);
    assert.equal(auth.headers['cache-control'], 'no-store');

    const got = await request(port, {
      path: '/api/minecraft/home/info?x=1',
      headers: { Cookie: `foo=bar; srv_gate=${TOKEN}; baz=1` },
    });
    assert.equal(got.status, 200);
    assert.equal(got.headers['x-upstream'], 'yes');
    assert.equal(got.headers['cache-control'], 'no-store');
    const gotJson = JSON.parse(got.body);
    assert.equal(gotJson.url, '/api/minecraft/home/info?x=1');
    assert.equal(gotJson.cookie, 'foo=bar; baz=1');
    assert.equal(upstream.seen[0].headers.host, `127.0.0.1:${upstream.port}`);

    const posted = await request(port, {
      path: '/api/minecraft/home/command',
      method: 'POST',
      headers: { Cookie: `srv_gate=${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'list' }),
    });
    assert.equal(posted.status, 200);
    assert.equal(JSON.parse(posted.body).body, JSON.stringify({ command: 'list' }));

    await upstream.close();
    const down = await request(port, { path: '/api/status', headers: { Cookie: `srv_gate=${TOKEN}` } });
    assert.equal(down.status, 502);
    assert.match(down.body, /not reachable/);
  } finally {
    await gate.close();
    await gate.close();
    await upstream.close();
  }
  await assert.rejects(request(port, { path: '/api/status' }));
});

function upgradeHandshake(port, extraHeaders = '') {
  const socket = net.connect(port, '127.0.0.1');
  let data = '';
  let sent = false;
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`websocket timeout, got: ${JSON.stringify(data.slice(0, 120))}`)), 3000);
    const finish = () => {
      clearTimeout(timer);
      resolve(data);
    };
    socket.on('connect', () => {
      socket.write(
        'GET /api/bots/luna/logs/stream HTTP/1.1\r\n' +
          'Host: example.trycloudflare.com\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
          'Sec-WebSocket-Version: 13\r\n' +
          extraHeaders +
          '\r\n'
      );
    });
    socket.on('data', (chunk) => {
      data += chunk.toString('utf8');
      if (!sent && data.startsWith('HTTP/1.1 101') && data.includes('\r\n\r\n')) {
        sent = true;
        socket.write('hello-ws');
      } else if (sent && data.includes('hello-ws')) {
        finish();
      } else if (!sent && data.startsWith('HTTP/1.1 403')) {
        finish();
      }
    });
    socket.on('end', () => { if (!sent) finish(); });
    socket.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
  return { socket, done };
}

test('ControlGate gates WebSocket upgrades and proxies them when authorized', async () => {
  const upstream = await makeUpstream();
  const gate = new ControlGate({ token: TOKEN, upstreamPort: upstream.port, ttlSec: 600 });
  await gate.listen();
  const port = gate.server.address().port;
  const sockets = [];
  try {
    const denied = upgradeHandshake(port);
    sockets.push(denied.socket);
    const deniedData = await denied.done;
    assert.match(deniedData, /^HTTP\/1\.1 403/);
    assert.equal(upstream.getUpgradeReq(), null);
    denied.socket.destroy();

    const ok = upgradeHandshake(port, `Cookie: foo=bar; srv_gate=${TOKEN}; baz=1\r\n`);
    sockets.push(ok.socket);
    const okData = await ok.done;
    assert.match(okData, /^HTTP\/1\.1 101/);
    assert.ok(okData.includes('hello-ws'));
    const seen = upstream.getUpgradeReq();
    assert.ok(seen);
    assert.equal(seen.url, '/api/bots/luna/logs/stream');
    assert.equal(seen.headers.cookie, 'foo=bar; baz=1');
    assert.equal(seen.headers.upgrade, 'websocket');
    ok.socket.destroy();
  } finally {
    for (const s of sockets) s.destroy();
    await gate.close();
    await upstream.close();
  }
});
