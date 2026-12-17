'use strict';
const state = require('./oauth-state');
function configurationHash(cfg) { return state.configurationHash('apple', [cfg.servicesId, cfg.teamId, cfg.keyId, cfg.privateKey, cfg.redirectUri]); }
module.exports = {
  configurationHash,
  createNonce: state.createNonce,
  issueState: (req, opts) => state.issueState(req, 'apple', opts),
  consumeState: (req, opts) => state.consumeState(req, 'apple', opts),
};
