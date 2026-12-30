'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');

async function main() {
  const source = fs.readFileSync(path.resolve(__dirname, '../../public/js/model-trace.js'), 'utf8');
  const fingerprint = await import(pathToFileURL(path.resolve(__dirname, '../../public/vendor/modeltrace/fingerprint-core.mjs')).href);
  const generator = await import(pathToFileURL(path.resolve(__dirname, '../../public/vendor/modeltrace/challenge-browser.mjs')).href);
  const vendor = path.resolve(__dirname, '../../public/vendor/modeltrace');
  const metadata = JSON.parse(fs.readFileSync(path.join(vendor, 'metadata.json'), 'utf8'));
  let bankText = fs.readFileSync(path.join(vendor, 'data/unified_bank.json'), 'utf8');
  const detector = fs.readFileSync(path.join(vendor, 'data/shared_detector.bin'));
  let currentAssetVersion = 'v1';
  let currentMetadata = { ...metadata, source_commit: '', source: 'npm:lmfpd-data@fixture' };
  const requested = [];
  const nodes = [{ value: Array(300).fill('123').join(' ') }, { value: '' }, { value: '' }];
  const counts = Array.from({ length: 3 }, () => ({ textContent: '' }));
  const resultNode = {};
  const context = vm.createContext({
    API: '/api/user/model-trace',
    sharedFingerprint: fingerprint, sharedGenerator: generator, metadata, bankSummary: undefined, corePromise: undefined, corePromiseVersion: '',
    Uint8Array, TextEncoder, crypto: require('node:crypto').webcrypto,
    challenges: Array.from({ length: 3 }, () => ({ expected_count: 300 })),
    tr: value => value,
    esc: value => String(value ?? '').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    put: (node, content) => { node.html = content; },
    document: {
      getElementById: () => resultNode,
      querySelectorAll: selector => selector === '[data-trace-answer]' ? nodes : counts,
    },
    fetch: async url => {
      requested.push(String(url));
      if (String(url) === '/api/user/model-trace/bank') {
        return { ok: true, json: async () => ({ asset_version: currentAssetVersion, asset_base_url: `/api/user/model-trace/assets/${currentAssetVersion}`, candidates: [], candidate_count: 83 }) };
      }
      return { ok: true, text: async () => url.endsWith('metadata.json') ? JSON.stringify(currentMetadata) : bankText, arrayBuffer: async () => detector.buffer.slice(detector.byteOffset, detector.byteOffset + detector.byteLength) };
    },
  });
  function extract(start, end) {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, `Missing contract function: ${start}`);
    return source.slice(from, to);
  }
  const coreSource = extract('async function traceRuntime()', 'async function generate()')
    .replace(/import\(\/\* webpackIgnore: true \*\/ `\$\{base\}\/fingerprint-core\.mjs`\)/g, 'Promise.resolve(sharedFingerprint)')
    .replace(/import\(\/\* webpackIgnore: true \*\/ `\$\{base\}\/challenge-browser\.mjs`\)/g, 'Promise.resolve(sharedGenerator)');
  vm.runInContext(extract('function ranking(', 'function best(') + extract('function resultHTML(', 'function taskHTML(') + coreSource + extract('async function analyze()', 'async function page()'), context);
  const library = await vm.runInContext('core()', context);
  assert.equal(library.analyzeGlobalOutputs, fingerprint.analyzeGlobalOutputs);
  assert.equal(library.metadata.bank_hash, metadata.bank_hash);
  assert.equal(library.assetVersion, 'v1');
  assert.ok(requested.includes('/api/user/model-trace/assets/v1/data/unified_bank.json'));
  assert.ok(requested.includes('/api/user/model-trace/assets/v1/metadata.json'));
  assert.ok(requested.includes('/api/user/model-trace/assets/v1/data/shared_detector.bin'));
  assert.equal(requested.includes('/vendor/modeltrace/data/unified_bank.json'), false, 'uses versioned asset URL');

  // 活动版本切换后重新获取版本信息并加载新版本资源。
  currentAssetVersion = 'v2';
  const switched = await vm.runInContext('core()', context);
  assert.equal(switched.assetVersion, 'v2');
  assert.ok(requested.includes('/api/user/model-trace/assets/v2/data/unified_bank.json'));
  assert.ok(requested.includes('/api/user/model-trace/assets/v2/metadata.json'));

  const resetCore = () => vm.runInContext('corePromise = undefined; corePromiseVersion = "";', context);
  bankText = '{}';
  resetCore();
  await assert.rejects(vm.runInContext('core()', context), /schema/);
  bankText = fs.readFileSync(path.join(vendor, 'data/unified_bank.json'), 'utf8');
  bankText += ' ';
  resetCore();
  await assert.rejects(vm.runInContext('core()', context), /校验失败/);
  bankText = bankText.slice(0, -1);
  detector[detector.length - 1] ^= 1;
  resetCore();
  await assert.rejects(vm.runInContext('core()', context), /校验失败/);
  detector[detector.length - 1] ^= 1;
  currentMetadata = metadata;
  resetCore();
  await vm.runInContext('analyze()', context);
  assert.match(resultNode.html, /候选模型排行/);
  assert.match(resultNode.html, /未生成排名/);
  assert.ok(resultNode.html.includes(metadata.bank_hash));
  assert.match(counts[0].textContent, /300/);
  nodes[0].value = '1'.repeat(65537);
  await vm.runInContext('analyze()', context);
  assert.match(resultNode.html, /65536|有界字符串/);
  assert.match(source, /maxlength="65536"/);
  const html = vm.runInContext(`resultHTML({ results: [{model: 'internal-id', display_name: '<Friendly>', probability: 0.5, profile_similarity: 0.75}], family_probabilities: [{family: 'gpt', display_name: 'GPT', probability: 1}], version: {algorithm_version: 'fixture-version'} }, 1)`, context);
  assert.match(html, /&lt;Friendly&gt;/);
  assert.match(html, /50\.00%/);
  assert.match(html, /分布相似度.*75\.00%/);
  const allCandidates = vm.runInContext(`resultHTML({results: Array.from({length: 18}, (_, index) => ({model: 'candidate-' + index, probability: 1 / 18}))}, 3)`, context);
  assert.match(allCandidates, /candidate-17/);
  assert.match(html, /GPT/);
  assert.match(html, /fixture-version/);
  const partial = vm.runInContext(`resultHTML({results: [{model: 'partial', probability: null, score: 3.2}]}, 1)`, context);
  assert.doesNotMatch(partial, /320\.00%|0\.00%/);
  assert.doesNotMatch(html, /\[object Object\]/);
  context.bankSummary = { bank_hash: 'summary-hash' };
  assert.match(vm.runInContext('resultHTML({results: []}, 1)', context), /summary-hash/);
  const { randomFillSync } = require('node:crypto');
  const fallbackSource = extract('function fallbackUUID(', 'function randomUUID(');
  const pickerSource = extract('function randomUUID(', '// 指纹挑战生成脚本');
  const shimSource = extract('// 指纹挑战生成脚本', 'const tr = ');
  const shimCrypto = { getRandomValues: array => randomFillSync(array) };
  const shimContext = vm.createContext({ Uint8Array, Array, crypto: shimCrypto });
  const ids = vm.runInContext(`${fallbackSource}\n${pickerSource}\n${shimSource}\nArray.from({length: 16}, () => crypto.randomUUID())`, shimContext);
  assert.equal(typeof shimCrypto.randomUUID, 'function');
  assert.equal(new Set(ids).size, 16);
  for (const id of ids) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const styles = fs.readFileSync(path.resolve(__dirname, '../../public/css/model-trace.css'), 'utf8');
  assert.match(source, /trace-dialog-host/, 'model trace dialog uses the dedicated glass host');
  assert.match(source, /CrewRouterLiquid\?\.scan\?\.\(dialog\)/, 'model trace dialog joins the liquid lens scan after opening');
  assert.match(styles, /\.trace-dialog-head/, 'model trace dialog has a structured header');
  assert.match(styles, /\.trace-progress/, 'model trace dialog styles the progress track');
  assert.match(styles, /\.trace-probe\b/, 'model trace dialog styles probe rows');
  const adminHtml = fs.readFileSync(path.resolve(__dirname, '../../public/pages/admin.html'), 'utf8');
  const bankConfig = fs.readFileSync(path.resolve(__dirname, '../../public/js/model-trace-bank-config.js'), 'utf8');
  for (const id of ['modelTraceBankSettingsSection', 'modelTraceBankActiveVersion', 'modelTraceBankCandidateCount', 'modelTraceBankAutoEnabled', 'modelTraceBankIntervalInput', 'modelTraceBankSaveBtn', 'modelTraceBankCheckBtn', 'modelTraceBankVersions', 'modelTraceBankStatus']) {
    assert.ok(adminHtml.includes(`id="${id}"`), `admin settings contains #${id}`);
  }
  assert.ok(adminHtml.includes('/js/model-trace-bank-config.js'), 'admin loads fingerprint bank settings script');
  assert.match(bankConfig, /\/api\/admin\/model-trace\/bank\/status/);
  assert.match(bankConfig, /\/api\/admin\/model-trace\/bank\/config/);
  assert.match(bankConfig, /\/api\/admin\/model-trace\/bank\/check/);
  assert.match(bankConfig, /\/api\/admin\/model-trace\/bank\/activate/);
  assert.match(bankConfig, /data-model-trace-bank-activate/);
  console.log('ModelTrace UI contract: PASS; versioned asset loading, active version switch, hash validation failure, manual analyze, results/display_name/profile_similarity, metadata/summary versions, input bounds, UUID fallback, glass dialog and admin bank settings controls; no model calls.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
