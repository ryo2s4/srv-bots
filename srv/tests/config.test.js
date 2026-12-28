'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_WATCH_PUBLIC_URLS,
  DEFAULT_WATCH_TARGET_URL,
  MAX_CONTROL_MINUTES,
  isLoopbackHost,
  loadConfig,
  parseOwners,
  parsePublicUrls,
  resolveCloudflaredBin,
  validateAgentUrl,
  validateWatchTargetUrl,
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
  assert.equal(cfg.watchTargetUrl, DEFAULT_WATCH_TARGET_URL);
  assert.equal(cfg.watchTargetUrl, 'http://127.0.0.1:8788');
  assert.deepEqual(cfg.watchPublicUrls, [...DEFAULT_WATCH_PUBLIC_URLS]);
  assert.deepEqual(cfg.watchPublicUrls, ['https://ryouko2s.watch', 'https://ryouko2s.com']);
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
      WATCH_TARGET_URL: 'http://localhost:8788/',
      WATCH_PUBLIC_URLS: ' https://watch.example.com/ , https://watch.example.com, http://backup.example.com ',
    },
    { homeDir: '/home/tester', existsSync: () => false }
  );
  assert.equal(cfg.token, 'quoted-token');
  assert.deepEqual([...cfg.ownerIds].sort(), ['323456789012345678', '423456789012345678']);
  assert.equal(cfg.agentUrl, 'http://localhost:8787');
  assert.equal(cfg.cloudflaredBin, '/opt/cloudflared');
  assert.equal(cfg.defaultControlMinutes, 5);
  assert.equal(cfg.watchTargetUrl, 'http://localhost:8788');
  assert.deepEqual(cfg.watchPublicUrls, ['https://watch.example.com', 'http://backup.example.com']);
});

test('loadConfig allows disabling public watch probes with an empty WATCH_PUBLIC_URLS', () => {
  const cfg = loadConfig(
    { ...BASE_ENV, WATCH_PUBLIC_URLS: '' },
    { homeDir: '/home/tester', existsSync: () => false }
  );
  assert.deepEqual(cfg.watchPublicUrls, []);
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
  assert.throws(() => loadConfig({ ...BASE_ENV, WATCH_TARGET_URL: 'http://192.168.1.5:8788' }, { existsSync: () => false }), /WATCH_TARGET_URL must point to loopback/);
  assert.throws(() => loadConfig({ ...BASE_ENV, WATCH_TARGET_URL: 'https://example.com' }, { existsSync: () => false }), /WATCH_TARGET_URL must point to loopback/);
  assert.throws(() => loadConfig({ ...BASE_ENV, WATCH_TARGET_URL: 'http://user:pass@127.0.0.1:8788' }, { existsSync: () => false }), /credentials/);
  assert.throws(() => loadConfig({ ...BASE_ENV, WATCH_TARGET_URL: 'http://127.0.0.1:8788/watch' }, { existsSync: () => false }), /path/);
  assert.throws(() => loadConfig({ ...BASE_ENV, WATCH_PUBLIC_URLS: 'not a url' }, { existsSync: () => false }), /WATCH_PUBLIC_URLS/);
  assert.throws(() => loadConfig({ ...BASE_ENV, WATCH_PUBLIC_URLS: 'ftp://example.com' }, { existsSync: () => false }), /WATCH_PUBLIC_URLS/);
  assert.throws(() => loadConfig({ ...BASE_ENV, WATCH_PUBLIC_URLS: 'https://user:pass@example.com' }, { existsSync: () => false }), /WATCH_PUBLIC_URLS/);
  assert.throws(() => loadConfig({ ...BASE_ENV, WATCH_PUBLIC_URLS: 'https://example.com/watch' }, { existsSync: () => false }), /WATCH_PUBLIC_URLS/);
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

test('watch URL helpers validate loopback targets and parse public URL lists', () => {
  assert.equal(validateWatchTargetUrl('http://127.0.0.1:8788'), 'http://127.0.0.1:8788');
  assert.equal(validateWatchTargetUrl('http://localhost:8788/'), 'http://localhost:8788');
  assert.equal(validateWatchTargetUrl('http://[::1]:8788'), 'http://[::1]:8788');
  assert.throws(() => validateWatchTargetUrl('http://0.0.0.0:8788'), /loopback/);
  assert.throws(() => validateWatchTargetUrl('http://192.168.10.5:8788'), /loopback/);
  assert.throws(() => validateWatchTargetUrl('ftp://127.0.0.1:8788'), /http or https/);
  assert.throws(() => validateWatchTargetUrl('not a url'), /valid URL/);
  assert.throws(() => validateWatchTargetUrl('http://127.0.0.1:8788/?x=1'), /path/);

  assert.deepEqual(parsePublicUrls(undefined), [...DEFAULT_WATCH_PUBLIC_URLS]);
  assert.deepEqual(parsePublicUrls(null), [...DEFAULT_WATCH_PUBLIC_URLS]);
  assert.deepEqual(parsePublicUrls(''), []);
  assert.deepEqual(parsePublicUrls('   '), []);
  assert.deepEqual(parsePublicUrls('https://a.example.com, https://a.example.com/ https://b.example.com'), [
    'https://a.example.com',
    'https://b.example.com',
  ]);
  assert.deepEqual(parsePublicUrls(['https://a.example.com', '', 'http://b.example.com/']), [
    'https://a.example.com',
    'http://b.example.com',
  ]);
  assert.throws(() => parsePublicUrls('ftp://a.example.com'), /http or https/);
  assert.throws(() => parsePublicUrls('https://a.example.com/x'), /path/);
  assert.throws(() => parsePublicUrls('https://u:p@a.example.com'), /credentials/);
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
