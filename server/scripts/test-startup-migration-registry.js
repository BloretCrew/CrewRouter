'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pool } = require('../models/database');
const migrations = require('../db/migrations');

test('启动迁移列表中的函数均已注册', async () => {
  try {
    assert.ok(migrations.STARTUP_MIGRATIONS.every(migration => typeof migration === 'function'));
    const connectors = require('../db/migrations/connectors');
    for (const [name, migration] of Object.entries(connectors)) {
      assert.equal(typeof migration, 'function', `${name} 必须是函数`);
      assert.ok(migrations.STARTUP_MIGRATIONS.includes(migration), `${name} 必须加入启动迁移`);
    }
  } finally {
    await pool.end();
  }
});
