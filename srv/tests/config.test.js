'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_CONTROL_MINUTES,
  isLoopbackHost,
  loadConfig,
  parseOwners,
  resolveCloudflaredBin,
  validateAgentUrl,
} = require('../src/config');

const BASE_ENV = {
  DISCORD_TOKEN: 'test-token-value',
  CLIENT_ID: '123456789012345678',
  GUILD_ID: '223456789012345678',
  OWNER_IDS: '323456789012345678',
};

test('loadConfig parses valid env and defaults', () => {
  const cfg = loadConfig({ ...BASE_ENV }, { homeDir: '/home/tester', existsSync: () => true });
  assert.equal(cfg.token, 'test-token-value');
  assert.equal(cfg.guildId, BASE_ENV.GUILD_ID);
  assert.equal(cfg.ownerIds.has(BASE_ENV.OWNER_IDS), true);
  assert.equal(cfg.agentUrl, 'http://127.0.0.1:8787');
  assert.equal(cfg.cloudflaredBin, '/home/tester/.local/bin/cloudflared');
  assert.equal(cfg.defaultControlMinutes, 10);
  assert.equal(cfg.maxControlMinutes, MAX_CONTROL_MINUTES);
});

test('loadConfig supports multiple owners, quotes, and overrides', () => {
  const cfg = loadConfig(
    {
      ...BASE_ENV,
      DISCORD_TOKEN: '"quoted-token"',
      OWNER_IDS: '323456789012345678, 423456789012345678 323456789012345678',
      SRV_AGENT_URL: 'http://localhost:8787/',
      CLOUDFLARED_BIN: '/opt/cloudflared',
      CONTROL_DEFAULT_MINUTES: '5',
    },
    { homeDir: '/home/tester', existsSync: () => false }
  );
  assert.equal(cfg.token, 'quoted-token');
  assert.deepEqual([...cfg.ownerIds].sort(), ['323456789012345678', '423456789012345678']);
  assert.equal(cfg.agentUrl, 'http://localhost:8787');
  assert.equal(cfg.cloudflaredBin, '/opt/cloudflared');
  assert.equal(cfg.defaultControlMinutes, 5);
});

test('loadConfig defaults to global mode when GUILD_ID is omitted or blank', () => {
  const { GUILD_ID: _ignored, ...withoutGuild } = BASE_ENV;
  for (const env of [withoutGuild, { ...BASE_ENV, GUILD_ID: '' }, { ...BASE_ENV, GUILD_ID: '   ' }]) {
    const cfg = loadConfig(env, { homeDir: '/home/tester', existsSync: () => false });
    assert.equal(cfg.guildId, null);
    assert.equal(cfg.ownerIds.has(BASE_ENV.OWNER_IDS), true);
  }
});

test('loadConfig reports all missing config fields', () => {
  assert.throws(() => loadConfig({}, { homeDir: '/tmp', existsSync: () => false }), (err) => {
    assert.match(err.message, /DISCORD_TOKEN/);
    assert.match(err.message, /CLIENT_ID/);
    assert.match(err.message, /OWNER_IDS/);
    assert.doesNotMatch(err.message, /GUILD_ID/);
    return true;
  });
});

test('loadConfig rejects invalid minutes, bad IDs, and non-loopback agent URLs', () => {
  assert.throws(() => loadConfig({ ...BASE_ENV, CONTROL_DEFAULT_MINUTES: '31' }, { existsSync: () => false }), /between 1 and 30/);
  assert.throws(() => loadConfig({ ...BASE_ENV, CONTROL_DEFAULT_MINUTES: '0' }, { existsSync: () => false }), /between 1 and 30/);
  assert.throws(() => loadConfig({ ...BASE_ENV, CONTROL_DEFAULT_MINUTES: '2.5' }, { existsSync: () => false }), /whole number/);
  assert.throws(() => loadConfig({ ...BASE_ENV, GUILD_ID: 'not-an-id' }, { existsSync: () => false }), /GUILD_ID/);
  assert.throws(() => loadConfig({ ...BASE_ENV, OWNER_IDS: '323456789012345678,bad' }, { existsSync: () => false }), /OWNER_IDS/);
  assert.throws(() => loadConfig({ ...BASE_ENV, SRV_AGENT_URL: 'http://192.168.1.5:8787' }, { existsSync: () => false }), /loopback/);
  assert.throws(() => loadConfig({ ...BASE_ENV, SRV_AGENT_URL: 'https://example.com' }, { existsSync: () => false }), /loopback/);
  assert.throws(() => loadConfig({ ...BASE_ENV, SRV_AGENT_URL: 'http://user:pass@127.0.0.1:8787' }, { existsSync: () => false }), /credentials/);
  assert.throws(() => loadConfig({ ...BASE_ENV, SRV_AGENT_URL: 'http://127.0.0.1:8787/api' }, { existsSync: () => false }), /path/);
});

test('validateAgentUrl allows loopback forms only', () => {
  assert.equal(validateAgentUrl('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(validateAgentUrl('http://127.1.2.3:8787'), 'http://127.1.2.3:8787');
  assert.equal(validateAgentUrl('http://[::1]:8787'), 'http://[::1]:8787');
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('128.0.0.1'), false);
  assert.throws(() => validateAgentUrl('ftp://127.0.0.1:8787'), /http or https/);
  assert.throws(() => validateAgentUrl('not a url'), /valid URL/);
});

test('resolveCloudflaredBin prefers env, then ~/.local/bin, then PATH', () => {
  assert.equal(resolveCloudflaredBin({ CLOUDFLARED_BIN: ' /x/cloudflared ' }, { homeDir: '/h', existsSync: () => true }), '/x/cloudflared');
  assert.equal(resolveCloudflaredBin({}, { homeDir: '/h', existsSync: () => true }), '/h/.local/bin/cloudflared');
  assert.equal(resolveCloudflaredBin({}, { homeDir: '/h', existsSync: () => false }), 'cloudflared');
});

test('parseOwners trims and ignores blanks', () => {
  const owners = parseOwners(' 1 , 2, ,3 ');
  assert.deepEqual([...owners], ['1', '2', '3']);
});
