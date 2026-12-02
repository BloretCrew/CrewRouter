'use strict';

function prepareAttempt(attemptId, snapshot) {
  const hasEnd = Boolean(snapshot.ended_at);
  return { attempt_id: attemptId, snapshot, hasEnd,
    startedAt: new Date(snapshot.started_at).getTime(), endedAt: hasEnd ? new Date(snapshot.ended_at).getTime() : NaN };
}

function attemptRelation({ snapshot, hasEnd, startedAt, endedAt }, intervalStart, intervalEnd) {
  if (startedAt >= intervalEnd || endedAt <= intervalStart) return null;
  if (!hasEnd) return 'pending';
  return !snapshot.termination_quality?.end_time_inferred && startedAt >= intervalStart && endedAt <= intervalEnd
    ? 'certain' : 'candidate';
}

const startOrder = ({ startedAt }) => Number.isNaN(startedAt) ? -Infinity : startedAt;

function createPreservedAttemptReader(rows) {
  const ordered = rows.map(({ attempt_id, snapshot }) => prepareAttempt(attempt_id, snapshot))
    .sort((left, right) => startOrder(left) - startOrder(right));
  const active = new Map();
  let next = 0;
  return ({ started_at, ended_at }) => {
    const start = new Date(started_at).getTime();
    const end = new Date(ended_at).getTime();
    for (const [id, entry] of active) {
      if (entry.endedAt <= start) active.delete(id);
    }
    while (next < ordered.length && startOrder(ordered[next]) < end) {
      const entry = ordered[next++];
      if (!(entry.endedAt <= start)) active.set(entry.attempt_id, entry);
    }
    return active.values();
  };
}

module.exports = { prepareAttempt, attemptRelation, createPreservedAttemptReader };
