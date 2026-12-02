'use strict';

function quotaNumber(value) {
  return value == null || value === '' ? null : Number(value);
}

function percent(item) {
  if (item.kind === 'window') return quotaNumber(item.used_percent);
  const total = quotaNumber(item.total);
  if (!(total > 0) || item.quality?.unlimited) return null;
  if (item.used != null) return quotaNumber(item.used) / total * 100;
  return item.remaining == null ? null : (total - quotaNumber(item.remaining)) / total * 100;
}

function classify(previous, item) {
  if (!previous) return 'initial';
  if (item.quality?.correction) return 'correction';
  if (previous.resets_at && item.resets_at) {
    const previousReset = new Date(previous.resets_at).getTime();
    if (new Date(item.resets_at) > previousReset && new Date(item.observed_at) >= previousReset) return 'reset';
  }
  if (quotaNumber(previous.total) !== quotaNumber(item.total)) return 'adjustment';
  if (item.kind === 'window') {
    const previousUsed = quotaNumber(previous.used_percent);
    const currentUsed = quotaNumber(item.used_percent);
    if (currentUsed < previousUsed) return 'reset';
    if (item.used_percent == null || previous.used_percent == null) return 'unknown';
    return currentUsed !== previousUsed ? 'consumption' : 'unchanged';
  }
  const compareUsed = item.used != null && previous.used != null;
  const compareRemaining = item.remaining != null && previous.remaining != null;
  const previousUsed = compareUsed ? quotaNumber(previous.used) : null;
  const currentUsed = compareUsed ? quotaNumber(item.used) : null;
  const previousRemaining = compareRemaining ? quotaNumber(previous.remaining) : null;
  const currentRemaining = compareRemaining ? quotaNumber(item.remaining) : null;
  if (item.kind === 'balance' && (currentRemaining > previousRemaining || currentUsed < previousUsed)) return 'topup';
  if (currentUsed !== previousUsed || currentRemaining !== previousRemaining) return 'consumption';
  return compareUsed || compareRemaining ? 'unchanged' : 'unknown';
}

function isCycleBoundary(event) {
  return event === 'reset' || event === 'topup' || event === 'adjustment';
}

module.exports = { quotaNumber, percent, classify, isCycleBoundary };
