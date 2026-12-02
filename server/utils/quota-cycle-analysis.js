'use strict';

const crypto = require('node:crypto');
const stats = require('./provider-quota-stats');
const { summarize, captureCoverage } = require('./quota-cycle-report');
const { transaction, createRequestTableProbe, createRequestSampleReader } = require('./quota-cycle-read');
const { reportBatches, readPublicationBatch, preparePublication, publishReports } = require('./quota-cycle-publication');
const { createPreservedAttemptReader } = require('./quota-cycle-preserved');
const { linkRequests } = require('./quota-cycle-attribution');
const { ensureQuotaCycleSchema } = require('./quota-cycle-schema');
const quotaCycleQueries = require('./quota-cycle-queries');
const { DEFAULTS } = require('./request-quota-config');

const uuid = value => {
  const hex = crypto.createHash('sha256').update(value).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
const iso = value => value == null ? null : new Date(value).toISOString();
const num = value => value == null || value === '' ? null : Number(value);
const json = value => typeof value === 'string' ? JSON.parse(value) : value || {};
function sampleSnapshot(item) {
  const result = {};
  for (const field of ['kind', 'unit', 'window_key', 'total', 'used', 'remaining', 'used_percent', 'resets_at']) {
    if (item[field] !== undefined) result[field] = item[field];
  }
  result.quality = {};
  for (const field of ['cached', 'source', 'precision', 'correction', 'unlimited', 'unknown_used', 'legacy', 'event']) {
    const value = item.quality?.[field];
    if (['string', 'number', 'boolean'].includes(typeof value) || value === null) result.quality[field] = value;
  }
  return result;
}
function percent(item) {
  if (item.kind === 'window') return num(item.used_percent);
  const total = num(item.total);
  if (!(total > 0) || item.quality?.unlimited) return null;
  if (item.used != null) return num(item.used) / total * 100;
  return item.remaining == null ? null : (total - num(item.remaining)) / total * 100;
}
function classify(previous, item) {
  if (!previous) return 'initial';
  if (item.quality?.correction) return 'correction';
  if (previous.resets_at && item.resets_at && new Date(item.resets_at) > new Date(previous.resets_at) && new Date(item.observed_at) >= new Date(previous.resets_at)) return 'reset';
  if (num(previous.total) !== num(item.total)) return 'adjustment';
  if (item.kind === 'window' && num(item.used_percent) < num(previous.used_percent)) return 'reset';
  if (item.kind === 'balance' && ((item.remaining != null && previous.remaining != null && num(item.remaining) > num(previous.remaining)) || (item.used != null && previous.used != null && num(item.used) < num(previous.used)))) return 'topup';
  const fields = item.kind === 'window' ? ['used_percent'] : ['used', 'remaining'];
  if (fields.some(key => item[key] != null && previous[key] != null && num(item[key]) !== num(previous[key]))) return 'consumption';
  return fields.every(key => item[key] == null || previous[key] == null) ? 'unknown' : 'unchanged';
}

async function saveChangeInterval(db, cycle, sequence, baseline, item, event, kind, { rewrite = false, progress } = {}) {
  const id = uuid(`${cycle.id}:${sequence}`);
  const writeInterval = `INSERT INTO quota_change_intervals AS current
    (id,cycle_id,sequence,started_at,ended_at,event,before_snapshot,after_snapshot,version,observed_consumption,percent_change)
    VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,
      CASE WHEN $6='consumption' AND $10='balance' THEN COALESCE(($8::jsonb->>'used')::numeric-($7::jsonb->>'used')::numeric,($7::jsonb->>'remaining')::numeric-($8::jsonb->>'remaining')::numeric) END,
      CASE WHEN $6='consumption' AND $10='window' THEN ($8::jsonb->>'used_percent')::numeric-($7::jsonb->>'used_percent')::numeric END)
    ON CONFLICT(id) DO UPDATE SET ended_at=EXCLUDED.ended_at,event=EXCLUDED.event,after_snapshot=EXCLUDED.after_snapshot,
      observed_consumption=EXCLUDED.observed_consumption,percent_change=EXCLUDED.percent_change,
      started_at=CASE WHEN $11 THEN EXCLUDED.started_at ELSE current.started_at END,
      before_snapshot=CASE WHEN $11 THEN EXCLUDED.before_snapshot ELSE current.before_snapshot END,
      version=CASE WHEN $11 THEN EXCLUDED.version ELSE current.version END,
      needs_link=NOT $11 OR current.needs_link`;
  const params = [id, cycle.id, sequence, baseline.observed_at, item.observed_at, event,
    JSON.stringify(baseline), JSON.stringify(item), cycle.version, kind, rewrite];
  if (progress) {
    await db.query(`WITH saved_interval AS (${writeInterval})
      UPDATE quota_cycles SET final_snapshot=$8::jsonb,end_percent=$12,resets_at=COALESCE($13,resets_at),quality=$14::jsonb,
        exhausted_at=CASE WHEN confirmed_at IS NULL THEN COALESCE(exhausted_at,$15) ELSE exhausted_at END,
        reconciliation_due_at=CASE WHEN confirmed_at IS NULL THEN COALESCE(reconciliation_due_at,$16) ELSE reconciliation_due_at END,
        state=CASE WHEN confirmed_at IS NULL AND $15::timestamptz IS NOT NULL THEN 'exhausted_pending_reconciliation' ELSE state END WHERE id=$2`,
    [...params, progress.usedPercent, item.resets_at, JSON.stringify(progress.quality), progress.exhaustedAt, progress.due]);
  } else {
    await db.query(writeInterval, params);
  }
  return { id, started_at: baseline.observed_at, ended_at: item.observed_at, event };
}

async function rebuild(db, accountId, kind, unit, windowKey, reader, options) {
  const { rows: samples } = await db.query(`WITH latest_samples AS (
    SELECT DISTINCT ON(observed_at) id,observed_at FROM quota_cycle_samples
    WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4
    ORDER BY observed_at,received_at DESC,id DESC
  ) SELECT sample.id,sample.observation_id,sample.provider_id,latest_samples.observed_at,sample.snapshot
    FROM latest_samples JOIN quota_cycle_samples sample USING (id)
    ORDER BY latest_samples.observed_at`, [accountId, kind, unit, windowKey]);
  const { rows: previousCycles } = await db.query(`SELECT id,version,confirmed_at FROM quota_cycles
    WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4 FOR UPDATE`, [accountId, kind, unit, windowKey]);
  const prior = new Map(previousCycles.map(row => [row.id, row]));
  const preserved = await db.query(`WITH preserved_keys AS (
    SELECT DISTINCT ON(r.attempt_id) r.attempt_id,r.interval_id
    FROM quota_interval_requests r JOIN quota_cycles c ON c.id=r.cycle_id
    WHERE c.account_id=$1 AND c.kind=$2 AND c.unit=$3 AND c.window_key=$4
    ORDER BY r.attempt_id,c.started_at DESC,r.version DESC,r.interval_id
  ) SELECT preserved_keys.attempt_id,detail.snapshot FROM preserved_keys
    JOIN quota_interval_requests detail USING (interval_id,attempt_id)
    ORDER BY preserved_keys.attempt_id`, [accountId, kind, unit, windowKey]);
  const preservedForInterval = createPreservedAttemptReader(preserved.rows);
  let cycle, previous, baseline, sequence = 0;
  const activeIds = new Set();
  const pendingAttemptIds = new Set();
  const now = options.now ? new Date(options.now) : new Date();
  const wait = options.reconciliationSeconds ?? DEFAULTS.reconciliation_seconds;
  if (!Number.isFinite(wait) || wait < 0) throw stats.invalid('无效的对账等待期');
  async function saveCycle() {
    if (!cycle) return;
    cycle.final_snapshot = previous;
    cycle.end_percent = percent(previous);
    cycle.quality.pending_requests = pendingAttemptIds.size;
    if (cycle.exhausted_at && ['active', 'partial', 'exhausted_pending_reconciliation', 'complete'].includes(cycle.state)) {
      cycle.reconciliation_due_at = new Date(new Date(cycle.exhausted_at).getTime() + wait * 1000).toISOString();
      const ready = now >= new Date(cycle.reconciliation_due_at);
      cycle.state = ready ? cycle.start_percent === 0 && !cycle.quality.gap && !cycle.quality.correction && !cycle.quality.pending_requests ? 'complete' : 'partial' : 'exhausted_pending_reconciliation';
      if (ready) cycle.confirmed_at = prior.get(cycle.id)?.confirmed_at || now.toISOString();
    }
    await db.query(`WITH removed AS (
      DELETE FROM quota_change_intervals WHERE cycle_id=$1 AND sequence>$10
    ) UPDATE quota_cycles SET ended_at=$2,end_percent=$3,state=$4,exhausted_at=$5,confirmed_at=$6,
      reconciliation_due_at=$7,final_snapshot=$8::jsonb,quality=$9::jsonb WHERE id=$1`,
    [cycle.id, cycle.ended_at, cycle.end_percent, cycle.state, cycle.exhausted_at, cycle.confirmed_at,
      cycle.reconciliation_due_at, JSON.stringify(previous), JSON.stringify(cycle.quality), sequence]);
    pendingAttemptIds.clear();
  }
  async function interval(item, event) {
    sequence++;
    const saved = await saveChangeInterval(db, cycle, sequence, baseline, item, event, kind, { rewrite: true });
    await linkRequests(db, saved, cycle, reader, { preserved: preservedForInterval(saved), pendingAttemptIds });
    baseline = item;
  }
  for (const sample of samples) {
    const item = { ...sample.snapshot, sample_id: sample.id, observation_id: sample.observation_id, observed_at: iso(sample.observed_at), quality: json(sample.snapshot.quality) };
    const event = classify(previous, item);
    if (cycle && ['reset', 'adjustment', 'topup'].includes(event)) {
      await interval(item, event);
      cycle.ended_at = item.observed_at;
      cycle.state = event === 'reset' ? cycle.exhausted_at ? cycle.state : 'reset_before_exhaustion' : 'adjusted';
      await saveCycle(); cycle = null;
    }
    if (!cycle) {
      const id = uuid(`${accountId}:${kind}:${unit}:${windowKey}:${sample.id}`), oldCycle = prior.get(id);
      cycle = { id, account_id: accountId, provider_id: sample.provider_id, kind, unit, window_key: windowKey,
        started_at: item.observed_at, ended_at: null, resets_at: item.resets_at, start_percent: percent(item), end_percent: percent(item),
        state: percent(item) === 0 ? 'active' : 'partial', inferred: !item.resets_at, exhausted_at: null, confirmed_at: null, reconciliation_due_at: null,
        version: (oldCycle?.version || 0) + 1, quality: { initial_gap: percent(item) !== 0 }, initial_snapshot: item, final_snapshot: item };
      sequence = 0; baseline = item; activeIds.add(id);
      await db.query(`INSERT INTO quota_cycles(id,account_id,provider_id,kind,unit,window_key,started_at,resets_at,start_percent,end_percent,state,inferred,version,initial_snapshot,final_snapshot)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11,$12,$13::jsonb,$13::jsonb)
        ON CONFLICT(id) DO UPDATE SET version=EXCLUDED.version,initial_snapshot=EXCLUDED.initial_snapshot,start_percent=EXCLUDED.start_percent`,
      [id, accountId, sample.provider_id, kind, unit, windowKey, item.observed_at, item.resets_at, cycle.start_percent, cycle.state, cycle.inferred, cycle.version, JSON.stringify(item)]);
    } else if (event !== 'unchanged') await interval(item, event);
    if (previous && new Date(item.observed_at) - new Date(previous.observed_at) > (options.gapSeconds ?? 86400) * 1000) cycle.quality.gap = true;
    if (item.quality?.correction) cycle.quality.correction = true;
    cycle.quality.samples = (cycle.quality.samples || 0) + 1;
    if (item.quality?.cached) cycle.quality.cached_samples = (cycle.quality.cached_samples || 0) + 1;
    if (percent(item) >= 100 && percent(item) !== null && !cycle.exhausted_at) cycle.exhausted_at = item.observed_at;
    previous = item;
  }
  if (cycle) {
    if (baseline.observed_at !== previous.observed_at) await interval(previous, 'unchanged');
    await saveCycle();
  }
  const staleIds = previousCycles.filter(({ id }) => !activeIds.has(id)).map(({ id }) => id);
  for (const batch of reportBatches(staleIds)) {
    const { rows: staleCycles } = await db.query('SELECT * FROM quota_cycles WHERE id=ANY($1::uuid[])', [batch]);
    const reports = await readPublicationBatch(db, staleCycles);
    const publications = reports.map(({ cycle: stale, facts, inputs }) => {
      stale.state = 'invalidated';
      stale.version++;
      return preparePublication(stale, 'reconciliation_invalidated', facts, undefined, inputs);
    });
    await publishReports(db, publications);
  }
  return [...activeIds];
}
async function markSeriesDirty(db, accountId) {
  if (!accountId) return;
  const installed = await db.query("SELECT to_regclass('quota_cycle_series') AS name");
  if (!installed.rows[0]?.name) return;
  await db.query('UPDATE quota_cycle_series SET dirty=TRUE,request_dirty=TRUE WHERE account_id=$1', [accountId]);
}
async function incremental(db, series, sample, cycle, options, partialObservation) {
  const item = { ...sample.snapshot, sample_id: sample.id, observation_id: sample.observation_id, observed_at: iso(sample.observed_at) };
  const previous = cycle?.final_snapshot;
  const usedPercent = percent(item);
  const exhaustedAt = usedPercent !== null && usedPercent >= 100 ? item.observed_at : null;
  const due = exhaustedAt && new Date(new Date(exhaustedAt).getTime() + (options.reconciliationSeconds ?? DEFAULTS.reconciliation_seconds) * 1000);
  const partialQuality = partialObservation ? { gap: true, partial_observation: true } : {};
  const event = classify(previous, item);
  const boundary = ['reset','topup','adjustment'].includes(event);
  if (!cycle || boundary) {
    const id = uuid(`${series.join(':')}:${sample.id}`);
    const state = exhaustedAt ? 'exhausted_pending_reconciliation' : usedPercent === 0 ? 'active' : 'partial';
    const sequence = (cycle?.last_sequence ?? 0) + 1;
    await db.query(`WITH closed AS (
      UPDATE quota_cycles SET ended_at=$7,state=CASE WHEN exhausted_at IS NOT NULL AND $16='reset' THEN state
        WHEN $16='reset' THEN 'reset_before_exhaustion' ELSE 'adjusted' END WHERE id=$17 RETURNING id,version
    ), boundary_interval AS (
      INSERT INTO quota_change_intervals(id,cycle_id,sequence,started_at,ended_at,event,before_snapshot,after_snapshot,version)
      SELECT $18,id,$19,$20,$7,$16,$21::jsonb,$12::jsonb,version FROM closed
    ) INSERT INTO quota_cycles(id,account_id,provider_id,kind,unit,window_key,started_at,resets_at,start_percent,end_percent,state,inferred,initial_snapshot,final_snapshot,quality,version,exhausted_at,reconciliation_due_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11,$12::jsonb,$12::jsonb,$13::jsonb,0,$14,$15)`,
    [id,series[0],sample.provider_id,series[1],series[2],series[3],item.observed_at,item.resets_at,usedPercent,state,!item.resets_at,
      JSON.stringify(item),JSON.stringify({samples:1,initial_gap:usedPercent!==0,...partialQuality}),exhaustedAt,due,
      event,cycle?.id ?? null,cycle ? uuid(`${cycle.id}:${sequence}`) : null,sequence,previous?.observed_at ?? null,previous ? JSON.stringify(previous) : null]);
    return id;
  }
  const extend = cycle.last_event === 'unchanged';
  const sequence = extend ? cycle.last_sequence : (cycle.last_sequence ?? 0) + 1;
  const baseline = extend ? cycle.last_baseline : previous;
  const quality = { ...cycle.quality,samples:(cycle.quality.samples||0)+1,...partialQuality };
  if (item.resets_at && new Date(item.observed_at)>=new Date(item.resets_at)) { quality.stale_window_boundary=true; quality.gap=true; }
  if (item.quality?.cached) { quality.cached_samples=(quality.cached_samples||0)+1; quality.gap=true; }
  if (new Date(item.observed_at)-new Date(previous.observed_at)>(options.gapSeconds??86400)*1000) quality.gap=true;
  await saveChangeInterval(db, cycle, sequence, baseline, item, classify(baseline, item), series[1], {
    progress: { usedPercent, quality, exhaustedAt, due },
  });
  return cycle.id;
}
async function saveObservationSample(db, series, seriesKey, observation, item) {
  const { id, providerId, observedAt } = observation;
  const sql = `WITH locked_series AS (
    SELECT 1 FROM quota_cycle_series
    WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4 FOR UPDATE
  ), inserted AS (
    INSERT INTO quota_cycle_samples(account_id,kind,unit,window_key,id,observation_id,provider_id,observed_at,snapshot)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb FROM locked_series ON CONFLICT DO NOTHING
    RETURNING id,observation_id,provider_id,observed_at,snapshot
  ), accepted AS (
    UPDATE quota_cycle_series AS series SET dirty=TRUE,
      rebuild_required=series.rebuild_required OR $10 OR COALESCE(inserted.observed_at<=series.last_observed_at,FALSE),
      last_observed_at=GREATEST(series.last_observed_at,inserted.observed_at)
      FROM inserted WHERE series.account_id=$1 AND series.kind=$2 AND series.unit=$3 AND series.window_key=$4
      RETURNING inserted.*,series.rebuild_required,series.account_id,series.kind,series.unit,series.window_key
  ), progress AS (
    SELECT accepted.id,accepted.observation_id,accepted.provider_id,accepted.observed_at,accepted.snapshot,
      row_to_json(latest) AS cycle,last_interval.sequence AS last_sequence,last_interval.event AS last_event,
      last_interval.before_snapshot AS last_baseline
    FROM accepted LEFT JOIN LATERAL (
      SELECT id,final_snapshot,version,quality FROM quota_cycles
      WHERE NOT accepted.rebuild_required AND account_id=accepted.account_id AND kind=accepted.kind
        AND unit=accepted.unit AND window_key=accepted.window_key AND state!='invalidated'
      ORDER BY started_at DESC LIMIT 1 FOR UPDATE
    ) latest ON TRUE LEFT JOIN LATERAL (
      SELECT sequence,event,before_snapshot FROM quota_change_intervals WHERE cycle_id=latest.id ORDER BY sequence DESC LIMIT 1
    ) last_interval ON TRUE WHERE NOT accepted.rebuild_required
  ) SELECT EXISTS(SELECT 1 FROM locked_series) AS series_exists,progress.*
    FROM (SELECT 1) anchor LEFT JOIN progress ON TRUE`;
  const params = [...series, uuid(`${id}:${seriesKey}`), String(id), providerId, observedAt,
    JSON.stringify(sampleSnapshot(item)), Boolean(item.quality?.correction)];
  const { rows: [sample] } = await db.query(sql, params);
  if (sample.series_exists) return sample.id ? sample : null;
  await db.query(`INSERT INTO quota_cycle_series(account_id,kind,unit,window_key)
    VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, series);
  const { rows: [retry] } = await db.query(sql, params);
  if (!retry.series_exists) throw new Error('配额样本序列初始化后不存在');
  return retry.id ? retry : null;
}

async function processObservation(db, observation, items = observation.items || [], options = {}) {
  const accountId = observation.account_id || observation.accountId;
  const providerId = observation.provider_id || observation.providerId;
  const observedAt = iso(observation.observed_at || observation.observedAt);
  const observationId = observation.id || observation.observationId || observation.observation_id || uuid(JSON.stringify([accountId,providerId,observedAt,items]));
  if (!accountId || !providerId) throw stats.invalid('样本缺少账户或供应商身份');
  if (observation.status==='failed') {
    await db.query(`UPDATE quota_cycles SET quality=quality||'{"gap":true,"failed_observation":true}'::jsonb WHERE account_id=$1 AND ended_at IS NULL`,[accountId]);
    await markSeriesDirty(db,accountId); return {cycles:[],skipped:true};
  }
  return transaction(db,async client=>{
    const cycles=[];
    for (const item of [...items].sort((a,b)=>JSON.stringify([a.kind,a.unit,a.window_key]).localeCompare(JSON.stringify([b.kind,b.unit,b.window_key])))) {
      if (!['balance','window'].includes(item.kind)) continue;
      const series=[accountId,item.kind,item.unit,item.window_key||''];
      const seriesKey = JSON.stringify(series);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[seriesKey]);
      const sample = await saveObservationSample(client, series, seriesKey, { id: observationId, providerId, observedAt }, item);
      if (sample) {
        const { cycle, last_sequence, last_event, last_baseline } = sample;
        const latest = cycle && { ...cycle, last_sequence, last_event, last_baseline };
        cycles.push(await incremental(client, series, sample, latest, options, observation.status === 'partial'));
      }
    }
    return {cycles:[...new Set(cycles)],reports_pending:true};
  });
}
async function reconcileCycles(db, options = {}) {
  return transaction(db,async client=>{
    const now=options.now?new Date(options.now):new Date();
    const { rows: work } = await client.query(`SELECT account_id,kind,unit,window_key FROM quota_cycle_series
      WHERE dirty OR due_at <= $1 ORDER BY account_id,kind,unit,window_key`, [now]);
    const requestTables = createRequestTableProbe(client);
    let count=0;
    for (const { account_id: accountId, kind, unit, window_key: windowKey } of work) {
      const series = [accountId, kind, unit, windowKey];
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify(series)]);
      const { rows: [state] } = await client.query(`SELECT dirty,due_at,request_dirty,rebuild_required,CASE WHEN request_dirty THEN EXISTS(
        SELECT 1 FROM quota_cycle_dirty_attempts WHERE account_id=$1
      ) ELSE FALSE END AS has_dirty_attempts
        FROM quota_cycle_series WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4 FOR UPDATE`, series);
      if (!state || (!state.dirty && (!state.due_at || new Date(state.due_at) > now))) continue;
      const reader = { tables: requestTables, samples: createRequestSampleReader(client, requestTables) };
      const rebuiltIds = state.rebuild_required ? await rebuild(client, ...series, reader, options) : [];
      const cycles=await client.query(`SELECT * FROM quota_cycles c WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4 AND state!='invalidated'
        AND (c.id=ANY($6::uuid[]) OR ended_at IS NULL OR state='exhausted_pending_reconciliation' OR EXISTS(SELECT 1 FROM quota_change_intervals i WHERE i.cycle_id=c.id AND i.needs_link)
        OR ($5 AND (NOT $7 OR EXISTS(SELECT 1 FROM quota_cycle_dirty_attempts d
          WHERE d.account_id=$1 AND d.started_at<=COALESCE(c.ended_at,'infinity'::timestamptz) AND (d.ended_at IS NULL OR d.ended_at>c.started_at)))))`,
      [...series,state.request_dirty,rebuiltIds,state.has_dirty_attempts]);
      const rebuiltCycles = new Set(rebuiltIds);
      const pendingCycleIds = cycles.rows.filter(cycle => !rebuiltCycles.has(cycle.id)).map(cycle => cycle.id);
      const intervalsByCycle = new Map();
      if (pendingCycleIds.length) {
        const { rows: intervals } = await client.query(`SELECT id,cycle_id,started_at,ended_at,event
          FROM quota_change_intervals i WHERE cycle_id=ANY($1::uuid[]) AND (needs_link OR ($2 AND (
            NOT $4 OR EXISTS(SELECT 1 FROM quota_cycle_dirty_attempts d
              WHERE d.account_id=$3 AND d.started_at<i.ended_at AND (d.ended_at IS NULL OR d.ended_at>i.started_at)))))
          ORDER BY cycle_id,sequence`, [pendingCycleIds, state.request_dirty, accountId, state.has_dirty_attempts]);
        for (const interval of intervals) {
          if (!intervalsByCycle.has(interval.cycle_id)) intervalsByCycle.set(interval.cycle_id, []);
          intervalsByCycle.get(interval.cycle_id).push(interval);
        }
      }
      for (const batch of reportBatches(cycles.rows)) {
        for (const cycle of batch) {
          for (const interval of intervalsByCycle.get(cycle.id) ?? []) {
            await linkRequests(client, interval, cycle, reader);
          }
        }
        const reports = await readPublicationBatch(client, batch);
        const publications = [];
        for (const { cycle, facts, inputs } of reports) {
          const coverage = captureCoverage(facts);
          cycle.quality={...cycle.quality,capture:coverage};
          if (cycle.exhausted_at && cycle.reconciliation_due_at && now>=new Date(cycle.reconciliation_due_at) && !['adjusted','reset_before_exhaustion'].includes(cycle.state)) {
            cycle.quality.pending_requests=facts.filter(fact=>fact.relation==='pending').length;
            cycle.state=num(cycle.start_percent)===0 && cycle.end_percent>=100 && !cycle.quality.gap && !cycle.quality.correction && !coverage.gap && !cycle.quality.pending_requests?'complete':'partial';
            cycle.confirmed_at=cycle.confirmed_at||now.toISOString();
          }
          cycle.version++;
          publications.push(preparePublication(cycle, state.rebuild_required ? 'backfill' : 'reconciliation', facts, coverage, inputs));
        }
        await publishReports(client, publications);
      }
      await client.query(`UPDATE quota_cycle_series SET dirty=FALSE,request_dirty=FALSE,rebuild_required=FALSE,last_reconcile_at=$5,
        due_at=(SELECT MIN(reconciliation_due_at) FROM quota_cycles WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4 AND confirmed_at IS NULL AND state='exhausted_pending_reconciliation')
        WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4`,[...series,now]);
      count++;
    }
    if (work.length) {
      const accountIds = [...new Set(work.map(row => row.account_id))];
      await client.query(`DELETE FROM quota_cycle_dirty_attempts d WHERE d.account_id=ANY($1::uuid[])
        AND NOT EXISTS(SELECT 1 FROM quota_cycle_series s WHERE s.account_id=d.account_id AND s.dirty)`, [accountIds]);
    }
    return {reconciled:count};
  });
}

module.exports = { ensureQuotaCycleSchema, processObservation, reconcileCycles, markSeriesDirty, markAccountDirty: markSeriesDirty,
  percent, classify, summarize, ...quotaCycleQueries };
