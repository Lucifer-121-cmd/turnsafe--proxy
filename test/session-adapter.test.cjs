'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  SessionAdapter,
  providerTurnCount,
  foldExcessModelTurns,
  foldExcessUserTurns,
  countModelTurns,
  safeSessionKey,
  readRequestKey,
  synthesizeSessionKey,
} = require('../src/session-adapter.cjs');

test('folds older user messages while keeping the latest ones native', () => {
  const input = [];
  for (let i = 0; i < 6; i++) input.push({ role: 'user', content: `u${i}` });
  const result = foldExcessUserTurns({ input }, 3);
  assert.equal(result.folded, 3);
  assert.equal(result.remaining, 3);
  assert.equal(result.body.input.filter((item) => typeof item.content === 'string' && /^u[0-9]$/.test(item.content)).length, 3);
  const archive = result.body.input.find((item) => JSON.stringify(item).includes('Earlier conversation archive'));
  assert.ok(archive);
  assert.equal(archive.role, 'user');
  assert.equal(result.body.input.some((item) => ['developer', 'system'].includes(item.role)), false);
  assert.equal(result.body.input.filter((item) => typeof item.content === 'string' && /^u[0-9]$/.test(item.content)).length, 3);
});

test('synthesizes a stable session key from the first user message', () => {
  const first = { input: [{ role: 'user', content: [{ type: 'input_text', text: 'build a parser' }] }, { role: 'assistant', content: 'ok' }] };
  const later = { input: [...first.input, { role: 'user', content: 'now add tests' }, { role: 'assistant', content: 'done' }] };
  const a = synthesizeSessionKey(first);
  const b = synthesizeSessionKey(later);
  assert.ok(a && a.startsWith('ts-synth-'));
  assert.equal(a, b);
  assert.notEqual(synthesizeSessionKey({ input: [{ role: 'user', content: 'different' }] }), a);
});

test('synthesized keys still drive rotation for clients without session ids', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnsafe-'));
  const adapter = new SessionAdapter({ stateFile: path.join(dir, 'state.json'), rotateAfter: 2 });
  const key = synthesizeSessionKey({ input: [{ role: 'user', content: 'hello' }] });
  const first = adapter.prepare(key);
  const second = adapter.prepare(key);
  const third = adapter.prepare(key);
  assert.equal(first.bodyKey, key);
  assert.equal(second.bodyKey, key);
  assert.notEqual(third.bodyKey, key);
  fs.rmSync(dir, { recursive: true, force: true });
});

function conversations(n) {
  const input = [];
  for (let i = 0; i < n; i++) {
    input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `u${i}` }] });
    input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `a${i}` }] });
  }
  return input;
}

test('rejects prototype-sensitive session keys', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) assert.equal(safeSessionKey(key), false);
  assert.equal(safeSessionKey('normal-session'), true);
});

