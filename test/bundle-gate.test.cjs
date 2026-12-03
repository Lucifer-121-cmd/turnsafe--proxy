'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createBundleGate, parseCookies } = require('../src/bundle-gate.cjs');

const ADMIN = 'admin-key-'.padEnd(40, 'a');
const DANGEROUS = 'danger-key-'.padEnd(40, 'd');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => { if (server.listening) server.close(() => resolve()); else resolve(); });
}

async function start(t) {
  const seen = [];
  const bundle = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, url: req.url }));
  });
  const bundlePort = await listen(bundle);
  const gate = createBundleGate({ target: new URL(`http://127.0.0.1:${bundlePort}`), gate: { adminKey: ADMIN, dangerousKey: DANGEROUS } });
  const gatePort = await listen(gate);
  t.after(async () => { await close(gate); await close(bundle); });
  return { gatePort, seen };
}

const request = (port, pathname, headers = {}, method = 'GET') =>
  fetch(`http://127.0.0.1:${port}${pathname}`, { method, headers, redirect: 'manual' });

test('public health passes without admin key', async (t) => {
  const { gatePort } = await start(t);
  const response = await request(gatePort, '/api/health');
  assert.equal(response.status, 200);
});

test('dashboard requires the independent admin key', async (t) => {
  const { gatePort } = await start(t);
  assert.equal((await request(gatePort, '/dashboard')).status, 401);
  assert.equal((await request(gatePort, '/dashboard', { 'x-turnsafe-admin-key': 'wrong'.padEnd(40, 'w') })).status, 401);
  assert.equal((await request(gatePort, '/dashboard', { 'x-turnsafe-admin-key': ADMIN })).status, 200);
});

test('strips spoofable local-trust headers before forwarding', async (t) => {
  const { gatePort, seen } = await start(t);
  await request(gatePort, '/api/providers', {
    'x-turnsafe-admin-key': ADMIN,
    'x-9r-cli-token': 'anything',
    'x-9r-real-ip': '127.0.0.1',
    'x-9r-peer-token': 'spoof',
    'x-forwarded-for': '127.0.0.1',
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers['x-9r-cli-token'], undefined);
  assert.equal(seen[0].headers['x-9r-real-ip'], undefined);
  assert.equal(seen[0].headers['x-9r-peer-token'], undefined);
  assert.equal(seen[0].headers['x-forwarded-for'], undefined);
  assert.equal(seen[0].headers['x-turnsafe-admin-key'], undefined);
});

test('dangerous routes are denied unless explicitly enabled and separately authorized', async (t) => {
  const previous = process.env.TURNSAFE_ENABLE_DANGEROUS_ADMIN;
  const { gatePort, seen } = await start(t);
  const dangerous = ['/api/settings/database', '/api/keys', '/api/auth/reset-password', '/api/translator/translate', '/api/tunnel/enable', '/api/version/update', '/api/pxpipe/install', '/api/headroom/proxy/x'];
  for (const pathname of dangerous) {
    const response = await request(gatePort, pathname, { 'x-turnsafe-admin-key': ADMIN });
    assert.equal(response.status, 404, `${pathname} must be disabled by default`);
  }
  assert.equal(seen.length, 0);

  process.env.TURNSAFE_ENABLE_DANGEROUS_ADMIN = '1';
  try {
    assert.equal((await request(gatePort, '/api/keys', { 'x-turnsafe-admin-key': ADMIN })).status, 401);
    assert.equal((await request(gatePort, '/api/keys', { 'x-turnsafe-admin-key': DANGEROUS })).status, 200);
  } finally {
    if (previous === undefined) delete process.env.TURNSAFE_ENABLE_DANGEROUS_ADMIN;
    else process.env.TURNSAFE_ENABLE_DANGEROUS_ADMIN = previous;
  }
});

test('unlock exchanges the admin header for a same-site cookie', async (t) => {
  const { gatePort } = await start(t);
  const bad = await request(gatePort, '/turnsafe-unlock', { 'x-turnsafe-admin-key': 'nope'.padEnd(40, 'n') }, 'POST');
  assert.equal(bad.status, 401);
  const good = await request(gatePort, '/turnsafe-unlock', { 'x-turnsafe-admin-key': ADMIN }, 'POST');
  assert.equal(good.status, 204);
  const cookie = good.headers.get('set-cookie') || '';
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
});

test('admin cookie authenticates dashboard requests', async (t) => {
  const { gatePort } = await start(t);
  const response = await request(gatePort, '/dashboard', { cookie: `turnsafe_admin=${ADMIN}` });
  assert.equal(response.status, 200);
});

test('cookie parser ignores malformed entries', () => {
  assert.deepEqual({ ...parseCookies('a=1; b=2; junk; =empty') }, { a: '1', b: '2' });
});
