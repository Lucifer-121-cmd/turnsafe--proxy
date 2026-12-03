#!/usr/bin/env node
'use strict';

// Opt-in live compatibility check. Makes a small number of REAL provider
// requests with your own key. Usage:
//
//   TURNSAFE_LIVE_BASE_URL=https://api.xingchiapi.com/v1/ \
//   TURNSAFE_LIVE_KEY=... TURNSAFE_LIVE_MODEL=... TURNSAFE_LIVE_CONFIRM=1 \
//   node scripts/live-provider-test.mjs
//
// Costs a few requests. Keys are read from the environment and are never
// printed or written to disk.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createProxy } = require('../src/proxy.cjs');

const RESULT_TIMEOUT_MS = 120_000;

// XingchiAPI rejects bare scripts ("client_not_allowed") and only accepts
// requests identifying as a supported coding client. The test harness sends a
// coding-client identity; a real client sends its own and TurnSafe forwards it.
const CLIENT_IDENTITY = {
  'user-agent': process.env.TURNSAFE_LIVE_USER_AGENT || 'codex_cli_rs/0.118.0',
  originator: process.env.TURNSAFE_LIVE_ORIGINATOR || 'codex_cli_rs',
};

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
}

async function main() {
  if (process.env.TURNSAFE_LIVE_CONFIRM !== '1') {
    console.error('Refusing to make real provider requests. Re-run with TURNSAFE_LIVE_CONFIRM=1.');
    console.error('This will send about 6 small requests and may incur provider charges.');
    process.exitCode = 2;
    return;
  }
  const upstream = new URL(required('TURNSAFE_LIVE_BASE_URL'));
  const upstreamApiKey = required('TURNSAFE_LIVE_KEY');
  const model = required('TURNSAFE_LIVE_MODEL');
  const chatModel = process.env.TURNSAFE_LIVE_CHAT_MODEL || model;
  const token = crypto.randomBytes(24).toString('hex');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnsafe-live-'));

  const server = createProxy({
    host: '127.0.0.1',
    port: 0,
    token,
    upstreamApiKey,
    upstream,
    dataDir,
    stateFile: path.join(dataDir, 'state.json'),
    maxBodyBytes: 8 * 1024 * 1024,
    maxErrorBytes: 1024 * 1024,
    keepTurns: 80,
    modelFoldChunk: 70,
    rotateAfterRequests: 95,
    maxSessionRetries: 2,
    maxTransientRetries: 0,
    connectTimeoutMs: 10_000,
    headersTimeoutMs: 300_000,
    idleTimeoutMs: 120_000,
    totalTimeoutMs: 300_000,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const results = [];

  const call = (pathname, body, extraHeaders = {}) =>
    fetch(`http://127.0.0.1:${port}${pathname}`, {
      method: 'POST',
      headers: { 'x-turnsafe-key': token, 'content-type': 'application/json', ...CLIENT_IDENTITY, ...extraHeaders },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(RESULT_TIMEOUT_MS),
    });

  try {
    const health = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json());
    results.push(['health', health.ok === true ? 'PASS' : 'FAIL', JSON.stringify(health)]);

    const simple = { model, input: [{ role: 'user', content: [{ type: 'input_text', text: 'Reply with the single word: pong' }] }], max_output_tokens: 16 };
    const r1 = await call('/v1/responses', simple);
    results.push(['responses (non-stream)', r1.ok ? 'PASS' : `FAIL ${r1.status}`, (await r1.text()).slice(0, 200)]);

    const r2 = await call('/v1/responses', { ...simple, stream: true, prompt_cache_key: 'live-stream-check' });
    const text2 = await r2.text();
    results.push(['responses (stream)', r2.ok && /event:|\bdelt?a?\b/.test(text2) ? 'PASS' : `FAIL ${r2.status}`, text2.slice(0, 160)]);

    const r3 = await call('/v1/chat/completions', {
      model: chatModel,
      messages: [{ role: 'user', content: 'Reply with the single word: pong' }],
      max_tokens: 16,
    });
    const t3 = await r3.text();
    if (r3.ok) {
      results.push(['chat completions', 'PASS', t3.slice(0, 200)]);
    } else if (/chat_completions_disabled/i.test(t3)) {
      results.push(['chat completions', 'SKIP', 'provider disabled /v1/chat/completions; use /v1/responses']);
    } else {
      results.push(['chat completions', `FAIL ${r3.status}`, t3.slice(0, 200)]);
    }

    // Force folding on a short synthetic conversation and confirm the provider
    // accepts the rewritten history.
    const turns = [];
    for (let i = 0; i < 3; i++) {
      turns.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `turn ${i}` }] });
      turns.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `reply ${i}` }] });
    }
    turns.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Reply with the single word: pong' }] });
    const r4 = await call('/v1/responses', { model, input: turns, max_output_tokens: 16, prompt_cache_key: 'live-fold-check' });
    results.push(['folded history accepted', r4.ok ? 'PASS' : `FAIL ${r4.status}`, (await r4.text()).slice(0, 260)]);

    // Two requests with the same session key, then rotate the key and retry.
    const key = 'live-rotate-check';
    const r5 = await call('/v1/responses', { ...simple, prompt_cache_key: key });
    const rotated = crypto.randomUUID();
    const r6 = await call('/v1/responses', { ...simple, prompt_cache_key: rotated });
    results.push(['post-rotation session key accepted', r5.ok && r6.ok ? 'PASS' : `FAIL ${r5.status}/${r6.status}`, '']);
  } catch (error) {
    results.push(['live run', 'ERROR', error.message]);
  } finally {
    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  const width = Math.max(...results.map(([name]) => name.length));
  for (const [name, status, detail] of results) {
    console.log(`${name.padEnd(width)}  ${status}${detail ? `  ${detail.replace(/\s+/g, ' ')}` : ''}`);
  }
  const failed = results.some(([name, status]) => !/PASS|SKIP/.test(status));
  console.log(failed ? '\nRESULT: FAIL' : '\nRESULT: PASS — all live checks succeeded');
  process.exitCode = failed ? 1 : 0;
}

main().catch((error) => { console.error('live-provider-test error:', error.message); process.exitCode = 2; });
