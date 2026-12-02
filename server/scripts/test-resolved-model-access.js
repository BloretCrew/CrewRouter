'use strict';

// Only synthetic catalog rows in an isolated Unix-socket PostgreSQL cluster.
// Extract the real gateway/Fusion access functions without application startup.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const access = require('../utils/resolved-model-access');

function loadAccessFunctions(pool) {
  const { source: api, extract } = require('./test-support/gateway-source');
  const fusion = fs.readFileSync(path.resolve(__dirname, '../fusion/index.js'), 'utf8');
  const context = { pool, Logger: { error() {} }, invalidateApiKeyCacheByKeyId() {}, resolveSignatureConfig: () => ({}), require(id) {
    assert.ok(['../utils/resolved-model-access', '../../utils/resolved-model-access'].includes(id), id);
    return access;
  } };
  const lifecycleError = api.slice(api.indexOf('class ApiKeyLifecycleError'), api.indexOf('function resolveModelQueueForRequest'));
  const source = lifecycleError + extract('getAuthorizedModelIds') + '\n' + extract('refreshApiUserModelAuthorization') + '\n'
    + api.slice(api.indexOf('async function getModelConfig('), api.indexOf('// 用量落库前的统计元数据'));
  vm.runInNewContext(source, context);
  const apiAccess = { authorize: context.getAuthorizedModelIds, resolve: context.getModelConfig, refresh: context.refreshApiUserModelAuthorization };
  vm.runInNewContext(fusion.slice(fusion.indexOf('async function getModelConfig('), fusion.indexOf('async function getProviderForRequest(')), context);
  return { api: apiAccess, fusion: { authorize: context.assertModelAccessForUser, resolve: context.getModelConfig }, source: { api, fusion } };
}

