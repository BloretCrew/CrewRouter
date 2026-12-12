'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pool } = require('../models/database');
const migrations = require('../db/migrations');

test('启动迁移列表中的函数均已注册', async () => {
  try {
    assert.ok(migrations.STARTUP_MIGRATIONS.every(migration => typeof migration === 'function'));
    assert.ok(migrations.STARTUP_MIGRATIONS.includes(migrations.ensureCloudAgentUserSettings));
  } finally {
    await pool.end();
  }
});