test('does not mutate Object.prototype via a hostile session key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnsafe-'));
  const adapter = new SessionAdapter({ stateFile: path.join(dir, 'state.json') });
  assert.equal(Object.hasOwn(Object.prototype, 'count'), false);
  const ctx = adapter.prepare('__proto__');
  assert.equal(ctx.tracked, false);
  assert.equal(Object.hasOwn(Object.prototype, 'count'), false);
  assert.equal(Object.hasOwn(Object.prototype, 'updatedAt'), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('rotates after 95 counted requests, not before', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnsafe-'));
  const adapter = new SessionAdapter({ stateFile: path.join(dir, 'state.json'), rotateAfter: 95 });
  let key = null;
  for (let i = 0; i < 95; i++) key = adapter.prepare('session').bodyKey;
  assert.equal(key, 'session');
  assert.notEqual(adapter.prepare('session').bodyKey, 'session');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('persists state with restrictive permissions and reloads it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnsafe-'));
  const stateFile = path.join(dir, 'state.json');
  const first = new SessionAdapter({ stateFile, rotateAfter: 2 });
  first.prepare('s');
  first.prepare('s');
  const rotated = first.prepare('s');
  assert.equal(first.sessions.size, 1);
  if (process.platform !== 'win32') assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
  const second = new SessionAdapter({ stateFile, rotateAfter: 2 });
  assert.equal(second.prepare('s').bodyKey, rotated.bodyKey);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('reads session identity from body and headers without trusting reserved keys', () => {
  assert.equal(readRequestKey({ prompt_cache_key: 'abc' }, {}), 'abc');
  assert.equal(readRequestKey({}, { 'x-session-id': 'hdr' }), 'hdr');
  assert.equal(readRequestKey({}, { prompt_cache_key: '__proto__' }), '__proto__');
  assert.equal(safeSessionKey(readRequestKey({}, { prompt_cache_key: '__proto__' })), false);
});

test('folds older turns into one user-role archive and keeps a native tail', () => {
  const result = foldExcessModelTurns({ input: conversations(200) }, 80, 70);
  assert.ok(result.folded > 0);
  assert.ok(result.providerTurns <= 80, `provider turns ${result.providerTurns} must stay within budget`);
  const archived = result.body.input.filter((item) => JSON.stringify(item).includes('Earlier conversation archive'));
  assert.equal(archived.length, 1, 'archive must be merged into a single message');
  assert.equal(archived[0].role, 'user');
  assert.equal(result.body.input.some((item) => ['developer', 'system'].includes(item.role)), false);
  assert.equal(countModelTurns(result.body.input), result.remaining);
});

test('leaves history untouched while within budget', () => {
  const input = conversations(40);
  const result = foldExcessModelTurns({ input }, 80, 70);
  assert.equal(result.folded, 0);
  assert.equal(result.body.input, input);
});

test('provider turn count matches the observed provider rule', () => {
  const simple = conversations(10);           // 10 assistant messages
  assert.equal(providerTurnCount(simple), 10);
  const withTools = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u' }] },
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 't' }] },
    { type: 'function_call', name: 'shell', call_id: 'c', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c', output: [{ type: 'output_text', text: 'ok' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a' }] },
  ];
  assert.equal(providerTurnCount(withTools), 2, 'assistant message + tool call');
  assert.equal(providerTurnCount([{ role: 'user', content: 'hi' }]), 0, 'user messages are free');
});

test('folds to the minimum when the budget is zero', () => {
  const result = foldExcessModelTurns({ input: conversations(50) }, 0, 70);
  assert.ok(result.providerTurns <= 1, 'only the final exchange may stay native');
  assert.ok(result.body.input.filter((i) => i.role === 'assistant').length <= 1);
  assert.equal(result.body.input.some((item) => JSON.stringify(item).includes('Earlier conversation archive')), true);
});

test('folding works for Chat Completions messages', () => {
  const messages = [];
  for (let i = 0; i < 91; i++) {
    messages.push({ role: 'user', content: `u${i}` });
    messages.push({ role: 'assistant', content: `a${i}` });
  }
  const result = foldExcessModelTurns({ messages });
  assert.ok(result.folded > 0);
  assert.ok(result.providerTurns <= 80);
  const archived = result.body.messages.filter((item) => typeof item.content === 'string' && item.content.includes('Earlier conversation archive'));
  assert.ok(archived.length > 0);
  assert.ok(archived.every((item) => item.role === 'user'));
});

test('preserves system/developer instructions and does not archive them', () => {
  const input = [{ role: 'system', content: 'SYSTEM RULE' }, ...conversations(100)];
  const result = foldExcessModelTurns({ input }, 80, 70);
  const system = result.body.input.filter((item) => item.role === 'system');
  assert.equal(system.length, 1);
  assert.equal(system[0].content, 'SYSTEM RULE');
});

