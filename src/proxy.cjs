'use strict';

const http = require('node:http');
const https = require('node:https');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');
const crypto = require('node:crypto');
const { loadConfig } = require('./config.cjs');
const { SessionAdapter, MIN_NATIVE_TURNS, readRequestKey, synthesizeSessionKey, applySessionKey, foldExcessModelTurns, foldExcessUserTurns, providerTurnCount, getTurnList } = require('./session-adapter.cjs');
const { createLogger, SessionStats, fingerprint } = require('./observability.cjs');

const ALLOWED_POST_PATHS = new Set(['/v1/responses', '/v1/chat/completions']);
const ALLOWED_GET_PATHS = new Set(['/v1/models']);
const ALLOWED_PATHS = new Set([...ALLOWED_POST_PATHS, ...ALLOWED_GET_PATHS]);
const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te',
  'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
  'cookie', 'set-cookie', 'accept-encoding',
]);
const CLIENT_HEADERS = new Set([
  'accept', 'content-type', 'user-agent', 'originator', 'x-title',
  'http-referer', 'openai-organization', 'openai-project',
]);
const LIMIT_STATUS = new Set([400, 403, 429, 500, 502, 503, 504]);
const SSE_PEEK_MAX_BYTES = 256 * 1024;
const MAX_ATTEMPTS = 16;
// First SSE event that proves the model has started producing output. Once
// seen, the stream is passed through untouched; limit errors arrive earlier.
const OUTPUT_MARKER = /response\.(?:output|content_part|function_call_arguments)[\w.]*(?:delta|added|done)|\"choices\"\s*:\s*\[\s*\{|content_block_delta|message_start|response\.completed|\"delta\"|\"[DONE]\"/;

function json(res, status, body) {
  if (res.headersSent) { res.destroy(); return; }
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': data.length, 'cache-control': 'no-store' });
  res.end(data);
}

function equalSecret(a, b) {
  const aa = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return aa.length === bb.length && aa.length > 0 && crypto.timingSafeEqual(aa, bb);
}

// TurnSafe is a drop-in OpenAI-compatible endpoint, so the local key may arrive
// the way real clients send it (Authorization: Bearer / x-api-key) or via the
// explicit x-turnsafe-key header. Whichever is used is stripped before the
// request is forwarded; only the upstream provider key ever leaves the process.
function presentedLocalKey(headers) {
  const direct = headers['x-turnsafe-key'];
  if (typeof direct === 'string' && direct) return direct;
  const auth = headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match) return match[1].trim();
  }
  const apiKey = headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey) return apiKey;
  return '';
}

function safeHeaders(headers, upstreamKey, identity = {}) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (HOP_HEADERS.has(lower) || lower.startsWith('x-turnsafe-')) continue;
    if (lower === 'authorization' || lower === 'api-key') continue;
    if (CLIENT_HEADERS.has(lower) && typeof value === 'string') out[lower] = value;
  }
  if (identity.userAgent) out['user-agent'] = identity.userAgent;
  if (identity.originator) out.originator = identity.originator;
  out.authorization = `Bearer ${upstreamKey}`;
  out.accept = headers.accept || 'application/json';
  return out;
}

async function readBody(req, maxBytes, signal) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    if (signal.aborted) throw signal.reason || new Error('Request aborted');
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function upstreamTarget(config, pathname) {
  if (!pathname.startsWith('/v1/')) throw Object.assign(new Error('Invalid upstream path'), { statusCode: 400 });
  const target = new URL(pathname.slice(4), config.upstream);
  if (target.origin !== config.upstream.origin || !target.pathname.startsWith(config.upstream.pathname)) {
    throw Object.assign(new Error('Upstream target escaped configured base path'), { statusCode: 400 });
  }
  return target;
}

