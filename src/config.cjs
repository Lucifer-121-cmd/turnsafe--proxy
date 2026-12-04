'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

function boundedInt(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^-?\d+$/.test(raw)) throw new Error(`${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be between ${min} and ${max}`);
  return value;
}

function loopbackHost(host) {
  if (host === 'localhost') return true;
  const family = net.isIP(host);
  return (family === 4 && host.startsWith('127.')) || host === '::1';
}

function loadConfig() {
  const host = process.env.TURNSAFE_HOST || '127.0.0.1';
  if (!loopbackHost(host) && process.env.TURNSAFE_ALLOW_REMOTE !== '1') throw new Error('Non-loopback bind requires TURNSAFE_ALLOW_REMOTE=1');
  const token = process.env.TURNSAFE_API_KEY || '';
  if (token.length < 24) throw new Error('Set TURNSAFE_API_KEY to a random secret of at least 24 characters');
  const upstreamApiKey = process.env.TURNSAFE_UPSTREAM_API_KEY || process.env.XINGCHI_API_KEY || '';
  if (!upstreamApiKey) throw new Error('Set TURNSAFE_UPSTREAM_API_KEY (or XINGCHI_API_KEY)');

  let upstream;
  try { upstream = new URL(process.env.TURNSAFE_UPSTREAM || 'https://api.xingchiapi.com/v1/'); }
  catch { throw new Error('TURNSAFE_UPSTREAM must be an absolute HTTP(S) URL'); }
  if (!['http:', 'https:'].includes(upstream.protocol) || upstream.username || upstream.password || upstream.search || upstream.hash) {
    throw new Error('TURNSAFE_UPSTREAM must be a credential-free HTTP(S) base URL');
  }
  if (upstream.protocol !== 'https:' && process.env.TURNSAFE_ALLOW_INSECURE_UPSTREAM !== '1') {
    throw new Error('Plain HTTP upstream requires TURNSAFE_ALLOW_INSECURE_UPSTREAM=1');
  }
  if (!upstream.pathname.endsWith('/')) upstream.pathname += '/';

  const dataDir = path.resolve(process.env.TURNSAFE_DATA_DIR || path.join(os.homedir(), '.turnsafe-proxy'));
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dataDir, 0o700); } catch {}

  // Some providers only accept requests from recognised coding clients and
  // reject everything else with "client_not_allowed". A real client sends its
  // own identity and TurnSafe forwards it untouched; these overrides exist for
  // clients that send nothing recognisable. Set them to the client you are
  // actually using — disguising an unsupported integration is between you and
  // your provider.
  const logLevel = String(process.env.TURNSAFE_LOG_LEVEL || 'info').toLowerCase();
  if (!['silent', 'error', 'info', 'debug'].includes(logLevel)) {
    throw new Error('TURNSAFE_LOG_LEVEL must be one of: silent, error, info, debug');
  }

  const foldStyle = String(process.env.TURNSAFE_FOLD_STYLE || 'lossless').toLowerCase();
  if (!['lossless', 'compact'].includes(foldStyle)) {
    throw new Error('TURNSAFE_FOLD_STYLE must be "lossless" or "compact"');
  }

  const clientUserAgent = process.env.TURNSAFE_CLIENT_UA || '';
  const clientOriginator = process.env.TURNSAFE_CLIENT_ORIGINATOR || '';
  if (clientUserAgent.length > 512 || clientOriginator.length > 128) {
    throw new Error('TURNSAFE_CLIENT_UA / TURNSAFE_CLIENT_ORIGINATOR are too long');
  }

  return Object.freeze({
    host, port: boundedInt('TURNSAFE_PORT', 20128, 1, 65535), token, upstreamApiKey, upstream, dataDir,
    logLevel,
    clientUserAgent,
    clientOriginator,
    stateFile: path.join(dataDir, 'session-state.json'),
    maxBodyBytes: boundedInt('TURNSAFE_MAX_BODY_BYTES', 64 * 1024 * 1024, 1024, 256 * 1024 * 1024),
    maxErrorBytes: boundedInt('TURNSAFE_MAX_ERROR_BYTES', 1024 * 1024, 1024, 8 * 1024 * 1024),
    // Provider-visible budget: assistant messages + tool calls. XingchiAPI
    // rejects a history at 100, so the default keeps a 20-turn safety margin.
    keepTurns: boundedInt('TURNSAFE_KEEP_TURNS', 80, 0, 99),
    maxUserTurns: boundedInt('TURNSAFE_MAX_USER_TURNS', 0, 0, 99),
    modelFoldChunk: boundedInt('TURNSAFE_MODEL_FOLD_CHUNK', 70, 1, 98),
    foldStyle,
    rotateAfterRequests: boundedInt('TURNSAFE_ROTATE_AFTER', 95, 1, 100000),
    maxSessionRetries: boundedInt('TURNSAFE_SESSION_RETRIES', 2, 0, 3),
    maxTransientRetries: boundedInt('TURNSAFE_TRANSIENT_RETRIES', 2, 0, 3),
    connectTimeoutMs: boundedInt('TURNSAFE_CONNECT_TIMEOUT_MS', 10_000, 100, 60_000),
    headersTimeoutMs: boundedInt('TURNSAFE_HEADERS_TIMEOUT_MS', 240_000, 1000, 900_000),
    idleTimeoutMs: boundedInt('TURNSAFE_IDLE_TIMEOUT_MS', 120_000, 1000, 900_000),
    totalTimeoutMs: boundedInt('TURNSAFE_TOTAL_TIMEOUT_MS', 900_000, 1000, 1_800_000),
  });
}

module.exports = { loadConfig, boundedInt, loopbackHost };
