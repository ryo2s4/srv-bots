'use strict';

const { validateAgentUrl } = require('./config');

const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
const BOT_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
const BACKUP_RE = /^[A-Za-z0-9_-]{1,32}-\d{8}-\d{6}(?:-\d+)?\.tar\.gz$/;
const ACTIONS = new Set(['start', 'stop', 'restart']);
const BOT_ACTIONS = new Set(['start', 'stop', 'restart']);

class AgentError extends Error {
  constructor(message, { status, code, path } = {}) {
    super(message);
    this.name = 'AgentError';
    this.status = status;
    this.code = code;
    this.path = path;
  }
}

function assertServerName(name) {
  if (typeof name !== 'string' || !SERVER_NAME_RE.test(name)) {
    throw new AgentError('Invalid Minecraft server name', { code: 'input' });
  }
  return name;
}

function assertBotName(name) {
  if (typeof name !== 'string' || !BOT_NAME_RE.test(name)) {
    throw new AgentError('Invalid bot name', { code: 'input' });
  }
  return name;
}

function assertBackupName(name, serverName) {
  if (typeof name !== 'string' || !BACKUP_RE.test(name)) {
    throw new AgentError('Invalid backup file name', { code: 'input' });
  }
  if (serverName && !name.startsWith(`${serverName}-`)) {
    throw new AgentError('Backup does not belong to this server', { code: 'input' });
  }
  return name;
}

function clampLines(lines, fallback = 80) {
  const n = Number(lines);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(500, Math.max(1, Math.floor(n)));
}

class AgentClient {
  constructor({ baseUrl = 'http://127.0.0.1:8787', fetchImpl = globalThis.fetch, defaultTimeoutMs = 15000 } = {}) {
    this.baseUrl = validateAgentUrl(baseUrl);
    if (typeof fetchImpl !== 'function') throw new Error('fetch implementation is required');
    this.fetchImpl = fetchImpl;
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  async request(method, path, { body, timeoutMs = this.defaultTimeoutMs } = {}) {
    if (typeof path !== 'string' || !path.startsWith('/api/')) {
      throw new AgentError('Invalid srv-agent path', { code: 'input', path });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let status = 0;
    let text = '';
    try {
      const headers = { Accept: 'application/json' };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const res = await this.fetchImpl(this.baseUrl + path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      status = res.status;
      text = await res.text();
      let data;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        if (!res.ok) throw new AgentError(`srv-agent HTTP ${res.status}`, { status: res.status, code: 'http', path });
        throw new AgentError('srv-agent returned invalid JSON', { status: res.status, code: 'invalid_json', path });
      }
      if (!res.ok || data?.ok === false) {
        const msg = typeof data?.error === 'string' && data.error ? data.error : `srv-agent HTTP ${res.status}`;
        throw new AgentError(msg, { status: res.status, code: 'agent', path });
      }
      return data;
    } catch (err) {
      if (err instanceof AgentError) throw err;
      if (controller.signal.aborted) {
        throw new AgentError(`srv-agent timed out after ${Math.round(timeoutMs / 1000)}s`, { code: 'timeout', path });
      }
      const cause = err?.cause?.code || err?.cause?.message || err?.message || String(err);
      throw new AgentError(`cannot reach srv-agent: ${cause}`, { code: 'network', path });
    } finally {
      clearTimeout(timer);
    }
  }

  getStatus(options = {}) {
    return this.request('GET', '/api/status', options);
  }

  getMinecraft(options = {}) {
    return this.request('GET', '/api/minecraft', options);
  }

  async findServer(name, options = {}) {
    assertServerName(name);
    const data = await this.getMinecraft(options);
    return (Array.isArray(data?.servers) ? data.servers : []).find((s) => s.name === name) || null;
  }

  getMinecraftInfo(name, options = {}) {
    assertServerName(name);
    return this.request('GET', `/api/minecraft/${encodeURIComponent(name)}/info`, options);
  }

  getMinecraftPlayers(name, options = {}) {
    assertServerName(name);
    return this.request('GET', `/api/minecraft/${encodeURIComponent(name)}/players`, options);
  }

  mcAction(name, action, options = {}) {
    assertServerName(name);
    if (!ACTIONS.has(action)) throw new AgentError('Action must be start, stop or restart', { code: 'input' });
    const timeoutMs = action === 'start' ? 45000 : 75000;
    return this.request('POST', `/api/minecraft/${encodeURIComponent(name)}/action`, {
      body: { action },
      timeoutMs,
      ...options,
    });
  }

  mcLogs(name, lines = 80, options = {}) {
    assertServerName(name);
    const n = clampLines(lines);
    return this.request('GET', `/api/minecraft/${encodeURIComponent(name)}/logs?lines=${n}`, options);
  }

  mcCommand(name, command, { waitMs = 800, timeoutMs = 20000 } = {}) {
    assertServerName(name);
    const cmd = String(command ?? '').trim();
    if (!cmd || /[\r\n]/.test(cmd) || cmd.length > 512) {
      throw new AgentError('Command must be a single non-empty line (max 512 chars)', { code: 'input' });
    }
    const wait = Math.min(10000, Math.max(0, Math.floor(Number(waitMs) || 0)));
    return this.request('POST', `/api/minecraft/${encodeURIComponent(name)}/command`, {
      body: { command: cmd, waitMs: wait },
      timeoutMs: timeoutMs + wait,
    });
  }

  mcBackups(name, options = {}) {
    assertServerName(name);
    return this.request('GET', `/api/minecraft/${encodeURIComponent(name)}/backups`, options);
  }

  mcBackup(name, note = '') {
    assertServerName(name);
    const cleanNote = String(note ?? '').trim().slice(0, 120);
    return this.request('POST', `/api/minecraft/${encodeURIComponent(name)}/backup`, {
      body: { note: cleanNote },
      timeoutMs: 180000,
    });
  }

  mcRestore(name, backup) {
    assertServerName(name);
    assertBackupName(backup, name);
    return this.request('POST', `/api/minecraft/${encodeURIComponent(name)}/restore`, {
      body: { backup, noSafety: false },
      timeoutMs: 180000,
    });
  }

  botAction(name, action, options = {}) {
    assertBotName(name);
    if (!BOT_ACTIONS.has(action)) throw new AgentError('Action must be start, stop or restart', { code: 'input' });
    return this.request('POST', `/api/bots/${encodeURIComponent(name)}/${action}`, {
      timeoutMs: 35000,
      ...options,
    });
  }

  botLogs(name, lines = 40, options = {}) {
    assertBotName(name);
    const n = clampLines(lines);
    return this.request('GET', `/api/bots/${encodeURIComponent(name)}/logs?lines=${n}`, options);
  }
}

module.exports = {
  ACTIONS,
  AgentClient,
  AgentError,
  BACKUP_RE,
  BOT_NAME_RE,
  SERVER_NAME_RE,
  assertBackupName,
  assertBotName,
  assertServerName,
};
