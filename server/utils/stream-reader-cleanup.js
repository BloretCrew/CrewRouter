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

function watchClientStreamReader(reader, req, res) {
  const signal = req._requestLifecycle?.signal;
  const cleanup = createStreamReaderCleanup(reader);
  let closed = false;
  const onClose = () => {
    closed = true;
    cleanup.interrupt(signal?.reason);
  };
  const isDisconnected = () => closed || res.destroyed || res.writableEnded || signal?.aborted;
  res.once?.('close', onClose);
  signal?.addEventListener('abort', onClose, { once: true });
  return {
    isDisconnected,
    assertConnected() {
      signal?.throwIfAborted();
      if (isDisconnected()) {
        throw Object.assign(new Error('Client disconnected'), { name: 'AbortError', code: 'ERR_CANCELED' });
      }
    },
    async close() {
      if (isDisconnected()) onClose();
      try {
        await cleanup.close();
      } finally {
        res.removeListener?.('close', onClose);
        signal?.removeEventListener('abort', onClose);
      }
    },
  };
}

module.exports = { createStreamReaderCleanup, watchClientStreamReader };