function requestUpstream(config, target, headers, body, signal, method = 'POST') {
  const transport = target.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    let connectTimer = null;
    const clearConnect = () => { if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; } };
    const request = transport.request(target, { method, headers, signal }, (response) => {
      if (settled) { response.destroy(); return; }
      settled = true;
      clearConnect();
      resolve(response);
    });
    connectTimer = setTimeout(() => {
      request.destroy(Object.assign(new Error('Upstream connect timeout'), { code: 'ETIMEDOUT' }));
    }, config.connectTimeoutMs);
    connectTimer.unref?.();
    request.setTimeout(config.idleTimeoutMs, () => {
      request.destroy(Object.assign(new Error('Upstream socket idle timeout'), { code: 'ETIMEDOUT' }));
    });
    request.once('socket', (socket) => {
      const secure = target.protocol === 'https:';
      // A pooled keep-alive socket (or a completed TLS handshake) never emits
      // connect/secureConnect again; attaching a listener to it leaks on every
      // request, so clear the connect timer immediately in that case.
      const alreadyConnected = secure
        ? Boolean(socket.encrypted && socket.getProtocol && socket.getProtocol())
        : !socket.connecting;
      if (alreadyConnected) { clearConnect(); return; }
      socket.once(secure ? 'secureConnect' : 'connect', clearConnect);
    });
    request.once('error', (error) => {
      clearConnect();
      if (!settled) { settled = true; reject(error); }
    });
    if (body.length) request.write(body);
    request.end();
  });
}

