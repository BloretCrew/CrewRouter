'use strict';
const express = require('express');
const router = express.Router();
const { requireTeamAdminEdition, requireAuth, requirePolicyAccess } = require('./admin-policies/shared');
router.use(requireTeamAdminEdition);
router.use(requireAuth);
router.use(requirePolicyAccess);
router.use((req, res, next) => {
  if (req.policyReadOnly && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return res.status(403).json({ error: '只读角色不能修改策略' });
  next();
});
router.use(require('./admin-policies/groups'));
router.use(require('./admin-policies/policies'));
router.use(require('./admin-policies/members'));
router.use(require('./admin-policies/exceptions'));
router.use(require('./admin-policies/channels'));
router.use(require('./admin-policies/member-admin'));
router.use(require('./admin-policies/settings'));
module.exports = router;
