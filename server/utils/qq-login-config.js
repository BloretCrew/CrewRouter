'use strict';

const { pool } = require('../models/database');
const base = require('./oauth-login-config');

const SETTINGS_KEY = 'qq_login';
const FIELDS = [
  { key: 'clientId' },
  { key: 'clientSecret', secret: true },
  { key: 'redirectUri' },
];
const REQUIRED_FIELDS = ['clientId', 'clientSecret', 'redirectUri'];

async function getQQLoginConfig(db = pool) {
  return base.getConfig(db, { settingsKey: SETTINGS_KEY, configSection: 'qq', fields: FIELDS, source: 'QQ' });
}

async function saveQQLoginConfig(input, db = pool) {
  const current = await getQQLoginConfig(db);
  return base.saveConfig(db, { settingsKey: SETTINGS_KEY, current, input, fields: FIELDS });
}

function toPublicQQConfig(cfg, req) {
  return base.toPublicConfig(cfg, FIELDS, req, 'qq', REQUIRED_FIELDS);
}

function isConfigured(cfg) { return base.isConfigured(cfg, REQUIRED_FIELDS); }

module.exports = {
  SETTINGS_KEY, FIELDS, REQUIRED_FIELDS, getQQLoginConfig, saveQQLoginConfig,
  toPublicQQConfig, isConfigured, buildRedirectUri: req => base.buildRedirectUri(req, 'qq'),
};
