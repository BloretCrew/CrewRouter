'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const { requireAuth, requireAdmin } = require('../../middleware/auth');

const router = express.Router();
const DATA_DIR = process.env.CREWROUTER_TRAFFIC_DIR || path.join(__dirname, '../../../data');
const STATUS_FILE = process.env.CREWROUTER_TRAFFIC_STATUS || '/run/crewrouter-traffic-status';

function readJsonLines(file) {
  const records = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      if (record && record.ts && Number.isFinite(Number(record.bytes))) records.push(record);
    } catch (_) {}
  }
  return records;
}

function summarize(records, now = Date.now()) {
  const hourCutoff = now - 60 * 60 * 1000;
  const dayCutoff = now - 24 * 60 * 60 * 1000;
  const result = { hour: 0, day: 0, requests: 0, paths: new Map(), hours: [] };
  const hours = new Map();
  for (const record of records) {
    const timestamp = Date.parse(record.ts);
    if (!Number.isFinite(timestamp)) continue;
    const requests = Number(record.requests) || 1;
    // bytes 已经是该聚合桶内所有响应的累计值，requests 单独用于统计请求数。
    const bytes = Number(record.bytes) || 0;
    if (timestamp >= hourCutoff) result.hour += bytes;
    if (timestamp >= dayCutoff) {
      result.day += bytes;
      result.requests += requests;
      result.paths.set(record.path || '/', (result.paths.get(record.path || '/') || 0) + bytes);
    }
    const hour = record.ts.slice(0, 13);
    if (timestamp >= dayCutoff) {
      hours.set(hour, (hours.get(hour) || 0) + bytes);
    }
  }
  result.hours = [...hours.entries()].sort().map(([hour, bytes]) => ({ hour, bytes }));
  result.topPaths = [...result.paths.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20)
    .map(([pathName, bytes]) => ({ path: pathName, bytes }));
  delete result.paths;
  return result;
}

router.get('/traffic', requireAuth, requireAdmin, (req, res) => {
  try {
    const files = fs.existsSync(DATA_DIR)
      ? fs.readdirSync(DATA_DIR).filter(name => /^traffic-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort().slice(-2)
      : [];
    const records = files.flatMap(name => readJsonLines(path.join(DATA_DIR, name)));
    const status = fs.existsSync(STATUS_FILE) ? fs.readFileSync(STATUS_FILE, 'utf8').trim().split('\t') : [];
    const publicCode = /^\d+$/.test(status[7] || '') ? Number(status[7]) : null;
    res.set('Cache-Control', 'no-store').json({
      source: 'origin-response',
      scope: 'CrewRouter 源站响应字节；不含 ESA 边缘缓存命中、TLS 和请求头开销，也不等于 ESA 计费流量',
      status: {
        state: status[0] || 'unknown', reason: status[1] || '',
        sampled_at: Number(status[2]) || null,
        origin_hour_bytes: Number(status[3]) || 0, origin_day_bytes: Number(status[4]) || 0,
        esa_hour_bytes: Number(status[5]) || 0, healthy: status[6] === '1',
        origin_healthy: status[6] === '1',
        public_code: publicCode,
        public_checked_at: Number(status[8]) || null,
        public_state: status[9] || 'unknown',
      },
      summary: summarize(records),
    });
  } catch (error) {
    res.status(500).json({ error: '无法读取流量监测数据' });
  }
});

module.exports = router;
module.exports.summarize = summarize;
