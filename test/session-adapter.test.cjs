'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  SessionAdapter,
  MIN_NATIVE_TURNS,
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

test('lossless: folds old turns by re-roling them, keeping every byte', () => {
  const input = conversations(200);
  const result = foldExcessModelTurns({ input }, 80, 70);
  assert.ok(result.folded > 0);
  assert.ok(result.providerTurns <= 80, `provider turns ${result.providerTurns} must stay within budget`);

  // Every assistant message is now a user message; none promoted to developer/system.
  assert.equal(result.body.input.some((item) => ['developer', 'system'].includes(item.role)), false);

  // Text is preserved verbatim, not summarized.
  const text = JSON.stringify(result.body.input);
  assert.ok(text.includes('a0'), 'oldest assistant text still present');
  assert.ok(text.includes('a199'), 'newest assistant text still present');
  assert.ok(text.includes('[earlier assistant reply]'), 'attribution marker present');

  // Ordering is preserved: the first converted item precedes the native tail.
  const firstConverted = result.body.input.findIndex((item) => JSON.stringify(item).includes('[earlier assistant reply]'));
  const firstNativeAssistant = result.body.input.findIndex((item) => item.role === 'assistant');
  assert.ok(firstConverted >= 0 && firstConverted < firstNativeAssistant);
});

test('lossless: never leaves fewer than the provider minimum of native turns', () => {
  for (const keep of [0, 1, 2, 3, 4]) {
    const result = foldExcessModelTurns({ input: conversations(60) }, keep, 70);
    assert.ok(result.providerTurns >= MIN_NATIVE_TURNS,
      `keep=${keep} produced ${result.providerTurns} native turns, below the floor of ${MIN_NATIVE_TURNS}`);
  }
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
    { type: 'function_call_output', call_id: 'c', output: 'ok' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a' }] },
  ];
  assert.equal(providerTurnCount(withTools), 2, 'assistant message + tool call');
  assert.equal(providerTurnCount([{ role: 'user', content: 'hi' }]), 0, 'user messages are free');
});

test('folding works for Chat Completions messages', () => {
  const messages = [];
  for (let i = 0; i < 120; i++) {
    messages.push({ role: 'user', content: `u${i}` });
    messages.push({ role: 'assistant', content: `a${i}` });
  }
  const result = foldExcessModelTurns({ messages });
  assert.ok(result.folded > 0);
  assert.ok(result.providerTurns <= 80);
  assert.equal(result.body.messages.some((m) => m.role === 'assistant' && m.content === 'a0'), false);
  assert.ok(JSON.stringify(result.body.messages).includes('a0'), 'old assistant text preserved');
});

test('preserves system/developer instructions and does not archive them', () => {
  const input = [{ role: 'system', content: 'SYSTEM RULE' }, ...conversations(100)];
  const result = foldExcessModelTurns({ input }, 80, 70);
  const system = result.body.input.filter((item) => item.role === 'system');
  assert.equal(system.length, 1);
  assert.equal(system[0].content, 'SYSTEM RULE');
});

test('preserves inline images in folded turns', () => {
  const input = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a1' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,SECRET_OLD' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a2' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,KEEP_NEW' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a3' }] },
  ];
  const result = foldExcessModelTurns({ input }, 4, 70);
  const text = JSON.stringify(result.body);
  assert.ok(text.includes('SECRET_OLD'), 'old inline image is preserved, not dropped');
  assert.ok(text.includes('KEEP_NEW'));
});

test('preserves images carried inside assistant content', () => {
  const input = [];
  for (let i = 0; i < 30; i++) {
    input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `u${i}` }] });
    input.push({
      type: 'message',
      role: 'assistant',
      content: [
        { type: 'output_text', text: `a${i}` },
        { type: 'input_image', image_url: `https://example.com/${i}.png` },
      ],
    });
  }
  const result = foldExcessModelTurns({ input }, 4, 70);
  const text = JSON.stringify(result.body);
  assert.ok(text.includes('https://example.com/0.png'), 'old assistant image preserved');
  assert.ok(text.includes('a0'), 'old assistant text preserved');
});

test('keeps file_id references from folded tool outputs', () => {
  const input = [
    { role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
    { type: 'function_call', name: 'open', call_id: 'c1', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c1', output: [
      { type: 'output_text', text: 'opened' },
      { type: 'input_file', file_id: 'file-abc' },
    ] },
    { role: 'user', content: [{ type: 'input_text', text: 'u2' }] },
    { role: 'assistant', content: [{ type: 'output_text', text: 'a2' }] },
    { role: 'user', content: [{ type: 'input_text', text: 'u3' }] },
    { role: 'assistant', content: [{ type: 'output_text', text: 'a3' }] },
  ];
  const result = foldExcessModelTurns({ input }, 4, 70);
  const text = JSON.stringify(result.body);
  assert.ok(text.includes('file-abc'), 'file reference preserved');
  assert.ok(text.includes('opened'), 'tool output text preserved');
});

test('keeps model-authored tool-call arguments verbatim', () => {
  const input = [];
  for (let i = 0; i < 100; i++) {
    input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `u${i}` }] });
    input.push({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: `a${i}` }],
      tool_calls: [{ id: `c${i}`, function: { name: 'run', arguments: '{"path":"src/app.js"}' } }],
    });
  }
  const result = foldExcessModelTurns({ input });
  const text = JSON.stringify(result.body);
  assert.ok(text.includes('src/app.js'), 'tool arguments preserved verbatim');
  assert.ok(text.includes('earlier tool call: run'));
});

