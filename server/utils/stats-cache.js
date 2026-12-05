'use strict';

const CACHE_TTL_MS = 15000;
const MAX_CACHE_ENTRIES = 64;

const responseCache = new Map();
const inFlight = new Map();

function pruneCache(now) {
  for (const [key, entry] of responseCache) {
    if (entry.expiresAt <= now) responseCache.delete(key);
  }
  while (responseCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = responseCache.keys().next().value;
    if (oldestKey === undefined) break;
    responseCache.delete(oldestKey);
  }
}

/**
 * Deduplicates concurrent stats queries and caches recent responses for a short TTL.
 */
async function cachedStatsQuery(key, fn, ttlMs = CACHE_TTL_MS) {
  const now = Date.now();
  const cached = responseCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  if (inFlight.has(key)) {
    return inFlight.get(key);
  }

  const promise = (async () => {
    try {
      const value = await fn();
      const doneAt = Date.now();
      pruneCache(doneAt);
      responseCache.set(key, { value, expiresAt: doneAt + ttlMs });
      return value;
    } finally {
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, promise);
  return promise;
}

module.exports = { cachedStatsQuery };
