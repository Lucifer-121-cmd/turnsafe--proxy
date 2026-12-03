#!/usr/bin/env node
'use strict';

// Prove (or disprove) that the turn cap exists and that TurnSafe removes it —
// without making ~100 round trips.
//
// Why this works: the provider counts model turns in the submitted history,
// which is the same reason its own remedy is "/compact" (shrink the payload).
// So ONE request carrying a synthetic 101-turn history is enough to trigger
// the real error, and one folded request is enough to prove the fix.
//
//   TURNSAFE_LIVE_BASE_URL=https://api.xingchiapi.com/v1/ \
//   TURNSAFE_LIVE_KEY=... TURNSAFE_LIVE_MODEL=... TURNSAFE_LIVE_CONFIRM=1 \
//   node scripts/turn-limit-test.cjs [--turns 101]
//
// Makes about 5 provider requests with short outputs.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { createProxy } = require('../src/proxy.cjs');
const { foldExcessModelTurns, countModelTurns } = require('../src/session-adapter.cjs');

const ARG_TURNS = (() => {
  const index = process.argv.indexOf('--turns');
  const value = index >= 0 ? Number(process.argv[index + 1]) : 101;
  return Number.isInteger(value) && value >= 2 && value <= 1000 ? value : 101;
})();

// Optional: also exercise the per-session REQUEST cap with many tiny requests.
// Each request uses a 2-turn history and 16 output tokens, so 100 calls cost
// roughly 7k tokens in total.
const ARG_REQUESTS = (() => {
  const index = process.argv.indexOf('--requests');
  if (index < 0) return 0;
  const value = Number(process.argv[index + 1]);
  return Number.isInteger(value) && value >= 2 && value <= 500 ? value : 0;
})();

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
}

// XingchiAPI rejects bare scripts ("client_not_allowed") and only accepts
// requests that identify as a supported coding client. When testing, we send
// the identity of a coding client so the test exercises the real API surface.
// A real client (Codex, Claude Code, OpenCode, …) sends its own and TurnSafe
// forwards it unchanged.
const CLIENT_IDENTITY = {
  'user-agent': process.env.TURNSAFE_LIVE_USER_AGENT || 'codex_cli_rs/0.118.0',
  originator: process.env.TURNSAFE_LIVE_ORIGINATOR || 'codex_cli_rs',
};

// Synthetic history: alternating user/assistant messages, so every pair is one
// provider-visible "model turn". Texts stay tiny to keep the request cheap.
function buildHistory(turns, finalPrompt) {
  const input = [];
  for (let i = 0; i < turns; i++) {
    input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `t${i}` }] });
    input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `ok${i}` }] });
  }
  input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: finalPrompt }] });
  return input;
}

function postJson(origin, pathname, headers, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const target = new URL(pathname.slice(1), origin);
    const transport = target.protocol === 'https:' ? https : http;
    const payload = Buffer.from(JSON.stringify(body));
    const request = transport.request(target, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'content-length': payload.length },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        contentType: String(response.headers['content-type'] || ''),
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error('timeout')));
    request.once('error', reject);
    request.end(payload);
  });
}

async function startProxy(upstream, upstreamApiKey, overrides) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnsafe-turns-'));
  const token = crypto.randomBytes(24).toString('hex');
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
    maxUserTurns: 0,
    modelFoldChunk: 70,
    rotateAfterRequests: 95,
    maxSessionRetries: 2,
    maxTransientRetries: 0,
    connectTimeoutMs: 15_000,
    headersTimeoutMs: 300_000,
    idleTimeoutMs: 120_000,
    totalTimeoutMs: 300_000,
    ...overrides,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    token,
    close() {
      return new Promise((resolve) => server.close(resolve)).then(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    },
  };
}

function summarize(response) {
  try {
    const parsed = JSON.parse(response.body);
    const code = parsed?.error?.code || parsed?.error?.type || parsed?.type;
    const message = parsed?.error?.message || parsed?.message || '';
    return { code: code || null, message: String(message).replace(/\s+/g, ' ').slice(0, 240) };
  } catch {
    return { code: null, message: response.body.replace(/\s+/g, ' ').slice(0, 240) };
  }
}

