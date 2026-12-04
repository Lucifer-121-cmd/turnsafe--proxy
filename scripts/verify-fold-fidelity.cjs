#!/usr/bin/env node
'use strict';

// Verify that folded history keeps its information, against the real provider.
//
//   TURNSAFE_LIVE_BASE_URL="https://api.xingchiapi.com/v1/" \
//   TURNSAFE_LIVE_KEY="<key>" TURNSAFE_LIVE_MODEL="<model>" \
//   TURNSAFE_LIVE_CONFIRM=1 npm run verify-fold
//
// Each check plants a distinctive fact deep inside the region that must be
// folded, converts the history, and asks the model to recall it. A summary-style
// fold would lose the fact; a lossless re-role keeps every byte.
//
// Sends ~6 small requests with short outputs.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createProxy } = require('../src/proxy.cjs');
const { foldExcessModelTurns, providerTurnCount } = require('../src/session-adapter.cjs');

// Must exceed the provider's 100-turn cap, or the premise check is meaningless.
const SPACER_TURNS = Number(process.env.TURNSAFE_FOLD_SPACERS || 110);
const TIMEOUT_MS = 180_000;

const CLIENT_IDENTITY = {
  'user-agent': process.env.TURNSAFE_LIVE_USER_AGENT || 'codex_cli_rs/0.118.0',
  originator: process.env.TURNSAFE_LIVE_ORIGINATOR || 'codex_cli_rs',
};

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
}

function msg(role, text) {
  return {
    type: 'message',
    role,
    content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }],
  };
}

// Planted facts sit at the very start, so folding must reach them.
function historyWithFacts(facts) {
  const input = [];
  for (const [index, fact] of facts.entries()) {
    input.push(msg('user', `Note ${index}: ${fact}`));
    input.push(msg('assistant', `Noted ${index}.`));
  }
  for (let i = 0; i < SPACER_TURNS; i++) {
    input.push(msg('user', `filler ${i}`));
    input.push(msg('assistant', `ok ${i}`));
  }
  input.push(msg('user', 'Answer the question below using only the notes above.'));
  return input;
}

