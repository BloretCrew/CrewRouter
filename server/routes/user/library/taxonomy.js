'use strict';
const express = require('express');
const router = express.Router();
const { pool, requireAuth, Logger, hasDuplicateIds, ensureUserTeamAccess, validateProviderOrder, validateModelOrder, replaceLibraryOrder, validateLibraryProviderAccess, validateLibraryModelAccess } = require('./shared');

router.get('/docs-content', async (req, res) => {
  try {
    const result = await pool.query("SELECT value FROM settings WHERE key = 'docs_content'");
    if (result.rows.length > 0) {
      const content = result.rows[0].value;
      res.json(typeof content === 'string' ? JSON.parse(content) : content);
    } else {
      res.json({});
    }
  } catch (error) {
    Logger.error('[获取文档内容] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/provider-tags', requireAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT id, name, color, sort_order FROM provider_tags ORDER BY sort_order ASC, id ASC');
    res.json(result.rows);
  } catch (error) {
    Logger.error('[获取供应商标签] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
