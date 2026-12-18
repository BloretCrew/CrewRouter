'use strict';

const { pool } = require('../models/database');
const base = require('./oauth-login-config');

const SETTINGS_KEY = 'linuxdo_login';
const FIELDS = [
  { key: 'clientId' },
  { key: 'clientSecret', secret: true },
  { key: 'redirectUri' },
];
const REQUIRED_FIELDS = ['clientId', 'clientSecret', 'redirectUri'];

async function getLinuxDoLoginConfig(db = pool) {
  return base.getConfig(db, { settingsKey: SETTINGS_KEY, configSection: 'linuxdo', fields: FIELDS, source: 'LinuxDo' });
}

async function saveLinuxDoLoginConfig(input, db = pool) {
  const current = await getLinuxDoLoginConfig(db);
  return base.saveConfig(db, { settingsKey: SETTINGS_KEY, current, input, fields: FIELDS });
}

function toPublicLinuxDoConfig(cfg, req) {
  return base.toPublicConfig(cfg, FIELDS, req, 'linuxdo', REQUIRED_FIELDS);
}

function isConfigured(cfg) { return base.isConfigured(cfg, REQUIRED_FIELDS); }

module.exports = {
  SETTINGS_KEY, FIELDS, REQUIRED_FIELDS, getLinuxDoLoginConfig, saveLinuxDoLoginConfig,
  toPublicLinuxDoConfig, isConfigured, buildRedirectUri: req => base.buildRedirectUri(req, 'linuxdo'),
};
