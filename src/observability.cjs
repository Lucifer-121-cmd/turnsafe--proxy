'use strict';

const crypto = require('node:crypto');

const LEVELS = { silent: 0, error: 1, info: 2, debug: 3 };

// Session identifiers are user data. Log and display a stable short hash
// instead of the raw value, so the same conversation is recognisable across
// lines without exposing the identifier itself.
function fingerprint(value) {
  if (!value) return '-';
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 8);
}

function createLogger(level = 'info') {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const write = (name, fields) => {
    const stamp = new Date().toISOString();
    const detail = fields && Object.keys(fields).length
      ? ` ${JSON.stringify(fields)}`
      : '';
    process.stderr.write(`${stamp} ${name}${detail}\n`);
  };
  return {
    level,
    enabled: (name) => (LEVELS[name] ?? 0) <= threshold && threshold > 0,
    error: (message, fields) => { if (threshold >= LEVELS.error) write('ERROR', { message, ...fields }); },
    info: (message, fields) => { if (threshold >= LEVELS.info) write('INFO', { message, ...fields }); },
    debug: (message, fields) => { if (threshold >= LEVELS.debug) write('DEBUG', { message, ...fields }); },
  };
}

// Bounded, in-memory record of what TurnSafe did to each conversation.
// Nothing is persisted; restarting the proxy resets the counters.
class SessionStats {
  constructor({ maxSessions = 100, maxEvents = 200 } = {}) {
    this.maxSessions = maxSessions;
    this.maxEvents = maxEvents;
    this.sessions = new Map();
    this.events = [];
    this.totals = { requests: 0, rotations: 0, folds: 0, recoveries: 0, errors: 0 };
  }

  #entry(id) {
    let entry = this.sessions.get(id);
    if (!entry) {
      entry = {
        id,
        requests: 0,
        rotations: 0,
        folds: 0,
        recoveries: 0,
        errors: 0,
        lastRequestAt: null,
        lastProviderTurns: null,
        maxProviderTurns: 0,
        turnsAtLastRotation: null,
        lastPayloadItems: null,
        hasPreviousResponseId: false,
        lastTurnsBeforeFold: null,
        lastKeptTurns: null,
        lastArchivedItems: null,
        lastAction: null,
        epoch: 0,
      };
      this.sessions.set(id, entry);
      if (this.sessions.size > this.maxSessions) {
        const oldest = [...this.sessions.entries()]
          .sort((a, b) => String(a[1].lastRequestAt || '').localeCompare(String(b[1].lastRequestAt || '')))[0];
        if (oldest) this.sessions.delete(oldest[0]);
      }
    }
    return entry;
  }

  #event(event) {
    this.events.push({ at: new Date().toISOString(), ...event });
    if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents);
  }

  // `lastProviderTurns` describes only the most recent request. Background or
  // auxiliary calls (titles, summaries) carry little history and would mask the
  // real conversation size, so `maxProviderTurns` records the high-water mark —
  // the number that actually predicts when folding will fire.
  request(id, { providerTurns, epoch, count, payloadItems, hasPreviousResponseId }) {
    const entry = this.#entry(id);
    entry.requests++;
    entry.lastRequestAt = new Date().toISOString();
    entry.lastProviderTurns = providerTurns;
    if (Number.isInteger(providerTurns) && providerTurns > (entry.maxProviderTurns || 0)) {
      entry.maxProviderTurns = providerTurns;
    }
    if (Number.isInteger(payloadItems)) entry.lastPayloadItems = payloadItems;
    if (typeof hasPreviousResponseId === 'boolean') entry.hasPreviousResponseId = hasPreviousResponseId;
    entry.epoch = epoch;
    entry.count = count;
    this.totals.requests++;
    return entry;
  }

  rotation(id, { from, to, count, turnsAtRotation }) {
    const entry = this.#entry(id);
    entry.rotations++;
    entry.lastAction = 'rotate';
    entry.lastRotationAt = new Date().toISOString();
    if (Number.isInteger(turnsAtRotation)) entry.turnsAtLastRotation = turnsAtRotation;
    this.totals.rotations++;
    this.#event({ action: 'rotate', session: id, atRequest: count, turnsAtRotation, from, to });
  }

  fold(id, { before, kept, archivedItems, reason }) {
    const entry = this.#entry(id);
    entry.folds++;
    entry.lastAction = 'fold';
    entry.lastTurnsBeforeFold = before;
    entry.lastKeptTurns = kept;
    entry.lastArchivedItems = archivedItems;
    entry.lastFoldAt = new Date().toISOString();
    this.totals.folds++;
    this.#event({ action: 'fold', session: id, providerTurnsBefore: before, kept, archivedItems, reason });
  }

  recovery(id, { kind, attempt }) {
    const entry = this.#entry(id);
    entry.recoveries++;
    this.totals.recoveries++;
    this.#event({ action: 'recovery', session: id, kind, attempt });
  }

  error(id, { status }) {
    const entry = this.#entry(id);
    entry.errors++;
    this.totals.errors++;
    this.#event({ action: 'error', session: id, status });
  }

  snapshot() {
    return {
      totals: { ...this.totals },
      sessions: [...this.sessions.values()]
        .sort((a, b) => String(b.lastRequestAt || '').localeCompare(String(a.lastRequestAt || ''))),
      recentEvents: [...this.events].reverse().slice(0, 50),
    };
  }
}

module.exports = { createLogger, SessionStats, fingerprint, LEVELS };
