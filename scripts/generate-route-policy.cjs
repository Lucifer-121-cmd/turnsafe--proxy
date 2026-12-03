#!/usr/bin/env node
'use strict';

// Generate a route-policy extension from a bundled app's manifest so the gate
// can classify every real management route, not only the known ones.
//
//   node scripts/generate-route-policy.cjs <app-paths-manifest.json> > policy.json
//   TURNSAFE_ROUTE_POLICY=policy.json node src/bundle-gate.cjs

const fs = require('node:fs');

const RISKY = [
  'database', 'keys', 'reset-password', 'settings', 'tunnel', 'tailscale', 'cloudflared',
  'mcp', 'version/update', 'version/shutdown', 'pxpipe', 'mitm', 'headroom', 'translator',
  'providers', 'cloud', 'ssh', 'exec', 'install', 'env',
  'backup', 'export', 'import', 'restore', 'admin', 'debug', 'diagnostics',
];
// Routes that must stay reachable through the normal admin gate.
const KEEP_ADMIN = new Set(['/api/auth/login', '/api/auth/logout']);
// Read-only discovery routes that the keyword heuristic over-matches.
const READ_ONLY = [/^\/api\/media-providers\/.+\/voices$/, /^\/api\/models(\/.*)?$/];

function main() {
  const manifestPath = process.argv[2] || process.env.TURNSAFE_BUNDLE_MANIFEST;
  if (!manifestPath) {
    console.error('Usage: node scripts/generate-route-policy.cjs <app-paths-manifest.json>');
    process.exitCode = 2;
    return;
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const prefixes = new Set();
  for (const route of Object.keys(manifest)) {
    if (!route.startsWith('/api/')) continue;
    const prefix = route.replace(/\/route$/i, '').replace(/\/$/, '');
    if (!prefix || KEEP_ADMIN.has(prefix)) continue;
    if (READ_ONLY.some((pattern) => pattern.test(prefix))) continue;
    const lower = prefix.toLowerCase();
    if (RISKY.some((needle) => lower.includes(needle))) prefixes.add(prefix);
  }
  const policy = [...prefixes].sort();
  process.stdout.write(`${JSON.stringify(policy, null, 2)}\n`);
  console.error(`Generated ${policy.length} dangerous route prefixes from ${Object.keys(manifest).length} manifest entries.`);
}

main();
