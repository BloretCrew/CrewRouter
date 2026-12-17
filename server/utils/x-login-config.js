'use strict';

const { pool } = require('../models/database');
const base = require('./oauth-login-config');

const SETTINGS_KEY = 'x_login';
const FIELDS = [
  { key: 'clientId' },
  { key: 'clientSecret', secret: true },
  { key: 'redirectUri' },
];
const REQUIRED_FIELDS = ['clientId', 'redirectUri'];

async function getXLoginConfig(db = pool) {
  return base.getConfig(db, { settingsKey: SETTINGS_KEY, configSection: 'x', fields: FIELDS, source: 'X' });
}

async function saveXLoginConfig(input, db = pool) {
  const current = await getXLoginConfig(db);
  return base.saveConfig(db, { settingsKey: SETTINGS_KEY, current, input, fields: FIELDS });
}

function toPublicXConfig(cfg, req) {
  return base.toPublicConfig(cfg, FIELDS, req, 'x', REQUIRED_FIELDS);
}

function isConfigured(cfg) { return base.isConfigured(cfg, REQUIRED_FIELDS); }

module.exports = {
  SETTINGS_KEY, FIELDS, REQUIRED_FIELDS, getXLoginConfig, saveXLoginConfig,
  toPublicXConfig, isConfigured, buildRedirectUri: req => base.buildRedirectUri(req, 'x'),
};
