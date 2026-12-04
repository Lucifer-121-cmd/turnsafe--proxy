#!/usr/bin/env node
'use strict';

// Diagnose the whole chain without spending tokens.
//
//   npm run doctor
//
// Uses only GET /v1/models, so it never generates a completion. It isolates
// which layer is failing:
//
//   TurnSafe auth  -> {"error":{"message":"Invalid local proxy key"}}
//   provider auth  -> {"code":"INVALID_API_KEY","message":"Invalid API key"}
//
// Run it from the same shell you start the proxy in, so it sees the same
// environment variables.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config.cjs');
const { createProxy } = require('../src/proxy.cjs');

const OK = '  ok   ';
const BAD = ' FAIL  ';
const WARN = ' WARN  ';
const INFO = ' info  ';
const lines = [];
let failures = 0;

function report(status, message) {
  if (status === BAD) failures++;
  lines.push(`${status} ${message}`);
}

function mask(value) {
  if (!value) return '(empty)';
  if (value.length <= 10) return `${value.slice(0, 2)}… (len ${value.length})`;
  return `${value.slice(0, 7)}…${value.slice(-4)} (len ${value.length})`;
}

function looksLikeCommandSubstitution(raw) {
  // People often paste `export TURNSAFE_API_KEY=$(openssl rand -hex 24)`
  // straight into .bashrc. That regenerates the key in every new shell, so the
  // copy in their client stops matching the running proxy.
  return /^\$\(|^`/.test(String(raw).trim());
}

async function get(port, pathname, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, { headers });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status: response.status, text, parsed };
}

// Is something already listening on the configured port? If so it is the proxy
// the user is really using — and it may have been started before the current
// environment variables existed, which is the most common "Invalid API key".
async function probeRunningInstance(config, localKey) {
  const host = config.host === '::1' ? '[::1]' : config.host;
  const base = `http://${host}:${config.port}`;

  let health;
  try {
    const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(3000) });
    health = { status: response.status, text: await response.text() };
  } catch (error) {
    if (error.name === 'TimeoutError' || error.cause?.code === 'ECONNREFUSED') {
      return { listening: false };
    }
    return { listening: false, error: error.message };
  }

  let isTurnSafe = false;
  try { isTurnSafe = JSON.parse(health.text)?.name === 'TurnSafe Proxy'; } catch {}

  if (!isTurnSafe) {
    return { listening: true, foreign: true, health };
  }

  let models;
  try {
    models = await get(config.port, '/v1/models', { authorization: `Bearer ${localKey}` });
  } catch (error) {
    return { listening: true, isTurnSafe: true, authError: error.message };
  }

  return {
    listening: true,
    isTurnSafe: true,
    acceptsLocalKey: models.status !== 401 || !/Invalid local proxy key/.test(models.text),
    models,
  };
}

function describe(response) {
  const code = response.parsed?.code || response.parsed?.error?.code;
  const message = response.parsed?.message || response.parsed?.error?.message || response.text.slice(0, 120);
  return `HTTP ${response.status}${code ? ` ${code}` : ''} ${message}`.slice(0, 200);
}

