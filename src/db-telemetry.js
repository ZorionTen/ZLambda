function round2(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

export class DbTelemetry {
  constructor({ ttlMs = 15000, maxEntries = 500, now = () => Date.now() } = {}) {
    this.ttlMs = Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 0 ? Math.floor(Number(ttlMs)) : 15000;
    this.maxEntries = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : 500;
    this._now = typeof now === 'function' ? now : () => Date.now();
    this.startedAtMs = this._now();
    this.requests = 0;
    this.errors = 0;
    this.latencyTotalMs = 0;
    this.latencyMaxMs = 0;
    this.operations = new Map();
    this.cacheHits = 0;
    this.cacheMisses = 0;
    this.cacheEntries = 0;
    this.firestoreReads = 0;
    this.firestoreWrites = 0;
  }

  recordRequest(op, durationMs, ok) {
    const ms = Number.isFinite(Number(durationMs)) && Number(durationMs) >= 0 ? Number(durationMs) : 0;
    const label = typeof op === 'string' && op !== '' ? op : 'other';
    this.requests += 1;
    if (!ok) this.errors += 1;
    this.latencyTotalMs += ms;
    if (ms > this.latencyMaxMs) this.latencyMaxMs = ms;
    let entry = this.operations.get(label);
    if (!entry) {
      entry = { calls: 0, errors: 0, totalMs: 0, maxMs: 0 };
      this.operations.set(label, entry);
    }
    entry.calls += 1;
    if (!ok) entry.errors += 1;
    entry.totalMs += ms;
    if (ms > entry.maxMs) entry.maxMs = ms;
  }

  recordCacheHit() {
    this.cacheHits += 1;
  }

  recordCacheMiss() {
    this.cacheMisses += 1;
  }

  setCacheEntries(n) {
    this.cacheEntries = Number.isInteger(n) && n >= 0 ? n : 0;
  }

  recordFirestore(kind) {
    if (kind === 'write') this.firestoreWrites += 1;
    else if (kind === 'read') this.firestoreReads += 1;
  }

  snapshot() {
    const lookups = this.cacheHits + this.cacheMisses;
    const operations = {};
    for (const [op, entry] of this.operations) {
      operations[op] = {
        calls: entry.calls,
        errors: entry.errors,
        avgMs: entry.calls > 0 ? round2(entry.totalMs / entry.calls) : 0,
        maxMs: round2(entry.maxMs),
      };
    }
    return {
      requests: this.requests,
      errors: this.errors,
      cache: {
        hits: this.cacheHits,
        misses: this.cacheMisses,
        hitRate: lookups > 0 ? this.cacheHits / lookups : 0,
        entries: this.cacheEntries,
        maxEntries: this.maxEntries,
        ttlMs: this.ttlMs,
      },
      firestore: {
        reads: this.firestoreReads,
        writes: this.firestoreWrites,
        total: this.firestoreReads + this.firestoreWrites,
      },
      latency: {
        avgMs: this.requests > 0 ? round2(this.latencyTotalMs / this.requests) : 0,
        maxMs: round2(this.latencyMaxMs),
        totalMs: round2(this.latencyTotalMs),
      },
      operations,
      uptimeSeconds: round2(Math.max(0, this._now() - this.startedAtMs) / 1000),
      startedAt: new Date(this.startedAtMs).toISOString(),
    };
  }
}
