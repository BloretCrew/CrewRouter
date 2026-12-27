'use strict';

const { pool } = require('../models/database');
const base = require('./oauth-login-config');

const SETTINGS_KEY = 'wechat_login';
const FIELDS = [
  { key: 'clientId' },
  { key: 'clientSecret', secret: true },
  { key: 'redirectUri' },
];
const REQUIRED_FIELDS = ['clientId', 'clientSecret', 'redirectUri'];

async function getWeChatLoginConfig(db = pool) {
  return base.getConfig(db, { settingsKey: SETTINGS_KEY, configSection: 'wechat', fields: FIELDS, source: '微信' });
}

async function saveWeChatLoginConfig(input, db = pool) {
  const current = await getWeChatLoginConfig(db);
  return base.saveConfig(db, { settingsKey: SETTINGS_KEY, current, input, fields: FIELDS });
}

function toPublicWeChatConfig(cfg, req) {
  return base.toPublicConfig(cfg, FIELDS, req, 'wechat', REQUIRED_FIELDS);
}

function isConfigured(cfg) { return base.isConfigured(cfg, REQUIRED_FIELDS); }

module.exports = {
  SETTINGS_KEY, FIELDS, REQUIRED_FIELDS, getWeChatLoginConfig, saveWeChatLoginConfig,
  toPublicWeChatConfig, isConfigured, buildRedirectUri: req => base.buildRedirectUri(req, 'wechat'),
};
