'use strict';

const { pool } = require('../models/database');
const base = require('./oauth-login-config');

const SETTINGS_KEY = 'google_login';
const FIELDS = [
  { key: 'clientId' },
  { key: 'clientSecret', secret: true },
  { key: 'redirectUri' },
];
const REQUIRED_FIELDS = ['clientId', 'clientSecret', 'redirectUri'];

async function getGoogleLoginConfig(db = pool) {
  return base.getConfig(db, { settingsKey: SETTINGS_KEY, configSection: 'google', fields: FIELDS, source: 'Google' });
}

async function saveGoogleLoginConfig(input, db = pool) {
  const current = await getGoogleLoginConfig(db);
  return base.saveConfig(db, { settingsKey: SETTINGS_KEY, current, input, fields: FIELDS });
}

function toPublicGoogleConfig(cfg, req) {
  return base.toPublicConfig(cfg, FIELDS, req, 'google', REQUIRED_FIELDS);
}

function isConfigured(cfg) { return base.isConfigured(cfg, REQUIRED_FIELDS); }

module.exports = {
  SETTINGS_KEY, FIELDS, REQUIRED_FIELDS, getGoogleLoginConfig, saveGoogleLoginConfig,
  toPublicGoogleConfig, isConfigured, buildRedirectUri: req => base.buildRedirectUri(req, 'google'),
};
