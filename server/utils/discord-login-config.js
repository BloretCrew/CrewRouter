'use strict';

const { pool } = require('../models/database');
const base = require('./oauth-login-config');

const SETTINGS_KEY = 'discord_login';
const FIELDS = [
  { key: 'clientId' },
  { key: 'clientSecret', secret: true },
  { key: 'redirectUri' },
];
const REQUIRED_FIELDS = ['clientId', 'clientSecret', 'redirectUri'];

async function getDiscordLoginConfig(db = pool) {
  return base.getConfig(db, { settingsKey: SETTINGS_KEY, configSection: 'discord', fields: FIELDS, source: 'Discord' });
}

async function saveDiscordLoginConfig(input, db = pool) {
  const current = await getDiscordLoginConfig(db);
  return base.saveConfig(db, { settingsKey: SETTINGS_KEY, current, input, fields: FIELDS });
}

function toPublicDiscordConfig(cfg, req) {
  return base.toPublicConfig(cfg, FIELDS, req, 'discord', REQUIRED_FIELDS);
}

function isConfigured(cfg) { return base.isConfigured(cfg, REQUIRED_FIELDS); }

module.exports = {
  SETTINGS_KEY, FIELDS, REQUIRED_FIELDS, getDiscordLoginConfig, saveDiscordLoginConfig,
  toPublicDiscordConfig, isConfigured, buildRedirectUri: req => base.buildRedirectUri(req, 'discord'),
};
