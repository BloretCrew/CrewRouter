'use strict';

// OAuth 应用级模型绑定表迁移（幂等）。authorization_id 按应用层校验归属，不依赖懒建的 oauth_authorizations 外键。
const { pool } = require('../../models/database');
const { ensureSchema } = require('../../utils/oauth-app-models');

async function ensureOauthAppModelSettingsTable() {
  await ensureSchema(pool);
}

module.exports = { ensureOauthAppModelSettingsTable };
