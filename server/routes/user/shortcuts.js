'use strict';

// 用户端 快捷指令（Shortcuts）路由：触发器、动作链、运行历史、虚拟模型发布与 AI 草稿。

const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { pool } = require('../../models/database');
const { requireAuth } = require('../../middleware/auth');
const Logger = require('../../logger');
const { ACTIONS, auditMiddleware } = require('../../utils/audit-log');
const { attachModelSeriesIcons } = require('../../utils/model-series');
const {
  makeTemplate,
  TEMPLATE_NAMES,
  TEMPLATE_DESCS,
  INTENT_HARD,
  INTENT_EASY,
} = require('../../utils/shortcut-route-templates');
const {
  ROUTINGS,
  ROUTING_LABELS,
  slugify,
  followTemplate,
  loadUserCatalog,
  buildRuleContext,
  invalidateTurnLocksForGroup,
} = require('../../utils/shortcut-route-engine');
const { templateNeeds, templatesFromCatalog } = require('../../utils/shortcut-route-views');
const {
  normalizeShortcutInput,
  normalizeShortcutConfig,
  ACTION_TYPES,
  ACTION_META,
  TRIGGER_TYPES,
  TRIGGER_LABELS,
} = require('../../utils/shortcut-validation');
const {
  newWebhookToken,
  hashToken,
  encryptToken,
  decryptToken,
  loadShortcutWithTriggers,
  listUserShortcuts,
} = require('../../utils/shortcut-triggers');
const { nextRunAt } = require('../../utils/shortcut-schedule');
const { runShortcut } = require('../../utils/shortcut-runner');
const { generateShortcutDraft } = require('../../utils/shortcut-generate');
const pluginToolRegistry = require('../../utils/plugin-tool-registry');
const { virtualModelRef } = require('../../utils/virtual-models');

const generateRate = new Map();
const GENERATE_LIMIT_PER_MINUTE = 6;

function checkGenerateRate(userId) {
  const now = Date.now();
  const key = String(userId);
  const list = (generateRate.get(key) || []).filter(ts => now - ts < 60000);
  if (list.length >= GENERATE_LIMIT_PER_MINUTE) return false;
  list.push(now);
  generateRate.set(key, list);
  return true;
}

function triggerView(trigger, shortcutId) {
  const out = {
    id: trigger.id,
    type: trigger.type,
    enabled: trigger.enabled !== false,
    config: trigger.config || {},
    next_run_at: trigger.nextRunAt || null,
    last_run_at: trigger.lastRunAt || null,
  };
  if (trigger.type === 'webhook') {
    const token = decryptToken(trigger.tokenEncrypted);
    if (token) out.webhook_url = `/api/shortcuts/hooks/${encodeURIComponent(shortcutId)}/${encodeURIComponent(token)}`;
  }
  return out;
}

function shortcutView(shortcut, { lastRun = null } = {}) {
  const triggers = (shortcut.triggers || []).map(t => triggerView(t, shortcut.id));
  const vm = (shortcut.triggers || []).find(t => t.type === 'virtual_model');
  const draft = shortcut.draft === true;
  const draftPayload = shortcut.draftPayload && typeof shortcut.draftPayload === 'object' ? shortcut.draftPayload : null;
  return {
    id: shortcut.id,
    name: shortcut.name,
    description: shortcut.description || '',
    icon: shortcut.icon || 'flash-20-regular',
    enabled: shortcut.enabled !== false,
    config: shortcut.config || { version: 1, variables: {}, actions: [], output: {} },
    triggers,
    draft,
    pending_draft: !!draftPayload,
    draft_payload: draftPayload,
    managed_by: shortcut.managedBy || 'user',
    auto_system: shortcut.managedBy === 'auto_system',
    virtual_model: vm && !draft ? {
      ref: virtualModelRef(shortcut.id),
      name: String(vm.config?.name || shortcut.name || shortcut.id),
      description: String(vm.config?.description || shortcut.description || ''),
      enabled: shortcut.enabled !== false && vm.enabled !== false,
    } : null,
    last_run: lastRun ? {
      id: String(lastRun.id),
      status: lastRun.status,
      started_at: lastRun.started_at,
      finished_at: lastRun.finished_at,
      duration_ms: lastRun.duration_ms,
      error: lastRun.error || '',
    } : null,
    created_at: shortcut.createdAt || null,
    updated_at: shortcut.updatedAt || null,
  };
}

