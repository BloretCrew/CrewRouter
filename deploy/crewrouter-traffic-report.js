#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const dataDirectory = process.env.CREWROUTER_TRAFFIC_DIR || path.join(__dirname, '../data');
const DEFAULT_RETENTION_DAYS = 90;

function trafficFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory)
    .filter(name => /^traffic-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
    .sort()
    .map(name => path.join(directory, name));
}

function loadRecords(file) {
  if (!fs.existsSync(file)) return [];
  const records = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch {}
  }
  return records;
}

function summarize(records) {
  const byHour = new Map();
  for (const record of records) {
    if (!record.ts || !Number.isFinite(record.bytes)) continue;
    const hour = String(record.ts).slice(0, 13);
    const bytes = Number(record.bytes) || 0;
    const key = `${record.method || ''} ${record.path || '/'} ${record.status || 0}`;
    const row = byHour.get(hour) || { bytes: 0, paths: new Map(), pathsCount: new Map() };
    row.bytes += bytes;
    row.paths.set(record.path || '/', (row.paths.get(record.path || '/') || 0) + bytes);
    row.pathsCount.set(key, (row.pathsCount.get(key) || 0) + (Number(record.requests) || 1));
    byHour.set(hour, row);
  }
  return byHour;
}

function printReport(byHour, { days = 1 } = {}) {
  const hours = [...byHour.keys()].sort().slice(-days * 24);
  if (!hours.length) {
    console.log(`尚无流量记录。采集目录: ${dataDirectory}`);
    return;
  }
  for (const hour of hours) {
    const row = byHour.get(hour);
    console.log(`${hour}: ${row.bytes} bytes`);
    const top = [...row.paths.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    for (const [pathName, bytes] of top) console.log(`  ${pathName} ${bytes}`);
  }
}

function main() {
  const days = Math.max(1, Number(process.argv[2]) || 1);
  const cutoff = Date.now() - DEFAULT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const records = [];
  for (const file of trafficFiles(dataDirectory)) {
    const day = path.basename(file).slice(8, 18);
    const dayEnd = Date.parse(`${day}T23:59:59.999Z`);
    if (Number.isFinite(dayEnd) && dayEnd < cutoff && Number(dayEnd) + 2 * 24 * 60 * 60 * 1000 < Date.now()) {
      fs.unlinkSync(file);
      continue;
    }
    records.push(...loadRecords(file));
  }
  printReport(summarize(records), { days });
}

if (require.main === module) main();

module.exports = { DEFAULT_RETENTION_DAYS, loadRecords, printReport, summarize, trafficFiles };
