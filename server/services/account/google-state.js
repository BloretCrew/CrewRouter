'use strict';
const state = require('./oauth-state');
function configurationHash(cfg) { return state.configurationHash('google', [cfg.clientId, cfg.clientSecret, cfg.redirectUri]); }
module.exports = {
  configurationHash,
  createPkce: state.createPkce,
  createNonce: state.createNonce,
  issueState: (req, opts) => state.issueState(req, 'google', opts),
  consumeState: (req, opts) => state.consumeState(req, 'google', opts),
};
