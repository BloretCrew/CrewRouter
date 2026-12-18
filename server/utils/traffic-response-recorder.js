'use strict';

const fs = require('fs');
const path = require('path');

function currentBucketPath(directory, now = new Date()) {
  return path.join(directory, `traffic-${now.toISOString().slice(0, 10)}.jsonl`);
}

function createTrafficResponseRecorder({ enabled = process.env.TRAFFIC_RECORDING !== '0', outputDirectory } = {}) {
  if (!enabled) return function disabledTrafficRecorder(req, res, next) { next(); };
  const directory = outputDirectory || process.env.TRAFFIC_RECORD_DIR || path.join(__dirname, '../../data');
  const buckets = new Map();
  const MAX_BUCKETS = Number(process.env.TRAFFIC_MAX_BUCKETS || 4096);
  let writeScheduled = false;
  let writing = false;
  let pendingFile = null;

  function scheduleWrite() {
    if (writeScheduled) return;
    writeScheduled = true;
    const timer = setTimeout(flush, 1000);
    timer.unref?.();
  }

  function flush() {
    writeScheduled = false;
    if (writing || buckets.size === 0) return;
    writing = true;
    const now = new Date();
    pendingFile = currentBucketPath(directory, now);
    const chunk = [...buckets.values()].map(JSON.stringify).join('\n') + '\n';
    buckets.clear();
    fs.mkdir(directory, { recursive: true }, (mkdirError) => {
      if (mkdirError) return finishWrite(mkdirError);
      fs.appendFile(pendingFile, chunk, { encoding: 'utf8' }, finishWrite);
    });
    function finishWrite(error) {
      writing = false;
      if (error) {
        console.error('[traffic] 无法写入响应流量记录，后续记录将稍后重试:', error.code || error.message);
      } else if (buckets.size) {
        scheduleWrite();
      }
    }
  }

  return function recordCompletedResponse(req, res, next) {
    const write = res.write.bind(res);
    const end = res.end.bind(res);
    const length = (chunk, encoding) => typeof chunk === 'string' ? Buffer.byteLength(chunk, encoding) : chunk?.length || 0;
    let written = 0;
    res.write = function countedWrite(chunk, encoding, callback) {
      written += length(chunk, encoding);
      res._trafficBytesWritten = written;
      return write(chunk, encoding, callback);
    };
    res.end = function countedEnd(chunk, encoding, callback) {
      written += length(chunk, encoding);
      res._trafficBytesWritten = written;
      return end(chunk, encoding, callback);
    };
    res.on('finish', () => {
      const now = new Date();
      const minute = `${now.toISOString().slice(0, 14)}${String(Math.floor(now.getUTCSeconds() / 10) * 10).padStart(2, '0')}`;
      const bytes = res._trafficBytesWritten || Number(res.getHeader('Content-Length')) || 0;
      const key = `${minute}|${req.method}|${req.path || '/'}|${res.statusCode}|${String(res.getHeader('Content-Encoding') || '')}`;
      const bucket = buckets.get(key);
      if (bucket) {
        bucket.requests += 1;
        bucket.bytes += bytes;
        return;
      }
      if (buckets.size >= MAX_BUCKETS) {
        scheduleWrite();
        return;
      }
      buckets.set(key, {
        ts: now.toISOString(),
        method: req.method,
        path: req.path || '/',
        status: res.statusCode,
        requests: 1,
        // 聚合桶内累计响应字节；请求数单独累计，汇总时不要再次相乘。
        bytes,
        encoding: String(res.getHeader('Content-Encoding') || ''),
      });
      scheduleWrite();
    });
    next();
  };
}

module.exports = { createTrafficResponseRecorder };