test('preserves Responses tool outputs from structured output arrays', () => {
  const input = [
    { role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
    { type: 'function_call', name: 'shell', call_id: 'c1', arguments: '{"cmd":"ls"}' },
    { type: 'function_call_output', call_id: 'c1', output: [{ type: 'output_text', text: 'RESULT_TEXT' }] },
  ];
  for (let i = 0; i < 20; i++) {
    input.push({ role: 'user', content: [{ type: 'input_text', text: `u${i}` }] });
    input.push({ role: 'assistant', content: [{ type: 'output_text', text: `a${i}` }] });
  }
  const result = foldExcessModelTurns({ input }, 4, 70);
  assert.ok(result.folded > 0, 'folding must trigger for this fixture');
  // Read the converted text directly; JSON.stringify would escape the quotes.
  const convertedText = result.body.input
    .flatMap((item) => (Array.isArray(item.content) ? item.content.map((part) => part.text || '') : []))
    .join('\n');
  assert.ok(convertedText.includes('RESULT_TEXT'), 'structured tool output text preserved');
  assert.ok(convertedText.includes('{"cmd":"ls"}'), 'tool arguments preserved verbatim');
});

test('treats plain string items as user messages', () => {
  const input = ['first', { role: 'assistant', content: 'a1' }, 'second', { role: 'assistant', content: 'a2' }, 'third'];
  const result = foldExcessModelTurns({ input }, 4, 70);
  // Both assistant turns are converted; the strings stay strings.
  assert.equal(result.providerTurns, 0 + providerTurnCount(result.body.input));
  assert.ok(result.body.input.includes('first'), 'string item preserved');
  assert.equal(result.body.input.some((item) => ['developer', 'system'].includes(item.role)), false);
});

test('marks encrypted reasoning that cannot be replayed after conversion', () => {
  const input = [
    { role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
    { type: 'reasoning', encrypted_content: 'OPAQUE' },
    { role: 'assistant', content: [{ type: 'output_text', text: 'a1' }] },
  ];
  for (let i = 0; i < 20; i++) {
    input.push({ role: 'user', content: [{ type: 'input_text', text: `u${i}` }] });
    input.push({ role: 'assistant', content: [{ type: 'output_text', text: `a${i}` }] });
  }
  const result = foldExcessModelTurns({ input }, 4, 70);
  assert.ok(result.folded > 0, 'folding must trigger for this fixture');
  const text = JSON.stringify(result.body);
  assert.equal(text.includes('OPAQUE'), false, 'opaque payload not replayed');
  assert.ok(text.includes('encrypted payload cannot be replayed'), 'omission is explicit');
});

test('keeps reasoning summaries from folded turns', () => {
  const input = [];
  for (let i = 0; i < 40; i++) {
    input.push({ role: 'user', content: [{ type: 'input_text', text: `u${i}` }] });
    input.push({ type: 'reasoning', summary: [{ type: 'summary_text', text: `REASONING_${i}` }] });
    input.push({ role: 'assistant', content: [{ type: 'output_text', text: `a${i}` }] });
  }
  const result = foldExcessModelTurns({ input }, 4, 70);
  const text = JSON.stringify(result.body);
  assert.ok(text.includes('REASONING_0'), 'oldest reasoning summary preserved');
  assert.ok(text.includes('[earlier reasoning summary]'));
});

test('preserves unknown item types instead of dropping them', () => {
  const input = [
    { type: 'brand_new_type', foo: 'UNKNOWN_FIELD_VALUE' },
    { role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
  ];
  for (let i = 0; i < 30; i++) {
    input.push({ role: 'user', content: [{ type: 'input_text', text: `u${i}` }] });
    input.push({ role: 'assistant', content: [{ type: 'output_text', text: `a${i}` }] });
  }
  const result = foldExcessModelTurns({ input }, 4, 70);
  assert.ok(JSON.stringify(result.body.input).includes('UNKNOWN_FIELD_VALUE'),
    'a forward-compatible item type must not be silently dropped');
});

test('preserves message metadata and annotations as text', () => {
  const input = [
    { role: 'assistant', content: [{ type: 'output_text', text: 'hi', annotations: [{ url: 'https://cite.example' }] }], metadata: { trace_id: 'TRACE_ABC' } },
    { role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
  ];
  for (let i = 0; i < 30; i++) {
    input.push({ role: 'user', content: [{ type: 'input_text', text: `u${i}` }] });
    input.push({ role: 'assistant', content: [{ type: 'output_text', text: `a${i}` }] });
  }
  const result = foldExcessModelTurns({ input }, 4, 70);
  const text = JSON.stringify(result.body.input);
  assert.ok(text.includes('TRACE_ABC'), 'metadata preserved');
  assert.ok(text.includes('cite.example'), 'annotations preserved');
});

test('compact style still merges into one archive message', () => {
  const result = foldExcessModelTurns({ input: conversations(200) }, 80, 70, 'compact');
  assert.ok(result.folded > 0);
  assert.ok(result.providerTurns <= 80);
  const archived = result.body.input.filter((item) => JSON.stringify(item).includes('Earlier conversation archive'));
  assert.equal(archived.length, 1, 'compact merges into a single archive message');
  assert.equal(archived[0].role, 'user');
});

test('compact style also respects the native floor', () => {
  for (const keep of [0, 2]) {
    const result = foldExcessModelTurns({ input: conversations(60) }, keep, 70, 'compact');
    assert.ok(result.providerTurns >= MIN_NATIVE_TURNS);
  }
});

test('state growth is bounded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnsafe-'));
  const adapter = new SessionAdapter({ stateFile: path.join(dir, 'state.json'), maxEntries: 3 });
  for (let i = 0; i < 10; i++) adapter.prepare(`s${i}`);
  assert.ok(adapter.sessions.size <= 3);
  fs.rmSync(dir, { recursive: true, force: true });
});
