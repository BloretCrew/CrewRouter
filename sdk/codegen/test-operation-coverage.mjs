import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const contract = JSON.parse(fs.readFileSync(path.join(root, 'sdk/contract/operations.json'), 'utf8'));
const generatedCatalogs = [
  ['TypeScript', fs.readFileSync(path.join(root, 'sdk/typescript/src/generated/operations.ts'), 'utf8')],
  ['Python', fs.readFileSync(path.join(root, 'sdk/python/src/crewrouter/generated/operations.py'), 'utf8')],
  ['Go', fs.readFileSync(path.join(root, 'sdk/go/operations_gen.go'), 'utf8')],
];
const operations = contract.operations;
const ids = new Set();

for (const operation of operations) {
  assert.ok(!ids.has(operation.operationId), `Duplicate operation id: ${operation.operationId}`);
  ids.add(operation.operationId);
  assert.ok(['generated', 'manual', 'excluded'].includes(operation.sdkStatus), `${operation.operationId} has no SDK status`);
  assert.ok(['typed', 'untyped'].includes(operation.response.schemaStatus), `${operation.operationId} has no response schema status`);
  assert.equal(operation.response.schemaStatus === 'typed', Boolean(operation.response.schema), `${operation.operationId} schema status/body mismatch`);
  if (operation.response.schemaRef) assert.equal(operation.response.schema.$ref, operation.response.schemaRef, `${operation.operationId} schema reference mismatch`);
  if (operation.sdkStatus === 'excluded') {
    assert.ok(['session_only', 'alias'].includes(operation.exclusion), `${operation.operationId} is excluded without a supported reason`);
  }
  if (operation.exclusion === 'permission_not_configured') {
    assert.fail(`${operation.operationId} is a functional route without a permission mapping`);
  }
  if (operation.operationId === 'admin.databaseStats.list') {
    assert.equal(operation.permission, 'admin.database.read');
    assert.equal(operation.response.schemaStatus, 'typed');
    assert.equal(operation.response.schemaRef, '#/components/schemas/DatabaseStatsResponse');
  }
  if (operation.sdkStatus !== 'excluded' || operation.exclusion !== 'alias') {
    for (const [language, catalog] of generatedCatalogs) {
      assert.ok(catalog.includes(operation.operationId), `${operation.operationId} missing from ${language} operation catalog`);
      assert.ok(catalog.includes(operation.response.schemaStatus), `${operation.operationId} response schema status missing from ${language} catalog`);
    }
  }
}

const summary = operations.reduce((result, operation) => {
  const key = `${operation.sdkStatus}:${operation.exclusion || ''}`;
  result[key] = (result[key] || 0) + 1;
  return result;
}, {});
console.log(`Operation coverage: ${operations.length} routes; ${JSON.stringify(summary)}`);
