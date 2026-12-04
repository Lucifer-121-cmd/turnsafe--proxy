'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { createProxy } = require('../src/proxy.cjs');
const { SessionStats, fingerprint, createLogger } = require('../src/observability.cjs');

const LOCAL_KEY = 'stats-test-key-'.padEnd(40, 's');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => { if (server.listening) server.close(() => resolve()); else resolve(); });
}

function conversations(n) {
  const input = [];
  for (let i = 0; i < n; i++) {
    input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `u${i}` }] });
    input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `a${i}` }] });
  }
  return input;
}

async function start(t, upstreamHandler) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnsafe-stats-'));
  const upstream = http.createServer(upstreamHandler);
  const upstreamPort = await listen(upstream);
  const proxy = createProxy({
    host: '127.0.0.1',
    token: LOCAL_KEY,
    upstreamApiKey: 'up',
    upstream: new URL(`http://127.0.0.1:${upstreamPort}/v1/`),
    dataDir: dir,
    stateFile: path.join(dir, 'state.json'),
    logLevel: 'silent',
    clientUserAgent: '',
    clientOriginator: '',
    maxBodyBytes: 4 * 1024 * 1024,
    maxErrorBytes: 4096,
    keepTurns: 10,
    maxUserTurns: 0,
    modelFoldChunk: 70,
    rotateAfterRequests: 2,
    maxSessionRetries: 2,
    maxTransientRetries: 0,
    connectTimeoutMs: 2000,
    headersTimeoutMs: 5000,
    idleTimeoutMs: 5000,
    totalTimeoutMs: 10_000,
  });
  const proxyPort = await listen(proxy);
  t.after(async () => {
    await close(proxy);
    await close(upstream);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { proxyPort };
}

const post = (port, body) => fetch(`http://127.0.0.1:${port}/v1/responses`, {
  method: 'POST',
  headers: { 'x-turnsafe-key': LOCAL_KEY, 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

const stats = (port) => fetch(`http://127.0.0.1:${port}/stats`, { headers: { authorization: `Bearer ${LOCAL_KEY}` } });

test('session fingerprints are stable and do not leak the identifier', () => {
  const a = fingerprint('my-secret-session-id');
  assert.equal(a, fingerprint('my-secret-session-id'));
  assert.equal(a.length, 8);
  assert.equal(a.includes('secret'), false);
  assert.notEqual(a, fingerprint('other'));
});

test('rotation is counted only on the request that rotates, not on every later one', async (t) => {
  // rotateAfter is 2 in this harness: request 3 rotates, requests 4-6 must not.
  const { proxyPort } = await start(t, (req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });

  for (let i = 0; i < 6; i++) {
    await post(proxyPort, { model: 'm', prompt_cache_key: 'once', input: conversations(1) });
  }

  const body = await (await stats(proxyPort)).json();
  const session = body.sessions[0];

  assert.equal(session.requests, 6);
  // Two rotations in six requests: after 2 (req 3) and after 4 (req 6 threshold).
  assert.ok(session.rotations >= 1 && session.rotations <= 2,
    `expected 1-2 real rotations across 6 requests, got ${session.rotations}`);
  assert.ok(session.rotations < session.requests, 'rotations must not track every request');

  const rotationEvents = body.recentEvents.filter((e) => e.action === 'rotate');
  assert.ok(rotationEvents.length <= 2, `false rotation events: ${rotationEvents.length}`);
});

test('stats track turns, folds and rotations', async (t) => {
  const { proxyPort } = await start(t, (req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });

  // A long history triggers proactive folding (keepTurns is 10 here).
  await post(proxyPort, { model: 'm', prompt_cache_key: 'sess-a', input: conversations(30) });

  // Two more requests trip rotateAfterRequests = 2.
  await post(proxyPort, { model: 'm', prompt_cache_key: 'sess-a', input: conversations(1) });
  await post(proxyPort, { model: 'm', prompt_cache_key: 'sess-a', input: conversations(1) });

  const response = await stats(proxyPort);
  assert.equal(response.status, 200);
  const body = await response.json();

  assert.equal(body.config.keepTurns, 10);
  assert.equal(body.totals.requests, 3);
  assert.ok(body.totals.folds >= 1, 'a fold should be recorded');
  assert.ok(body.totals.rotations >= 1, 'a rotation should be recorded');
  assert.equal(body.sessions.length, 1);

  const session = body.sessions[0];
  assert.equal(session.id, fingerprint('sess-a'));
  assert.equal(session.requests, 3);
  assert.ok(Number.isInteger(session.lastProviderTurns));
  assert.ok(session.lastProviderTurns <= 10, 'turns sent must respect the budget');
  assert.ok(session.lastTurnsBeforeFold > session.lastKeptTurns);
  assert.equal(JSON.stringify(body).includes('sess-a'), false, 'raw session id must not appear');

  assert.ok(body.recentEvents.some((event) => event.action === 'fold'));
  assert.ok(body.recentEvents.some((event) => event.action === 'rotate'));
});

test('maxProviderTurns keeps the high-water mark despite small later requests', async (t) => {
  const { proxyPort } = await start(t, (req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });

  // A large conversation, then a tiny background-style request.
  await post(proxyPort, { model: 'm', prompt_cache_key: 'busy', input: conversations(8) });
  await post(proxyPort, { model: 'm', prompt_cache_key: 'busy', input: [{ role: 'user', content: 'title this chat' }] });

  const body = await (await stats(proxyPort)).json();
  const session = body.sessions[0];

  assert.equal(session.maxProviderTurns, 8, 'peak turn count must survive a small trailing request');
  assert.equal(session.lastProviderTurns, 0, 'the small request itself carried no history');
  assert.ok(session.maxProviderTurns > session.lastProviderTurns);
});

test('records payload shape so incremental clients are distinguishable', async (t) => {
  const { proxyPort } = await start(t, (req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });

  await post(proxyPort, { model: 'm', prompt_cache_key: 'shape-full', input: conversations(3) });
  await post(proxyPort, { model: 'm', prompt_cache_key: 'shape-inc', input: [{ role: 'user', content: 'hi' }], previous_response_id: 'resp_123' });

  const body = await (await stats(proxyPort)).json();
  const full = body.sessions.find((s) => s.id === fingerprint('shape-full'));
  const incremental = body.sessions.find((s) => s.id === fingerprint('shape-inc'));

  assert.equal(full.hasPreviousResponseId, false);
  assert.equal(full.lastPayloadItems, 6);
  assert.equal(incremental.hasPreviousResponseId, true);
  assert.equal(incremental.lastPayloadItems, 1);
});

test('records the turn count at the moment of rotation', async (t) => {
  const { proxyPort } = await start(t, (req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });

  await post(proxyPort, { model: 'm', prompt_cache_key: 'rot', input: conversations(2) });
  await post(proxyPort, { model: 'm', prompt_cache_key: 'rot', input: conversations(2) });
  await post(proxyPort, { model: 'm', prompt_cache_key: 'rot', input: conversations(2) });

  const body = await (await stats(proxyPort)).json();
  const session = body.sessions[0];
  assert.ok(session.rotations >= 1);
  assert.ok(Number.isInteger(session.turnsAtLastRotation));
  assert.ok(session.turnsAtLastRotation >= 0);
  const event = body.recentEvents.find((e) => e.action === 'rotate');
  assert.ok(event, 'rotation event recorded');
  assert.ok(Number.isInteger(event.turnsAtRotation));
});

test('stats require the local key', async (t) => {
  const { proxyPort } = await start(t, (req, res) => res.end('{}'));
  assert.equal((await fetch(`http://127.0.0.1:${proxyPort}/stats`)).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${proxyPort}/stats`, {
    headers: { authorization: `Bearer ${'x'.repeat(40)}` },
  })).status, 401);
});

test('stats are bounded in memory', () => {
  const statsModel = new SessionStats({ maxSessions: 3, maxEvents: 5 });
  for (let i = 0; i < 10; i++) statsModel.request(`session-${i}`, { providerTurns: 1, epoch: 0, count: 1 });
  for (let i = 0; i < 10; i++) statsModel.rotation('session-0', { from: 'a', to: 'b', count: 1 });
  const snapshot = statsModel.snapshot();
  assert.equal(snapshot.sessions.length, 3);
  assert.equal(snapshot.recentEvents.length, 5);
});

test('logger honours the level', () => {
  const silent = createLogger('silent');
  assert.equal(silent.enabled('info'), false);
  assert.equal(silent.enabled('debug'), false);
  const info = createLogger('info');
  assert.equal(info.enabled('info'), true);
  assert.equal(info.enabled('debug'), false);
  const debug = createLogger('debug');
  assert.equal(debug.enabled('debug'), true);
});
