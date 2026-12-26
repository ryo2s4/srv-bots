'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');

const AUTH_PATH = '/__srv_auth';
const COOKIE_NAME = 'srv_gate';
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
const FORBIDDEN_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1"><title>SRV control</title></head>' +
  '<body><p>This control link is private. Open the current link from Discord.</p></body></html>';

function hashToken(value) {
  return crypto.createHash('sha256').update(String(value ?? '')).digest();
}

function tokenEqual(a, b) {
  return crypto.timingSafeEqual(hashToken(a), hashToken(b));
}

function parseCookies(header) {
  const out = {};
  if (typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key && !(key in out)) out[key] = value;
  }
  return out;
}

function stripGateCookie(header) {
  if (typeof header !== 'string') return undefined;
  const kept = header
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part && part.split('=')[0].trim() !== COOKIE_NAME);
  return kept.length ? kept.join('; ') : undefined;
}

// Local reverse proxy that only forwards requests carrying the per-session
// cookie. cloudflared points at this gate, never directly at srv-agent.
class ControlGate {
  constructor({ token, upstreamHost = '127.0.0.1', upstreamPort = 8787, cookieSecure = true, ttlSec = 600 } = {}) {
    if (typeof token !== 'string' || token.length < 16) throw new Error('gate token must be at least 16 characters');
    this.token = token;
    this.upstreamHost = upstreamHost;
    this.upstreamPort = upstreamPort;
    this.cookieSecure = cookieSecure;
    this.ttlSec = Math.max(1, Math.floor(Number(ttlSec) || 600));
    this.closed = false;
    this.sockets = new Set();
    this.server = http.createServer((req, res) => this._handleRequest(req, res));
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 60000;
    this.server.keepAliveTimeout = 65000;
    this.server.on('connection', (socket) => this._track(socket));
    this.server.on('upgrade', (req, socket, head) => this._handleUpgrade(req, socket, head));
    this.server.on('clientError', (_err, socket) => socket.destroy());
  }

  _track(socket) {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    return socket;
  }

  _baseHeaders() {
    return {
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    };
  }

  _isAuthed(req) {
    const cookies = parseCookies(req.headers.cookie);
    return tokenEqual(cookies[COOKIE_NAME] || '', this.token);
  }

