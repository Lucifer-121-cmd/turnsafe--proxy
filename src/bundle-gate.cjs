'use strict';

// Authentication/authorization front-end for a bundled 9Router instance.
//
// It is a separate process that listens on its own loopback port and forwards
// to the bundled server. Nothing in the bundled (minified) application is
// patched. Client-supplied local-trust headers are stripped so the bundled
// presence-only checks cannot be spoofed through this gate.

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const net = require('node:net');
const crypto = require('node:crypto');
const { createAdminGate, authorizeRequest, routeClass } = require('./admin-gate.cjs');

const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te',
  'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
]);
const STRIP_REQUEST_HEADERS = new Set([
  'x-turnsafe-admin-key', 'x-turnsafe-dangerous-key', 'x-turnsafe-key',
  'x-9r-cli-token', 'x-9r-real-ip', 'x-9r-peer-token', 'x-forwarded-for', 'x-real-ip',
]);
const MAX_BODY = 96 * 1024 * 1024;

function tokenEqual(a, b) {
  const aa = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return aa.length >= 32 && aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function parseCookies(header) {
  const out = Object.create(null);
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    out[name] = part.slice(index + 1).trim();
  }
  return out;
}

function isLoopbackHost(host) {
  if (host === 'localhost') return true;
  const family = net.isIP(host);
  return (family === 4 && host.startsWith('127.')) || host === '::1';
}

function forward(req, res, target, adminDecision) {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    if (HOP_HEADERS.has(lower) || STRIP_REQUEST_HEADERS.has(lower)) continue;
    headers[name] = value;
  }
  const transport = target.protocol === 'https:' ? https : http;
  const upstream = transport.request({
    host: target.hostname,
    port: target.port,
    method: req.method,
    path: req.url,
    headers,
    rejectUnauthorized: process.env.TURNSAFE_BUNDLE_INSECURE_TLS === '1' ? false : true,
  }, (upstreamRes) => {
    const out = {};
    for (const [name, value] of Object.entries(upstreamRes.headers)) {
      if (value === undefined || HOP_HEADERS.has(name.toLowerCase())) continue;
      out[name] = value;
    }
    res.writeHead(upstreamRes.statusCode || 502, out);
    upstreamRes.pipe(res);
  });
  upstream.setTimeout(300_000, () => upstream.destroy(new Error('Bundle upstream timeout')));
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Bundled service unavailable' } }));
  });
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY) { upstream.destroy(); req.destroy(); if (!res.headersSent) res.writeHead(413).end(); }
  });
  req.pipe(upstream);
}

function createGateServer(handler) {
  const cert = process.env.TURNSAFE_GATE_CERT;
  const key = process.env.TURNSAFE_GATE_KEY;
  if (cert && key) {
    return https.createServer({
      cert: fs.readFileSync(cert),
      key: fs.readFileSync(key),
      minVersion: 'TLSv1.2',
    }, handler);
  }
  if (cert || key) throw new Error('Set both TURNSAFE_GATE_CERT and TURNSAFE_GATE_KEY, or neither');
  return http.createServer(handler);
}

function createBundleGate({
  target = new URL(process.env.TURNSAFE_BUNDLE_TARGET || 'http://127.0.0.1:20128'),
  gate = createAdminGate(),
} = {}) {
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error('Bundle target must be HTTP(S)');
  if (!isLoopbackHost(target.hostname) && process.env.TURNSAFE_ALLOW_REMOTE_TARGET !== '1') {
    throw new Error('Bundle target must be loopback unless TURNSAFE_ALLOW_REMOTE_TARGET=1');
  }

  return createGateServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    // Unlock: exchange the admin header for a same-site cookie so browser
    // navigation to the dashboard can be authenticated.
    if (req.method === 'POST' && url.pathname === '/turnsafe-unlock') {
      if (!tokenEqual(req.headers['x-turnsafe-admin-key'], gate.adminKey)) {
        res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ error: { message: 'admin-authentication-required' } }));
        return;
      }
      res.writeHead(204, {
        'set-cookie': `turnsafe_admin=${gate.adminKey}; HttpOnly; SameSite=Strict; Path=/`,
        'cache-control': 'no-store',
      });
      res.end();
      return;
    }

    const cookies = parseCookies(req.headers.cookie);
    const adminHeader = req.headers['x-turnsafe-admin-key'] || cookies.turnsafe_admin;
    const decision = authorizeRequest({ url: req.url, headers: { 'x-turnsafe-admin-key': adminHeader } }, gate);
    if (!decision.allowed) {
      const status = decision.status || 401;
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: { message: decision.reason } }));
      return;
    }
    forward(req, res, target, { authenticated: true, routeKind: routeClass(url.pathname) });
  });
}

if (require.main === module) {
  let gate;
  try { gate = createBundleGate(); }
  catch (error) { console.error(`TurnSafe bundle gate configuration error: ${error.message}`); process.exit(2); }
  const port = Number(process.env.TURNSAFE_GATE_PORT || 20129);
  const host = process.env.TURNSAFE_GATE_HOST || '127.0.0.1';
  if (!isLoopbackHost(host) && process.env.TURNSAFE_ALLOW_REMOTE !== '1') {
    console.error('Non-loopback gate bind requires TURNSAFE_ALLOW_REMOTE=1');
    process.exit(2);
  }
  gate.listen(port, host, () => console.log(`TurnSafe bundle gate listening at http://${host}:${port}`));
  const stop = () => gate.close(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

module.exports = { createBundleGate, parseCookies, tokenEqual };
