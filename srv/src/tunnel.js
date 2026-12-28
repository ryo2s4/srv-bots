'use strict';

const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const { ControlGate } = require('./gate');
const { validateAgentUrl } = require('./config');
const { stripAnsi } = require('./format');

const FAST_TUNNEL_RE = /https:\/\/(?:[a-z0-9-]+\.)+trycloudflare\.com(?![a-z0-9.-])/gi;

function extractQuickTunnelUrl(text) {
  if (typeof text !== 'string') return null;
  const matches = text.match(FAST_TUNNEL_RE);
  if (!matches || !matches.length) return null;
  return matches[matches.length - 1].toLowerCase();
}

class TunnelManager extends EventEmitter {
  constructor({
    agentUrl = 'http://127.0.0.1:8787',
    cloudflaredBin = 'cloudflared',
    defaultMinutes = 10,
    maxMinutes = 30,
    minMinutes = 1,
    startTimeoutMs = 30000,
    killGraceMs = 3000,
    minuteMs = 60000,
    spawnImpl = spawn,
    createGate = (opts) => new ControlGate(opts),
    now = () => Date.now(),
    logger = console,
  } = {}) {
    super();
    const parsed = new URL(validateAgentUrl(agentUrl));
    this.upstreamHost = parsed.hostname.replace(/^\[|\]$/g, '');
    this.upstreamPort = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    this.cloudflaredBin = cloudflaredBin;
    this.defaultMinutes = defaultMinutes;
    this.minMinutes = minMinutes;
    this.maxMinutes = maxMinutes;
    this.startTimeoutMs = startTimeoutMs;
    this.killGraceMs = killGraceMs;
    this.minuteMs = minuteMs;
    this.spawnImpl = spawnImpl;
    this.createGate = createGate;
    this.now = now;
    this.logger = logger;
    this.state = 'idle';
    this.session = null;
    this._starting = null;
    this._startingChild = null;
    this._startingSince = null;
    this._stopping = null;
  }

  status() {
    if (this.session) {
      const s = this.session;
      return {
        state: 'active',
        url: s.url,
        expiresAt: s.expiresAt,
        startedAt: s.startedAt,
        minutes: s.minutes,
        remainingMs: Math.max(0, s.expiresAt - this.now()),
      };
    }
    if (this.state === 'starting') {
      return { state: 'starting', startedAt: this._startingSince || this.now() };
    }
    return { state: 'idle' };
  }

  async start(minutes = this.defaultMinutes) {
    const m = Number(minutes);
    if (!Number.isInteger(m) || m < this.minMinutes || m > this.maxMinutes) {
      throw new Error(`minutes must be an integer between ${this.minMinutes} and ${this.maxMinutes}`);
    }
    if (this._stopping) await this._stopping.catch(() => {});
    if (this.session) return { alreadyActive: true, ...this.status() };
    if (this._starting) {
      const snap = await this._starting;
      return { alreadyActive: true, ...snap };
    }
    this.state = 'starting';
    this._startingSince = this.now();
    this._starting = this._doStart(m);
    try {
      const snap = await this._starting;
      return { alreadyActive: false, ...snap };
    } finally {
      this._starting = null;
      this._startingChild = null;
      this._startingSince = null;
    }
  }