  listen(port = 0, host = '127.0.0.1') {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error('gate is closed'));
        return;
      }
      const onError = (err) => reject(err);
      this.server.once('error', onError);
      this.server.listen(port, host, () => {
        this.server.removeListener('error', onError);
        resolve({ host, port: this.server.address().port });
      });
    });
  }

  _sendText(res, status, text) {
    res.writeHead(status, {
      ...this._baseHeaders(),
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': Buffer.byteLength(text),
    });
    res.end(text);
  }

  _handleRequest(req, res) {
    if (this.closed) {
      this._sendText(res, 503, 'Control tunnel is closed.');
      return;
    }
    let url;
    try {
      url = new URL(req.url, 'http://gate.local');
    } catch {
      this._sendText(res, 400, 'Bad request');
      return;
    }

    if (url.pathname === AUTH_PATH) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        this._sendText(res, 405, 'Method not allowed');
        return;
      }
      const supplied = url.searchParams.get('t') || '';
      if (!supplied || !tokenEqual(supplied, this.token)) {
        this._sendText(res, 403, 'Forbidden');
        return;
      }
      const cookie = [
        `${COOKIE_NAME}=${this.token}`,
        'Path=/',
        `Max-Age=${this.ttlSec}`,
        'HttpOnly',
        'SameSite=Lax',
        ...(this.cookieSecure ? ['Secure'] : []),
      ].join('; ');
      res.writeHead(302, {
        ...this._baseHeaders(),
        'Set-Cookie': cookie,
        Location: '/',
      });
      res.end();
      return;
    }

    if (!this._isAuthed(req)) {
      res.writeHead(403, {
        ...this._baseHeaders(),
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(FORBIDDEN_HTML),
      });
      res.end(req.method === 'HEAD' ? undefined : FORBIDDEN_HTML);
      return;
    }

    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP.has(lower) || lower === 'host') continue;
      if (lower === 'cookie') {
        const stripped = stripGateCookie(Array.isArray(value) ? value.join('; ') : value);
        if (stripped) headers.cookie = stripped;
        continue;
      }
      if (value !== undefined) headers[lower] = value;
    }
    headers.host = `${this.upstreamHost}:${this.upstreamPort}`;

    const proxyReq = http.request({
      host: this.upstreamHost,
      port: this.upstreamPort,
      method: req.method,
      path: req.url,
      headers,
    });

    let responded = false;
    const fail = () => {
      if (res.writableEnded || res.destroyed) return;
      if (!res.headersSent) {
        res.writeHead(502, { ...this._baseHeaders(), 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('srv-agent is not reachable on loopback.');
      } else {
        res.destroy();
      }
    };

    proxyReq.on('response', (upRes) => {
      responded = true;
      const outHeaders = { ...this._baseHeaders() };
      for (const [key, value] of Object.entries(upRes.headers)) {
        const lower = key.toLowerCase();
        if (HOP_BY_HOP.has(lower) || ['cache-control', 'referrer-policy', 'x-content-type-options'].includes(lower)) continue;
        if (value !== undefined) outHeaders[lower] = value;
      }
      res.statusCode = upRes.statusCode || 502;
      if (upRes.statusMessage) res.statusMessage = upRes.statusMessage;
      res.writeHead(res.statusCode, outHeaders);
      upRes.pipe(res);
      upRes.on('error', () => res.destroy());
    });
    proxyReq.on('error', () => fail());
    req.on('aborted', () => proxyReq.destroy());
    req.on('error', () => proxyReq.destroy());
    res.on('close', () => {
      if (!responded || !res.writableFinished) proxyReq.destroy();
    });
    req.pipe(proxyReq);
  }

  _handleUpgrade(req, socket, head) {
    socket.on('error', () => {});
    if (this.closed || !this._isAuthed(req)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    let url;
    try {
      url = new URL(req.url, 'http://gate.local');
    } catch {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }

    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP.has(lower) || lower === 'host') continue;
      if (lower === 'cookie') {
        const stripped = stripGateCookie(Array.isArray(value) ? value.join('; ') : value);
        if (stripped) headers.cookie = stripped;
        continue;
      }
      if (value !== undefined) headers[lower] = Array.isArray(value) ? value.join(', ') : String(value);
    }
    headers.host = `${this.upstreamHost}:${this.upstreamPort}`;
    headers.connection = 'Upgrade';
    headers.upgrade = req.headers.upgrade || 'websocket';

    const requestLines = [`${req.method} ${url.pathname}${url.search} HTTP/1.1`];
    for (const [key, value] of Object.entries(headers)) requestLines.push(`${key}: ${value}`);
    const raw = requestLines.join('\r\n') + '\r\n\r\n';

    const upstream = net.connect({ host: this.upstreamHost, port: this.upstreamPort });
    this._track(upstream);
    this._track(socket);
    let connected = false;

    upstream.on('connect', () => {
      connected = true;
      upstream.setNoDelay?.(true);
      socket.setNoDelay?.(true);
      upstream.write(raw);
      if (head && head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => {
      if (!connected && socket.writable) {
        socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      } else {
        socket.destroy();
      }
    });
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
    upstream.on('close', () => socket.destroy());
  }

  close() {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    return new Promise((resolve) => {
      this.server.closeAllConnections?.();
      this.server.close(() => resolve());
    });
  }
}

module.exports = {
  AUTH_PATH,
  COOKIE_NAME,
  ControlGate,
  FORBIDDEN_HTML,
  parseCookies,
  stripGateCookie,
  tokenEqual,
};
