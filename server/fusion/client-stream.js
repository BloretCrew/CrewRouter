'use strict';

const { combineAbortSignals, releaseCombinedAbortSignal, waitForResponseDrain } = require('../utils/request-lifecycle');

function createFusionClientStream(res, req = res.req, externalSignal) {
  const controller = new AbortController();
  const signal = combineAbortSignals(controller.signal, externalSignal, req?._requestLifecycle?.signal);
  const disconnect = () => controller.abort();
  const onRequestClose = () => { if (!req.complete) disconnect(); };
  const isClosed = () => signal.aborted || req?.aborted || res.destroyed || res.writableEnded || res.writableFinished;
  const assertConnected = () => {
    signal.throwIfAborted();
    if (isClosed()) throw Object.assign(new Error('Client disconnected'), { name: 'AbortError', code: 'ERR_CANCELED' });
  };

  req?.once?.('close', onRequestClose);
  req?.once?.('aborted', disconnect);
  res.once?.('close', disconnect);
  res.once?.('finish', disconnect);
  if (isClosed()) disconnect();

  return {
    signal,
    isClosed,
    assertConnected,
    async write(wire, operationSignal = signal) {
      assertConnected();
      operationSignal.throwIfAborted();
      try {
        const ready = res.write(wire);
        assertConnected();
        if (ready === false) {
          await waitForResponseDrain(res, operationSignal);
          assertConnected();
        }
      } catch (error) {
        if (operationSignal.aborted) throw operationSignal.reason;
        controller.abort(error);
        throw error;
      }
      operationSignal.throwIfAborted();
    },
    dispose() {
      req?.removeListener?.('close', onRequestClose);
      req?.removeListener?.('aborted', disconnect);
      res.removeListener?.('close', disconnect);
      res.removeListener?.('finish', disconnect);
      releaseCombinedAbortSignal(signal);
    }
  };
}

module.exports = { createFusionClientStream };
