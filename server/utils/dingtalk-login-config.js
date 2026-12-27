'use strict';

const { pool } = require('../models/database');
const base = require('./oauth-login-config');

const SETTINGS_KEY = 'dingtalk_login';
const FIELDS = [
  { key: 'clientId' },
  { key: 'clientSecret', secret: true },
  { key: 'redirectUri' },
];
const REQUIRED_FIELDS = ['clientId', 'clientSecret', 'redirectUri'];

async function getDingTalkLoginConfig(db = pool) {
  return base.getConfig(db, { settingsKey: SETTINGS_KEY, configSection: 'dingtalk', fields: FIELDS, source: '钉钉' });
}

async function saveDingTalkLoginConfig(input, db = pool) {
  const current = await getDingTalkLoginConfig(db);
  return base.saveConfig(db, { settingsKey: SETTINGS_KEY, current, input, fields: FIELDS });
}

function toPublicDingTalkConfig(cfg, req) {
  return base.toPublicConfig(cfg, FIELDS, req, 'dingtalk', REQUIRED_FIELDS);
}

function isConfigured(cfg) { return base.isConfigured(cfg, REQUIRED_FIELDS); }

module.exports = {
  SETTINGS_KEY, FIELDS, REQUIRED_FIELDS, getDingTalkLoginConfig, saveDingTalkLoginConfig,
  toPublicDingTalkConfig, isConfigured, buildRedirectUri: req => base.buildRedirectUri(req, 'dingtalk'),
};
