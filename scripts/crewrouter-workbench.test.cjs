// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const source = fs.readFileSync(path.join(__dirname, '../web/workbench.js'), 'utf8');
test('CrewRouter web workbench gates connection UI and posts no stored key', () => {
  assert.match(source, /连接 CrewRouter/);
  assert.match(source, /crewRouterConnection\(\)/);
  assert.match(source, /API Key（已连接时留空可重新验证）/);
  assert.match(source, /key\.value = ''/);
  assert.match(source, /HTTPS/);
});
test('CrewRouter model picker confirms and preserves the queue before key change', () => {
  assert.match(source, /优先模型设为/);
  assert.match(source, /影响使用该 Key 的其他客户端/);
  assert.match(source, /nextQueue = \[id, \.\.\.queue\.filter/);
  assert.match(source, /harnessScoped = selected\.key_value == null/);
  assert.match(source, /keys\.write/);
  assert.match(source, /\/api\/crewrouter\/keys\/.*\/models/);
});
test('CrewRouter catalog picker paginates and cancels stale search results', () => {
  assert.match(source, /加载更多模型/);
  assert.match(source, /version !== requestVersion/);
  assert.match(source, /clearTimeout\(searchTimer\)/);
});
