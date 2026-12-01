'use strict';

const API_KEY_CACHE_TTL = 60_000;
const apiKeyCache = new Map();
let apiKeyCleanupTimer = null;

function startApiKeyCleanupTimer() {
  if (apiKeyCleanupTimer) return;
  apiKeyCleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of apiKeyCache) {
      if (now - entry.timestamp > 2 * API_KEY_CACHE_TTL) apiKeyCache.delete(key);
    }
  }, API_KEY_CACHE_TTL);
  apiKeyCleanupTimer.unref?.();
}

function stopApiKeyCleanupTimer() {
  if (apiKeyCleanupTimer) clearInterval(apiKeyCleanupTimer);
  apiKeyCleanupTimer = null;
}

startApiKeyCleanupTimer();

function getCachedApiKey(apiKey) {
  const entry = apiKeyCache.get(apiKey);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > API_KEY_CACHE_TTL) {
    apiKeyCache.delete(apiKey);
    return null;
  }
  return entry.data;
}

function setCachedApiKey(apiKey, data) {
  apiKeyCache.set(apiKey, { data, timestamp: Date.now() });
}

function invalidateUserApiKeyCache(userId) {
  for (const [key, entry] of apiKeyCache) {
    if (entry.data.userId === userId) apiKeyCache.delete(key);
  }
}

function invalidateApiKeyCacheByKeyId(keyId) {
  for (const [key, entry] of apiKeyCache) {
    if (entry.data.keyId === keyId) apiKeyCache.delete(key);
  }
}

module.exports = {
  startApiKeyCleanupTimer,
  stopApiKeyCleanupTimer,
  getCachedApiKey,
  setCachedApiKey,
  invalidateUserApiKeyCache,
  invalidateApiKeyCacheByKeyId,
};
