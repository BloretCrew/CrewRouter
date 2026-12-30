'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const tar = require('tar-stream');
const { randomUUID } = require('node:crypto');
const { Client, Pool } = require('pg');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');
const { ensureModelTraceTables } = require('../utils/model-trace-migration');
const {
  compareVersions,
  assertAllowedSourceUrl,
  validateSourceUrl,
  verifyIntegrity,
  decompressZstd,
  validateBundle,
  extractPackageFiles,
  prepareBankVersion,
  syncOnce,
  cleanupVersions,
  activateVersionRow,
  acquireSyncLock,
  readSyncStatus,
  readSyncConfig,
  writeSyncConfig,
  getBankStatus,
  createBankSyncer,
  buildBank,
  deriveVersionId,
  MAX_TARBALL_BYTES,
  MAX_CHUNKS,
} = require('../utils/model-trace-bank-sync');
const {
  loadBundledMetadata,
  loadBank,
  loadActiveBank,
  loadAsset,
  getActiveVersion,
  invalidateBankCache,
  BUNDLED_VERSION,
  sha256,
} = require('../utils/model-trace-core');

function zstdCompress(bytes) {
  if (typeof zlib.zstdCompressSync === 'function') return zlib.zstdCompressSync(bytes);
  try {
    return execFileSync('zstd', ['-q', '-c', '-'], { input: bytes, maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    throw new Error(`测试环境缺少 zstd 压缩能力: ${error.message}`);
  }
}

function makeTarball(files) {
  return new Promise((resolve, reject) => {
    const pack = tar.pack();
    const chunks = [];
    pack.on('data', chunk => chunks.push(chunk));
    pack.on('end', () => resolve(zlib.gzipSync(Buffer.concat(chunks))));
    pack.on('error', reject);
    (async () => {
      for (const [name, content] of files) {
        const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
        pack.entry({ name, size: buffer.length }, buffer);
      }
      pack.finalize();
    })().catch(reject);
  });
}

function integrityOf(buffer) {
  return `sha512-${crypto.createHash('sha512').update(buffer).digest('base64')}`;
}

async function buildFixture({ builtAt, models, detector, detectorSchema = 'shared-detector-v2', hashOverride, extraFiles = [], partName = 'shared_detector.bin.fixture.0.zst' }) {
  const detectorHash = hashOverride || sha256(detector);
  const compressed = zstdCompress(detector);
  const bundle = {
    schema: 'lmfpd-data-v1',
    detector_schema: detectorSchema,
    built_at: builtAt,
    models,
    files: { 'shared_detector.bin': { parts: [partName], sha256: detectorHash, bytes: compressed.length } },
  };
  const files = [
    ['package/package.json', JSON.stringify({ name: 'lmfpd-data', version: '0.0.1798611345159' })],
    ['package/bundle.json', JSON.stringify(bundle)],
    ['package/chunks/' + partName, compressed],
    ['package/LICENSE', 'MIT'],
    ...extraFiles,
  ];
  const tarball = await makeTarball(files);
  const manifest = {
    name: 'lmfpd-data',
    version: '0.0.1798611345159',
    dist: {
      tarball: 'https://registry.npmjs.org/lmfpd-data/-/lmfpd-data-fixture.tgz',
      integrity: integrityOf(tarball),
      unpackedSize: files.reduce((sum, [, content]) => sum + Buffer.byteLength(content), 0),
    },
  };
  return { bundle, tarball, manifest };
}

async function main() {
  const root = path.resolve(__dirname, '../../public/vendor/modeltrace');
  const bank = JSON.parse(fs.readFileSync(path.join(root, 'data/unified_bank.json'), 'utf8'));
  const detector = fs.readFileSync(path.join(root, 'data/shared_detector.bin'));
  const bundledMetadata = await loadBundledMetadata();

  assert.equal(compareVersions('0.0.1', '0.0.2'), -1);
  assert.equal(compareVersions('0.0.2', '0.0.2'), 0);
  assert.equal(compareVersions('1.2.3-beta.1', '1.2.3'), -1);
  assert.equal(compareVersions('0.0.1798611345159', '0.0.1798611345000'), 1);

  for (const bad of ['http://registry.npmjs.org/lmfpd-data/latest', 'https://user:pass@registry.npmjs.org/lmfpd-data/latest',
    'https://evil.example.com/lmfpd-data/latest', 'https://127.0.0.1/lmfpd-data/latest']) {
    assert.throws(() => assertAllowedSourceUrl(bad), /指纹库数据源/);
  }
  assert.equal(assertAllowedSourceUrl('https://cdn.jsdelivr.net/npm/lmfpd-data@latest/').hostname, 'cdn.jsdelivr.net');
  assert.equal(assertAllowedSourceUrl('https://cdn.jsdmirror.com/npm/lmfpd-data@latest/').hostname, 'cdn.jsdmirror.com');
  await assert.rejects(validateSourceUrl('http://registry.npmjs.org/lmfpd-data/latest'), /HTTPS/);

  const fixture = await buildFixture({ builtAt: bank.built_at, models: bank.models, detector });
  verifyIntegrity(fixture.tarball, fixture.manifest.dist.integrity);
  assert.throws(() => verifyIntegrity(Buffer.from('tampered'), fixture.manifest.dist.integrity), /完整性校验失败/);
  assert.throws(() => decompressZstd(zstdCompress(Buffer.alloc(1024)), 100), /zstd 解压输出超过大小限制/);
  assert.throws(() => decompressZstd(Buffer.from('not zstd')), /zstd 解压失败/);

  // 安全解压：符号链接、路径穿越、文件数、总大小限制。
  const symlinkTar = await new Promise((resolve, reject) => {
    const pack = tar.pack();
    const chunks = [];
    pack.on('data', chunk => chunks.push(chunk));
    pack.on('end', () => resolve(zlib.gzipSync(Buffer.concat(chunks))));
    pack.on('error', reject);
    pack.entry({ name: 'package/bundle.json', type: 'symlink', linkname: '/etc/passwd' });
    pack.finalize();
  });
  await assert.rejects(extractPackageFiles(symlinkTar), /不允许的条目类型|链接/);
  const traversalTar = await makeTarball([['../evil.txt', 'x']]);
  await assert.rejects(extractPackageFiles(traversalTar), /非法路径段/);
  const manyFilesTar = await makeTarball(Array.from({ length: 70 }, (_, index) => [`package/file-${index}.txt`, 'x']));
  await assert.rejects(extractPackageFiles(manyFilesTar), /条目数量超过限制/);
  await assert.rejects(extractPackageFiles(Buffer.alloc(MAX_TARBALL_BYTES + 1)), /超过大小限制/);
  await assert.rejects(extractPackageFiles(fixture.tarball, { tempRoot: '/nonexistent-path-for-test' }), /ENOENT|no such/);

  const prepared = await prepareBankVersion({ manifest: fixture.manifest, tarballBytes: fixture.tarball, bundledMetadata });
  assert.equal(prepared.bank.models.length, 83);
  assert.equal(prepared.metadata.detector_hash, sha256(detector));
  assert.equal(prepared.metadata.bank_hash, sha256(Buffer.from(prepared.bankText, 'utf8')));
  assert.equal(prepared.version, deriveVersionId(prepared.bundle, sha256(detector)));
  assert.equal(prepared.metadata.source, 'npm:lmfpd-data@0.0.1798611345159');
  const incompatible = await buildFixture({ builtAt: bank.built_at, models: bank.models.map((m, i) => i === 0 ? { ...m, response_count: m.response_count + 1 } : m), detector });
  await assert.rejects(prepareBankVersion({ manifest: incompatible.manifest, tarballBytes: incompatible.tarball, bundledMetadata }), /不匹配|无效/);
  const badSchema = await buildFixture({ builtAt: bank.built_at, models: bank.models, detector, detectorSchema: 'shared-detector-v3' });
  await assert.rejects(prepareBankVersion({ manifest: badSchema.manifest, tarballBytes: badSchema.tarball, bundledMetadata }), /不支持的检测器 schema/);
  const badHash = await buildFixture({ builtAt: bank.built_at, models: bank.models, detector, hashOverride: '0'.repeat(64) });
  await assert.rejects(prepareBankVersion({ manifest: badHash.manifest, tarballBytes: badHash.tarball, bundledMetadata }), /SHA-256 不匹配/);
  const badJson = await buildFixture({ builtAt: bank.built_at, models: bank.models, detector });
  const badJsonFiles = [
    ['package/bundle.json', '{}'],
    ['package/chunks/shared_detector.bin.fixture.0.zst', zstdCompress(detector)],
  ];
  const badJsonTar = await makeTarball(badJsonFiles);
  const badJsonManifest = { ...badJson.manifest, dist: { ...badJson.manifest.dist, integrity: integrityOf(badJsonTar) } };
  await assert.rejects(prepareBankVersion({ manifest: badJsonManifest, tarballBytes: badJsonTar, bundledMetadata }), /schema/);

  const cluster = createIsolatedPostgresFixture({ after() {} }, 'model-trace-bank');
  // node:test context not available in plain script: stop manually in finally.
  const connection = cluster.connection;
  const admin = new Client(connection);
  await admin.connect();
  await cluster.assertIsolation(admin);
  const schemaName = `model_trace_bank_${randomUUID().replace(/-/g, '')}`;
  await admin.query(`CREATE SCHEMA ${schemaName}`);
  const pool = cluster.track(new Pool({ ...connection, options: `-c search_path=${schemaName}` }));
  const client = pool;
  const fakePool = pool;
  try {
    await client.query(`CREATE TABLE users (id INTEGER PRIMARY KEY, balance NUMERIC(18,6), is_admin BOOLEAN DEFAULT FALSE);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE usage_records (id SERIAL PRIMARY KEY);
      INSERT INTO users (id, balance, is_admin) VALUES (1, 100, FALSE);`);
    await ensureModelTraceTables(client);
    await ensureModelTraceTables(client);

    assert.equal(await getActiveVersion(fakePool), BUNDLED_VERSION);
    const initial = await loadActiveBank(fakePool);
    assert.equal(initial.version, BUNDLED_VERSION);
    assert.equal(initial.bank.models.length, 83);
    const bundledAsset = await loadAsset('bundled', 'metadata.json', fakePool);
    assert.ok(bundledAsset.bytes.length > 0);

    let downloadCount = 0;
    const fetchLatest = async () => fixture.manifest;
    const fetchTarball = async () => { downloadCount++; return fixture.tarball; };
    const result = await syncOnce({ pool: fakePool, fetchLatest, fetchTarball });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.updated, true);
    assert.equal(result.version, prepared.version);
    assert.equal(downloadCount, 1);
    assert.equal(await getActiveVersion(fakePool), prepared.version);
    const active = await loadActiveBank(fakePool);
    assert.equal(active.version, prepared.version);
    assert.equal(active.bank.models.length, 83);
    assert.equal(active.metadata.bank_hash, prepared.metadata.bank_hash);
    const storedAsset = await loadAsset(prepared.version, 'data/unified_bank.json', fakePool);
    assert.equal(sha256(storedAsset.bytes), prepared.metadata.bank_hash);
    const storedDetector = await loadAsset(prepared.version, 'data/shared_detector.bin', fakePool);
    assert.equal(sha256(storedDetector.bytes), prepared.metadata.detector_hash);
    assert.equal(storedDetector.contentType, 'application/octet-stream');
    const storedMetadata = await loadAsset(prepared.version, 'metadata.json', fakePool);
    assert.equal(JSON.parse(storedMetadata.bytes.toString()).source, 'npm:lmfpd-data@0.0.1798611345159');

    const statusAfter = await readSyncStatus(fakePool);
    assert.equal(statusAfter.lastNpmVersion, '0.0.1798611345159');
    assert.equal(statusAfter.lastVersion, prepared.version);
    assert.equal(statusAfter.lastError, null);

    const second = await syncOnce({ pool: fakePool, fetchLatest, fetchTarball });
    assert.equal(second.ok, true);
    assert.equal(second.updated, false);
    assert.equal(second.reason, 'up_to_date');
    assert.equal(downloadCount, 1);

    // 校验失败/损坏包不切换活动版本并记录原因。
    const beforeFail = await getActiveVersion(fakePool);
    const corrupt = await syncOnce({
      pool: fakePool,
      fetchLatest: async () => ({ ...fixture.manifest, version: '0.0.1798611349999' }),
      fetchTarball: async () => Buffer.from('corrupted tarball'),
    });
    assert.equal(corrupt.ok, false);
    assert.match(corrupt.error, /完整性校验失败/);
    assert.equal(await getActiveVersion(fakePool), beforeFail);
    const statusFail = await readSyncStatus(fakePool);
    assert.match(statusFail.lastError, /完整性校验失败/);
    assert.ok(statusFail.lastFailedAt);

    const schemaFail = await syncOnce({
      pool: fakePool,
      fetchLatest: async () => ({ ...badSchema.manifest, version: '0.0.1798611348888' }),
      fetchTarball: async () => badSchema.tarball,
    });
    assert.equal(schemaFail.ok, false);
    assert.match(schemaFail.error, /不支持的检测器 schema/);
    assert.equal(await getActiveVersion(fakePool), beforeFail);

    const incompatFail = await syncOnce({
      pool: fakePool,
      fetchLatest: async () => ({ ...incompatible.manifest, version: '0.0.1798611347777' }),
      fetchTarball: async () => incompatible.tarball,
    });
    assert.equal(incompatFail.ok, false);
    assert.equal(await getActiveVersion(fakePool), beforeFail);

    // 配置读写与校验。
    assert.deepEqual((await readSyncConfig(fakePool)).enabled, true);
    const saved = await writeSyncConfig(fakePool, { enabled: false, intervalMinutes: 15 });
    assert.equal(saved.enabled, false);
    assert.equal(saved.intervalMinutes, 15);
    assert.equal((await readSyncConfig(fakePool)).intervalMinutes, 15);
    await assert.rejects(writeSyncConfig(fakePool, { intervalMinutes: 0 }), /1–1440/);
    await assert.rejects(writeSyncConfig(fakePool, { intervalMinutes: 1441 }), /1–1440/);
    await assert.rejects(writeSyncConfig(fakePool, { enabled: 'yes' }), /布尔值/);

    // 多实例 advisory lock：锁被占用时另一实例跳过同步。
    const held = await acquireSyncLock(fakePool);
    assert.equal(held.acquired, true);
    const skipped = await syncOnce({
      pool: fakePool,
      fetchLatest: async () => ({ ...fixture.manifest, version: '0.0.1798611346666' }),
      fetchTarball: async () => fixture.tarball,
    });
    assert.equal(skipped.ok, true);
    assert.equal(skipped.skipped, 'locked');
    await held.release();

    // 版本保留与运行中任务保护。
    await client.query('UPDATE model_trace_banks SET is_active=FALSE, status=\'ready\'');
    const versions = [];
    for (let i = 0; i < 10; i++) {
      const version = `fixture-v${i}`;
      versions.push(version);
      await client.query(`INSERT INTO model_trace_banks
        (version, built_at, source, source_meta, bank_hash, detector_hash, algorithm_version, candidate_count, manifest, bank, bank_text, detector, status, is_active)
        VALUES ($1, CURRENT_TIMESTAMP + ($6 || ' seconds')::interval, 'fixture', '{}'::jsonb, $2, $3, 'fixture', 1, '{}'::jsonb, '{}'::jsonb, '{}', $4, 'ready', $5)`,
      [version, 'a'.repeat(64), 'b'.repeat(64), Buffer.from([1, 2, 3]), i === 9, String(i)]);
    }
    const pending = await client.query(`INSERT INTO model_trace_jobs
      (id, user_id, model_id, provider_id, idempotency_key, target, version, status)
      VALUES ($1, 1, 'm', 'p', 'fixture-protected', '{}'::jsonb, $2::jsonb, 'running') RETURNING id`,
    [randomUUID(), JSON.stringify({ asset_version: 'fixture-v0' })]);
    assert.ok(pending.rows[0].id);
    const removed = await cleanupVersions(fakePool, { keep: 5 });
    assert.ok(removed.length >= 3, `expected at least 3 removed, got ${removed.length}`);
    assert.equal(removed.includes('fixture-v0'), false, 'running job version must be protected');
    assert.equal(removed.includes('fixture-v9'), false, 'active version must be kept');
    const remaining = (await client.query('SELECT version FROM model_trace_banks ORDER BY version')).rows.map(row => row.version);
    assert.ok(remaining.includes('fixture-v0'));
    assert.ok(remaining.includes('fixture-v9'));
    assert.ok(remaining.length <= 6);

    // 历史回滚到 bundled 与其他版本。
    await activateVersionRow(fakePool, BUNDLED_VERSION);
    assert.equal(await getActiveVersion(fakePool), BUNDLED_VERSION);
    await activateVersionRow(fakePool, 'fixture-v9');
    assert.equal(await getActiveVersion(fakePool), 'fixture-v9');
    await assert.rejects(activateVersionRow(fakePool, 'missing-version'), error => error.status === 404);

    // 重新同步真实 fixture 版本并验证状态接口。
    await client.query("DELETE FROM model_trace_jobs WHERE idempotency_key='fixture-protected'");
    const reSync = await syncOnce({ pool: fakePool, fetchLatest, fetchTarball, skipLock: true });
    assert.equal(reSync.ok, true, reSync.error);
    assert.equal(reSync.updated, true);
    assert.equal(reSync.version, prepared.version);
    const bankStatus = await getBankStatus(fakePool);
    assert.equal(bankStatus.active.version, prepared.version);
    assert.equal(bankStatus.active.candidate_count, 83);
    assert.equal(bankStatus.status.activeVersion, prepared.version);
    assert.ok(bankStatus.versions.some(row => row.version === prepared.version && row.is_active));
    assert.equal(bankStatus.config.enabled, false);
    assert.equal(bankStatus.status.lastNpmVersion, '0.0.1798611345159');

    // 调度器启动后自动检查并激活新版本；停止后不再运行。
    await writeSyncConfig(fakePool, { enabled: true, intervalMinutes: 5 });
    await client.query('DELETE FROM model_trace_banks');
    await activateVersionRow(fakePool, BUNDLED_VERSION);
    assert.equal(await getActiveVersion(fakePool), BUNDLED_VERSION);
    const syncer = createBankSyncer({ pool: fakePool, fetchLatest, fetchTarball, initialDelayMs: 50 });
    syncer.start();
    try {
      let activeVersion = await getActiveVersion(fakePool);
      for (let attempt = 0; attempt < 100 && activeVersion !== prepared.version; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 50));
        activeVersion = await getActiveVersion(fakePool);
      }
      assert.equal(activeVersion, prepared.version, 'scheduler must auto-check and activate');
      assert.ok(syncer.getNextRunAt(), 'scheduler must schedule next run');
    } finally {
      await syncer.stop();
    }
    const statusAfterScheduler = await readSyncStatus(fakePool);
    assert.ok(statusAfterScheduler.lastSuccessAt);
    assert.equal(statusAfterScheduler.lastError, null);

    invalidateBankCache();
    const bundleBank = buildBank(fixture.bundle);
    assert.equal(bundleBank.bank.schema, 'crewrouter-lm-detector-bank-v1');
    console.log('PASS model-trace-bank-sync: version compare, allowlisted HTTPS source, tarball integrity/safety/size, zstd limits, bundle/schema/binding validation, atomic activation, failure retention, config, advisory lock, retention with running-job protection, rollback, asset loading and status');
  } finally {
    await pool.end().catch(() => {});
    await admin.end().catch(() => {});
    cluster.stop();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
