'use strict';

const { isDeepStrictEqual } = require('node:util');
const { buildReport } = require('./quota-cycle-report');
const { requestFactsByCycle, readReportPublicationInputs } = require('./quota-cycle-read');

const MAX_REPORT_VERSIONS = 10;
const REPORT_BATCH_SIZE = 8;

function* reportBatches(cycles) {
  for (let offset = 0; offset < cycles.length; offset += REPORT_BATCH_SIZE) {
    yield cycles.slice(offset, offset + REPORT_BATCH_SIZE);
  }
}

async function readPublicationBatch(db, cycles) {
  const cycleIds = cycles.map(cycle => cycle.id);
  const factsByCycle = await requestFactsByCycle(db, cycleIds);
  const inputsByCycle = await readReportPublicationInputs(db, cycleIds);
  return cycles.map(cycle => ({ cycle, facts: factsByCycle.get(cycle.id) ?? [], inputs: inputsByCycle.get(cycle.id) }));
}

function comparableReport(value) {
  const copy = JSON.parse(JSON.stringify(value));
  delete copy.cycle.version;
  for (const interval of copy.audit?.intervals || []) {
    delete interval.version;
    delete interval.needs_link;
  }
  return copy;
}

function preparePublication(cycle, reason, facts, coverage, { quota, previousVersion, previousReport }) {
  const payload = buildReport(cycle, quota, facts, { coverage });
  const unchanged = previousReport && isDeepStrictEqual(comparableReport(previousReport), comparableReport(payload));
  const { id, state, confirmed_at, quality } = cycle;
  return { id, state, confirmed_at, quality, version: unchanged ? previousReport.cycle.version : cycle.version, reason,
    report: unchanged ? null : payload,
    cutoff: unchanged ? null : Math.max(cycle.version, previousVersion ?? 0) - MAX_REPORT_VERSIONS };
}

async function publishReports(db, publications) {
  await db.query(`WITH publications AS (
    SELECT * FROM jsonb_to_recordset($1::jsonb) AS item(id uuid,state text,confirmed_at timestamptz,
      quality jsonb,version integer,reason text,report jsonb,cutoff integer)
  ), synced_intervals AS (
    UPDATE quota_change_intervals target SET version=item.version FROM publications item
    WHERE target.cycle_id=item.id AND item.report IS NULL AND target.version<>item.version
  ), synced_requests AS (
    UPDATE quota_interval_requests target SET version=item.version FROM publications item
    WHERE target.cycle_id=item.id AND item.report IS NULL AND target.version<>item.version
  ), updated AS (
    UPDATE quota_cycles target SET state=item.state,confirmed_at=item.confirmed_at,quality=item.quality,version=item.version
    FROM publications item WHERE target.id=item.id AND (item.report IS NOT NULL OR
      (target.state,target.confirmed_at,target.quality,target.version) IS DISTINCT FROM (item.state,item.confirmed_at,item.quality,item.version))
    RETURNING target.id,target.version
  ), saved AS (
    INSERT INTO quota_cycle_reports(cycle_id,version,reason,report)
    SELECT updated.id,updated.version,item.reason,item.report FROM updated JOIN publications item USING (id)
    WHERE updated.version>item.cutoff ON CONFLICT DO NOTHING
  ) DELETE FROM quota_cycle_reports target USING publications item
    WHERE target.cycle_id=item.id AND target.version<=item.cutoff`, [JSON.stringify(publications)]);
}

module.exports = { reportBatches, readPublicationBatch, preparePublication, publishReports };