test('replaces inline image bytes with retained references', () => {
  const input = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a1' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,SECRET_OLD' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/old.png' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a2' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,KEEP_NEW' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a3' }] },
  ];
  const result = foldExcessModelTurns({ input }, 1, 70);
  const text = JSON.stringify(result.body);
  assert.equal(text.includes('SECRET_OLD'), false);
  assert.equal(text.includes('omitted from older turn'), true);
  assert.equal(text.includes('https://example.com/old.png'), true);
  assert.equal(text.includes('KEEP_NEW'), true);
});

test('keeps provider-resolvable file references while dropping inline file data', () => {
  const input = [
    { role: 'user', content: [{ type: 'input_file', file_id: 'file-abc' }] },
    { role: 'user', content: [{ type: 'input_file', file_data: 'data:application/pdf;base64,SECRET_PDF' }] },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' },
    { role: 'assistant', content: 'a2' },
  ];
  const result = foldExcessModelTurns({ input }, 1, 70);
  const text = JSON.stringify(result.body);
  assert.equal(text.includes('SECRET_PDF'), false);
  assert.equal(text.includes('file-abc'), true);
});

test('keeps model-authored tool-call arguments in the archive', () => {
  const input = [];
  for (let i = 0; i < 91; i++) {
    input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `u${i}` }] });
    input.push({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: `a${i}` }],
      tool_calls: [{ id: `c${i}`, function: { name: 'run', arguments: '{"path":"src/app.js"}' } }],
    });
  }
  const result = foldExcessModelTurns({ input });
  const archived = result.body.input.filter((item) => JSON.stringify(item).includes('Earlier conversation archive'));
  assert.ok(archived.length > 0);
  assert.equal(archived.some((item) => JSON.stringify(item).includes('src/app.js')), true);
  assert.equal(archived.some((item) => JSON.stringify(item).includes('Archived tool call: run')), true);
});

test('archives Responses tool outputs from structured output arrays', () => {
  const input = [
    { role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
    { type: 'function_call', name: 'shell', call_id: 'c1', arguments: '{"cmd":"ls"}' },
    { type: 'function_call_output', call_id: 'c1', output: [{ type: 'output_text', text: 'RESULT_TEXT' }] },
    { role: 'user', content: [{ type: 'input_text', text: 'u2' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a2' }] },
    { role: 'user', content: [{ type: 'input_text', text: 'u3' }] },
  ];
  const result = foldExcessModelTurns({ input }, 0, 70);
  const text = JSON.stringify(result.body);
  assert.equal(text.includes('RESULT_TEXT'), true);
  assert.equal(text.includes('cmd'), true);
});

test('treats plain string items as user messages', () => {
  const input = ['first', { role: 'assistant', content: 'a1' }, 'second', { role: 'assistant', content: 'a2' }, 'third'];
  const result = foldExcessModelTurns({ input }, 0, 70);
  assert.ok(result.folded >= 1);
  assert.equal(JSON.stringify(result.body).includes('Earlier conversation archive'), true);
  assert.equal(result.body.input.some((item) => ['developer', 'system'].includes(item.role)), false);
});

test('marks dropped encrypted reasoning', () => {
  const input = [
    { role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
    { type: 'reasoning', encrypted_content: 'OPAQUE' },
    { role: 'assistant', content: [{ type: 'output_text', text: 'a1' }] },
    { role: 'user', content: [{ type: 'input_text', text: 'u2' }] },
    { role: 'assistant', content: [{ type: 'output_text', text: 'a2' }] },
  ];
  const result = foldExcessModelTurns({ input }, 1, 70);
  const text = JSON.stringify(result.body);
  assert.equal(text.includes('OPAQUE'), false);
  assert.equal(text.includes('encrypted reasoning omitted'), true);
});

test('state growth is bounded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnsafe-'));
  const adapter = new SessionAdapter({ stateFile: path.join(dir, 'state.json'), maxEntries: 3 });
  for (let i = 0; i < 10; i++) adapter.prepare(`s${i}`);
  assert.ok(adapter.sessions.size <= 3);
  fs.rmSync(dir, { recursive: true, force: true });
});