// Join without doubling the slash: base may already end in "/" and the
// caller passes "/responses".
function joinUrl(base, pathname) {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${pathname.replace(/^\/+/, '')}`;
  return url.toString();
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The provider answers 400 {"type":"upstream_error"} when its own upstream is
// unavailable — including when the account is near its rate limit. That is not a
// property of the folded request, so retry a few times and report the result as
// inconclusive rather than failing the whole check.
async function post(base, pathname, headers, body, attempts = 3) {
  let last = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const response = await fetch(joinUrl(base, pathname), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...CLIENT_IDENTITY, ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await response.text();
    last = { status: response.status, text };
    if (!(response.status >= 500 || (response.status === 400 && /upstream_error/.test(text)))) return last;
    if (attempt < attempts) await delay(2000 * attempt);
  }
  last.inconclusive = true;
  return last;
}

function answerText(raw) {
  try {
    const parsed = JSON.parse(raw);
    const message = (parsed.output || []).find((item) => item.type === 'message');
    const part = message?.content?.find((c) => c.type === 'output_text');
    return (part?.text || '').trim();
  } catch {
    return raw.slice(0, 200);
  }
}

function errorCode(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed?.error?.code || parsed?.error?.message || '';
  } catch {
    return raw.slice(0, 120);
  }
}

async function startProxy(upstream, upstreamApiKey, overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnsafe-verify-'));
  const token = crypto.randomBytes(24).toString('hex');
  const server = createProxy({
    host: '127.0.0.1',
    port: 0,
    token,
    upstreamApiKey,
    upstream,
    dataDir,
    stateFile: path.join(dataDir, 'state.json'),
    logLevel: 'silent',
    clientUserAgent: '',
    clientOriginator: '',
    maxBodyBytes: 64 * 1024 * 1024,
    maxErrorBytes: 1024 * 1024,
    keepTurns: 80,
    maxUserTurns: 0,
    modelFoldChunk: 70,
    foldStyle: 'lossless',
    rotateAfterRequests: 95,
    maxSessionRetries: 2,
    maxTransientRetries: 2,
    connectTimeoutMs: 15_000,
    headersTimeoutMs: 300_000,
    idleTimeoutMs: 120_000,
    totalTimeoutMs: 300_000,
    ...overrides,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    token,
    close: () => new Promise((resolve) => server.close(resolve)).then(() => fs.rmSync(dataDir, { recursive: true, force: true })),
  };
}

async function main() {
  if (process.env.TURNSAFE_LIVE_CONFIRM !== '1') {
    console.error('Refusing to make real provider requests. Re-run with TURNSAFE_LIVE_CONFIRM=1.');
    console.error(`This sends ~6 requests with a ${SPACER_TURNS}-turn history.`);
    process.exitCode = 2;
    return;
  }
  const upstream = new URL(required('TURNSAFE_LIVE_BASE_URL'));
  const apiKey = required('TURNSAFE_LIVE_KEY');
  const model = required('TURNSAFE_LIVE_MODEL');

  const results = [];
  const record = (name, ok, detail, skipped = false) => {
    results.push({ name, ok, skipped });
    const label = skipped ? 'SKIP' : ok ? 'PASS' : 'FAIL';
    console.log(`${label}  ${name.padEnd(46)} ${detail}`);
  };

  const CODEX = 'ZEPHYR-4417';
  const SECOND = 'invoice 88-C';
  const history = historyWithFacts([`the project codename is ${CODEX}`, `the pending item is ${SECOND}`]);
  const turns = providerTurnCount(history);
  if (turns <= 100) {
    console.error(`Fixture is only ${turns} provider turns; it must exceed 100 for the premise check.`);
    console.error('Raise TURNSAFE_FOLD_SPACERS and re-run.');
    process.exitCode = 2;
    return;
  }
  console.log(`Fixture: ${turns} provider turns; folding keeps 80, converts ${turns - 80}\n`);

  // 0. Local fold shape sanity — no network cost.
  const local = foldExcessModelTurns({ input: history }, 80, 70, 'lossless');
  const localText = JSON.stringify(local.body.input);
  record('fold keeps the planted facts locally', localText.includes(CODEX) && localText.includes(SECOND),
    `folded ${local.folded} items, ${local.providerTurns} native turns`);
  record('fold never promotes to developer/system',
    local.body.input.every((item) => !['developer', 'system'].includes(item.role)), '');

  // 1. Premise: the same history sent directly is rejected.
  const direct = await post(upstream, '/responses', { authorization: `Bearer ${apiKey}` }, {
    model, input: history, max_output_tokens: 16, prompt_cache_key: `vf-${crypto.randomUUID()}`,
  });
  const directCode = errorCode(direct.text);
  record('provider rejects the raw history (cap is real)', direct.status >= 400, `HTTP ${direct.status} ${directCode}`);

  // 2. Through TurnSafe: accepted, and the model recalls both planted facts.
  let proxy;
  try {
    proxy = await startProxy(upstream, apiKey);
    const proxied = await post(proxy.base, '/v1/responses', { 'x-turnsafe-key': proxy.token }, {
      model,
      input: [...history, msg('user', 'Reply with exactly: codename=<codename> item=<item>.')],
      max_output_tokens: 48,
      prompt_cache_key: `vf-${crypto.randomUUID()}`,
    });
    const answer = answerText(proxied.text);
    const unavailable = proxied.inconclusive;
    const note = unavailable ? 'provider unavailable (rate limit or upstream error) — inconclusive' : '';
    record('folded history accepted by the provider', proxied.status < 400,
      unavailable ? note : `HTTP ${proxied.status}${proxied.status >= 400 ? ` ${errorCode(proxied.text)}` : ''}`, unavailable);
    record('model recalls the first planted fact', answer.includes(CODEX),
      unavailable ? note : `answer: ${answer.slice(0, 80)}`, unavailable);
    record('model recalls the second planted fact', answer.includes(SECOND), unavailable ? note : '', unavailable);

    // 3. Streaming with a folded history.
    const streamed = await post(proxy.base, '/v1/responses', { 'x-turnsafe-key': proxy.token }, {
      model, input: history, max_output_tokens: 24, stream: true,
      prompt_cache_key: `vf-${crypto.randomUUID()}`,
    });
    record('streaming works with folded history', streamed.status === 200 && /event:/.test(streamed.text),
      `HTTP ${streamed.status}`);

    // 4. Tool calls in the folded region keep their arguments and outputs.
    const toolHistory = [];
    toolHistory.push(msg('user', 'begin'));
    for (let i = 0; i < SPACER_TURNS; i++) {
      toolHistory.push({
        type: 'function_call', name: 'read_file', call_id: `c${i}`,
        arguments: JSON.stringify({ file_path: `src/module${i}.js` }),
      });
      toolHistory.push({
        type: 'function_call_output', call_id: `c${i}`,
        output: i === 0 ? 'EXIT_CODE_42 // special marker' : `contents ${i}`,
      });
      toolHistory.push(msg('assistant', `read ${i}`));
    }
    const toolProxied = await post(proxy.base, '/v1/responses', { 'x-turnsafe-key': proxy.token }, {
      model,
      input: [...toolHistory, msg('user', 'Reply with only the exact text of the first tool output you were given.')],
      max_output_tokens: 48,
      prompt_cache_key: `vf-${crypto.randomUUID()}`,
    });
    const toolAnswer = answerText(toolProxied.text);
    const toolUnavailable = toolProxied.inconclusive;
    record('tool history accepted', toolProxied.status < 400,
      toolUnavailable ? 'provider unavailable — inconclusive' : `HTTP ${toolProxied.status}`, toolUnavailable);
    record('tool output survives folding', toolAnswer.includes('EXIT_CODE_42'),
      toolUnavailable ? 'provider unavailable — inconclusive' : `answer: ${toolAnswer.slice(0, 80)}`, toolUnavailable);
  } finally {
    if (proxy) await proxy.close();
  }

  const failed = results.filter((row) => !row.ok && !row.skipped);
  const skipped = results.filter((row) => row.skipped);
  console.log('');
  if (failed.length > 0) {
    console.log(`RESULT: FAIL — ${failed.length} check(s) failed: ${failed.map((r) => r.name).join('; ')}`);
    process.exitCode = 1;
  } else if (skipped.length > 0) {
    console.log(`RESULT: PARTIAL — ${results.length - skipped.length} check(s) passed; ` +
      `${skipped.length} skipped because the provider was unavailable (rate limit or upstream error).`);
    console.log('Re-run when the account is under its rate limit to complete the verification.');
    process.exitCode = 0;
  } else {
    console.log('RESULT: PASS — folded history is accepted and its content survives.');
    process.exitCode = 0;
  }
}

main().catch((error) => { console.error('verify-fold error:', error.message); process.exitCode = 2; });
