'use strict';
const state = require('./oauth-state');
function configurationHash(cfg) { return state.configurationHash('microsoft', [cfg.clientId, cfg.clientSecret, cfg.redirectUri]); }
module.exports = {
  configurationHash,
  createPkce: state.createPkce,
  issueState: (req, opts) => state.issueState(req, 'microsoft', opts),
  consumeState: (req, opts) => state.consumeState(req, 'microsoft', opts),
};
