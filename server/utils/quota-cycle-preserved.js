'use strict';

function createPreservedAttemptReader(rows) {
  const ordered = rows.map(({ attempt_id, snapshot }) => {
    const startedAt = new Date(snapshot.started_at).getTime();
    const endedAt = snapshot.ended_at ? new Date(snapshot.ended_at).getTime() : NaN;
    return { attempt_id, snapshot, startedAt: Number.isNaN(startedAt) ? -Infinity : startedAt, endedAt };
  }).sort((left, right) => left.startedAt - right.startedAt);
  const active = new Map();
  let next = 0;
  return ({ started_at, ended_at }) => {
    const start = new Date(started_at).getTime();
    const end = new Date(ended_at).getTime();
    for (const [id, entry] of active) {
      if (entry.endedAt <= start) active.delete(id);
    }
    while (next < ordered.length && ordered[next].startedAt < end) {
      const entry = ordered[next++];
      if (!(entry.endedAt <= start)) active.set(entry.attempt_id, entry);
    }
    return active.values();
  };
}

module.exports = { createPreservedAttemptReader };