  async _doStart(minutes) {
    let gate = null;
    let child = null;
    try {
      const token = crypto.randomBytes(32).toString('base64url');
      gate = this.createGate({
        token,
        upstreamHost: this.upstreamHost,
        upstreamPort: this.upstreamPort,
        cookieSecure: true,
        ttlSec: Math.max(1, Math.ceil(minutes * 60)),
      });
      const { port: gatePort } = await gate.listen(0, '127.0.0.1');
      child = this.spawnImpl(
        this.cloudflaredBin,
        ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${gatePort}`],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      this._startingChild = child;
      const baseUrl = await this._waitForUrl(child);
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error('cloudflared exited before the tunnel could be used');
      }

      const startedAt = this.now();
      const expiresAt = startedAt + minutes * this.minuteMs;
      const session = {
        id: crypto.randomBytes(6).toString('hex'),
        token,
        baseUrl,
        url: `${baseUrl}/__srv_auth?t=${encodeURIComponent(token)}`,
        startedAt,
        expiresAt,
        minutes,
        gate,
        child,
      };
      session.onChildExit = () => {
        if (this.session !== session) return;
        this.logger.warn?.('[control] cloudflared exited unexpectedly');
        this.stop('cloudflared_exit').catch(() => {});
      };
      child.once('exit', session.onChildExit);

      this.session = session;
      this.state = 'active';
      gate = null;
      child = null;

      const delay = Math.max(0, expiresAt - this.now());
      session.expiryTimer = setTimeout(() => {
        if (this.session !== session) return;
        this.logger.info?.('[control] tunnel expired');
        this.stop('expired').catch(() => {});
      }, delay);
      session.expiryTimer.unref?.();

      const host = new URL(baseUrl).hostname;
      this.logger.info?.(`[control] tunnel ready on ${host} (${minutes}m)`);
      this.emit('started', this.status());
      return this.status();
    } catch (err) {
      if (child) this._killChild(child);
      if (gate) {
        try {
          await gate.close();
        } catch {
          // ignore cleanup failure
        }
      }
      if (!this.session) this.state = 'idle';
      throw err;
    }
  }

  _waitForUrl(child) {
    return new Promise((resolve, reject) => {
      let buffer = '';
      let tail = '';
      let settled = false;
      const finish = (err, url) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.removeListener('exit', onExit);
        child.removeListener('error', onError);
        child.stdout?.removeListener('data', onData);
        child.stderr?.removeListener('data', onData);
        if (err) {
          this._killChild(child);
          reject(err);
        } else {
          // Keep draining cloudflared logs so the pipes never fill up and block it.
          child.stdout?.resume?.();
          child.stderr?.resume?.();
          resolve(url);
        }
      };
      const onData = (chunk) => {
        const text = chunk.toString('utf8');
        buffer = (buffer + text).slice(-32768);
        tail = (tail + stripAnsi(text)).slice(-600);
        const url = extractQuickTunnelUrl(buffer);
        if (url) finish(null, url);
      };
      const onExit = (code, signal) => {
        const reason = `cloudflared exited before the tunnel was ready (code ${code ?? 'null'}${signal ? `, signal ${signal}` : ''})`;
        finish(new Error(tail.trim() ? `${reason}: ${tail.trim()}` : reason));
      };
      const onError = (err) => finish(new Error(`failed to start cloudflared: ${err.message}`));
      const timer = setTimeout(
        () => finish(new Error('cloudflared did not report a tunnel URL in time')),
        this.startTimeoutMs
      );
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.once('error', onError);
      child.once('exit', onExit);
      if (child.exitCode !== null) onExit(child.exitCode, child.signalCode ?? null);
    });
  }

  _killChild(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, this.killGraceMs);
    timer.unref?.();
  }

  _terminateChild(child) {
    return new Promise((resolve) => {
      if (!child || child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      let settled = false;
      let killTimer = null;
      let giveUp = null;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(giveUp);
        resolve();
      };
      child.once('exit', done);
      giveUp = setTimeout(done, this.killGraceMs + 1000);
      killTimer = setTimeout(() => {
        if (!settled) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, this.killGraceMs);
      try {
        child.kill('SIGTERM');
      } catch {
        done();
      }
    });
  }

  async stop(reason = 'stopped') {
    if (this._stopping) return this._stopping;
    this._stopping = this._doStop(reason);
    try {
      return await this._stopping;
    } finally {
      this._stopping = null;
    }
  }

  async _doStop(reason) {
    if (this._starting) {
      if (this._startingChild) this._killChild(this._startingChild);
      try {
        await this._starting;
      } catch {
        // start failed as a result of cancellation
      }
    }
    const session = this.session;
    if (!session) {
      if (this.state !== 'starting') this.state = 'idle';
      return false;
    }
    this.session = null;
    this.state = 'idle';
    clearTimeout(session.expiryTimer);
    if (session.child) session.child.removeListener('exit', session.onChildExit);
    if (session.child) await this._terminateChild(session.child);
    try {
      await session.gate.close();
    } catch {
      // ignore cleanup failure
    }
    this.logger.info?.(`[control] tunnel closed (${reason})`);
    this.emit('stopped', reason);
    return true;
  }

  forceKillSync() {
    const child = this.session?.child || this._startingChild;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}

module.exports = { TunnelManager, extractQuickTunnelUrl };