async function main() {
  const cluster = createIsolatedPostgres('resolved-model');
  const pool = new Pool({ ...cluster.connection, max: 4 });
  try {
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE providers(id text PRIMARY KEY, enabled boolean);
      CREATE TABLE models(id varchar(100) PRIMARY KEY, alias varchar(100), upstream_model_id varchar(255), provider text REFERENCES providers(id), enabled boolean);
      CREATE TABLE team_models(team_id int, model_id text REFERENCES models(id), enabled boolean);
      CREATE TABLE user_teams(user_id int, team_id int);
      CREATE TABLE users(id int PRIMARY KEY, api_signature_enabled boolean, api_signature_template text);
      CREATE TABLE api_keys(id int PRIMARY KEY, user_id int, current_model_id text, fusion_panel_models jsonb,
        fusion_judge_model_id text, fusion_outer_model_id text, enabled boolean, expires_at timestamptz,
        signature_enabled boolean, signature_template text);
      CREATE TABLE api_key_models(id int PRIMARY KEY, api_key_id int, model_id text, enabled boolean, sort_order int);
      CREATE TABLE api_key_harness_models(api_key_id int, harness text, model_id text);
      CREATE TABLE api_key_model_route_parameters(api_key_id int, model_id text, settings jsonb);
      CREATE TABLE api_key_request_model_bindings(api_key_id int, request_model_name text, harness text, model_id text);
      INSERT INTO providers VALUES('public',true),('restricted',true),('disabled',false);
      INSERT INTO models VALUES
        ('allowed','blocked','public-upstream','public',true),
        ('blocked','','restricted-upstream','restricted',true),
        ('legal','legal-alias','legal-upstream','public',true),
        ('a-restricted','duplicate-alias','duplicate-upstream','restricted',true),
        ('z-allowed','duplicate-alias','duplicate-upstream','public',true),
        ('offline','offline-alias','offline-upstream','disabled',true),
        ('legal-alias','','','public',false),
        ('a-alias-restricted','also-upstream','','restricted',true),
        ('z-upstream-allowed','','also-upstream','public',true);
      INSERT INTO team_models VALUES(1,'allowed',true),(1,'legal',true),(1,'z-allowed',true),(1,'offline',true),
        (2,'blocked',true),(2,'a-restricted',true),(2,'a-alias-restricted',true),(1,'z-upstream-allowed',true),
        (3,'legal',true);
      INSERT INTO user_teams VALUES(7,1),(8,2),(7,3);
      INSERT INTO users(id) VALUES(7);
      INSERT INTO api_keys(id,user_id,current_model_id,fusion_panel_models,enabled) VALUES(5,7,'legal','["legal-upstream"]',true);
      INSERT INTO api_key_models VALUES(1,5,'z-allowed',true,1),(2,5,'legal',null,0),(3,5,'blocked',false,0),(4,5,'allowed',true,1);
      INSERT INTO api_key_harness_models VALUES(5,'codex','legal-alias');
      INSERT INTO api_key_request_model_bindings VALUES
        (5,'Exact',null,'legal'),(5,'Alias','codex','legal-alias'),(5,'Upstream',null,'legal-upstream'),(5,'Denied',null,'blocked');
    `);
    const fixtures = loadAccessFunctions(pool);
    for (const userId of [undefined, null, '', 0]) {
      await assert.rejects(fixtures.fusion.authorize(['legal'], userId), error => error.code === 'model_access_denied');
      await assert.rejects(fixtures.fusion.authorize([], userId), error => error.code === 'model_access_denied');
    }
    console.log('PASS Fusion rejects missing identities even with an empty model list');
    for (const [name, boundary] of Object.entries({ api: fixtures.api, fusion: fixtures.fusion })) {
      const denied = async input => {
        if (name === 'api') assert.equal((await boundary.authorize(7, [input])).has(input), false);
        else await assert.rejects(boundary.authorize([input], 7), error => error.code === 'model_access_denied');
        assert.equal(await boundary.resolve(input, 7), null);
      };
      await denied('blocked');
      await denied('duplicate-alias');
      await denied('offline-alias');
      assert.equal((await boundary.resolve('legal-alias', 7)).id, 'legal');
      assert.equal((await boundary.resolve('legal', 7)).id, 'legal');
      assert.equal((await boundary.resolve('blocked', 8)).id, 'blocked');
      assert.equal(await boundary.resolve('missing', 7), null);
      assert.equal(await boundary.resolve('legal', null), null);
      console.log(`PASS ${name}: exact ID collisions, duplicate aliases, foreign Teams and disabled providers fail closed; legitimate aliases work`);
    }
    await assert.rejects(fixtures.fusion.authorize(['duplicate-upstream'], 7), error => error.code === 'model_access_denied');
    assert.equal(await fixtures.fusion.resolve('duplicate-upstream', 7), null);
    assert.equal((await fixtures.fusion.resolve('legal-upstream', 7)).id, 'legal');
    assert.equal(await fixtures.fusion.resolve('also-upstream', 7), null, 'a denied alias must not fall through to an authorized upstream name');
    assert((await fixtures.api.authorize(7, ['legal-upstream'])).has('legal-upstream'), 'shared preflight preserves Fusion upstream bindings');
    assert.equal(await fixtures.api.resolve('legal-upstream', 7), null, 'ordinary API keeps its existing id/alias contract');
    console.log('PASS Fusion upstream-name fallback checks the exact resolved local model');

    // Authorization succeeded before a catalog edit; execution must resolve and
    // authorize the new row rather than trust the earlier allowed input string.
    assert((await fixtures.api.authorize(7, ['legal-alias'])).has('legal-alias'));
    await pool.query("UPDATE models SET alias='' WHERE id='legal'; UPDATE models SET alias='legal-alias' WHERE id='blocked'");
    assert.equal(await fixtures.api.resolve('legal-alias', 7), null);
    assert.equal(await fixtures.fusion.resolve('legal-alias', 7), null);
    console.log('PASS changing an alias after preflight cannot switch execution to an unauthorized model');

    await pool.query("UPDATE models SET alias='' WHERE id='blocked'; UPDATE models SET alias='legal-alias' WHERE id='legal'");
    const queries = [];
    const measured = { query(sql, args) { queries.push(sql); return pool.query(sql, args); } };
    const matches = await access.getAuthorizedModelMatches(measured, 7,
      ['legal-upstream', ' legal ', 'legal-alias', 'legal', 'blocked', 'also-upstream', ...Array.from({ length: 64 }, (_, index) => `missing-${index}`)],
      { allowUpstream: true });
    assert.deepEqual([...matches], [['legal-upstream', { upstreamOnly: true }], ['legal', { upstreamOnly: false }], ['legal-alias', { upstreamOnly: false }]]);
    assert.equal(queries.length, 1, 'batch resolution and membership checks must use one SQL statement');
    assert.equal((await access.resolveAuthorizedModelConfig(measured, 7, 'legal-alias')).id, 'legal');
    assert.equal(queries.length, 2, 'scoped execution must use one independent SQL statement');
    assert.equal(await access.resolveAuthorizedModelConfig(measured, null, 'legal'), null);
    assert.equal(queries.length, 2, 'missing owner must not query the catalog');

    for (const [input, allowUpstream, expected] of [
      ['blocked', true, 'blocked'], ['legal-alias', false, 'legal'],
      ['duplicate-alias', true, 'a-restricted'], ['duplicate-upstream', true, 'a-restricted'],
      ['also-upstream', true, 'a-alias-restricted'], ['legal-upstream', false, null],
      ['offline-alias', true, 'offline'], ['missing', true, null],
    ]) {
      queries.length = 0;
      const model = await access.resolveModelConfig(measured, input, { allowUpstream });
      assert.equal(model?.id ?? null, expected, input);
      assert.equal(queries.length, 1, `catalog lookup uses one SQL statement: ${input}`);
    }
    const catalogQuery = queries[0];
    queries.length = 0;
    assert.equal(await access.resolveModelConfig(measured, ' '), null);
    assert.equal(queries.length, 0, 'blank input must not query the catalog');

    const { api } = loadAccessFunctions(measured);
    const refreshed = await api.refresh({ keyId: 5, userId: 7 });
    assert.deepEqual(Array.from(refreshed.modelAuthorization.deniedModelIds), []);
    assert.deepEqual(Array.from(refreshed.modelQueue), ['legal', 'z-allowed', 'allowed']);
    assert.equal(refreshed.harnessModels.codex, 'legal-alias');
    assert.deepEqual(Array.from(refreshed.modelAuthorization.requestModelIds).sort(), ['legal', 'legal-alias']);
    assert.deepEqual(Array.from(refreshed.modelAuthorization.deniedRequestModelBindings).sort(), ['[null,"denied"]', '[null,"upstream"]']);
    assert.equal(queries.length, 2, 'one key/binding snapshot and one combined model authorization');
    const authorizationQuery = queries.at(-1);
    console.log('PASS batched preflight and scoped execution each use one SQL statement; request mappings reject upstream-only names');

    queries.length = 0;
    await assert.rejects(api.refresh({ keyId: 5, userId: 8 }), error => error.status === 401);
    assert.equal(queries.length, 1, 'a foreign key must not reach model authorization');
    await pool.query('DROP TABLE api_key_request_model_bindings');
    queries.length = 0;
    const legacy = await api.refresh({ keyId: 5, userId: 7 });
    assert.equal(legacy.requestModelBindings.length, 0);
    assert.deepEqual(Array.from(legacy.modelQueue), ['legal', 'z-allowed', 'allowed']);
    assert.equal(queries.length, 3, 'retry without only the optional binding table, then authorize');
    await pool.query('DROP TABLE api_key_harness_models');
    await assert.rejects(api.refresh({ keyId: 5, userId: 7 }), error => error.code === '42P01');
    console.log('PASS legacy schemas tolerate only the missing optional mapping table');

    const migrationSource = fs.readFileSync(path.resolve(__dirname, '../db/migrations/model-library.js'), 'utf8');
    const migrationOrder = fs.readFileSync(path.resolve(__dirname, '../db/migrations/index.js'), 'utf8').split('const STARTUP_MIGRATIONS = [')[1];
    assert.match(migrationOrder, /ensureModelsAliasColumn,[\s\S]*ensureModelsUpstreamIdColumn,\s*ensureModelResolutionIndexes,/);
    const migrate = vm.runInNewContext(`(${migrationSource.match(/async function ensureModelResolutionIndexes\(\) \{[\s\S]*?\n\}/)[0]})`, { pool });
    await migrate();
    await migrate();
    await pool.query(`
      INSERT INTO models
      SELECT 'extra-' || number, 'alias-' || number, 'upstream-' || number, 'public', true
        FROM generate_series(1, 20000) AS number;
      ANALYZE models;
    `);
    for (const [sql, values] of [
      [authorizationQuery, [['legal-alias', 'legal-upstream', 'missing'], 7, true]],
      [catalogQuery, ['legal-upstream', true]],
    ]) {
      const plan = (await pool.query(`EXPLAIN (ANALYZE, COSTS OFF) ${sql}`, values)).rows.map(row => row['QUERY PLAN']).join('\n');
      assert.match(plan, /Index(?: Only)? Scan using idx_models_enabled_alias_id/);
      assert.match(plan, /Index(?: Only)? Scan using idx_models_enabled_upstream_id/);
    }
    console.log('PASS authorized and catalog lookups use both indexes with 20,000 additional catalog rows');

    // Verify every actual gateway model execution and Fusion streaming synthesis
    // uses the scoped resolver; metadata-only billing lookups are intentionally separate.
    assert.equal((fixtures.source.api.match(/getModelConfig\(queueModelId, req\.apiUser\.userId\)/g) || []).length, 5);
    const processSource = fixtures.source.fusion.slice(fixtures.source.fusion.indexOf('async function processFusion('));
    assert(processSource.indexOf('await assertModelAccessForUser([], requestUserId)') < processSource.indexOf('await getFusionConfig('));
    assert.match(fixtures.source.fusion, /getModelConfig\(modelId, options\.requestUserId \?\? null\)/);
    assert.match(fixtures.source.fusion, /getModelConfig: modelId => getModelConfig\(modelId, requestUserId \?\? null\)/);
    assert.match(fixtures.source.fusion, /getModelConfig\(fusionConfig\.outer_model_id, requestUserId \?\? null\)/);
    assert.match(fixtures.source.fusion, /return callModel\(modelId, messages, \{ \.\.\.callOptions, requestContext, signal: callOptions\.signal \|\| signal, requestUserId \}\)/);
    console.log('PASS OpenAI, Anthropic, Responses and both Fusion execution modes use scoped resolution');
  } finally {
    await pool.end();
    const pid = Number(fs.readFileSync(path.join(cluster.dataDir, 'postmaster.pid'), 'utf8').split('\n')[0]);
    cluster.stop();
    assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
    assert.equal(fs.existsSync(cluster.dataDir), false);
    assert.equal(fs.existsSync(cluster.socketDir), false);
    console.log('PASS temporary database PID, data directory and socket directory are gone');
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
