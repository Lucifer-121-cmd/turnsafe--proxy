'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { createProxy } = require('../src/proxy.cjs');

const LOCAL_KEY = 'local-test-key-'.padEnd(40, 'a');
const UPSTREAM_KEY = 'upstream-test-key';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => { if (server.listening) server.close(() => resolve()); else resolve(); });
}

function makeConfig(upstreamPort, dir, overrides = {}) {
  return {
    host: '127.0.0.1',
    token: LOCAL_KEY,
    upstreamApiKey: UPSTREAM_KEY,
    upstream: new URL(`http://127.0.0.1:${upstreamPort}/v1/`),
    dataDir: dir,
    stateFile: path.join(dir, 'state.json'),
    maxBodyBytes: 16_384,
    maxErrorBytes: 4096,
    keepTurns: 80,
    modelFoldChunk: 70,
    rotateAfterRequests: 95,
    maxSessionRetries: 2,
    maxTransientRetries: 0,
    connectTimeoutMs: 2000,
    headersTimeoutMs: 5000,
    idleTimeoutMs: 5000,
    totalTimeoutMs: 10_000,
    ...overrides,
  };
}

async function startPair(t, upstreamHandler, overrides) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnsafe-proxy-'));
  const upstream = http.createServer(upstreamHandler);
  const upstreamPort = await listen(upstream);
  const proxy = createProxy(makeConfig(upstreamPort, dir, overrides));
  const proxyPort = await listen(proxy);
  t.after(async () => {
    await close(proxy);
    await close(upstream);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { proxyPort, upstreamPort, dir };
}

function post(port, pathname, body, headers = {}) {
  return fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: 'POST',
    headers: { 'x-turnsafe-key': LOCAL_KEY, 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('requires the local proxy key', async (t) => {
  const { proxyPort } = await startPair(t, (req, res) => res.end('{}'));
  const response = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, { method: 'POST', body: '{}' });
  assert.equal(response.status, 401);
  const wrong = await post(proxyPort, '/v1/responses', {}, { 'x-turnsafe-key': 'b'.repeat(40) });
  assert.equal(wrong.status, 401);
});

test('rejects unsupported paths, query strings and methods', async (t) => {
  const { proxyPort } = await startPair(t, (req, res) => res.end('{}'));
  assert.equal((await post(proxyPort, '/v1/unknown', {})).status, 404);
  assert.equal((await post(proxyPort, '/v1/responses?x=1', {})).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${proxyPort}/v1/models`, { method: 'POST', headers: { 'x-turnsafe-key': LOCAL_KEY } })).status, 405);
});

test('forwards only allowlisted headers and injects the upstream key', async (t) => {
  const seen = [];
  const { proxyPort } = await startPair(t, (req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"ok":true}\n\ndata: [DONE]\n\n');
  });
  const response = await post(proxyPort, '/v1/responses', {
    model: 'test', prompt_cache_key: 'sess-1', input: [{ role: 'user', content: 'hello' }],
  }, { authorization: 'Bearer attacker', cookie: 'session=secret', 'x-9r-cli-token': 'anything' });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /\[DONE\]/);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].authorization, `Bearer ${UPSTREAM_KEY}`);
  assert.equal(seen[0].cookie, undefined);
  assert.equal(seen[0]['x-9r-cli-token'], undefined);
  assert.equal(seen[0]['x-turnsafe-key'], undefined);
});

test('rejects oversized bodies with 413', async (t) => {
  const { proxyPort } = await startPair(t, (req, res) => res.end('{}'));
  const response = await post(proxyPort, '/v1/responses', JSON.stringify({ padding: 'x'.repeat(40_000) }));
  assert.equal(response.status, 413);
});

test('rejects malformed JSON', async (t) => {
  const { proxyPort } = await startPair(t, (req, res) => res.end('{}'));
  const response = await post(proxyPort, '/v1/responses', 'not-json');
  assert.equal(response.status, 400);
});

test('rotates the session key after a recognized session limit', async (t) => {
  const seen = [];
  const { proxyPort } = await startPair(t, (req, res) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => {
      const body = JSON.parse(data);
      seen.push(body.prompt_cache_key);
      if (seen.length === 1) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'session_request_limit_exceeded', message: 'This session has reached the limit of 100 requests.' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  const response = await post(proxyPort, '/v1/responses', {
    model: 'test', prompt_cache_key: 'exhausted', input: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(response.status, 200);
  assert.equal(seen.length, 2);
  assert.equal(seen[0], 'exhausted');
  assert.notEqual(seen[1], 'exhausted');
});

test('folds history after a recognized model-turn limit', async (t) => {
  const seen = [];
  const input = [];
  for (let i = 0; i < 12; i++) {
    input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `u${i}` }] });
    input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `a${i}` }] });
  }
  input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'final' }] });
  const { proxyPort } = await startPair(t, (req, res) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => {
      const body = JSON.parse(data);
      seen.push(body);
      if (seen.length === 1) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'session_turn_limit_exceeded', message: 'This conversation has reached 5 model turns.' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  const response = await post(proxyPort, '/v1/responses', { model: 'test', prompt_cache_key: 'turns', input });
  assert.equal(response.status, 200);
  assert.equal(seen.length, 2);
  const folded = JSON.stringify(seen[1]);
  // Lossless fold: old assistant turns become user messages carrying their text.
  assert.equal(folded.includes('[earlier assistant reply]'), true);
  assert.equal(folded.includes('a0'), true, 'oldest assistant text preserved');
  assert.ok(seen[1].input.filter((item) => item.role === 'assistant').length < 12, 'native turns reduced');
  assert.equal(seen[1].input.some((item) => ['developer', 'system'].includes(item.role)), false);
});

test('retries a transient upstream_error before giving up', async (t) => {
  let calls = 0;
  const { proxyPort } = await startPair(t, (req, res) => {
    calls++;
    req.resume();
    if (calls === 1) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Upstream request failed', type: 'upstream_error' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  }, { maxTransientRetries: 2 });
  const response = await post(proxyPort, '/v1/responses', { model: 'test', input: [] });
  assert.equal(response.status, 200);
  assert.equal(calls, 2, 'one transient failure should be retried once');
});

test('does not retry when transient retries are disabled', async (t) => {
  let calls = 0;
  const { proxyPort } = await startPair(t, (req, res) => {
    calls++;
    req.resume();
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Upstream request failed', type: 'upstream_error' } }));
  }, { maxTransientRetries: 0 });
  const response = await post(proxyPort, '/v1/responses', { model: 'test', input: [] });
  assert.equal(response.status, 400);
  assert.equal(calls, 1);
});

test('does not retry a genuine bad-request error', async (t) => {
  let calls = 0;
  const { proxyPort } = await startPair(t, (req, res) => {
    calls++;
    req.resume();
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'invalid_parameter', message: 'bad param' } }));
  }, { maxTransientRetries: 2 });
  const response = await post(proxyPort, '/v1/responses', { model: 'test', input: [] });
  assert.equal(response.status, 400);
  assert.equal(calls, 1, 'a real 400 must not be retried');
});

test('passes through non-limit errors untouched', async (t) => {
  const { proxyPort } = await startPair(t, (req, res) => {
    req.resume();
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'invalid_parameter', message: 'bad param' } }));
  });
  const response = await post(proxyPort, '/v1/responses', { model: 'test', input: [] });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /invalid_parameter/);
});

test('streams chat completions responses', async (t) => {
  const seen = [];
  const { proxyPort } = await startPair(t, (req, res) => {
    seen.push(req.url);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[]}\n\ndata: [DONE]\n\n');
  });
  const response = await post(proxyPort, '/v1/chat/completions', { model: 'test', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /\[DONE\]/);
  assert.deepEqual(seen, ['/v1/chat/completions']);
});

test('returns 502 when the upstream is unreachable', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnsafe-proxy-'));
  const proxy = createProxy(makeConfig(1, dir, { connectTimeoutMs: 500 }));
  const proxyPort = await listen(proxy);
  t.after(async () => { await close(proxy); fs.rmSync(dir, { recursive: true, force: true }); });
  const response = await post(proxyPort, '/v1/responses', { model: 'test' });
  assert.equal(response.status, 502);
});

test('client identity can be overridden for providers that require it', async (t) => {
  const seen = [];
  const { proxyPort } = await startPair(t, (req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  }, { clientUserAgent: 'codex_cli_rs/0.118.0', clientOriginator: 'codex_cli_rs' });
  await post(proxyPort, '/v1/responses', { model: 'test', input: [] }, { 'user-agent': 'node' });
  assert.equal(seen[0]['user-agent'], 'codex_cli_rs/0.118.0');
  assert.equal(seen[0].originator, 'codex_cli_rs');
});

test('accepts the local key as an OpenAI-style bearer token', async (t) => {
  const seen = [];
  const { proxyPort } = await startPair(t, (req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  // Drop-in OpenAI client: Authorization: Bearer <local key>, no custom header.
  const response = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${LOCAL_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'test', input: [] }),
  });
  assert.equal(response.status, 200);
  assert.equal(seen[0].authorization, `Bearer ${UPSTREAM_KEY}`);
  const viaApiKey = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
    method: 'POST',
    headers: { 'x-api-key': LOCAL_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'test', input: [] }),
  });
  assert.equal(viaApiKey.status, 200);
  const wrong = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
    method: 'POST',
    headers: { authorization: 'Bearer not-the-right-key', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'test', input: [] }),
  });
  assert.equal(wrong.status, 401);
});

test('GET /v1/models is proxied with the local key', async (t) => {
  const seen = [];
  const { proxyPort } = await startPair(t, (req, res) => {
    seen.push({ method: req.method, url: req.url });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"object":"list","data":[]}');
  });
  const unauthorized = await fetch(`http://127.0.0.1:${proxyPort}/v1/models`);
  assert.equal(unauthorized.status, 401);
  const response = await fetch(`http://127.0.0.1:${proxyPort}/v1/models`, {
    headers: { authorization: `Bearer ${LOCAL_KEY}` },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(seen, [{ method: 'GET', url: '/v1/models' }]);
});

test('health endpoint is reachable without a key', async (t) => {
  const { proxyPort } = await startPair(t, (req, res) => res.end('{}'));
  const response = await fetch(`http://127.0.0.1:${proxyPort}/health`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
});

test('recovers a session limit reported inside an HTTP 200 event stream', async (t) => {
  const seen = [];
  const { proxyPort } = await startPair(t, (req, res) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => {
      const body = JSON.parse(data);
      seen.push(body.prompt_cache_key);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (seen.length === 1) {
        res.end('event: error\ndata: {"type":"error","error":{"code":"session_request_limit_exceeded","message":"This session has reached the limit of 100 requests."}}\n\n');
        return;
      }
      res.end('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n');
    });
  });
  const response = await post(proxyPort, '/v1/responses', {
    model: 'test', prompt_cache_key: 'sse-exhausted', stream: true, input: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /\[DONE\]/);
  assert.equal(seen.length, 2);
  assert.notEqual(seen[1], 'sse-exhausted');
});

test('replays a healthy event stream intact', async (t) => {
  const frames = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: {"choices":[{"delta":{"content":" world"}}]}\n\ndata: [DONE]\n\n';
  const { proxyPort } = await startPair(t, (req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frames);
  });
  const response = await post(proxyPort, '/v1/chat/completions', { model: 'test', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(await response.text(), frames);
});

test('passes through upstream error events that are not limit errors', async (t) => {
  const frames = 'event: error\ndata: {"type":"error","error":{"code":"invalid_request","message":"bad input"}}\n\n';
  let calls = 0;
  const { proxyPort } = await startPair(t, (req, res) => {
    calls++;
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frames);
  });
  const response = await post(proxyPort, '/v1/responses', { model: 'test', stream: true, input: [{ role: 'user', content: 'hi' }] });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), frames);
  assert.equal(calls, 1);
});

test('passes through successful streams whose text mentions "error"', async (t) => {
  const frames = 'data: {"choices":[{"delta":{"content":"error handling tips"}}]}\n\ndata: [DONE]\n\n';
  let calls = 0;
  const { proxyPort } = await startPair(t, (req, res) => {
    calls++;
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frames);
  });
  const response = await post(proxyPort, '/v1/chat/completions', { model: 'test', stream: true, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(await response.text(), frames);
  assert.equal(calls, 1);
});

test('stops after the bounded recovery budget instead of looping', async (t) => {
  let calls = 0;
  const { proxyPort } = await startPair(t, (req, res) => {
    calls++;
    req.resume();
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'session_request_limit_exceeded', message: 'limit' } }));
  });
  const response = await post(proxyPort, '/v1/responses', { model: 'test', prompt_cache_key: 'loop', input: [] });
  assert.equal(response.status, 400);
  assert.equal(calls, 3);
});

test('falls back to user-turn folding when model folding cannot help', async (t) => {
  const seen = [];
  const { proxyPort } = await startPair(t, (req, res) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => {
      const body = JSON.parse(data);
      seen.push(body.input);
      if (seen.length === 1) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'session_turn_limit_exceeded', message: '已满 5 轮，请新开会话。' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  const input = [];
  for (let i = 0; i < 6; i++) input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `u${i}` }] });
  const response = await post(proxyPort, '/v1/responses', { model: 'test', prompt_cache_key: 'user-turns', input });
  assert.equal(response.status, 200);
  assert.equal(seen.length, 2);
  const nativeUsers = seen[1].filter((item) => item.role === 'user' && typeof item.content === 'object');
  assert.ok(nativeUsers.length <= 5);
  assert.equal(JSON.stringify(seen[1]).includes('Earlier conversation archive'), true);
});
