'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { routeClass, authorizeRequest, tokenEqual } = require('../src/admin-gate.cjs');

test('dangerous management routes fail closed', () => {
  assert.equal(routeClass('/api/settings/database'), 'dangerous');
  const decision = authorizeRequest({ url: '/api/settings/database', headers: { 'x-turnsafe-admin-key': 'x'.repeat(40) } }, {
    adminKey: 'a'.repeat(40), dangerousKey: 'd'.repeat(40),
  });
  assert.equal(decision.allowed, false);
  assert.equal(decision.status, 404);
});

test('admin routes require independent token', () => {
  const req = { url: '/dashboard', headers: {} };
  assert.equal(authorizeRequest(req, { adminKey: 'a'.repeat(40), dangerousKey: 'd'.repeat(40) }).status, 401);
  assert.equal(authorizeRequest({ ...req, headers: { 'x-turnsafe-admin-key': 'a'.repeat(40) } }, { adminKey: 'a'.repeat(40), dangerousKey: 'd'.repeat(40) }).allowed, true);
});

test('token comparison rejects empty/short/mismatched values', () => {
  assert.equal(tokenEqual('', 'a'.repeat(40)), false);
  assert.equal(tokenEqual('short', 'short'), false);
  assert.equal(tokenEqual('a'.repeat(40), 'b'.repeat(40)), false);
});

test('route-policy extensions classify additional prefixes as dangerous', () => {
  assert.equal(routeClass('/api/custom/exec'), 'admin');
  assert.equal(routeClass('/api/custom/exec', ['/api/custom/exec']), 'dangerous');
  assert.equal(routeClass('/api/health', ['/api/health']), 'public');
});