async function loadDisplayModels(db, userId) {
  const { catalog, models } = await loadUserCatalog(db, userId);
  const rowsForIcons = models.map(m => ({
    id: m.id,
    name: m.name || m.id,
    provider: m.provider,
    provider_id: m.provider_row_id || m.provider,
    provider_name: m.provider_name || m.provider,
    upstream_model_id: m.upstream_model_id || m.id,
    series: m.series || '',
  }));
  try { await attachModelSeriesIcons(db, rowsForIcons); } catch (_) { /* 图标可选 */ }
  const displayById = new Map(rowsForIcons.map(r => [r.id, r]));
  return { catalog, models, displayById };
}

async function loadOwnedShortcut(db, id, userId) {
  if (!id) return { status: 404, error: '快捷指令不存在' };
  const shortcut = await loadShortcutWithTriggers(db, id, { userId });
  if (!shortcut) {
    const exists = await db.query('SELECT user_id FROM shortcuts WHERE id = $1', [id]).catch(() => ({ rows: [] }));
    if (exists.rows[0]) return { status: 403, error: '无权访问该快捷指令' };
    return { status: 404, error: '快捷指令不存在' };
  }
  return { shortcut };
}

function validateModelReferences(shortcut, catalog, { isAdmin = false } = {}) {
  const ids = new Set((catalog || []).map(m => m.id));
  const errors = [];
  const walk = (actions) => {
    for (const action of actions || []) {
      const cfg = action.config || {};
      if (action.type === 'route') {
        for (const member of cfg.members || []) {
          if (!ids.has(member.model_id)) errors.push(`成员模型不可用或不存在: ${member.model_id}`);
        }
        if (cfg.classifier && !ids.has(cfg.classifier)) errors.push(`分类器不可用或不存在: ${cfg.classifier}`);
      }
      if (action.type === 'generate' && !ids.has(cfg.model_id)) {
        errors.push(`生成模型不可用或不存在: ${cfg.model_id}`);
      }
      if (action.type === 'modify_request' && cfg.model && !ids.has(cfg.model)) {
        errors.push(`改写目标模型不可用或不存在: ${cfg.model}`);
      }
      if (action.type === 'plugin_tool') {
        const entry = pluginToolRegistry.get(cfg.name);
        if (!entry) errors.push(`插件工具不存在: ${cfg.name}`);
        else if (entry.adminOnly && !isAdmin) errors.push(`只有管理员可以调用插件工具: ${cfg.name}`);
      }
      if (action.type === 'if') {
        walk(cfg.then);
        walk(cfg.else);
      }
    }
  };
  walk(shortcut.config?.actions || []);
  return errors;
}

async function takenIdsAndNames(db, userId) {
  const r = await db.query('SELECT id, name FROM shortcuts WHERE user_id = $1', [userId]);
  return {
    ids: new Set(r.rows.map(x => x.id)),
    names: new Set(r.rows.map(x => x.name)),
  };
}

