'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const storeSource = fs.readFileSync(path.resolve(__dirname, '../store/store.js'), 'utf8');
const packageInfoSource = fs.readFileSync(path.resolve(__dirname, '../store/package-info.js'), 'utf8');
const routeSource = fs.readFileSync(path.resolve(__dirname, '../routes/plugins.js'), 'utf8');
const storeRouteSource = fs.readFileSync(path.resolve(__dirname, '../routes/store.js'), 'utf8');

assert.match(storeSource, /signature_algorithm/);
assert.match(storeSource, /signature: plugin\.signature/);
assert.match(storeSource, /signatureKeyId: plugin\.signatureKeyId/);
assert.match(storeSource, /signatureAlgorithm: plugin\.signatureAlgorithm/);
assert.match(packageInfoSource, /插件包权限与商店审核权限不一致/);
assert.match(packageInfoSource, /hasBackendCode: !!manifest && !!manifest\._hasBackendCode/);
assert.match(packageInfoSource, /executionMode: manifest\?\.executionMode/);
assert.match(packageInfoSource, /taskHandlers: manifest\?\.taskHandlers/);
assert.match(packageInfoSource, /createHash\('sha256'\)\.update\(archive\)/);
assert.match(packageInfoSource, /extractZipSafe\(zipPath, extractDir\)/);
assert.match(storeSource, /package-info.*createPackageInfo/);
assert.match(routeSource, /inspectStorePackage\(plugin/);
assert.match(routeSource, /signatureTrustConfigured/);
assert.match(storeRouteSource, /getPluginPackageInfo\(req\.params\.id\)/);
console.log('PASS package-info checks server-parsed package code, permissions, signature metadata and approval gating');