function responseHeaders(response) {
  const out = {};
  for (const [name, value] of Object.entries(response.headers)) {
    if (value === undefined || HOP_HEADERS.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  return out;
}

function isSessionLimit(status, text) {
  if (!LIMIT_STATUS.has(status)) return false;
  return /session[_ ]request[_ ]limit[_ ]exceeded|reached.{0,40}(?:100|one hundred).{0,20}requests|session.{0,40}limit/i.test(text);
}

function isModelTurnLimit(status, text) {
  if (!LIMIT_STATUS.has(status)) return false;
  return /session[_ ]turn[_ ]limit[_ ]exceeded|reached.{0,40}\d+.{0,12}model turns|model.{0,20}turns.{0,20}(?:limit|exceed)|已回复\s*\d+\s*轮|已满\s*\d+\s*轮/i.test(text);
}

function reportedTurnCap(text) {
  const match = String(text).match(/reached\s+(\d+)\s+(?:model\s+)?turns/i) ||
    String(text).match(/已回复\s*(\d+)\s*轮/) || String(text).match(/已满\s*(\d+)\s*轮/);
  if (!match) return null;
  const value = Number.parseInt(match[1], 10);
  return Number.isFinite(value) && value >= 1 && value <= 1000 ? value : null;
}

function classifyError(status, text) {
  if (isModelTurnLimit(status, text)) return 'turn';
  if (isSessionLimit(status, text)) return 'session';
  return null;
}

// The provider returns 400 {"type":"upstream_error"} when its own upstream
// fails. The request was not served, so a bounded retry is safe — and without
// it a single hiccup aborts a long request. 5xx is treated the same way.
function isTransientUpstream(status, text) {
  if (status >= 500) return true;
  if (status === 400 && /upstream_error/i.test(text)) return true;
  return false;
}

async function collectSmallBody(response, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('Upstream error response too large'), { statusCode: 502 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

// Some providers report session/turn limits inside an HTTP-200 event stream.
// Buffer the leading frames (bounded), and only intervene when the text is a
// recognized limit error. Anything else — including ordinary upstream error
// events — is replayed byte-for-byte so the client sees exactly what the
// provider sent.
async function peekSse(response, signal) {
  const contentType = String(response.headers['content-type'] || '').toLowerCase();
  if (!contentType.includes('text/event-stream')) return { response, errorText: null };
  const chunks = [];
  let size = 0;
  let terminated = false;
  const iterator = response[Symbol.asyncIterator]();
  try {
    while (size < SSE_PEEK_MAX_BYTES) {
      if (signal.aborted) throw signal.reason;
      const next = await iterator.next();
      if (next.done) { terminated = true; break; }
      chunks.push(next.value);
      size += next.value.length;
      const text = Buffer.concat(chunks).toString('utf8');
      if (OUTPUT_MARKER.test(text)) return { response: replay(response, chunks, false), errorText: null };
      if (classifyError(400, text)) {
        // Stop consuming the sunk stream before the caller retries.
        try { await iterator.return?.(); } catch {}
        return { response, errorText: text, buffered: Buffer.concat(chunks) };
      }
    }
  } catch (error) {
    if (!chunks.length) throw error;
    terminated = true;
  }
  return { response: replay(response, chunks, terminated), errorText: null };
}

function replay(original, chunks, terminated) {
  const buffered = Buffer.concat(chunks);
  if (terminated) return Readable.from([buffered]);
  return Readable.from((async function* () {
    yield buffered;
    for await (const chunk of original) yield chunk;
  })());
}

function applyRecovery(kind, errorText, state, config, onAction = () => {}) {
  if (kind === 'turn' && state.sessionRetries < config.maxSessionRetries) {
    const cap = reportedTurnCap(errorText);
    // Each retry folds harder: keep fewer native turns. Refold from the
    // ORIGINAL body so an already-folded history can still be folded further.
    const step = state.sessionRetries;
    const capValue = cap || 100;
    // Never drop below MIN_NATIVE_TURNS: the provider rejects histories with
    // fewer native assistant turns, so folding to 0 fails instead of recovering.
    const ladder = [
      Math.max(MIN_NATIVE_TURNS, Math.min(config.keepTurns || MIN_NATIVE_TURNS, Math.floor(capValue / 2))),
      Math.max(MIN_NATIVE_TURNS, Math.floor(capValue / 4)),
      MIN_NATIVE_TURNS,
    ];
    const keep = ladder[Math.min(step, ladder.length - 1)];
    const folded = foldExcessModelTurns(state.originalBody, keep, config.modelFoldChunk, config.foldStyle);
    if (folded.folded > 0) {
      onAction('fold', {
        before: folded.total,
        kept: folded.providerTurns,
        archivedItems: folded.folded,
        reason: 'reactive',
      });
      return {
        workingBody: applySessionKey(folded.body, state.originalKey, state.session.bodyKey),
        session: state.session,
        sessionRetries: step + 1,
        providerTurns: folded.providerTurns,
      };
    }
    const userFold = foldExcessUserTurns(state.originalBody, Math.max(1, Math.floor((cap || 100) / 2)));
    if (userFold.folded > 0) {
      return {
        workingBody: applySessionKey(userFold.body, state.originalKey, state.session.bodyKey),
        session: state.session,
        sessionRetries: step + 1,
      };
    }
  }
  if (kind === 'session' && state.sessionRetries < config.maxSessionRetries && state.session.tracked) {
    const newKey = state.adapter.rotate(state.session);
    if (newKey) {
      onAction('rotate', {
        from: fingerprint(state.session.bodyKey),
        to: fingerprint(newKey),
        count: state.session.count,
      });
      return {
        workingBody: applySessionKey(state.workingBody, state.session.bodyKey, newKey),
        session: { ...state.session, bodyKey: newKey, epoch: state.session.epoch + 1 },
        sessionRetries: state.sessionRetries + 1,
      };
    }
  }
  return null;
}

async function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
}

function createProxy(config = loadConfig()) {
  const adapter = new SessionAdapter({
    stateFile: config.stateFile,
    rotateAfter: config.rotateAfterRequests,
    keepTurns: config.keepTurns,
    maxUserTurns: config.maxUserTurns,
    modelFoldChunk: config.modelFoldChunk,
    foldStyle: config.foldStyle,
    identity: config.upstream.origin,
  });
  const log = createLogger(config.logLevel || 'info');
  const stats = new SessionStats();

  return http.createServer(async (req, res) => {
    const abort = new AbortController();
    const totalTimer = setTimeout(() => abort.abort(new Error('Request total deadline exceeded')), config.totalTimeoutMs);
    totalTimer.unref?.();
    req.once('aborted', () => abort.abort(new Error('Client aborted request')));
    res.once('close', () => { if (!res.writableEnded) abort.abort(new Error('Client disconnected')); });

    try {
      if (req.method === 'GET' && req.url === '/health') return json(res, 200, { ok: true, name: 'TurnSafe Proxy' });
      const reqUrl = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && reqUrl.pathname === '/stats') {
        if (!equalSecret(presentedLocalKey(req.headers), config.token)) {
          return json(res, 401, { error: { message: 'Invalid local proxy key' } });
        }
        return json(res, 200, {
          config: {
            keepTurns: config.keepTurns,
            rotateAfterRequests: config.rotateAfterRequests,
            maxSessionRetries: config.maxSessionRetries,
            upstream: config.upstream.origin,
          },
          ...stats.snapshot(),
        });
      }
      if (!equalSecret(presentedLocalKey(req.headers), config.token)) return json(res, 401, { error: { message: 'Invalid local proxy key' } });
      const url = new URL(req.url, 'http://127.0.0.1');
      if (!ALLOWED_PATHS.has(url.pathname) || url.search) return json(res, 404, { error: { message: 'Unsupported proxy endpoint' } });
      const isReadOnly = req.method === 'GET' && ALLOWED_GET_PATHS.has(url.pathname);
      const isWrite = req.method === 'POST' && ALLOWED_POST_PATHS.has(url.pathname);
      if (!isReadOnly && !isWrite) return json(res, 405, { error: { message: 'Method not allowed for this endpoint' } });
      if (isReadOnly) {
        const target = upstreamTarget(config, url.pathname);
        const response = await requestUpstream(config, target, safeHeaders(req.headers, config.upstreamApiKey, {
          userAgent: config.clientUserAgent,
          originator: config.clientOriginator,
        }), Buffer.alloc(0), abort.signal, 'GET');
        res.writeHead(response.statusCode || 502, responseHeaders(response));
        res.flushHeaders();
        await pipeline(response, res, { signal: abort.signal });
        return;
      }
      if (Number(req.headers['content-length'] || 0) > config.maxBodyBytes) {
        return json(res, 413, { error: { message: 'Request body too large' } });
      }
      const bodyBuffer = await readBody(req, config.maxBodyBytes, abort.signal);
      let originalBody;
      try { originalBody = JSON.parse(bodyBuffer.toString('utf8')); }
      catch { return json(res, 400, { error: { message: 'Request body must be JSON' } }); }
      if (!originalBody || typeof originalBody !== 'object' || Array.isArray(originalBody)) {
        return json(res, 400, { error: { message: 'Request body must be a JSON object' } });
      }

      const originalKey = readRequestKey(originalBody, req.headers) || synthesizeSessionKey(originalBody);
      const sessionId = fingerprint(originalKey);
      let session = adapter.prepare(originalKey);
      // Only count a rotation when prepare() actually rotated on THIS request.
      // (epoch > 0 stays true forever after the first rotation, so it cannot be
      // used as the signal — that reported a rotation on every later request.)
      if (session.proactivelyRotated) {
        stats.rotation(sessionId, {
          from: fingerprint(originalKey),
          to: fingerprint(session.bodyKey),
          count: session.count,
          turnsAtRotation: providerTurnCount(getTurnList(originalBody)),
          reason: 'proactive',
        });
        log.info('rotated session key', {
          session: sessionId,
          from: fingerprint(originalKey),
          to: fingerprint(session.bodyKey),
          requestNumber: session.count,
          reason: 'proactive',
        });
      }
      const turnsBefore = providerTurnCount(getTurnList(originalBody));
      let workingBody = applySessionKey(originalBody, originalKey, session.bodyKey);
      const folded = adapter.fold(workingBody);
      workingBody = folded.body;
      if (folded.folded > 0) {
        stats.fold(sessionId, { before: turnsBefore, kept: folded.providerTurns, archivedItems: folded.folded, reason: 'proactive' });
        log.info('folded older turns', {
          session: sessionId, providerTurnsBefore: turnsBefore, providerTurnsKept: folded.providerTurns, archivedItems: folded.folded,
        });
      }
      if (config.maxUserTurns > 0) workingBody = adapter.foldUsers(workingBody).body;
      const turnsSent = providerTurnCount(getTurnList(workingBody));
      const payloadItems = getTurnList(originalBody).length;
      const hasPreviousResponseId = typeof originalBody.previous_response_id === 'string' && originalBody.previous_response_id.length > 0;
      stats.request(sessionId, {
        providerTurns: turnsSent,
        epoch: session.epoch,
        count: session.count,
        payloadItems,
        hasPreviousResponseId,
      });
      log.debug('request', {
        session: sessionId,
        providerTurns: turnsSent,
        requestNumber: session.count,
        rotationsLeft: Math.max(0, config.rotateAfterRequests - (session.count || 0)),
        payloadItems,
        hasPreviousResponseId,
      });
      let sessionRetries = 0;
      let transientRetries = 0;
      let attempts = 0;
      const target = upstreamTarget(config, url.pathname);

      for (;;) {
        attempts++;
        if (attempts > MAX_ATTEMPTS) {
          return json(res, 508, { error: { message: 'TurnSafe exhausted its bounded attempt budget' } });
        }
        const payload = Buffer.from(JSON.stringify(workingBody));
        const headers = safeHeaders(req.headers, config.upstreamApiKey, {
          userAgent: config.clientUserAgent,
          originator: config.clientOriginator,
        });
        headers['content-length'] = String(payload.length);
        const response = await requestUpstream(config, target, headers, payload, abort.signal);
        const status = response.statusCode || 502;
        const contentType = String(response.headers['content-type'] || '').toLowerCase();
        const state = {
          workingBody,
          originalBody,
          originalKey,
          session,
          sessionRetries,
          adapter,
        };

        if (status < 400 && !contentType.includes('text/event-stream')) {
          res.writeHead(status, responseHeaders(response));
          res.flushHeaders();
          await pipeline(response, res, { signal: abort.signal });
          return;
        }

        if (status < 400) {
          const peek = await peekSse(response, abort.signal);
          if (!peek.errorText) {
            res.writeHead(status, responseHeaders(response));
            res.flushHeaders();
            await pipeline(peek.response, res, { signal: abort.signal });
            return;
          }
          const handled = applyRecovery(classifyError(400, peek.errorText), peek.errorText, state, config, (action, detail) => {
            stats.recovery(sessionId, { kind: action, attempt: sessionRetries + 1 });
            if (action === 'rotate') {
              stats.rotation(sessionId, detail);
              log.info('rotated session key', { session: sessionId, ...detail });
            } else {
              stats.fold(sessionId, detail);
              log.info('folded older turns', { session: sessionId, ...detail });
            }
          });
          if (handled) {
            response.destroy();
            workingBody = handled.workingBody;
            session = handled.session;
            sessionRetries = handled.sessionRetries;
            continue;
          }
          json(res, 400, {
            error: { message: 'Provider rejected the streamed request', detail: peek.errorText.slice(0, 2_000) },
          });
          response.destroy();
          return;
        }

        const errorBody = await collectSmallBody(response, config.maxErrorBytes);
        const errorText = errorBody.toString('utf8');
        const handled = applyRecovery(classifyError(status, errorText), errorText, state, config, (action, detail) => {
          stats.recovery(sessionId, { kind: action, attempt: sessionRetries + 1 });
          if (action === 'rotate') {
            stats.rotation(sessionId, detail);
            log.info('rotated session key', { session: sessionId, ...detail });
          } else {
            stats.fold(sessionId, detail);
            log.info('folded older turns', { session: sessionId, ...detail });
          }
        });
        if (handled) {
          workingBody = handled.workingBody;
          session = handled.session;
          sessionRetries = handled.sessionRetries;
          continue;
        }
        if (isTransientUpstream(status, errorText) && transientRetries < config.maxTransientRetries) {
          transientRetries++;
          await delay(Math.min(1000 * 2 ** (transientRetries - 1), 5000), abort.signal);
          continue;
        }
        stats.error(sessionId, { status });
        log.error('provider error passed through', { session: sessionId, status, body: errorText.slice(0, 200) });
        res.writeHead(status, responseHeaders(response));
        res.end(errorBody);
        return;
      }
    } catch (error) {
      if (res.destroyed) return;
      const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 502;
      json(res, statusCode, {
        error: { message: statusCode === 413 ? 'Request body too large' : 'Upstream request failed' },
      });
    } finally {
      clearTimeout(totalTimer);
    }
  });
}

if (require.main === module) {
  let config;
  try { config = loadConfig(); }
  catch (error) { console.error(`TurnSafe Proxy configuration error: ${error.message}`); process.exit(2); }
  const server = createProxy(config);
  server.headersTimeout = config.headersTimeoutMs;
  server.requestTimeout = config.totalTimeoutMs;
  server.keepAliveTimeout = 5000;
  server.listen(config.port, config.host, () => console.log(`TurnSafe Proxy listening at http://${config.host}:${config.port}`));
  const stop = () => server.close(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

module.exports = {
  createProxy,
  classifyError,
  safeHeaders,
  readBody,
  ALLOWED_PATHS,
  reportedTurnCap,
  peekSse,
  applyRecovery,
};
