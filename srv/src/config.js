'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_AGENT_URL = 'http://127.0.0.1:8787';
const DEFAULT_CONTROL_MINUTES = 10;
const MAX_CONTROL_MINUTES = 30;
const DEFAULT_WATCH_TARGET_URL = 'http://127.0.0.1:8788';
const DEFAULT_WATCH_PUBLIC_URLS = Object.freeze(['https://ryouko2s.watch', 'https://ryouko2s.com']);
const DISCORD_ID_RE = /^\d{15,21}$/;
const LOOPBACK_NAME_RE = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

function clean(value) {
  return String(value ?? '').trim().replace(/^["']|["']$/g, '').trim();
}

function parseOwners(raw) {
  const owners = new Set();
  for (const piece of String(raw ?? '').split(/[\s,]+/)) {
    const id = piece.trim();
    if (id) owners.add(id);
  }
  return owners;
}

function isValidDiscordId(value) {
  return DISCORD_ID_RE.test(String(value ?? ''));
}

function isLoopbackHost(rawHostname) {
  const host = String(rawHostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1') return true;
  return LOOPBACK_NAME_RE.test(host);
}

// srv-agent's admin API is loopback-only. Keep the bot from ever pointing at a
// public/LAN address by mistake.
function parseLoopbackOrigin(raw, name) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${name} must use http or https`);
  }
  if (!isLoopbackHost(url.hostname)) {
    throw new Error(`${name} must point to loopback`);
  }
  if (url.username || url.password) {
    throw new Error(`${name} must not contain credentials`);
  }
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
    throw new Error(`${name} must not contain a path`);
  }
  return url.origin;
}

function validateAgentUrl(raw) {
  return parseLoopbackOrigin(raw, 'SRV_AGENT_URL');
}

// Public watch listener on srv-agent (127.0.0.1:8788). Loopback only.
function validateWatchTargetUrl(raw) {
  return parseLoopbackOrigin(raw, 'WATCH_TARGET_URL');
}

function parsePublicUrls(raw, defaults = DEFAULT_WATCH_PUBLIC_URLS) {
  const pieces = Array.isArray(raw)
    ? raw
    : raw === undefined || raw === null
      ? defaults
      : String(raw).split(/[\s,]+/);
  const urls = [];
  for (const piece of pieces) {
    const s = String(piece ?? '').trim();
    if (!s) continue;
    let url;
    try {
      url = new URL(s);
    } catch {
      throw new Error(`WATCH_PUBLIC_URLS contains an invalid URL: ${s}`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`WATCH_PUBLIC_URLS must use http or https: ${s}`);
    }
    if (url.username || url.password) {
      throw new Error(`WATCH_PUBLIC_URLS must not contain credentials: ${s}`);
    }
    if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
      throw new Error(`WATCH_PUBLIC_URLS entries must not contain a path: ${s}`);
    }
    if (!urls.includes(url.origin)) urls.push(url.origin);
  }
  return urls;
}

function parseControlMinutes(raw, fallback, name) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) throw new Error(`${name} must be a whole number`);
  const n = Number(s);
  if (n < 1 || n > MAX_CONTROL_MINUTES) {
    throw new Error(`${name} must be between 1 and ${MAX_CONTROL_MINUTES}`);
  }
  return n;
}

function resolveCloudflaredBin(env = process.env, { homeDir = os.homedir(), existsSync = fs.existsSync } = {}) {
  const configured = clean(env.CLOUDFLARED_BIN);
  if (configured) return configured;
  const local = path.join(homeDir, '.local', 'bin', 'cloudflared');
  try {
    if (existsSync(local)) return local;
  } catch {
    // fall through to PATH lookup
  }
  return 'cloudflared';
}

function loadConfig(env = process.env, options = {}) {
  const errors = [];
  const token = clean(env.DISCORD_TOKEN);
  const clientId = clean(env.CLIENT_ID);
  const guildId = clean(env.GUILD_ID) || null;
  const ownerIds = parseOwners(env.OWNER_IDS ?? env.OWNER_ID);

  if (!token || token === 'paste-bot-token-here') errors.push('DISCORD_TOKEN is missing');
  if (!isValidDiscordId(clientId)) errors.push('CLIENT_ID must be a Discord snowflake ID');
  if (guildId && !isValidDiscordId(guildId)) errors.push('GUILD_ID must be a Discord snowflake ID when set');
  if (ownerIds.size === 0) {
    errors.push('OWNER_IDS is missing');
  } else {
    for (const id of ownerIds) {
      if (!isValidDiscordId(id)) errors.push(`OWNER_IDS contains an invalid ID: ${id}`);
    }
  }

  let agentUrl = DEFAULT_AGENT_URL;
  try {
    agentUrl = validateAgentUrl(env.SRV_AGENT_URL || DEFAULT_AGENT_URL);
  } catch (err) {
    errors.push(err.message);
  }

  let defaultControlMinutes = DEFAULT_CONTROL_MINUTES;
  try {
    defaultControlMinutes = parseControlMinutes(
      env.CONTROL_DEFAULT_MINUTES,
      DEFAULT_CONTROL_MINUTES,
      'CONTROL_DEFAULT_MINUTES'
    );
  } catch (err) {
    errors.push(err.message);
  }

  let watchTargetUrl = DEFAULT_WATCH_TARGET_URL;
  try {
    watchTargetUrl = validateWatchTargetUrl(env.WATCH_TARGET_URL || DEFAULT_WATCH_TARGET_URL);
  } catch (err) {
    errors.push(err.message);
  }

  let watchPublicUrls = [...DEFAULT_WATCH_PUBLIC_URLS];
  try {
    watchPublicUrls = parsePublicUrls(env.WATCH_PUBLIC_URLS);
  } catch (err) {
    errors.push(err.message);
  }

  if (errors.length) {
    throw new Error(`Invalid SRV configuration: ${errors.join('; ')}`);
  }

  return Object.freeze({
    token,
    clientId,
    guildId,
    ownerIds,
    agentUrl,
    cloudflaredBin: resolveCloudflaredBin(env, options),
    defaultControlMinutes,
    maxControlMinutes: MAX_CONTROL_MINUTES,
    watchTargetUrl,
    watchPublicUrls: Object.freeze([...watchPublicUrls]),
    botName: 'srv',
  });
}

module.exports = {
  DEFAULT_AGENT_URL,
  DEFAULT_CONTROL_MINUTES,
  DEFAULT_WATCH_PUBLIC_URLS,
  DEFAULT_WATCH_TARGET_URL,
  MAX_CONTROL_MINUTES,
  clean,
  isLoopbackHost,
  isValidDiscordId,
  loadConfig,
  parseOwners,
  parsePublicUrls,
  resolveCloudflaredBin,
  validateAgentUrl,
  validateWatchTargetUrl,
};
