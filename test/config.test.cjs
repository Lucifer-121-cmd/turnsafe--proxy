'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig, boundedInt, loopbackHost } = require('../src/config.cjs');

const BASE = {
  TURNSAFE_API_KEY: 'local-key-'.padEnd(32, 'a'),
  TURNSAFE_UPSTREAM_API_KEY: 'upstream-key',
};
const KEYS = [
  'TURNSAFE_API_KEY', 'TURNSAFE_UPSTREAM_API_KEY', 'XINGCHI_API_KEY', 'TURNSAFE_DATA_DIR',
  'TURNSAFE_HOST', 'TURNSAFE_UPSTREAM', 'TURNSAFE_ALLOW_REMOTE', 'TURNSAFE_ALLOW_INSECURE_UPSTREAM',
];

const originals = new WeakMap();

function withEnv(t, values) {
  if (!originals.has(t)) {
    const snapshot = {};
    for (const key of KEYS) snapshot[key] = process.env[key];
    originals.set(t, snapshot);
    t.after(() => {
      for (const key of KEYS) {
        if (snapshot[key] === undefined) delete process.env[key];
        else process.env[key] = snapshot[key];
      }
    });
  }
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test('loopback detection', () => {
  assert.equal(loopbackHost('127.0.0.1'), true);
  assert.equal(loopbackHost('127.5.5.5'), true);
  assert.equal(loopbackHost('::1'), true);
  assert.equal(loopbackHost('localhost'), true);
  assert.equal(loopbackHost('0.0.0.0'), false);
  assert.equal(loopbackHost('192.168.1.10'), false);
  assert.equal(loopbackHost('example.com'), false);
});

test('bounded integers reject malformed and out-of-range values', () => {
  const name = 'TURNSAFE_TEST_BOUNDED';
  process.env[name] = 'abc';
  assert.throws(() => boundedInt(name, 1, 0, 10), /must be an integer/);
  process.env[name] = '11';
  assert.throws(() => boundedInt(name, 1, 0, 10), /must be between/);
  process.env[name] = '5';
  assert.equal(boundedInt(name, 1, 0, 10), 5);
  delete process.env[name];
  assert.equal(boundedInt(name, 1, 0, 10), 1);
});

test('requires local and upstream keys', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnsafe-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  withEnv(t, { ...BASE, TURNSAFE_DATA_DIR: dir, TURNSAFE_API_KEY: 'short' });
  assert.throws(() => loadConfig(), /TURNSAFE_API_KEY/);
  withEnv(t, { ...BASE, TURNSAFE_DATA_DIR: dir, TURNSAFE_UPSTREAM_API_KEY: undefined, XINGCHI_API_KEY: undefined });
  assert.throws(() => loadConfig(), /TURNSAFE_UPSTREAM_API_KEY/);
});

test('refuses non-loopback bind and insecure upstream without explicit opt-in', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnsafe-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  withEnv(t, { ...BASE, TURNSAFE_DATA_DIR: dir, TURNSAFE_HOST: '0.0.0.0' });
  assert.throws(() => loadConfig(), /TURNSAFE_ALLOW_REMOTE/);
  withEnv(t, { ...BASE, TURNSAFE_DATA_DIR: dir, TURNSAFE_HOST: undefined, TURNSAFE_UPSTREAM: 'http://127.0.0.1:9/v1/' });
  assert.throws(() => loadConfig(), /TURNSAFE_ALLOW_INSECURE_UPSTREAM/);
});

test('defaults bind to loopback and create a private data directory', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnsafe-cfg-'));
  const dataDir = path.join(dir, 'data');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  withEnv(t, { ...BASE, TURNSAFE_DATA_DIR: dataDir, TURNSAFE_HOST: undefined, TURNSAFE_UPSTREAM: undefined });
  const config = loadConfig();
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.upstream.origin, 'https://api.xingchiapi.com');
  if (process.platform !== 'win32') assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
  assert.equal(config.stateFile, path.join(dataDir, 'session-state.json'));
  assert.equal(config.maxTransientRetries, 2);
  assert.equal(config.foldStyle, 'lossless');
});

test('rejects credential-bearing upstream URLs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnsafe-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  withEnv(t, { ...BASE, TURNSAFE_DATA_DIR: dir, TURNSAFE_UPSTREAM: 'https://user:pass@example.com/v1/' });
  assert.throws(() => loadConfig(), /credential-free/);
});
