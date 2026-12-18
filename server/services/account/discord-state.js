'use strict';
const state = require('./oauth-state');
function configurationHash(cfg) { return state.configurationHash('discord', [cfg.clientId, cfg.clientSecret, cfg.redirectUri]); }
module.exports = {
  configurationHash,
  createPkce: state.createPkce,
  issueState: (req, opts) => state.issueState(req, 'discord', opts),
  consumeState: (req, opts) => state.consumeState(req, 'discord', opts),
};
