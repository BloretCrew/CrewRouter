'use strict';

function createDailyTaskScheduler({ hour, minute, run, onError, onSchedule }) {
  let started = false;
  let timer;
  let active;

  function schedule() {
    if (!started) return;
    const now = new Date();
    const next = new Date(now);
    next.setHours(hour, minute, 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);
    timer = setTimeout(() => {
      timer = undefined;
      execute(false);
    }, next.getTime() - now.getTime());
    timer.unref?.();
    onSchedule(next);
  }

  function execute(initial) {
    active = Promise.resolve().then(run).catch(error => {
      onError(error, initial);
    }).finally(() => {
      active = undefined;
      schedule();
    });
  }

  return {
    start({ immediate = false } = {}) {
      if (started || active) return;
      started = true;
      if (immediate) execute(true);
      else schedule();
    },
    async stop() {
      started = false;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      await active;
    },
  };
}

module.exports = { createDailyTaskScheduler };
