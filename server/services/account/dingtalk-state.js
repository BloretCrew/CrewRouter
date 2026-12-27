'use strict';
const state = require('./oauth-state');
function configurationHash(cfg) { return state.configurationHash('dingtalk', [cfg.clientId, cfg.clientSecret, cfg.redirectUri]); }
module.exports = {
  configurationHash,
  createPkce: state.createPkce,
  issueState: (req, opts) => state.issueState(req, 'dingtalk', opts),
  consumeState: (req, opts) => state.consumeState(req, 'dingtalk', opts),
};
