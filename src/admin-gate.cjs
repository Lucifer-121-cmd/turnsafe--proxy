'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SAFE_PUBLIC_PATHS = new Set(['/api/health', '/v1/responses', '/v1/chat/completions']);
const DASHBOARD_PREFIX = '/dashboard';
const DANGEROUS_PREFIXES = [
  '/api/settings/database', '/api/keys', '/api/auth/reset-password', '/api/settings',
  '/api/tunnel', '/api/tailscale', '/api/mcp', '/api/version/update', '/api/version/shutdown',
  '/api/pxpipe', '/api/cli-tools/antigravity-mitm', '/api/headroom', '/api/translator',
];

function tokenEqual(provided, expected) {
  const a = Buffer.from(String(provided || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length >= 32 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readToken(name, minLength = 32) {
  const token = process.env[name] || '';
  if (token.length < minLength) return null;
  return token;
}

function isDashboard(pathname) {
  return pathname === DASHBOARD_PREFIX || pathname.startsWith(`${DASHBOARD_PREFIX}/`);
}

function isDangerous(pathname, extra = []) {
  for (const prefix of DANGEROUS_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return true;
  }
  for (const prefix of extra) {
    if (typeof prefix === 'string' && prefix.startsWith('/') && (pathname === prefix || pathname.startsWith(`${prefix}/`))) return true;
  }
  return false;
}

function routeClass(pathname, extraDangerous = []) {
  if (SAFE_PUBLIC_PATHS.has(pathname)) return 'public';
  if (isDangerous(pathname, extraDangerous)) return 'dangerous';
  if (isDashboard(pathname)) return 'admin';
  if (pathname.startsWith('/api/')) return 'admin';
  return 'other';
}

function authorizeRequest(req, { adminKey, dangerousKey, extraDangerous = [] } = {}) {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const kind = routeClass(url.pathname, extraDangerous);
  if (kind === 'public') return { allowed: true, kind, url };
  const admin = req.headers['x-turnsafe-admin-key'];
  if (kind === 'dangerous') {
    if (process.env.TURNSAFE_ENABLE_DANGEROUS_ADMIN !== '1') {
      return { allowed: false, status: 404, reason: 'disabled' };
    }
    if (!tokenEqual(admin, dangerousKey)) return { allowed: false, status: 401, reason: 'admin-authentication-required' };
    return { allowed: true, kind, url };
  }
  if (!tokenEqual(admin, adminKey)) return { allowed: false, status: 401, reason: 'admin-authentication-required' };
  return { allowed: true, kind, url };
}

function createAdminGate({ adminKey = readToken('TURNSAFE_ADMIN_KEY'), dangerousKey = readToken('TURNSAFE_DANGEROUS_ADMIN_KEY') } = {}) {
  if (!adminKey) throw new Error('TURNSAFE_ADMIN_KEY must contain at least 32 random characters');
  return { adminKey, dangerousKey, extraDangerous: loadRoutePolicy() };
}

// Optional route-policy extension generated from a bundled app's
// app-paths-manifest.json (see scripts/generate-route-policy.cjs). Unknown
// routes still fall back to the admin class.
function loadRoutePolicy(file = process.env.TURNSAFE_ROUTE_POLICY) {
  if (!file) return [];
  const parsed = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  if (!Array.isArray(parsed)) throw new Error('Route policy must be a JSON array of path prefixes');
  return parsed.filter((entry) => typeof entry === 'string' && entry.startsWith('/'));
}

module.exports = {
  createAdminGate,
  authorizeRequest,
  routeClass,
  tokenEqual,
  isDangerous,
  isDashboard,
  loadRoutePolicy,
  SAFE_PUBLIC_PATHS,
};
