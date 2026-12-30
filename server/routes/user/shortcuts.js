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
const { templateById, instantiateTemplate, TEMPLATE_CATEGORIES, allTemplates } = require('../../utils/shortcut-templates');
const { actionMetadataList, triggerMetadataList, TRIGGER_TYPES: REG_TRIGGER_TYPES } = require('../../utils/shortcut-registry');
const { EVENT_TYPES } = require('../../utils/shortcut-validation');
const { encryptSecret } = require('../../utils/secret-crypto');
const { dispatchEvent, dispatchIncomingTrigger } = require('../../utils/shortcut-events');
const { cancelShortcutRun } = require('../../utils/shortcut-runner');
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
    folder_id: shortcut.folderId || null,
    tags: Array.isArray(shortcut.tags) ? shortcut.tags : [],
    favorite: shortcut.favorite === true,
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
  const saved = (await loadShortcutWithTriggers(db, id, { userId })) || { id, userId, ...shortcut, triggers };
  await persistShortcutVersion(db, { shortcutId: id, userId, shortcut: saved });
  return saved;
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

function buildShortcutMetadataPayload(catalog) {
  const templates = templatesFromCatalog(catalog || []);
  return {
    templates,
    template_categories: TEMPLATE_CATEGORIES,
    template_needs: templateNeeds(),
    action_types: actionMetadataList(),
    trigger_types: triggerMetadataList(),
    events: EVENT_TYPES,
  };
}

function shortcutExportPayload(shortcut) {
  const payload = draftPayloadOf(shortcut);
  for (const tr of payload.triggers || []) {
    if (tr.config && typeof tr.config === 'object') delete tr.config.signature_secret;
  }
  return {
    schema_version: 1,
    exported_at: new Date().toISOString(),
    secrets_included: false,
    shortcut: payload,
  };
}