async function main() {
  console.log('TurnSafe doctor\n');

  // ---- 1. Environment -------------------------------------------------
  const rawLocal = process.env.TURNSAFE_API_KEY || '';
  const rawUpstream = (process.env.TURNSAFE_UPSTREAM_API_KEY || process.env.XINGCHI_API_KEY || '');

  if (looksLikeCommandSubstitution(rawLocal) || looksLikeCommandSubstitution(rawUpstream)) {
    report(BAD, 'A key looks like an unexpanded shell expression, e.g. $(openssl rand -hex 24).');
    report(INFO, 'Generate the key ONCE, paste the resulting value, and write that literal value into .bashrc.');
  }

  report(rawLocal ? OK : BAD, `TURNSAFE_API_KEY: ${mask(rawLocal)}`);
  if (!rawLocal) report(INFO, 'Clients must send this exact value as their API key.');
  else if (rawLocal.length < 24) report(WARN, `TURNSAFE_API_KEY is ${rawLocal.length} chars; 24+ recommended.`);

  const upstreamSource = process.env.TURNSAFE_UPSTREAM_API_KEY ? 'TURNSAFE_UPSTREAM_API_KEY'
    : process.env.XINGCHI_API_KEY ? 'XINGCHI_API_KEY (legacy alias)' : 'not set';
  report(rawUpstream ? OK : BAD, `provider key from ${upstreamSource}: ${mask(rawUpstream)}`);
  if (!rawUpstream) report(INFO, 'This is the key issued by your provider, not the local one.');
  if (rawUpstream && /\s/.test(rawUpstream)) {
    report(WARN, 'Provider key contains whitespace — a trailing space or newline will fail auth.');
  }
  if (rawLocal && rawUpstream && rawLocal === rawUpstream) {
    report(BAD, 'TURNSAFE_API_KEY and the provider key are identical. They must be different values.');
  }

  // ---- 2. Configuration ----------------------------------------------
  let config;
  try {
    config = loadConfig();
    report(OK, `config valid — binds ${config.host}:${config.port}, upstream ${config.upstream.origin}`);
  } catch (error) {
    report(BAD, `config invalid: ${error.message}`);
    for (const line of lines) console.log(line);
    process.exit(1);
  }

  // ---- 3. The instance you are actually using ------------------------
  const running = await probeRunningInstance(config, rawLocal);
  if (!running.listening) {
    report(WARN, `nothing is listening on ${config.host}:${config.port} right now.`);
    report(INFO, 'Start it with `npm start` in this same shell, then run this doctor again.');
  } else if (running.foreign) {
    report(BAD, `port ${config.port} is taken by something that is not TurnSafe.`);
    report(INFO, 'Stop it, or set TURNSAFE_PORT to a free port.');
  } else {
    report(OK, `your running proxy on ${config.host}:${config.port} is TurnSafe`);
    if (running.acceptsLocalKey) {
      report(OK, `your running proxy accepts the current TURNSAFE_API_KEY — ${describe(running.models)}`);
    } else {
      report(BAD, `your running proxy REJECTS TURNSAFE_API_KEY — ${describe(running.models)}`);
      report(INFO, 'That process was started with a different key. Stop it and run `npm start` in this shell.');
      report(INFO, 'A client then fails with {"error":{"message":"Invalid local proxy key"}}.');
    }
  }

  // ---- 4. Live check on an isolated instance --------------------------
  // Start a short-lived proxy on an ephemeral port (never the configured one)
  // so this works whether or not the real proxy is running.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnsafe-doctor-'));
  const ephemeral = crypto.randomBytes(24).toString('hex');
  const server = createProxy({
    ...config,
    port: 0,
    stateFile: path.join(dataDir, 'state.json'),
    dataDir,
    token: ephemeral,
    totalTimeoutMs: Math.min(config.totalTimeoutMs, 30_000),
    connectTimeoutMs: Math.min(config.connectTimeoutMs, 15_000),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const health = await get(port, '/health');
    report(health.status === 200 ? OK : BAD, `proxy starts and answers /health — ${describe(health)}`);

    const unauth = await get(port, '/v1/models');
    const unauthIsLocalReject = unauth.status === 401 && /Invalid local proxy key/.test(unauth.text);
    report(unauthIsLocalReject ? OK : BAD,
      `unauthenticated request rejected by TurnSafe — ${describe(unauth)}`);

    const authed = await get(port, '/v1/models', { authorization: `Bearer ${ephemeral}` });
    if (authed.status === 200) {
      report(OK, `provider accepted the provider key and returned the model list — ${describe(authed)}`);
      const configured = String(process.env.TURNSAFE_MODEL || '');
      if (configured && /"id"\s*:/.test(authed.text) && !authed.text.includes(`"${configured}"`)) {
        report(WARN, `model "${configured}" does not appear in the provider's list; check TURNSAFE_MODEL / your client model id.`);
      }
    } else if (authed.status === 401 && /Invalid local proxy key/.test(authed.text)) {
      report(BAD, `the ephemeral key was rejected (unexpected) — ${describe(authed)}`);
    } else if (authed.status === 401) {
      report(BAD, `PROVIDER rejected the provider key — ${describe(authed)}`);
      report(INFO, 'TurnSafe and the local key are fine. Fix TURNSAFE_UPSTREAM_API_KEY: restart the shell, then the proxy.');
    } else if (authed.status === 403) {
      report(BAD, `provider refused the client identity — ${describe(authed)}`);
      report(INFO, 'Set TURNSAFE_CLIENT_UA / TURNSAFE_CLIENT_ORIGINATOR, or use a supported coding client.');
    } else if (authed.status === 404) {
      report(BAD, `provider has no /v1/models at ${config.upstream.origin} — ${describe(authed)}`);
      report(INFO, 'Check TURNSAFE_UPSTREAM; it must include the path prefix, e.g. https://host/v1/');
    } else {
      report(BAD, `unexpected response from provider — ${describe(authed)}`);
    }
  } catch (error) {
    report(BAD, `could not complete the live check: ${error.message}`);
    report(INFO, 'Check network access and that TURNSAFE_UPSTREAM resolves.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  for (const line of lines) console.log(line);
  console.log('');
  if (failures === 0) {
    console.log('RESULT: PASS — the chain works. If a client still fails, its stored key differs from TURNSAFE_API_KEY.');
  } else {
    console.log(`RESULT: ${failures} problem(s) found — see FAIL lines above.`);
  }
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error(`doctor crashed: ${error.message}`);
  process.exitCode = 2;
});
