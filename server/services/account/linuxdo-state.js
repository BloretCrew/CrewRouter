'use strict';
const state = require('./oauth-state');
function configurationHash(cfg) { return state.configurationHash('linuxdo', [cfg.clientId, cfg.clientSecret, cfg.redirectUri]); }
module.exports = {
  configurationHash,
  createPkce: state.createPkce,
  createNonce: state.createNonce,
  issueState: (req, opts) => state.issueState(req, 'linuxdo', opts),
  consumeState: (req, opts) => state.consumeState(req, 'linuxdo', opts),
};