async function persistShortcutVersion(db, { shortcutId, userId, shortcut }) {
  try {
    const payload = draftPayloadOf(shortcut);
    const r = await db.query('SELECT COALESCE(MAX(version), 0) AS v FROM shortcut_versions WHERE shortcut_id = $1', [shortcutId]);
    const version = Number(r.rows?.[0]?.v || 0) + 1;
    await db.query(
      'INSERT INTO shortcut_versions (shortcut_id, user_id, version, payload) VALUES ($1, $2, $3, $4::jsonb)',
      [shortcutId, userId, version, JSON.stringify(payload)]
    );
  } catch (_) { /* 版本表可选 */ }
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
    const metadata = buildShortcutMetadataPayload(catalog);
    const modelById = new Map(models.map(m => [m.id, m]));
    const templatesWithNames = metadata.templates.map(t => ({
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
      template_categories: metadata.template_categories,
      template_needs: metadata.template_needs,
      strategies: ROUTINGS.map(r => ({ value: r, label: ROUTING_LABELS[r] })),
      classifier_options: classifierOptions,
      catalog: catalogOptions,
      agents: harnessSources,
      intents: [
        { value: INTENT_HARD, label: '难题（复杂任务）' },
        { value: INTENT_EASY, label: '简单任务' },
      ],
      trigger_types: metadata.trigger_types,
      action_types: metadata.action_types,
      events: metadata.events,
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
      const template = templateById(String(req.body.fromTemplate), catalog);
      if (!template) return res.status(400).json({ error: '模板不存在' });
      if (!template.ready) {
        return res.status(400).json({ error: template.why || '该模板当前无法生成' });
      }
      const input = instantiateTemplate(template, { name: String(req.body.name || '').trim() || template.name });
      const normalized = normalizeShortcutInput(input);
      if (normalized.error) return res.status(400).json({ error: normalized.error });
      const errors = validateModelReferences(normalized.shortcut, catalog, { isAdmin: req.authUser.isAdmin === true });
      if (errors.length) return res.status(400).json({ error: errors[0] });
      const shortcut = normalized.shortcut;
      shortcut.name = uniqueShortcutName(shortcut.name, taken.names);
      const id = uniqueShortcutId(slugify(template.id || template.kind) || template.kind, taken.ids);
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

router.get('/shortcuts/capabilities', requireAuth, async (_req, res) => {
  res.json({
    success: true,
    action_types: actionMetadataList(),
    trigger_types: triggerMetadataList(),
    events: EVENT_TYPES,
    template_categories: TEMPLATE_CATEGORIES,
  });
});

// ---------- 模板中心 ----------
router.get('/shortcuts/templates', requireAuth, async (req, res) => {
  try {
    const { catalog } = await loadDisplayModels(pool, req.authUser.id);
    const category = String(req.query.category || '').trim();
    const search = String(req.query.search || '').trim().toLowerCase();
    let templates = allTemplates(catalog);
    if (category) templates = templates.filter(t => t.category === category);
    if (search) templates = templates.filter(t => `${t.name} ${t.desc} ${t.id} ${t.category}`.toLowerCase().includes(search));
    res.json({ success: true, templates, categories: TEMPLATE_CATEGORIES });
  } catch (error) {
    Logger.error('[快捷指令] 获取模板失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/shortcuts/templates/:templateId', requireAuth, async (req, res) => {
  try {
    const { catalog } = await loadDisplayModels(pool, req.authUser.id);
    const template = templateById(req.params.templateId, catalog);
    if (!template) return res.status(404).json({ error: '模板不存在' });
    res.json({ success: true, template });
  } catch (error) {
    Logger.error('[快捷指令] 获取模板详情失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// ---------- 事件 ----------
router.get('/shortcuts/events/types', requireAuth, async (_req, res) => {
  res.json({ success: true, events: EVENT_TYPES });
});

router.post('/shortcuts/events/emit', requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const result = await dispatchEvent(pool, {
      userId: req.authUser.id,
      event: body.event,
      payload: body.payload && typeof body.payload === 'object' ? body.payload : {},
      dedupeKey: body.dedupe_key || body.dedupeKey || '',
      isAdmin: req.authUser.isAdmin === true,
    });
    res.json({ success: true, ...result });
  } catch (error) {
    Logger.warn('[快捷指令] 触发事件失败:', error.message);
    res.status(400).json({ error: error.message || '触发事件失败' });
  }
});

router.post('/shortcuts/triggers/incoming', requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const result = await dispatchIncomingTrigger(pool, {
      userId: req.authUser.id,
      type: body.type,
      payload: body.payload && typeof body.payload === 'object' ? body.payload : {},
      isAdmin: req.authUser.isAdmin === true,
    });
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(400).json({ error: error.message || '触发推送事件失败' });
  }
});

// ---------- 导入 ----------
router.post('/shortcuts/import', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const raw = body.shortcut && typeof body.shortcut === 'object' ? body.shortcut : body;
    const { catalog } = await loadDisplayModels(pool, userId);
    const taken = await takenIdsAndNames(pool, userId);
    const normalized = normalizeShortcutInput({ ...raw, name: raw.name || '导入的快捷指令' });
    if (normalized.error) return res.status(400).json({ error: normalized.error });
    const errors = validateModelReferences(normalized.shortcut, catalog, { isAdmin: req.authUser.isAdmin === true });
    if (errors.length) return res.status(400).json({ error: errors[0] });
    const shortcut = normalized.shortcut;
    shortcut.name = uniqueShortcutName(shortcut.name, taken.names);
    shortcut.triggers = (shortcut.triggers || []).map(tr => ({ ...tr, id: '' }));
    const id = uniqueShortcutId(slugify(body.id || shortcut.name), taken.ids);
    const saved = await persistShortcut(pool, { userId, id, shortcut, isNew: true });
    res.json({ success: true, shortcut: shortcutView(saved), id });
  } catch (error) {
    Logger.error('[快捷指令] 导入错误:', error);
    res.status(500).json({ error: error.message || '服务器错误' });
  }
});

// ---------- 取消运行 ----------
router.post('/shortcuts/runs/:runId/cancel', requireAuth, async (req, res) => {
  try {
    const runId = Number(req.params.runId);
    if (!Number.isInteger(runId) || runId <= 0) return res.status(400).json({ error: '无效的运行 ID' });
    const r = await pool.query('SELECT id, status FROM shortcut_runs WHERE id = $1 AND user_id = $2', [runId, req.authUser.id]);
    if (!r.rows[0]) return res.status(404).json({ error: '运行记录不存在' });
    const cancelled = cancelShortcutRun(runId);
    if (r.rows[0].status === 'running') {
      await pool.query("UPDATE shortcut_runs SET status = 'cancelled', finished_at = NOW() WHERE id = $1 AND user_id = $2 AND status = 'running'", [runId, req.authUser.id]).catch(() => {});
    }
    res.json({ success: true, cancelled: cancelled || r.rows[0].status === 'running' });
  } catch (error) {
    Logger.error('[快捷指令] 取消运行错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// ---------- 文件夹 ----------
router.get('/shortcuts/folders', requireAuth, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM shortcut_folders WHERE user_id = $1 ORDER BY sort_order ASC, created_at ASC', [req.authUser.id]).catch(() => ({ rows: [] }));
    res.json({ success: true, folders: r.rows });
  } catch (error) {
    res.status(500).json({ error: '服务器错误' });
  }
});

router.post('/shortcuts/folders', requireAuth, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: '文件夹名称不能为空' });
    const id = `folder-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const r = await pool.query(
      'INSERT INTO shortcut_folders (id, user_id, name, icon, sort_order) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [id, req.authUser.id, name.slice(0, 200), String(req.body?.icon || '').slice(0, 64), Math.floor(Number(req.body?.sort_order) || 0)]
    );
    res.json({ success: true, folder: r.rows[0] });
  } catch (error) {
    res.status(500).json({ error: '服务器错误' });
  }
});

router.patch('/shortcuts/folders/:folderId', requireAuth, async (req, res) => {
  try {
    const name = req.body?.name !== undefined ? String(req.body.name).trim().slice(0, 200) : null;
    if (name !== null && !name) return res.status(400).json({ error: '文件夹名称不能为空' });
    const r = await pool.query(
      `UPDATE shortcut_folders SET name = COALESCE($3, name), icon = COALESCE($4, icon), sort_order = COALESCE($5, sort_order), updated_at = CURRENT_TIMESTAMP
        WHERE id = $1 AND user_id = $2 RETURNING *`,
      [req.params.folderId, req.authUser.id, name, req.body?.icon !== undefined ? String(req.body.icon).slice(0, 64) : null, req.body?.sort_order !== undefined ? Math.floor(Number(req.body.sort_order) || 0) : null]
    );
    if (!r.rows[0]) return res.status(404).json({ error: '文件夹不存在' });
    res.json({ success: true, folder: r.rows[0] });
  } catch (error) {
    res.status(500).json({ error: '服务器错误' });
  }
});

router.delete('/shortcuts/folders/:folderId', requireAuth, async (req, res) => {
  try {
    await pool.query('UPDATE shortcuts SET folder_id = NULL WHERE user_id = $1 AND folder_id = $2', [req.authUser.id, req.params.folderId]).catch(() => {});
    const r = await pool.query('DELETE FROM shortcut_folders WHERE id = $1 AND user_id = $2 RETURNING id', [req.params.folderId, req.authUser.id]);
    if (!r.rows[0]) return res.status(404).json({ error: '文件夹不存在' });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: '服务器错误' });
  }
});

// ---------- 批量操作 ----------
router.post('/shortcuts/bulk', requireAuth, async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean).slice(0, 500) : [];
    if (!ids.length) return res.status(400).json({ error: '请选择快捷指令' });
    const action = String(req.body?.action || '').trim().toLowerCase();
    let updated = 0;
    if (action === 'enable' || action === 'disable') {
      const r = await pool.query(
        'UPDATE shortcuts SET enabled = $3, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND id = ANY($2::text[]) AND managed_by <> \'auto_system\'',
        [req.authUser.id, ids, action === 'enable']
      );
      updated = r.rowCount || 0;
    } else if (action === 'delete') {
      const r = await pool.query(
        'DELETE FROM shortcuts WHERE user_id = $1 AND id = ANY($2::text[]) AND managed_by <> \'auto_system\'',
        [req.authUser.id, ids]
      );
      updated = r.rowCount || 0;
    } else if (action === 'move') {
      const folderId = req.body?.folder_id ? String(req.body.folder_id) : null;
      const r = await pool.query(
        'UPDATE shortcuts SET folder_id = $3, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND id = ANY($2::text[])',
        [req.authUser.id, ids, folderId]
      );
      updated = r.rowCount || 0;
    } else if (action === 'tag' || action === 'untag') {
      const tags = Array.isArray(req.body?.tags) ? req.body.tags.map(t => String(t).trim()).filter(Boolean).slice(0, 30) : [];
      const rows = await pool.query('SELECT id, tags FROM shortcuts WHERE user_id = $1 AND id = ANY($2::text[])', [req.authUser.id, ids]);
      for (const row of rows.rows) {
        const current = new Set(Array.isArray(row.tags) ? row.tags : []);
        for (const tag of tags) { if (action === 'tag') current.add(tag); else current.delete(tag); }
        await pool.query('UPDATE shortcuts SET tags = $3::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $2', [row.id, req.authUser.id, JSON.stringify([...current])]);
        updated += 1;
      }
    } else {
      return res.status(400).json({ error: '不支持的批量操作' });
    }
    res.json({ success: true, updated });
  } catch (error) {
    Logger.error('[快捷指令] 批量操作错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// ---------- 导出 ----------
router.get('/shortcuts/:id/export', requireAuth, async (req, res) => {
  try {
    const owned = await loadOwnedShortcut(pool, req.params.id, req.authUser.id);
    if (owned.error) return res.status(owned.status).json({ error: owned.error });
    res.json({ success: true, ...shortcutExportPayload(owned.shortcut) });
  } catch (error) {
    Logger.error('[快捷指令] 导出错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// ---------- 重放 ----------
router.post('/shortcuts/:id/replay', requireAuth, async (req, res) => {
  try {
    const owned = await loadOwnedShortcut(pool, req.params.id, req.authUser.id);
    if (owned.error) return res.status(owned.status).json({ error: owned.error });
    let input = req.body?.input;
    if (req.body?.run_id) {
      const r = await pool.query('SELECT input FROM shortcut_runs WHERE id = $1 AND shortcut_id = $2 AND user_id = $3', [req.body.run_id, req.params.id, req.authUser.id]);
      if (!r.rows[0]) return res.status(404).json({ error: '运行记录不存在' });
      input = r.rows[0].input;
    }
    const result = await runShortcut({
      db: pool,
      userId: req.authUser.id,
      shortcut: owned.shortcut,
      trigger: null,
      triggerType: 'replay',
      input: input === undefined ? null : input,
      dryRun: req.body?.dry_run === true,
      isAdmin: req.authUser.isAdmin === true,
    });
    res.json({ success: true, run: result });
  } catch (error) {
    res.status(400).json({ error: error.message || '重放失败', run_id: error.runId || null });
  }
});

// ---------- Webhook 日志 ----------
router.get('/shortcuts/:id/webhook-logs', requireAuth, async (req, res) => {
  try {
    const owned = await loadOwnedShortcut(pool, req.params.id, req.authUser.id);
    if (owned.error) return res.status(owned.status).json({ error: owned.error });
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
    const r = await pool.query(
      'SELECT * FROM shortcut_webhook_logs WHERE shortcut_id = $1 ORDER BY id DESC LIMIT $2',
      [req.params.id, limit]
    ).catch(() => ({ rows: [] }));
    res.json({ success: true, logs: r.rows });
  } catch (error) {
    res.status(500).json({ error: '服务器错误' });
  }
});

// ---------- 版本历史 ----------
router.get('/shortcuts/:id/versions', requireAuth, async (req, res) => {
  try {
    const owned = await loadOwnedShortcut(pool, req.params.id, req.authUser.id);
    if (owned.error) return res.status(owned.status).json({ error: owned.error });
    const r = await pool.query(
      'SELECT id, version, payload, created_at FROM shortcut_versions WHERE shortcut_id = $1 AND user_id = $2 ORDER BY id DESC LIMIT 50',
      [req.params.id, req.authUser.id]
    ).catch(() => ({ rows: [] }));
    res.json({ success: true, versions: r.rows });
  } catch (error) {
    res.status(500).json({ error: '服务器错误' });
  }
});

router.post('/shortcuts/:id/versions/:version/restore', requireAuth, async (req, res) => {
  try {
    const owned = await loadOwnedShortcut(pool, req.params.id, req.authUser.id);
    if (owned.error) return res.status(owned.status).json({ error: owned.error });
    const version = Number(req.params.version);
    if (!Number.isInteger(version) || version <= 0) return res.status(400).json({ error: '无效的版本号' });
    const r = await pool.query(
      'SELECT payload FROM shortcut_versions WHERE shortcut_id = $1 AND user_id = $2 AND version = $3 LIMIT 1',
      [req.params.id, req.authUser.id, version]
    );
    if (!r.rows[0]) return res.status(404).json({ error: '版本不存在' });
    const { catalog } = await loadDisplayModels(pool, req.authUser.id);
    const normalized = normalizeShortcutInput(r.rows[0].payload);
    if (normalized.error) return res.status(400).json({ error: normalized.error });
    const errors = validateModelReferences(normalized.shortcut, catalog, { isAdmin: req.authUser.isAdmin === true });
    if (errors.length) return res.status(400).json({ error: errors[0] });
    const saved = await persistShortcut(pool, {
      userId: req.authUser.id,
      id: owned.shortcut.id,
      shortcut: normalized.shortcut,
      existingTriggers: owned.shortcut.triggers,
      isNew: false,
    });
    res.json({ success: true, shortcut: shortcutView(saved) });
  } catch (error) {
    Logger.error('[快捷指令] 恢复版本错误:', error);
    res.status(500).json({ error: error.message || '服务器错误' });
  }
});

// ---------- 密钥 ----------
router.get('/shortcuts/:id/secrets', requireAuth, async (req, res) => {
  try {
    const owned = await loadOwnedShortcut(pool, req.params.id, req.authUser.id);
    if (owned.error) return res.status(owned.status).json({ error: owned.error });
    const r = await pool.query(
      'SELECT name, created_at, updated_at FROM shortcut_secrets WHERE shortcut_id = $1 AND user_id = $2 ORDER BY name ASC',
      [req.params.id, req.authUser.id]
    ).catch(() => ({ rows: [] }));
    res.json({ success: true, secrets: r.rows });
  } catch (error) {
    res.status(500).json({ error: '服务器错误' });
  }
});

router.post('/shortcuts/:id/secrets', requireAuth, async (req, res) => {
  try {
    const owned = await loadOwnedShortcut(pool, req.params.id, req.authUser.id);
    if (owned.error) return res.status(owned.status).json({ error: owned.error });
    const name = String(req.body?.name || '').trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) return res.status(400).json({ error: '密钥名只能包含字母、数字、下划线' });
    const value = req.body?.value === undefined || req.body?.value === null ? '' : String(req.body.value);
    await pool.query(
      `INSERT INTO shortcut_secrets (shortcut_id, user_id, name, value_encrypted, updated_at)
       VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
       ON CONFLICT (shortcut_id, name) DO UPDATE SET value_encrypted = EXCLUDED.value_encrypted, updated_at = CURRENT_TIMESTAMP`,
      [req.params.id, req.authUser.id, name, encryptSecret(value)]
    );
    res.json({ success: true, name });
  } catch (error) {
    Logger.error('[快捷指令] 保存密钥错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.delete('/shortcuts/:id/secrets/:name', requireAuth, async (req, res) => {
  try {
    const owned = await loadOwnedShortcut(pool, req.params.id, req.authUser.id);
    if (owned.error) return res.status(owned.status).json({ error: owned.error });
    await pool.query('DELETE FROM shortcut_secrets WHERE shortcut_id = $1 AND user_id = $2 AND name = $3', [req.params.id, req.authUser.id, req.params.name]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: '服务器错误' });
  }
});

// ---------- 复制与元信息 ----------
router.post('/shortcuts/:id/duplicate', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const owned = await loadOwnedShortcut(pool, req.params.id, userId);
    if (owned.error) return res.status(owned.status).json({ error: owned.error });
    const { catalog } = await loadDisplayModels(pool, userId);
    const taken = await takenIdsAndNames(pool, userId);
    const payload = draftPayloadOf(owned.shortcut);
    payload.name = uniqueShortcutName(`${payload.name} 副本`, taken.names);
    payload.triggers = (payload.triggers || []).map(tr => ({ ...tr, id: '' }));
    const normalized = normalizeShortcutInput(payload);
    if (normalized.error) return res.status(400).json({ error: normalized.error });
    const errors = validateModelReferences(normalized.shortcut, catalog, { isAdmin: req.authUser.isAdmin === true });
    if (errors.length) return res.status(400).json({ error: errors[0] });
    const id = uniqueShortcutId(slugify(normalized.shortcut.name), taken.ids);
    const saved = await persistShortcut(pool, { userId, id, shortcut: normalized.shortcut, isNew: true });
    res.json({ success: true, shortcut: shortcutView(saved), id });
  } catch (error) {
    Logger.error('[快捷指令] 复制错误:', error);
    res.status(500).json({ error: error.message || '服务器错误' });
  }
});

router.patch('/shortcuts/:id/meta', requireAuth, async (req, res) => {
  try {
    const owned = await loadOwnedShortcut(pool, req.params.id, req.authUser.id);
    if (owned.error) return res.status(owned.status).json({ error: owned.error });
    const tags = Array.isArray(req.body?.tags) ? req.body.tags.map(t => String(t).trim()).filter(Boolean).slice(0, 30) : null;
    const favorite = req.body?.favorite !== undefined ? req.body.favorite === true : null;
    const folderId = req.body?.folder_id !== undefined ? (req.body.folder_id ? String(req.body.folder_id) : null) : undefined;
    await pool.query(
      `UPDATE shortcuts SET
         tags = COALESCE($3::jsonb, tags),
         favorite = COALESCE($4, favorite),
         folder_id = CASE WHEN $5::boolean THEN $6 ELSE folder_id END,
         updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND user_id = $2`,
      [req.params.id, req.authUser.id, tags ? JSON.stringify(tags) : null, favorite, folderId !== undefined, folderId === undefined ? null : folderId]
    );
    const refreshed = await loadOwnedShortcut(pool, req.params.id, req.authUser.id);
    res.json({ success: true, shortcut: shortcutView(refreshed.shortcut) });
  } catch (error) {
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
  buildShortcutMetadataPayload,
  shortcutExportPayload,
  TEMPLATE_CATEGORIES,
  buildRuleContext,
  normalizeShortcutConfig,
  TEMPLATE_NAMES,
  TEMPLATE_DESCS,
};
