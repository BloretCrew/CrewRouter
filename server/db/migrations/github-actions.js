'use strict';

// GitHub Actions 用户级绑定表迁移（幂等）。
const { pool } = require('../../models/database');
const { ensureGithubActionsBindingSchema } = require('../../utils/github-actions-bindings');

async function ensureGithubActionsBindingsTable() {
  await ensureGithubActionsBindingSchema(pool);
}

module.exports = { ensureGithubActionsBindingsTable };
