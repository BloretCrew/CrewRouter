'use strict';

// 进程内活跃请求计数（多实例时为单实例视角，接口会标明 scope=instance）。

const active = new Set();
let peak = 0;

function beginRequest(key) {
  if (!key) return () => {};
  active.add(key);
  if (active.size > peak) peak = active.size;
  return () => active.delete(key);
}

function snapshot() {
  return { activeRequests: active.size, peakSinceBoot: peak };
}

module.exports = { beginRequest, snapshot };
