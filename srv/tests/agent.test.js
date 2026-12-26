'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { AgentClient, AgentError } = require('../src/agent');

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

function close(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => resolve(body));
  });
}

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

test('AgentClient rejects non-loopback base URLs', () => {
  assert.throws(() => new AgentClient({ baseUrl: 'http://192.168.0.2:8787' }), /loopback/);
  assert.throws(() => new AgentClient({ baseUrl: 'https://example.com' }), /loopback/);
  assert.equal(new AgentClient({ baseUrl: 'http://127.0.0.1:8787' }).baseUrl, 'http://127.0.0.1:8787');
});

test('AgentClient calls srv-agent routes with expected methods and bodies', async () => {
  const seen = [];
  const { server, url } = await listen(async (req, res) => {
    const body = await readBody(req);
    seen.push({ method: req.method, url: req.url, body });
    if (req.url === '/api/status') return json(res, 200, { ok: true, bots: [] });
    if (req.url === '/api/minecraft/home/action') return json(res, 200, { ok: true, action: JSON.parse(body).action });
    if (req.url === '/api/minecraft/home/logs?lines=5') return json(res, 200, { ok: true, lines: 'hello' });
    if (req.url === '/api/minecraft/home/backup') return json(res, 200, { ok: true, backup: 'home-1.tar.gz', size: 10 });
    if (req.url === '/api/minecraft/home/restore') return json(res, 200, { ok: true, restore: { backup: 'home-1.tar.gz' } });
    if (req.url === '/api/bots/luna/restart') return json(res, 200, { ok: true });
    return json(res, 404, { ok: false, error: 'not found' });
  });
  try {
    const agent = new AgentClient({ baseUrl: url });
    assert.equal((await agent.getStatus()).ok, true);
    assert.equal((await agent.mcAction('home', 'start')).ok, true);
    assert.equal((await agent.mcLogs('home', 5)).lines, 'hello');
    assert.equal((await agent.mcBackup('home', 'x'.repeat(200))).size, 10);
    assert.equal((await agent.mcRestore('home', 'home-20261227-010203.tar.gz')).ok, true);
    assert.equal((await agent.botAction('luna', 'restart')).ok, true);

    assert.deepEqual(seen.map((r) => `${r.method} ${r.url}`), [
      'GET /api/status',
      'POST /api/minecraft/home/action',
      'GET /api/minecraft/home/logs?lines=5',
      'POST /api/minecraft/home/backup',
      'POST /api/minecraft/home/restore',
      'POST /api/bots/luna/restart',
    ]);
    assert.deepEqual(JSON.parse(seen[1].body), { action: 'start' });
    assert.equal(JSON.parse(seen[3].body).note.length, 120);
    assert.deepEqual(JSON.parse(seen[4].body), { backup: 'home-20261227-010203.tar.gz', noSafety: false });
  } finally {
    await close(server);
  }
});

test('AgentClient surfaces agent and HTTP errors cleanly', async () => {
  const { server, url } = await listen((req, res) => {
    if (req.url.endsWith('/command')) return json(res, 409, { ok: false, error: 'server is not running' });
    if (req.url.endsWith('/logs?lines=1')) {
      res.writeHead(502, { 'Content-Type': 'text/html' });
      res.end('<h1>Bad gateway</h1>');
      return;
    }
    return json(res, 200, { ok: false, error: 'logical failure' });
  });
  try {
    const agent = new AgentClient({ baseUrl: url });
    await assert.rejects(agent.mcCommand('home', 'list'), (err) => {
      assert.ok(err instanceof AgentError);
      assert.equal(err.status, 409);
      assert.equal(err.message, 'server is not running');
      return true;
    });
    await assert.rejects(agent.mcLogs('home', 1), (err) => {
      assert.ok(err instanceof AgentError);
      assert.equal(err.status, 502);
      assert.match(err.message, /HTTP 502/);
      return true;
    });
    await assert.rejects(agent.getStatus(), /logical failure/);
  } finally {
    await close(server);
  }
});

test('AgentClient times out slow requests', async () => {
  const { server, url } = await listen((_req, res) => {
    setTimeout(() => json(res, 200, { ok: true }), 400);
  });
  try {
    const agent = new AgentClient({ baseUrl: url });
    await assert.rejects(agent.getStatus({ timeoutMs: 40 }), (err) => {
      assert.ok(err instanceof AgentError);
      assert.equal(err.code, 'timeout');
      assert.match(err.message, /timed out/);
      return true;
    });
  } finally {
    await close(server);
  }
});

test('AgentClient validates inputs before sending requests', async () => {
  let requests = 0;
  const agent = new AgentClient({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: async () => { requests += 1; throw new Error('should not be called'); },
  });
  assert.throws(() => agent.mcAction('../bad', 'start'), /Invalid Minecraft server name/);
  assert.throws(() => agent.mcAction('home', 'explode'), /Action must be/);
  assert.throws(() => agent.mcCommand('home', 'say hi\nop x'), /single non-empty line/);
  assert.throws(() => agent.mcCommand('home', '   '), /single non-empty line/);
  assert.throws(() => agent.mcRestore('home', '../evil.tar.gz'), /Invalid backup/);
  assert.throws(() => agent.mcRestore('home', 'other-20261227-010203.tar.gz'), /does not belong/);
  assert.throws(() => agent.botAction('bad name', 'restart'), /Invalid bot name/);
  assert.throws(() => agent.botAction('luna', 'rm'), /Action must be/);
  assert.equal(requests, 0);
});
