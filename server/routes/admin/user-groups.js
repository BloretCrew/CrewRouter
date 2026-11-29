'use strict';

// 管理端 子路由：user-groups

const express = require('express');

const router = express.Router();

const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');

router.post('/user-groups', requireAuth, requireAdmin, async (req, res) => res.status(410).json({ error: '用户组已并入 Team，请使用 /api/admin/teams' }));

router.put('/user-groups/:id', requireAuth, requireAdmin, async (req, res) => res.status(410).json({ error: '用户组已并入 Team，请使用 /api/admin/teams' }));

router.put('/user-groups/:id/set-default', requireAuth, requireAdmin, async (req, res) => res.status(410).json({ error: '用户组已并入 Team，请更新 Team 默认设置' }));

router.delete('/user-groups/:id', requireAuth, requireAdmin, async (req, res) => res.status(410).json({ error: '用户组已并入 Team，请使用 /api/admin/teams' }));

router.get('/user-groups/:id/rules', requireAuth, requireAdmin, async (req, res) => res.status(410).json({ error: '用户组已并入 Team，请使用 /api/admin/teams/:id/rules' }));

router.post('/user-groups/:id/rules', requireAuth, requireAdmin, async (req, res) => res.status(410).json({ error: '用户组已并入 Team，请使用 /api/admin/teams/:id/rules' }));

router.put('/user-group-rules/:id', requireAuth, requireAdmin, async (req, res) => res.status(410).json({ error: '用户组已并入 Team，请更新 Team 规则' }));

router.delete('/user-group-rules/:id', requireAuth, requireAdmin, async (req, res) => res.status(410).json({ error: '用户组已并入 Team，请更新 Team 规则' }));

module.exports = router;