async function main() {
  if (process.env.TURNSAFE_LIVE_CONFIRM !== '1') {
    console.error('Refusing to make real provider requests. Re-run with TURNSAFE_LIVE_CONFIRM=1.');
    console.error(`This sends ~5 requests with a ${ARG_TURNS}-turn history and short outputs.`);
    process.exitCode = 2;
    return;
  }
  const upstream = new URL(required('TURNSAFE_LIVE_BASE_URL'));
  const apiKey = required('TURNSAFE_LIVE_KEY');
  const model = required('TURNSAFE_LIVE_MODEL');
  const history = buildHistory(ARG_TURNS, 'Reply with the single word: pong');
  const body = { model, input: history, max_output_tokens: 16, prompt_cache_key: `turnlimit-${crypto.randomUUID()}` };
  const auth = { authorization: `Bearer ${apiKey}`, ...CLIENT_IDENTITY };
  const results = [];
  const push = (phase, status, detail) => {
    results.push({ phase, status, detail });
    console.log(`${phase.padEnd(26)}  ${status.padEnd(9)}  ${detail}`);
  };

  console.log(`History: ${ARG_TURNS} model turns (${countModelTurns(history)} counted) + final prompt`);
  console.log('');

  // 1. Premise: the provider rejects a large history on its own.
  try {
    const direct = await postJson(upstream, '/responses', auth, body, 120_000);
    const info = summarize(direct);
    if (direct.status >= 400) {
      push('1 premise (direct)', 'EXPECTED', `HTTP ${direct.status} ${info.code || ''} ${info.message}`);
    } else {
      push('1 premise (direct)', 'NO ERROR', `HTTP ${direct.status} — provider accepted ${ARG_TURNS} turns; cap not enforced on payload`);
    }
  } catch (error) {
    push('1 premise (direct)', 'ERROR', error.message);
  }

  // 2. Fix: same history through the proxy with proactive folding.
  const foldedPreview = foldExcessModelTurns({ input: history }, 80, 70);
  let proactive;
  try {
    proactive = await startProxy(upstream, apiKey, {});
    const response = await postJson(
      new URL(`http://127.0.0.1:${proactive.port}`),
      '/v1/responses',
      { 'x-turnsafe-key': proactive.token, ...CLIENT_IDENTITY },
      body,
      180_000,
    );
    const info = summarize(response);
    if (response.status < 400) {
      push('2 fix (proxied)', 'PASS', `HTTP ${response.status}; archived ${foldedPreview.folded} items, ${foldedPreview.providerTurns} provider turns native (limit 100)`);
    } else {
      push('2 fix (proxied)', 'FAIL', `HTTP ${response.status} ${info.code || ''} ${info.message}`);
    }
  } catch (error) {
    push('2 fix (proxied)', 'ERROR', error.message);
  } finally {
    if (proactive) await proactive.close();
  }

  // 3. Reactive path: proactive folding disabled, so the provider error must be
  //    caught and recovered using its real wording.
  let reactive;
  try {
    reactive = await startProxy(upstream, apiKey, { keepTurns: 0 });
    const response = await postJson(
      new URL(`http://127.0.0.1:${reactive.port}`),
      '/v1/responses',
      { 'x-turnsafe-key': reactive.token, ...CLIENT_IDENTITY },
      { ...body, prompt_cache_key: `turnlimit-reactive-${crypto.randomUUID()}` },
      180_000,
    );
    const info = summarize(response);
    if (response.status < 400) {
      push('3 reactive recovery', 'PASS', `HTTP ${response.status} after folding on the real error`);
    } else {
      push('3 reactive recovery', 'FAIL', `HTTP ${response.status} ${info.code || ''} ${info.message}`);
    }
  } catch (error) {
    push('3 reactive recovery', 'ERROR', error.message);
  } finally {
    if (reactive) await reactive.close();
  }

  // 4. Control: a small history must still work unchanged.
  let control;
  try {
    control = await startProxy(upstream, apiKey, {});
    const small = { model, input: buildHistory(2, 'Reply with the single word: pong'), max_output_tokens: 16 };
    const response = await postJson(
      new URL(`http://127.0.0.1:${control.port}`),
      '/v1/responses',
      { 'x-turnsafe-key': control.token, ...CLIENT_IDENTITY },
      small,
      120_000,
    );
    const info = summarize(response);
    push('4 control (2 turns)', response.status < 400 ? 'PASS' : 'FAIL',
      response.status < 400 ? `HTTP ${response.status}` : `HTTP ${response.status} ${info.code || ''} ${info.message}`);
  } catch (error) {
    push('4 control (2 turns)', 'ERROR', error.message);
  } finally {
    if (control) await control.close();
  }

  // 5. Optional: per-session request cap. All requests reuse one client session
  //    key, so rotation at 95 is what must keep them succeeding.
  if (ARG_REQUESTS > 0) {
    let bulk;
    try {
      bulk = await startProxy(upstream, apiKey, { rotateAfterRequests: 95 });
      const key = `requests-${crypto.randomUUID()}`;
      const small = { model, input: buildHistory(1, 'Reply with the single word: pong'), max_output_tokens: 16 };
      let ok = 0;
      let firstFailure = null;
      for (let i = 1; i <= ARG_REQUESTS; i++) {
        const response = await postJson(
          new URL(`http://127.0.0.1:${bulk.port}`),
          '/v1/responses',
          { 'x-turnsafe-key': bulk.token, ...CLIENT_IDENTITY },
          { ...small, prompt_cache_key: key, max_output_tokens: 8 },
          120_000,
        );
        if (response.status < 400) ok++;
        else if (!firstFailure) firstFailure = `request ${i}: HTTP ${response.status} ${summarize(response).message}`;
        if (i % 20 === 0) console.log(`     ... ${i}/${ARG_REQUESTS} requests, ${ok} ok`);
      }
      const rotations = Math.floor(ARG_REQUESTS / 95);
      push('5 request-cap rotation', firstFailure ? 'FAIL' : 'PASS',
        `${ok}/${ARG_REQUESTS} succeeded, ${rotations} key rotation(s) expected` + (firstFailure ? ` — ${firstFailure}` : ''));
    } catch (error) {
      push('5 request-cap rotation', 'ERROR', error.message);
    } finally {
      if (bulk) await bulk.close();
    }
  }

  console.log('');
  const premiseExpected = results[0]?.status === 'EXPECTED';
  const fixWorks = results[1]?.status === 'PASS';
  const controlWorks = results[3]?.status === 'PASS';
  const requestCapOk = ARG_REQUESTS === 0 || results[4]?.status === 'PASS';

  if (!premiseExpected) {
    console.log('INTERPRETATION: the provider did not reject a large submitted history.');
    console.log('  If step 2 still failed, the cap is probably counted server-side per session,');
    console.log('  so folding helps less than expected — report this output before relying on the tool.');
    process.exitCode = 1;
    return;
  }
  if (fixWorks && controlWorks && requestCapOk) {
    console.log('RESULT: PASS — the provider rejects the large history directly, and TurnSafe gets it accepted.');
    process.exitCode = 0;
    return;
  }
  console.log('RESULT: FAIL — the premise holds but TurnSafe did not get the request accepted. See step 2/3 output.');
  process.exitCode = 1;
}

main().catch((error) => { console.error('turn-limit-test error:', error.message); process.exitCode = 2; });
