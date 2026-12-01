'use strict';

const { waitForResponseDrain } = require('./request-lifecycle');

function createStreamReaderCleanup(reader) {
  let cancellation;
  let closing;
  let interrupted = false;
  let stopWaiting;
  const cancel = reason => {
    cancellation ||= Promise.resolve().then(() => reader.cancel?.(reason)).catch(() => {});
    return cancellation;
  };
  const closeReader = async () => {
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
  };

  return {
    interrupt(reason) {
      interrupted = true;
      stopWaiting?.();
      void cancel(reason);
    },
    close() {
      closing ||= closeReader();
      return closing;
    },
  };
}

function watchClientStreamReader(reader, res, signal, onBackpressure) {
  const cleanup = createStreamReaderCleanup(reader);
  let backpressureCount = 0;
  let closed = false;
  const onClose = () => {
    closed = true;
    cleanup.interrupt(signal?.reason);
  };
  const isDisconnected = () => closed || res.destroyed || res.writableEnded || res.writableFinished || signal?.aborted;
  const assertConnected = () => {
    signal?.throwIfAborted();
    if (isDisconnected()) {
      throw Object.assign(new Error('Client disconnected'), { name: 'AbortError', code: 'ERR_CANCELED' });
    }
  };
  res.once?.('close', onClose);
  res.once?.('finish', onClose);
  signal?.addEventListener('abort', onClose, { once: true });
  const closeReader = () => {
    if (isDisconnected()) onClose();
    return cleanup.close();
  };
  const dispose = () => {
    res.removeListener?.('close', onClose);
    res.removeListener?.('finish', onClose);
    signal?.removeEventListener('abort', onClose);
  };
  return {
    isDisconnected,
    assertConnected,
    disconnect: onClose,
    closeReader,
    dispose,
    get backpressureCount() { return backpressureCount; },
    async write(data) {
      assertConnected();
      const ready = res.write(data);
      assertConnected();
      if (ready === false) {
        backpressureCount++;
        if (backpressureCount <= 3 || backpressureCount % 10 === 0) onBackpressure?.(backpressureCount);
        await waitForResponseDrain(res, signal);
        assertConnected();
      }
    },
    async close() {
      try {
        await closeReader();
      } finally {
        dispose();
      }
    },
  };
}

module.exports = { createStreamReaderCleanup, watchClientStreamReader };
