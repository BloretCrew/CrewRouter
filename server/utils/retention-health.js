'use strict';

const http = require('http');
const config = require('../config-loader');

let listener;
const loopbackByWildcard = { '::': '::1', '0.0.0.0': '127.0.0.1' };

function setRetentionHealthListener(server) {
  listener = server;
}

function isHealthy() {
  const address = listener?.address();
  if (listener !== undefined && !address) return Promise.resolve(false);
  const endpoint = typeof address === 'string' ? { socketPath: address } : {
    host: loopbackByWildcard[address?.address] ?? address?.address ?? '127.0.0.1',
    port: address?.port ?? (config.app?.port || 20003),
  };
  return new Promise(resolve => {
    const req = http.get({ ...endpoint, path: '/api/version', timeout: 3000 }, res => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function confirmRetentionHealth({ retries = 1, delayMs = 800, onRetry } = {}) {
  if (await isHealthy()) return true;
  for (let attempt = 1; attempt <= retries; attempt++) {
    onRetry?.(attempt);
    await new Promise(resolve => setTimeout(resolve, delayMs));
    if (await isHealthy()) return true;
  }
  return false;
}

module.exports = { isHealthy, confirmRetentionHealth, setRetentionHealthListener };
