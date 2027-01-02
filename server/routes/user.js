'use strict';

// 用户端 路由入口：中间件与子路由挂载；实现按领域放在 ./user/*。

const express = require('express');
const router = express.Router();
const { pool } = require('../models/database');
const { requireAuth, requireProviderAccessContext } = require('../middleware/auth');
const { requireTeamEdition, loadPersistedEdition } = require('../utils/instance-edition');
router.use(['/providers', '/my-providers', '/models'], requireProviderAccessContext);
const requireTeamCapability = requireTeamEdition(() => loadPersistedEdition(pool));
router.use(['/api-keys/:id/members', '/api-keys/:id/members/:userId(\\d+)', '/api-keys/:id/members/me'], requireTeamCapability);
router.use(require('./user/trace-sessions'));
router.use(require('./user/connectors'));
router.use(require('./user/login-devices'));
router.use(require('./user/github-actions-bindings'));
router.use(require('./user/oauth-app-models'));
router.use(require('./user/keys-core'));
router.use(require('./user/keys-models'));
router.use(require('./user/keys-signature'));
router.use(require('./user/keys-governance'));
router.use(require('./user/masking'));
router.use(require('./user/usage'));
router.use(require('./user/balance'));
router.use(require('./user/library'));
router.use(require('./user/auto-system'));
router.use(require('./user/shortcuts').router);
router.use(require('./user/providers'));
router.use(require('./user/models'));
router.use(require('./user/usage-logs'));
router.use(require('./user/model-tests'));
router.use('/model-tests', require('../utils/model-test-tasks').getRouter());
router.use(require('./user/key-tags'));
router.use(require('./user/audit'));
module.exports = router;
