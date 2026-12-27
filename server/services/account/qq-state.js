'use strict';
const state = require('./oauth-state');
function configurationHash(cfg) { return state.configurationHash('qq', [cfg.clientId, cfg.clientSecret, cfg.redirectUri]); }
module.exports = {
  configurationHash,
  createPkce: state.createPkce,
  issueState: (req, opts) => state.issueState(req, 'qq', opts),
  consumeState: (req, opts) => state.consumeState(req, 'qq', opts),
};
