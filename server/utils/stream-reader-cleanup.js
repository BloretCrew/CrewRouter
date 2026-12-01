'use strict';

function createStreamReaderCleanup(reader) {
  let cancellation;
  let interrupted = false;
  let stopWaiting;
  const cancel = reason => {
    cancellation ||= Promise.resolve().then(() => reader.cancel?.(reason)).catch(() => {});
    return cancellation;
  };

  return {
    interrupt(reason) {
      interrupted = true;
      stopWaiting?.();
      void cancel(reason);
    },
    async close() {
      const pending = cancel();
      try {
        if (interrupted) await Promise.resolve();
        else await new Promise(resolve => {
          stopWaiting = resolve;
          void pending.then(resolve);
        });
      } finally {
        stopWaiting = undefined;
        try { reader.releaseLock?.(); } catch { /* ignore */ }
      }
    },
  };
}

module.exports = { createStreamReaderCleanup };
