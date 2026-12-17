'use strict';

const { pool } = require('../models/database');
const base = require('./oauth-login-config');

const SETTINGS_KEY = 'apple_login';
const FIELDS = [
  { key: 'servicesId' },
  { key: 'teamId' },
  { key: 'keyId' },
  { key: 'privateKey', secret: true },
  { key: 'redirectUri' },
];
const REQUIRED_FIELDS = ['servicesId', 'teamId', 'keyId', 'privateKey', 'redirectUri'];

async function getAppleLoginConfig(db = pool) {
  return base.getConfig(db, { settingsKey: SETTINGS_KEY, configSection: 'apple', fields: FIELDS, source: 'Apple' });
}

async function saveAppleLoginConfig(input, db = pool) {
  const current = await getAppleLoginConfig(db);
  return base.saveConfig(db, { settingsKey: SETTINGS_KEY, current, input, fields: FIELDS });
}

function toPublicAppleConfig(cfg, req) {
  return base.toPublicConfig(cfg, FIELDS, req, 'apple', REQUIRED_FIELDS);
}

function isConfigured(cfg) { return base.isConfigured(cfg, REQUIRED_FIELDS); }

module.exports = {
  SETTINGS_KEY, FIELDS, REQUIRED_FIELDS, getAppleLoginConfig, saveAppleLoginConfig,
  toPublicAppleConfig, isConfigured, buildRedirectUri: req => base.buildRedirectUri(req, 'apple'),
};
