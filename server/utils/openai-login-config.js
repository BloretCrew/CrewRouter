'use strict';

const { pool } = require('../models/database');
const base = require('./oauth-login-config');

const SETTINGS_KEY = 'openai_login';
const FIELDS = [
  { key: 'clientId' },
  { key: 'clientSecret', secret: true },
  { key: 'redirectUri' },
];
const REQUIRED_FIELDS = ['clientId', 'redirectUri'];

async function getOpenAILoginConfig(db = pool) {
  return base.getConfig(db, { settingsKey: SETTINGS_KEY, configSection: 'openai', fields: FIELDS, source: 'ChatGPT' });
}

async function saveOpenAILoginConfig(input, db = pool) {
  const current = await getOpenAILoginConfig(db);
  return base.saveConfig(db, { settingsKey: SETTINGS_KEY, current, input, fields: FIELDS });
}

function toPublicOpenAIConfig(cfg, req) {
  return base.toPublicConfig(cfg, FIELDS, req, 'openai', REQUIRED_FIELDS);
}

function isConfigured(cfg) { return base.isConfigured(cfg, REQUIRED_FIELDS); }

module.exports = {
  SETTINGS_KEY, FIELDS, REQUIRED_FIELDS, getOpenAILoginConfig, saveOpenAILoginConfig,
  toPublicOpenAIConfig, isConfigured, buildRedirectUri: req => base.buildRedirectUri(req, 'openai'),
};
