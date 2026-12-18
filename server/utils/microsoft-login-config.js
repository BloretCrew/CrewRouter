'use strict';

const { pool } = require('../models/database');
const base = require('./oauth-login-config');

const SETTINGS_KEY = 'microsoft_login';
const FIELDS = [
  { key: 'clientId' },
  { key: 'clientSecret', secret: true },
  { key: 'redirectUri' },
];
const REQUIRED_FIELDS = ['clientId', 'clientSecret', 'redirectUri'];

async function getMicrosoftLoginConfig(db = pool) {
  return base.getConfig(db, { settingsKey: SETTINGS_KEY, configSection: 'microsoft', fields: FIELDS, source: 'Microsoft' });
}

async function saveMicrosoftLoginConfig(input, db = pool) {
  const current = await getMicrosoftLoginConfig(db);
  return base.saveConfig(db, { settingsKey: SETTINGS_KEY, current, input, fields: FIELDS });
}

function toPublicMicrosoftConfig(cfg, req) {
  return base.toPublicConfig(cfg, FIELDS, req, 'microsoft', REQUIRED_FIELDS);
}

function isConfigured(cfg) { return base.isConfigured(cfg, REQUIRED_FIELDS); }

module.exports = {
  SETTINGS_KEY, FIELDS, REQUIRED_FIELDS, getMicrosoftLoginConfig, saveMicrosoftLoginConfig,
  toPublicMicrosoftConfig, isConfigured, buildRedirectUri: req => base.buildRedirectUri(req, 'microsoft'),
};
