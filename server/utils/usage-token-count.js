'use strict';

const MAX_USAGE_TOKEN_COUNT = 2147483647;

function observedTokenCount(value) {
  const count = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return Number.isSafeInteger(count) && count >= 0 && count <= MAX_USAGE_TOKEN_COUNT ? count : null;
}

module.exports = { MAX_USAGE_TOKEN_COUNT, observedTokenCount };
