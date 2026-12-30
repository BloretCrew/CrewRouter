'use strict';

const { parentPort, workerData } = require('worker_threads');
const { loadCore, loadBank } = require('./model-trace-core');

(async () => {
  const core = await loadCore(workerData.version);
  let bank;
  if (workerData.bankText && workerData.detectorBytes) {
    const detectorBytes = Buffer.from(workerData.detectorBytes);
    bank = core.attachDetector(core.parseBankJson(workerData.bankText), detectorBytes);
  } else {
    ({ bank } = await loadBank(workerData.version || 'bundled'));
  }
  const result = core.analyzeGlobalOutputs(workerData.outputs, bank);
  parentPort.postMessage({ result });
})().catch(() => parentPort.postMessage({ error: '归因计算失败' }));
