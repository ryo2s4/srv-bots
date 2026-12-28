'use strict';

const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const {
  DEFAULT_WATCH_PUBLIC_URLS,
  parsePublicUrls,
  validateWatchTargetUrl,
} = require('./config');
const { extractQuickTunnelUrl } = require('./tunnel');
const { stripAnsi } = require('./format');

const PROBE_HEADERS = Object.freeze({
  Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
  'User-Agent': 'SRVBot/1.0 (ryouko2s.watch link check)',
});

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Resolves a public link to the watch site: uses a configured public tunnel
// when it actually answers, otherwise starts and reuses a Cloudflare quick
// tunnel pointed straight at the local public watch listener (never admin).
class WatchLinkManager extends EventEmitter {
  constructor({
    targetUrl = 'http://127.0.0.1:8788',
    publicUrls = DEFAULT_WATCH_PUBLIC_URLS,
    cloudflaredBin = 'cloudflared',
    fetchImpl = globalThis.fetch,
    startTimeoutMs = 30000,
    probeTimeoutMs = 4000,
    readyTimeoutMs = 20000,
    readyPollMs = 400,
    killGraceMs = 3000,
    spawnImpl = spawn,
    now = () => Date.now(),
    logger = console,
  } = {}) {
    super();
    this.targetUrl = validateWatchTargetUrl(targetUrl);
    this.publicUrls = parsePublicUrls(publicUrls);
    this.cloudflaredBin = cloudflaredBin;
    this.fetchImpl = fetchImpl;
    this.startTimeoutMs = startTimeoutMs;
    this.probeTimeoutMs = probeTimeoutMs;
    this.readyTimeoutMs = readyTimeoutMs;
    this.readyPollMs = readyPollMs;
    this.killGraceMs = killGraceMs;
    this.spawnImpl = spawnImpl;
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
      return {
        state: 'active',
        url: this.session.url,
        startedAt: this.session.startedAt,
      };
    }
    if (this.state === 'starting') {
      return { state: 'starting', startedAt: this._startingSince || this.now() };
    }
    return { state: 'idle' };
  }

  async _check(url) {
    if (typeof this.fetchImpl !== 'function') {
      return { ok: false, status: 0, error: 'fetch is unavailable' };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.probeTimeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: PROBE_HEADERS,
        redirect: 'follow',
        signal: controller.signal,
      });
      const status = Number(res?.status) || 0;
      const ok = status >= 200 && status < 400;
      try {
        await res?.body?.cancel?.();
      } catch {
        // ignore body cleanup failure
      }
      return { ok, status, error: ok ? '' : `HTTP ${status || '?'}` };
    } catch (err) {
      const cause = err?.cause?.code || err?.cause?.message || err?.message || String(err);
      return { ok: false, status: 0, error: controller.signal.aborted ? 'timed out' : cause };
    } finally {
      clearTimeout(timer);
    }
  }

  async resolve() {
    const local = await this._check(`${this.targetUrl}/`);
    if (!local.ok) {
      throw new Error(
        `Local watch site (${this.targetUrl}) is not responding${local.error ? `: ${local.error}` : ''}`
      );
    }

    if (this.publicUrls.length) {
      const checks = await Promise.all(this.publicUrls.map((url) => this._check(`${url}/`)));
      const index = checks.findIndex((check) => check.ok);
      if (index !== -1) {
        const url = this.publicUrls[index];
        this.logger.info?.(`[watch] using existing public tunnel ${url}`);
        return { url, source: 'public', reused: true, created: false, state: 'active' };
      }
    }

    if (this.session) {
      const current = await this._check(`${this.session.url}/`);
      if (current.ok) {
        this.logger.info?.(`[watch] reusing quick tunnel ${this.session.url}`);
        return { url: this.session.url, source: 'quick', reused: true, created: false, state: 'active' };
      }
      this.logger.warn?.('[watch] existing quick tunnel is not reachable; restarting');
      await this.stop('unhealthy');
    }

    const started = await this.start();
    return {
      url: started.url,
      source: 'quick',
      reused: Boolean(started.alreadyActive),
      created: !started.alreadyActive,
      state: 'active',
    };
  }

  async start() {
    if (this._stopping) await this._stopping.catch(() => {});
    if (this.session) return { alreadyActive: true, ...this.status() };
    if (this._starting) {
      const snap = await this._starting;
      return { alreadyActive: true, ...snap };
    }
    this.state = 'starting';
    this._startingSince = this.now();
    this._starting = this._doStart();
    try {
      const snap = await this._starting;
      return { alreadyActive: false, ...snap };
    } finally {
      this._starting = null;
      this._startingChild = null;
      this._startingSince = null;
    }
  }

  async _doStart() {
    let child = null;
    try {
      child = this.spawnImpl(
        this.cloudflaredBin,
        ['tunnel', '--no-autoupdate', '--url', this.targetUrl],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      this._startingChild = child;
      const baseUrl = await this._waitForUrl(child);
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error('cloudflared exited before the tunnel could be used');
      }
      const ready = await this._waitForTunnel(baseUrl, child);
      if (!ready.ok) {
        throw new Error(`tunnel URL ${baseUrl} did not respond (${ready.error || 'timeout'})`);
      }

      const session = {
        id: crypto.randomBytes(6).toString('hex'),
        url: baseUrl,
        child,
        startedAt: this.now(),
        onChildExit: null,
      };
      session.onChildExit = () => {
        if (this.session !== session) return;
        this.logger.warn?.('[watch] cloudflared exited unexpectedly');
        this.stop('cloudflared_exit').catch(() => {});
      };
      child.once('exit', session.onChildExit);

      this.session = session;
      this.state = 'active';
      child = null;

      this.logger.info?.(`[watch] quick tunnel ready on ${baseUrl}`);
      this.emit('started', this.status());
      return this.status();
    } catch (err) {
      if (child) this._killChild(child);
      if (!this.session) this.state = 'idle';
      throw err;
    }
  }

  async _waitForTunnel(baseUrl, child) {
    const deadline = Date.now() + this.readyTimeoutMs;
    let last = { ok: false, status: 0, error: 'timeout' };
    while (true) {
      if (child.exitCode !== null || child.signalCode !== null) {
        return { ok: false, status: 0, error: 'cloudflared exited' };
      }
      last = await this._check(`${baseUrl}/`);
      if (last.ok) return last;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return last;
      await wait(Math.min(this.readyPollMs, remaining));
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
      giveUp.unref?.();
      killTimer = setTimeout(() => {
        if (!settled) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, this.killGraceMs);
      killTimer.unref?.();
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
        // starting failed as a result of cancellation
      }
    }
    const session = this.session;
    if (!session) {
      if (this.state !== 'starting') this.state = 'idle';
      return false;
    }
    this.session = null;
    this.state = 'idle';
    if (session.child) session.child.removeListener('exit', session.onChildExit);
    if (session.child) await this._terminateChild(session.child);
    this.logger.info?.(`[watch] quick tunnel closed (${reason})`);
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

module.exports = { WatchLinkManager };