function uniqueShortcutId(base, taken) {
  const stem = slugify(base) || 'shortcut';
  if (!taken.has(stem)) return stem;
  for (let i = 2; ; i += 1) {
    const candidate = `${stem}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function uniqueShortcutName(base, takenNames) {
  const stem = String(base || '').trim() || '快捷指令';
  if (!takenNames.has(stem)) return stem;
  for (let i = 2; ; i += 1) {
    const candidate = `${stem} ${i}`;
    if (!takenNames.has(candidate)) return candidate;
  }
}

function newTriggerId() {
  return `t_${crypto.randomBytes(6).toString('hex')}`;
}

async function prepareTriggers(db, shortcut, existingTriggers = []) {
  const existingById = new Map((existingTriggers || []).map(t => [t.id, t]));
  const usedIds = new Set();
  const out = [];
  for (const trigger of shortcut.triggers || []) {
    let id = String(trigger.id || '').trim() || newTriggerId();
    if (usedIds.has(id)) id = newTriggerId();
    // 与其它快捷指令的触发器 id 冲突时重新生成
    if (!existingById.has(id)) {
      const taken = await db.query('SELECT shortcut_id FROM shortcut_triggers WHERE id = $1 LIMIT 1', [id]).catch(() => ({ rows: [] }));
      if (taken.rows[0] && String(taken.rows[0].shortcut_id) !== String(shortcut.id)) id = newTriggerId();
    }
    usedIds.add(id);
    const previous = existingById.get(id) || null;
    let tokenHash = null;
    let tokenEncrypted = null;
    if (trigger.type === 'webhook') {
      if (previous && previous.type === 'webhook' && previous.tokenHash) {
        tokenHash = previous.tokenHash;
        tokenEncrypted = previous.tokenEncrypted || null;
      } else {
        const token = newWebhookToken();
        tokenHash = hashToken(token);
        tokenEncrypted = encryptToken(token);
      }
    }
    let nextAt = null;
    if (trigger.type === 'schedule' && trigger.enabled !== false) {
      const prevSame = previous && previous.type === 'schedule' && previous.enabled !== false
        && JSON.stringify(previous.config || {}) === JSON.stringify(trigger.config || {});
      const prevNext = previous?.nextRunAt ? new Date(previous.nextRunAt) : null;
      if (prevSame && prevNext && !Number.isNaN(prevNext.getTime()) && prevNext.getTime() > Date.now()) {
        nextAt = prevNext;
      } else {
        nextAt = nextRunAt(trigger.config || {});
      }
    }
    const config = { ...(trigger.config || {}) };
    if (trigger.type === 'virtual_model') {
      if (!config.name) config.name = shortcut.name;
      if (!config.description) config.description = shortcut.description || '';
    }
    out.push({
      id,
      shortcutId: shortcut.id,
      type: trigger.type,
      enabled: trigger.enabled !== false,
      config,
      tokenHash,
      tokenEncrypted,
      nextRunAt: nextAt,
    });
  }
  return out;
}

function draftPayloadOf(shortcut) {
  return {
    name: shortcut.name || '',
    description: shortcut.description || '',
    icon: shortcut.icon || 'flash-20-regular',
    enabled: shortcut.enabled !== false,
    config: shortcut.config || { version: 1, variables: {}, actions: [], output: { source: '', format: 'auto' } },
    triggers: (shortcut.triggers || []).map(tr => ({
      id: tr.id,
      type: tr.type,
      enabled: tr.enabled !== false,
      config: tr.config || {},
    })),
  };
}

async function persistShortcutDraft(db, { userId, id, shortcut }) {
  const payload = draftPayloadOf(shortcut);
  await db.query(
    `UPDATE shortcuts SET draft_payload = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $3`,
    [id, JSON.stringify(payload), userId]
  );
  return loadShortcutWithTriggers(db, id, { userId });
}

async function persistShortcut(db, { userId, id, shortcut, existingTriggers = [], isNew = false, draft = false, draftPayload = null }) {
  const triggers = await prepareTriggers(db, { ...shortcut, id }, existingTriggers);
  const draftFlag = draft === true;
  const draftJson = draftPayload && typeof draftPayload === 'object' ? JSON.stringify(draftPayload) : null;
  if (isNew) {
    await db.query(
      `INSERT INTO shortcuts (id, user_id, name, description, icon, enabled, config, draft, draft_payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::jsonb)`,
      [id, userId, shortcut.name, shortcut.description, shortcut.icon, shortcut.enabled !== false, JSON.stringify(shortcut.config), draftFlag, draftJson]
    );
  } else {
    await db.query(
      `UPDATE shortcuts
          SET name = $2, description = $3, icon = $4, enabled = $5, config = $6::jsonb,
              draft = $8, draft_payload = $9::jsonb, updated_at = CURRENT_TIMESTAMP
        WHERE id = $1 AND user_id = $7`,
      [id, shortcut.name, shortcut.description, shortcut.icon, shortcut.enabled !== false, JSON.stringify(shortcut.config), userId, draftFlag, draftJson]
    );
  }
  const existingById = new Map((existingTriggers || []).map(t => [String(t.id), t]));
  const keepIds = new Set(triggers.map(t => String(t.id)));
  for (const old of existingTriggers || []) {
    if (!keepIds.has(String(old.id))) {
      await db.query('DELETE FROM shortcut_triggers WHERE id = $1 AND shortcut_id = $2', [old.id, id]);
    }
  }
  for (const t of triggers) {
    const prev = existingById.get(String(t.id));
    if (prev) {
      await db.query(
        `UPDATE shortcut_triggers
            SET type = $3, enabled = $4, config = $5::jsonb, token_hash = $6, token_encrypted = $7,
                next_run_at = $8, updated_at = CURRENT_TIMESTAMP
          WHERE id = $1 AND shortcut_id = $2`,
        [t.id, id, t.type, t.enabled, JSON.stringify(t.config), t.tokenHash, t.tokenEncrypted, t.nextRunAt]
      );
    } else {
      await db.query(
        `INSERT INTO shortcut_triggers (id, shortcut_id, type, enabled, config, token_hash, token_encrypted, next_run_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`,
        [t.id, id, t.type, t.enabled, JSON.stringify(t.config), t.tokenHash, t.tokenEncrypted, t.nextRunAt]
      );
    }
  }
  invalidateTurnLocksForGroup(id);
  return (await loadShortcutWithTriggers(db, id, { userId })) || { id, userId, ...shortcut, triggers };
}

async function lastRunsByShortcut(db, ids) {
  const map = new Map();
  if (!ids.length) return map;
  try {
    const r = await db.query(
      `SELECT DISTINCT ON (shortcut_id) id, shortcut_id, status, started_at, finished_at, duration_ms, error
         FROM shortcut_runs
        WHERE shortcut_id = ANY($1::text[])
        ORDER BY shortcut_id, id DESC`,
      [ids]
    );
    for (const row of r.rows) map.set(row.shortcut_id, row);
  } catch (_) { /* 表尚未建立 */ }
  return map;
}

function routeActionFromTemplate(template) {
  const g = template.group || {};
  return {
    id: 'route',
    type: 'route',
    config: {
      routing: g.routing || 'order',
      members: (g.members || []).map(member => (typeof member === 'string'
        ? { model_id: member, enabled: true, weight: 1 }
        : { model_id: member.model_id || member.modelId, enabled: member.enabled !== false, weight: member.weight || 1 })),
      rules: g.rules || [],
      classifier: g.classifier || '',
      template: template.kind || '',
    },
  };
}

// 列表 + 模板 + 元数据
router.get('/shortcuts', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const { catalog, models, displayById } = await loadDisplayModels(pool, userId);
    const shortcuts = await listUserShortcuts(pool, userId, { includeDisabled: true });
    const visibleShortcuts = shortcuts.filter(s => s.managedBy !== 'auto_system');
    const lastRuns = await lastRunsByShortcut(pool, visibleShortcuts.map(s => s.id));
    const views = visibleShortcuts.map(s => shortcutView(s, { lastRun: lastRuns.get(s.id) || null }));
    const templates = templatesFromCatalog(catalog);
    const modelById = new Map(models.map(m => [m.id, m]));
    const templatesWithNames = templates.map(t => ({
      ...t,
      group: t.group ? {
        ...t.group,
        members: t.group.members.map(id => {
          const m = modelById.get(id);
          return {
            model_id: id,
            name: m?.name || m?.upstream_model_id || id,
            provider_name: m?.provider_name || '',
            series_icon_url: displayById.get(id)?.series_icon_url || '',
          };
        }),
      } : null,
    }));
    const classifierOptions = catalog
      .filter(m => m.reasoning !== true && !m.tiny)
      .map(m => ({ id: m.id, name: m.model, provider_name: m.providerName }));
    const catalogOptions = models.map(m => {
      const d = displayById.get(m.id) || {};
      return {
        id: m.id,
        name: d.name || m.name || m.id,
        provider_id: d.provider_id || m.provider,
        provider_name: d.provider_name || m.provider_name || m.provider,
        upstream_model_id: d.upstream_model_id || m.upstream_model_id || m.id,
        series: d.series || m.series || '',
        series_icon_url: d.series_icon_url || '',
      };
    }).sort((a, b) => `${a.provider_name}\u0000${a.name}`.localeCompare(`${b.provider_name}\u0000${b.name}`, 'zh-CN'));
    let harnessSources = [];
    try {
      const { HARNESS_SOURCES, sourceLabel } = require('../../utils/request-source');
      harnessSources = HARNESS_SOURCES.map(id => ({ id, label: sourceLabel(id) }));
    } catch (_) { /* 可选 */ }
    const pluginTools = pluginToolRegistry.listForContext({ isAdmin: req.authUser.isAdmin === true })
      .filter(t => !t.adminOnly || req.authUser.isAdmin === true)
      .map(t => ({ name: t.name, description: t.description, write: t.write, inputSchema: t.inputSchema }));
    res.json({
      shortcuts: views,
      templates: templatesWithNames,
      template_needs: templateNeeds(),
      strategies: ROUTINGS.map(r => ({ value: r, label: ROUTING_LABELS[r] })),
      classifier_options: classifierOptions,
      catalog: catalogOptions,
      agents: harnessSources,
      intents: [
        { value: INTENT_HARD, label: '难题（复杂任务）' },
        { value: INTENT_EASY, label: '简单任务' },
      ],
      trigger_types: TRIGGER_TYPES.map(type => ({ value: type, label: TRIGGER_LABELS[type] })),
      action_types: ACTION_TYPES.map(type => ({ value: type, ...(ACTION_META[type] || {}) })),
      plugin_tools: pluginTools,
      catalog_size: catalog.length,
    });
  } catch (error) {
    Logger.error('[快捷指令] 获取列表错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 预览草稿（dry-run，不写运行记录、不移动游标、不执行副作用）
router.post('/shortcuts/preview', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const { catalog, models, displayById } = await loadDisplayModels(pool, userId);
    const body = req.body || {};
    const inputRaw = body.shortcut || body.group || {};
    const normalized = normalizeShortcutInput(inputRaw);
    if (normalized.error) return res.status(400).json({ error: normalized.error });
    const errors = validateModelReferences(normalized.shortcut, catalog, { isAdmin: req.authUser.isAdmin === true });
    if (errors.length) return res.status(400).json({ error: errors[0] });
    const temp = {
      id: '__preview__',
      userId,
      name: normalized.shortcut.name,
      description: normalized.shortcut.description,
      icon: normalized.shortcut.icon,
      enabled: true,
      config: normalized.shortcut.config,
      triggers: normalized.shortcut.triggers,
    };
    let result;
    try {
      result = await runShortcut({
        db: pool,
        userId,
        shortcut: temp,
        trigger: null,
        triggerType: 'manual',
        input: body.input !== undefined ? body.input : (body.sample || null),
        request: body.sample ? { body: body.sample } : null,
        agent: String(body.agent || '').trim(),
        dryRun: true,
        isAdmin: req.authUser.isAdmin === true,
      });
    } catch (error) {
      return res.status(400).json({ error: error.message || '预览失败' });
    }
    const modelById = new Map(catalog.map(m => [m.id, m]));
    const modelRowById = new Map(models.map(m => [m.id, m]));
    const queue = Array.isArray(result.queue) ? result.queue : [];
    res.json({
      success: true,
      output: result.output,
      queue,
      members: queue.map(modelId => {
        const m = modelById.get(modelId);
        const row = modelRowById.get(modelId) || {};
        return {
          model_id: modelId,
          name: displayById.get(modelId)?.name || row.name || m?.model || modelId,
          provider_name: m?.providerName || '',
          series: row.series || '',
        };
      }),
      meta: result.routeMeta || {},
      requestPatch: result.requestPatch || null,
      variables: result.variables || {},
    });
  } catch (error) {
    Logger.error('[快捷指令] 预览错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 由 Blora Agent 生成草稿
router.post('/shortcuts/generate', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    if (!checkGenerateRate(userId)) return res.status(429).json({ error: '生成请求过于频繁，请稍后再试' });
    const result = await generateShortcutDraft({
      db: pool,
      userId,
      prompt: req.body?.prompt || req.body?.description || '',
      modelId: req.body?.model_id || req.body?.modelId || '',
      isAdmin: req.authUser.isAdmin === true,
    });
    res.json({ success: true, ...result });
  } catch (error) {
    Logger.warn('[快捷指令] 生成草稿失败:', error.message);
    res.status(400).json({ error: error.message || '生成失败' });
  }
});

// 创建：从模板或直接保存
router.post('/shortcuts', requireAuth, auditMiddleware(ACTIONS.SHORTCUT_CREATE, {
  resourceType: 'shortcut',
  descriptionFrom: (req) => `创建快捷指令「${req.body?.name || req.body?.fromTemplate || '-'}」`,
}), async (req, res) => {
  try {
    const userId = req.authUser.id;
    const { catalog, displayById } = await loadDisplayModels(pool, userId);
    const taken = await takenIdsAndNames(pool, userId);

    if (req.body?.fromTemplate) {
      let template;
      try {
        template = makeTemplate(String(req.body.fromTemplate), catalog);
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
      if (!template.group || !template.group.members || template.group.members.length === 0) {
        return res.status(400).json({ error: template.why || '该模板当前无法生成' });
      }
      const input = {
        name: String(req.body.name || '').trim() || template.name,
        description: template.desc || '',
        icon: 'flash-20-regular',
        enabled: true,
        config: {
          version: 1,
          variables: {},
          actions: [routeActionFromTemplate(template)],
          output: { source: '', format: 'auto' },
        },
        triggers: [{
          type: 'virtual_model',
          enabled: true,
          config: { name: String(req.body.name || '').trim() || template.name, description: template.desc || '' },
        }],
      };
      const normalized = normalizeShortcutInput(input);
      if (normalized.error) return res.status(400).json({ error: normalized.error });
      const errors = validateModelReferences(normalized.shortcut, catalog, { isAdmin: req.authUser.isAdmin === true });
      if (errors.length) return res.status(400).json({ error: errors[0] });
      const shortcut = normalized.shortcut;
      shortcut.name = uniqueShortcutName(shortcut.name, taken.names);
      const id = uniqueShortcutId(slugify(template.group.id || template.kind) || template.kind, taken.ids);
      const saved = await persistShortcut(pool, { userId, id, shortcut, isNew: true });
      return res.json({ success: true, shortcut: shortcutView(saved), id, display: { catalog: displayById.size } });
    }

    const body = req.body?.shortcut || req.body?.group || req.body || {};
    const auto = req.body?.auto === true || body.auto === true;
    const normalized = normalizeShortcutInput(body);
    const errors = normalized.error ? [] : validateModelReferences(normalized.shortcut, catalog, { isAdmin: req.authUser.isAdmin === true });
    const strictError = normalized.error || errors[0] || '';
    if (strictError) {
      if (!auto) return res.status(400).json({ error: strictError });
      const draftNormalized = normalizeShortcutInput(body, { draft: true });
      if (draftNormalized.error) return res.status(400).json({ error: draftNormalized.error });
      const draftShortcut = draftNormalized.shortcut;
      const id = uniqueShortcutId(slugify(body.id) || slugify(draftShortcut.name), taken.ids);
      const saved = await persistShortcut(pool, { userId, id, shortcut: draftShortcut, isNew: true, draft: true });
      return res.json({ success: true, draft: true, error: strictError, shortcut: shortcutView(saved), id });
    }
    const shortcut = normalized.shortcut;
    shortcut.name = uniqueShortcutName(shortcut.name, taken.names);
    const id = uniqueShortcutId(slugify(body.id) || slugify(shortcut.name), taken.ids);
    const saved = await persistShortcut(pool, { userId, id, shortcut, isNew: true });
    res.json({ success: true, draft: false, shortcut: shortcutView(saved), id });
  } catch (error) {
    Logger.error('[快捷指令] 创建错误:', error);
    res.status(500).json({ error: error.message || '服务器错误' });
  }
});

// 运行历史列表（需放在 :id 路由前）
router.get('/shortcuts/runs/:runId', requireAuth, async (req, res) => {
  try {
    const runId = Number(req.params.runId);
    if (!Number.isInteger(runId) || runId <= 0) return res.status(400).json({ error: '无效的运行 ID' });
    const r = await pool.query('SELECT * FROM shortcut_runs WHERE id = $1 AND user_id = $2', [runId, req.authUser.id]);
    const run = r.rows[0];
    if (!run) return res.status(404).json({ error: '运行记录不存在' });
    const steps = await pool.query('SELECT * FROM shortcut_run_steps WHERE run_id = $1 ORDER BY step_index ASC, id ASC', [runId]);
    const artifacts = await pool.query(
      'SELECT id, name, mime, size, created_at FROM shortcut_run_artifacts WHERE run_id = $1 ORDER BY id ASC',
      [runId]
    );
    res.json({ success: true, run, steps: steps.rows, artifacts: artifacts.rows });
  } catch (error) {
    Logger.error('[快捷指令] 获取运行记录错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/shortcuts/:id/runs', requireAuth, async (req, res) => {
  try {
    const owned = await loadOwnedShortcut(pool, req.params.id, req.authUser.id);
    if (owned.error) return res.status(owned.status).json({ error: owned.error });
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);
    const r = await pool.query(
      'SELECT id, shortcut_id, trigger_id, trigger_type, status, input, output, error, started_at, finished_at, duration_ms, created_at FROM shortcut_runs WHERE shortcut_id = $1 AND user_id = $2 ORDER BY id DESC LIMIT $3',
      [req.params.id, req.authUser.id, limit]
    );
    res.json({ success: true, runs: r.rows });
  } catch (error) {
    Logger.error('[快捷指令] 获取运行历史错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/shortcuts/runs/:runId/artifacts/:artifactId', requireAuth, async (req, res) => {
  try {
    const runId = Number(req.params.runId);
    const artifactId = Number(req.params.artifactId);
    const run = await pool.query('SELECT id FROM shortcut_runs WHERE id = $1 AND user_id = $2', [runId, req.authUser.id]);
    if (!run.rows[0]) return res.status(404).json({ error: '运行记录不存在' });
    const art = await pool.query('SELECT name, mime, content FROM shortcut_run_artifacts WHERE id = $1 AND run_id = $2', [artifactId, runId]);
    if (!art.rows[0]) return res.status(404).json({ error: '产物不存在' });
    res.setHeader('Content-Type', art.rows[0].mime || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(art.rows[0].name || 'output.txt')}`);
    res.send(art.rows[0].content || Buffer.alloc(0));
  } catch (error) {
    Logger.error('[快捷指令] 下载产物错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 手动/API 运行
router.post('/shortcuts/:id/run', requireAuth, auditMiddleware(ACTIONS.SHORTCUT_RUN, {
  resourceType: 'shortcut',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `运行快捷指令 #${req.params.id}`,
}), async (req, res) => {
  try {
    const owned = await loadOwnedShortcut(pool, req.params.id, req.authUser.id);
    if (owned.error) return res.status(owned.status).json({ error: owned.error });
    const shortcut = owned.shortcut;
    if (shortcut.enabled === false) return res.status(400).json({ error: '快捷指令已停用' });
    if (shortcut.draft === true) return res.status(400).json({ error: '快捷指令尚未完成配置，无法运行' });
    const trigger = (shortcut.triggers || []).find(t => t.type === 'manual' && t.enabled !== false) || null;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const input = body.input !== undefined ? body.input : (body.payload !== undefined ? body.payload : (body.text !== undefined ? body.text : null));
    try {
      const result = await runShortcut({
        db: pool,
        userId: req.authUser.id,
        shortcut,
        trigger,
        triggerType: 'manual',
        input,
        request: body.request && typeof body.request === 'object' ? body.request : null,
        agent: String(body.agent || '').trim(),
        apiKeyId: 0,
        isAdmin: req.authUser.isAdmin === true,
      });
      res.json({ success: true, run: result });
    } catch (error) {
      res.status(400).json({ error: error.message || '运行失败', run_id: error.runId || null });
    }
  } catch (error) {
    Logger.error('[快捷指令] 运行错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.post('/shortcuts/:id/triggers/:triggerId/rotate-webhook', requireAuth, auditMiddleware(ACTIONS.SHORTCUT_UPDATE, {
  resourceType: 'shortcut',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `轮换快捷指令 Webhook 令牌 #${req.params.id}`,
}), async (req, res) => {
  try {
    const owned = await loadOwnedShortcut(pool, req.params.id, req.authUser.id);
    if (owned.error) return res.status(owned.status).json({ error: owned.error });
    const trigger = (owned.shortcut.triggers || []).find(t => t.id === req.params.triggerId && t.type === 'webhook');
    if (!trigger) return res.status(404).json({ error: 'Webhook 触发器不存在' });
    const token = newWebhookToken();
    await pool.query(
      'UPDATE shortcut_triggers SET token_hash = $2, token_encrypted = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND shortcut_id = $4',
      [trigger.id, hashToken(token), encryptToken(token), req.params.id]
    );
    res.json({ success: true, webhook_url: `/api/shortcuts/hooks/${encodeURIComponent(req.params.id)}/${encodeURIComponent(token)}` });
  } catch (error) {
    Logger.error('[快捷指令] 轮换 Webhook 令牌错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/shortcuts/:id', requireAuth, async (req, res) => {
  try {
    const owned = await loadOwnedShortcut(pool, req.params.id, req.authUser.id);
    if (owned.error) return res.status(owned.status).json({ error: owned.error });
    const lastRuns = await lastRunsByShortcut(pool, [owned.shortcut.id]);
    res.json({ success: true, shortcut: shortcutView(owned.shortcut, { lastRun: lastRuns.get(owned.shortcut.id) || null }) });
  } catch (error) {
    Logger.error('[快捷指令] 获取详情错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.put('/shortcuts/:id', requireAuth, auditMiddleware(ACTIONS.SHORTCUT_UPDATE, {
  resourceType: 'shortcut',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `更新快捷指令 #${req.params.id}`,
}), async (req, res) => {
  const id = String(req.params.id || '').trim();
  try {
    const userId = req.authUser.id;
    const owned = await loadOwnedShortcut(pool, id, userId);
    if (owned.error) return res.status(owned.status).json({ error: owned.error });
    if (owned.shortcut.managedBy === 'auto_system') {
      return res.status(409).json({ error: '自动组合由自动系统托管，请使用自动系统接口或复制为我的路由组' });
    }
    const { catalog } = await loadDisplayModels(pool, userId);
    const body = req.body?.shortcut || req.body?.group || req.body || {};
    const auto = req.body?.auto === true || body.auto === true;
    const preservedDraft = body.preserve_draft === true && owned.shortcut.draft !== true ? (owned.shortcut.draftPayload || null) : null;
    const input = {
      ...body,
      name: body.name !== undefined ? body.name : owned.shortcut.name,
      description: body.description !== undefined ? body.description : owned.shortcut.description,
      icon: body.icon !== undefined ? body.icon : owned.shortcut.icon,
      enabled: body.enabled !== undefined ? body.enabled : owned.shortcut.enabled,
      config: body.config !== undefined ? body.config : owned.shortcut.config,
      triggers: body.triggers !== undefined ? body.triggers : owned.shortcut.triggers,
    };
    const normalized = normalizeShortcutInput(input);
    const errors = normalized.error ? [] : validateModelReferences(normalized.shortcut, catalog, { isAdmin: req.authUser.isAdmin === true });
    const strictError = normalized.error || errors[0] || '';
    if (strictError) {
      if (!auto) return res.status(400).json({ error: strictError });
      const draftNormalized = normalizeShortcutInput(input, { draft: true });
      if (draftNormalized.error) return res.status(400).json({ error: draftNormalized.error });
      const saved = owned.shortcut.draft === true
        ? await persistShortcut(pool, { userId, id, shortcut: draftNormalized.shortcut, existingTriggers: owned.shortcut.triggers, isNew: false, draft: true })
        : await persistShortcutDraft(pool, { userId, id, shortcut: draftNormalized.shortcut });
      return res.json({ success: true, draft: true, error: strictError, shortcut: shortcutView(saved) });
    }
    const saved = await persistShortcut(pool, {
      userId,
      id,
      shortcut: normalized.shortcut,
      existingTriggers: owned.shortcut.triggers,
      isNew: false,
      draftPayload: preservedDraft,
    });
    res.json({ success: true, draft: false, shortcut: shortcutView(saved) });
  } catch (error) {
    Logger.error('[快捷指令] 保存错误:', error);
    res.status(500).json({ error: error.message || '服务器错误' });
  }
});

router.delete('/shortcuts/:id', requireAuth, auditMiddleware(ACTIONS.SHORTCUT_DELETE, {
  resourceType: 'shortcut',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `删除快捷指令 #${req.params.id}`,
}), async (req, res) => {
  const id = String(req.params.id || '').trim();
  try {
    const owned = await loadOwnedShortcut(pool, id, req.authUser.id);
    if (owned.error) return res.status(owned.status).json({ error: owned.error });
    if (owned.shortcut.managedBy === 'auto_system') {
      return res.status(409).json({ error: '自动组合由自动系统托管，请使用自动系统接口或复制为我的路由组' });
    }
    await pool.query('DELETE FROM shortcuts WHERE id = $1 AND user_id = $2', [id, req.authUser.id]);
    invalidateTurnLocksForGroup(id);
    res.json({ success: true });
  } catch (error) {
    Logger.error('[快捷指令] 删除错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = {
  router,
  loadOwnedShortcut,
  loadDisplayModels,
  shortcutView,
  validateModelReferences,
  persistShortcut,
  routeConfigFromTemplate: routeActionFromTemplate,
  buildRuleContext,
  normalizeShortcutConfig,
  TEMPLATE_NAMES,
  TEMPLATE_DESCS,
};
