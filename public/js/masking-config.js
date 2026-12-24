(function () {
  'use strict';

  const tr = (key, params) => {
    if (window.I18N?.t) {
      const out = window.I18N.t(key, params);
      return out && out !== key ? out : key;
    }
    return key;
  };

  const el = (id) => document.getElementById(id);

  const ACTION_LABELS = {
    mask: '脱敏',
    warn: '仅提醒',
    block: '拦截',
  };

  const KIND_LABELS = {
    API_KEY: 'API Key',
    PRIVATE_KEY: '私钥',
    TOKEN: 'Token / JWT',
    SECRET: '密钥/密码赋值',
    PASSWORD: '密码',
    EMAIL: '邮箱',
    PHONE: '手机号',
    ID_CARD: '身份证号',
    BANK_CARD: '银行卡号',
    IP: '公网 IP',
    TERM: '自定义词',
    CUSTOM: '自定义规则',
  };

  let meta = null;
  let state = null;
  let previewHits = [];
  let personalized = false;
  let globalEnabled = false;

  // 同一份脚本同时服务管理后台（全局设置）与用户控制台（个人设置）
  function scope() {
    return el('maskingConfigForm')?.dataset?.maskingScope === 'user' ? 'user' : 'admin';
  }

  function apiBase() {
    return scope() === 'user' ? '/api/user/masking' : '/api/admin/masking';
  }

  function chip(text, cls) {
    const span = document.createElement('span');
    span.className = 'masking-chip' + (cls ? ' masking-chip-' + cls : '');
    const label = document.createElement('span');
    label.className = 'masking-chip-label';
    label.textContent = text;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'masking-chip-remove';
    remove.setAttribute('aria-label', tr('删除') + ' ' + text);
    remove.textContent = '×';
    span.append(label, remove);
    return { span, remove };
  }

  function renderChips(container, items, onRemove) {
    if (!container) return;
    container.textContent = '';
    if (!items.length) {
      const empty = document.createElement('p');
      empty.className = 'masking-empty';
      empty.textContent = tr('暂无条目');
      container.appendChild(empty);
      return;
    }
    for (const item of items) {
      const { span, remove } = chip(item);
      remove.addEventListener('click', () => onRemove(item));
      container.appendChild(span);
    }
  }

  function renderWords() {
    renderChips(el('maskingWordList'), state.words, (word) => {
      state.words = state.words.filter((w) => w !== word);
      renderWords();
    });
  }

  function renderAllow() {
    renderChips(el('maskingAllowList'), state.allow, (word) => {
      state.allow = state.allow.filter((w) => w !== word);
      renderAllow();
    });
  }

  function renderKinds() {
    const container = el('maskingKindsList');
    if (!container) return;
    container.textContent = '';
    const cats = meta?.personalCategories || [];
    for (const cat of cats) {
      const label = document.createElement('label');
      label.className = 'masking-kind-option';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = cat.id;
      input.checked = state.kinds && Object.prototype.hasOwnProperty.call(state.kinds, cat.id)
        ? state.kinds[cat.id] === true
        : cat.defaultOn === true;
      input.addEventListener('change', () => {
        state.kinds = state.kinds || {};
        state.kinds[cat.id] = input.checked;
      });
      const text = document.createElement('span');
      text.textContent = tr(cat.label);
      label.append(input, text);
      container.appendChild(label);
    }
  }

  function customKindList() {
    const kinds = [...new Set((meta?.secretKinds || []).map((k) => k.kind)
      .concat((meta?.personalCategories || []).flatMap((c) => c.kinds))
      .concat(['CUSTOM']))];
    for (const rule of state.rules || []) {
      if (rule.kind && !kinds.includes(rule.kind)) kinds.push(rule.kind);
    }
    return kinds;
  }

  function renderRules() {
    const container = el('maskingRulesList');
    if (!container) return;
    container.textContent = '';
    if (!state.rules.length) {
      const empty = document.createElement('p');
      empty.className = 'masking-empty';
      empty.textContent = tr('暂无自定义规则');
      container.appendChild(empty);
    }
    state.rules.forEach((rule, index) => {
      const row = document.createElement('div');
      row.className = 'masking-rule-row';
      row.dataset.index = String(index);

      const kindInput = document.createElement('input');
      kindInput.type = 'text';
      kindInput.className = 'input masking-rule-kind';
      kindInput.placeholder = tr('类型名，如 MY_API');
      kindInput.value = rule.kind || 'CUSTOM';
      kindInput.maxLength = 24;
      kindInput.addEventListener('input', () => {
        rule.kind = kindInput.value;
      });

      const modeSelect = document.createElement('select');
      modeSelect.className = 'input masking-rule-mode';
      const optPrefix = document.createElement('option');
      optPrefix.value = 'prefix';
      optPrefix.textContent = tr('前缀');
      const optRegex = document.createElement('option');
      optRegex.value = 'regex';
      optRegex.textContent = tr('正则');
      modeSelect.append(optPrefix, optRegex);
      modeSelect.value = rule.regex ? 'regex' : 'prefix';

      const valueInput = document.createElement('input');
      valueInput.type = 'text';
      valueInput.className = 'input masking-rule-value';
      valueInput.placeholder = rule.regex ? tr('正则表达式') : tr('值前缀（3–64 个字符）');
      valueInput.value = rule.regex || rule.prefix || '';
      valueInput.maxLength = rule.regex ? 300 : 64;

      const syncMode = () => {
        const regex = modeSelect.value === 'regex';
        valueInput.placeholder = regex ? tr('正则表达式') : tr('值前缀（3–64 个字符）');
        valueInput.maxLength = regex ? 300 : 64;
      };
      modeSelect.addEventListener('change', () => {
        if (modeSelect.value === 'regex') {
          rule.regex = valueInput.value;
          delete rule.prefix;
        } else {
          rule.prefix = valueInput.value;
          delete rule.regex;
        }
        syncMode();
      });
      valueInput.addEventListener('input', () => {
        if (modeSelect.value === 'regex') {
          rule.regex = valueInput.value;
          delete rule.prefix;
        } else {
          rule.prefix = valueInput.value;
          delete rule.regex;
        }
      });

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'blora-button masking-rule-remove';
      remove.dataset.variant = 'secondary';
      remove.textContent = tr('删除');
      remove.addEventListener('click', () => {
        state.rules.splice(index, 1);
        renderRules();
        renderActions();
      });

      row.append(kindInput, modeSelect, valueInput, remove);
      container.appendChild(row);
    });
    const addBtn = el('maskingAddRuleBtn');
    if (addBtn) {
      const atLimit = state.rules.length >= (meta?.maxRules || 32);
      addBtn.disabled = atLimit;
      addBtn.title = atLimit ? tr('最多 32 条自定义规则') : '';
    }
  }

  function renderActions() {
    const container = el('maskingActionsList');
    if (!container) return;
    container.textContent = '';
    const kinds = customKindList();
    for (const kind of kinds) {
      const row = document.createElement('div');
      row.className = 'masking-action-row';
      const name = document.createElement('span');
      name.className = 'masking-action-kind';
      name.textContent = tr(KIND_LABELS[kind] || kind);
      const code = document.createElement('code');
      code.textContent = kind;
      name.append(' ', code);

      const select = document.createElement('select');
      select.className = 'input masking-action-select';
      select.setAttribute('aria-label', tr('命中该类型后的处理方式'));
      for (const action of ['mask', 'warn', 'block']) {
        const option = document.createElement('option');
        option.value = action;
        option.textContent = tr(ACTION_LABELS[action]);
        select.appendChild(option);
      }
      select.value = state.actions?.[kind] || 'mask';
      select.addEventListener('change', () => {
        state.actions = state.actions || {};
        if (select.value === 'mask') delete state.actions[kind];
        else state.actions[kind] = select.value;
      });
      row.append(name, select);
      container.appendChild(row);
    }
  }

  function renderUserSource() {
    if (scope() !== 'user') return;
    const pill = el('maskingUserSourcePill');
    if (pill) {
      pill.textContent = personalized ? tr('使用我的个人设置') : tr('跟随管理员设置');
      pill.className = 'status-pill ' + (personalized ? 'status-pill-on' : 'status-pill-off');
    }
    const note = el('maskingUserGlobalNote');
    if (note) {
      const base = `${tr('管理员默认设置')}：${globalEnabled ? tr('已开启') : tr('已关闭')}`;
      const suffix = personalized ? tr('当前使用你的个人设置') : tr('当前跟随全局设置');
      note.textContent = `${base} · ${suffix}`;
    }
    const reset = el('maskingResetBtn');
    if (reset) reset.hidden = !personalized;
  }

  function renderStatus() {
    const enabled = el('maskingEnabled')?.checked === true;
    const pill = el('maskingStatusPill');
    if (pill) {
      pill.textContent = enabled ? tr('已开启') : tr('已关闭');
      pill.className = 'status-pill ' + (enabled ? 'status-pill-on' : 'status-pill-off');
    }
    const note = el('maskingEnabledNote');
    if (note) {
      if (enabled) {
        note.textContent = tr('开启后，网关会在请求发往上游前把 API Key、密码、邮箱等敏感内容替换为占位符，并在返回给客户端前还原。真实值只保存在内存中，不写入数据库或日志。');
      } else {
        note.textContent = scope() === 'user'
          ? tr('当前你的请求会原样发送给上游供应商，不做脱敏。')
          : tr('当前所有请求都会原样发送给上游供应商，不做脱敏。');
      }
    }
    renderUserSource();
    const personalGroup = el('maskingPersonalKinds');
    if (personalGroup) personalGroup.hidden = el('maskingPersonal')?.checked !== true;
    const actionsDetails = el('maskingActionsDetails');
    if (actionsDetails) actionsDetails.hidden = !enabled;
    const previewSection = el('maskingPreviewSection');
    if (previewSection) previewSection.hidden = !enabled;
  }

  function applyConfig(config, payload) {
    if (scope() === 'user') {
      if (payload) {
        personalized = payload.personalized === true;
        globalEnabled = payload.global?.enabled === true;
      }
    }
    state = {
      enabled: config?.enabled === true,
      secrets: config?.secrets !== false,
      personal: config?.personal === true,
      kinds: config?.kinds ? { ...config.kinds } : null,
      words: Array.isArray(config?.words) ? [...config.words] : [],
      wordsAnyCase: config?.wordsAnyCase === true,
      wordsWhole: config?.wordsWhole === true,
      rules: Array.isArray(config?.rules) ? config.rules.map((r) => ({ ...r })) : [],
      actions: config?.actions ? { ...config.actions } : {},
      allow: Array.isArray(config?.allow) ? [...config.allow] : [],
    };
    if (el('maskingEnabled')) el('maskingEnabled').checked = state.enabled;
    if (el('maskingSecrets')) el('maskingSecrets').checked = state.secrets;
    if (el('maskingPersonal')) el('maskingPersonal').checked = state.personal;
    if (el('maskingWordsAnyCase')) el('maskingWordsAnyCase').checked = state.wordsAnyCase;
    if (el('maskingWordsWhole')) el('maskingWordsWhole').checked = state.wordsWhole;
    renderWords();
    renderAllow();
    renderKinds();
    renderRules();
    renderActions();
    renderStatus();
  }

  function setStatus(text, isError) {
    const node = el('maskingSaveStatus');
    if (!node) return;
    node.textContent = text || '';
    node.style.color = isError ? 'var(--destructive)' : 'var(--muted-foreground)';
  }

  function showLoadError(message) {
    const banner = el('maskingLoadError');
    if (!banner) return;
    banner.textContent = message || '';
    banner.hidden = !message;
  }

  async function csrfHeaders(extra = {}) {
    try {
      const response = await fetch('/api/csrf-token', { credentials: 'same-origin' });
      const data = response.ok ? await response.json() : {};
      if (data.token) return { ...extra, 'X-CSRF-Token': data.token };
    } catch (_) { /* 交给同源校验 */ }
    return extra;
  }

  async function load() {
    if (!el('maskingConfigForm')) return;
    showLoadError('');
    try {
      const response = await fetch(apiBase(), { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || tr('隐私脱敏配置加载失败'));
      meta = data.meta || null;
      if (scope() === 'user' && !data.personalized) {
        // 未保存个人设置时，编辑起点是管理员全局设置
        setStatus(tr('当前跟随管理员全局设置，保存后将使用你的个人设置'));
      } else {
        setStatus('');
      }
      applyConfig(data.config || {}, data);
      if (data.error) showLoadError(data.error);
    } catch (error) {
      showLoadError(error.message || tr('隐私脱敏配置加载失败'));
    }
  }

  function collectConfig() {
    return {
      enabled: el('maskingEnabled')?.checked === true,
      secrets: el('maskingSecrets')?.checked !== false,
      personal: el('maskingPersonal')?.checked === true,
      kinds: state?.kinds || null,
      words: state?.words || [],
      wordsAnyCase: el('maskingWordsAnyCase')?.checked === true,
      wordsWhole: el('maskingWordsWhole')?.checked === true,
      rules: (state?.rules || []).filter((r) => (r.prefix || r.regex || '').trim() || (r.kind || '').trim()),
      actions: state?.actions || {},
      allow: state?.allow || [],
    };
  }

  async function save(event) {
    if (event) event.preventDefault();
    const button = el('maskingSaveBtn');
    if (button) button.disabled = true;
    setStatus(tr('正在保存…'));
    try {
      const response = await fetch(apiBase(), {
        method: 'PUT',
        credentials: 'same-origin',
        headers: await csrfHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ config: collectConfig() }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const details = Array.isArray(data.errors) && data.errors.length
          ? data.errors.map((e) => (e.field ? `${e.field}: ${e.message}` : e.message)).join('；')
          : '';
        throw new Error(details || data.error || tr('隐私脱敏配置保存失败'));
      }
      applyConfig(data.config || collectConfig(), data);
      setStatus(tr('设置已保存，已立即生效'));
      if (scope() === 'user' && window.app) window.app._maskingStatus = undefined;
    } catch (error) {
      setStatus(error.message || tr('隐私脱敏配置保存失败'), true);
    } finally {
      if (button) button.disabled = false;
    }
  }

  function addWord() {
    const input = el('maskingWordInput');
    if (!input) return;
    const value = input.value.trim();
    if (value.length < 2) {
      setStatus(tr('自定义词至少需要 2 个字符'), true);
      return;
    }
    if (!state.words.includes(value)) {
      state.words.push(value);
      renderWords();
    }
    input.value = '';
    input.focus();
  }

  function addAllow() {
    const input = el('maskingAllowInput');
    if (!input) return;
    const value = input.value.trim();
    if (!value) return;
    if (!state.allow.includes(value)) {
      state.allow.push(value);
      renderAllow();
    }
    input.value = '';
    input.focus();
  }

  function addRule() {
    if (state.rules.length >= (meta?.maxRules || 32)) return;
    state.rules.push({ kind: 'CUSTOM', prefix: '' });
    renderRules();
    renderActions();
    const rows = el('maskingRulesList')?.querySelectorAll('.masking-rule-row');
    const last = rows?.[rows.length - 1];
    last?.querySelector('.masking-rule-value')?.focus();
  }

  async function runPreview() {
    const input = el('maskingPreviewText');
    const out = el('maskingPreviewOutput');
    const hitList = el('maskingPreviewHits');
    const button = el('maskingPreviewBtn');
    if (!input || !out) return;
    const text = input.value;
    if (!text) {
      out.textContent = '';
      if (hitList) hitList.textContent = '';
      return;
    }
    if (button) button.disabled = true;
    try {
      const response = await fetch(`${apiBase()}/preview`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: await csrfHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ text, config: collectConfig() }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || tr('预览失败'));
      out.textContent = data.masked || '';
      previewHits = Array.isArray(data.hits) ? data.hits : [];
      if (hitList) {
        hitList.textContent = '';
        if (!previewHits.length) {
          const p = document.createElement('p');
          p.className = 'masking-empty';
          p.textContent = tr('未发现需要脱敏的内容');
          hitList.appendChild(p);
        } else {
          for (const hit of previewHits) {
            const p = document.createElement('p');
            p.className = 'masking-hit';
            const head = hit.head ? `${hit.head}…` : '—';
            const action = ACTION_LABELS[hit.action] || '脱敏';
            p.textContent = `${hit.kind} ×1 · ${tr('首字符')} ${head} · ${tr('共')} ${hit.len} ${tr('个字符')} · [${tr(action)}]`;
            hitList.appendChild(p);
          }
        }
      }
    } catch (error) {
      out.textContent = '';
      if (hitList) hitList.textContent = error.message || tr('预览失败');
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function resetUserConfig() {
    if (scope() !== 'user') return;
    const button = el('maskingResetBtn');
    if (button) button.disabled = true;
    try {
      const response = await fetch(apiBase(), {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: await csrfHeaders(),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || tr('重置隐私脱敏设置失败'));
      applyConfig(data.config || {}, data);
      setStatus(tr('已恢复跟随管理员全局设置'));
      if (window.app) window.app._maskingStatus = undefined;
    } catch (error) {
      setStatus(error.message || tr('重置隐私脱敏设置失败'), true);
    } finally {
      if (button) button.disabled = false;
    }
  }

  function clearPreview() {
    const input = el('maskingPreviewText');
    const out = el('maskingPreviewOutput');
    const hitList = el('maskingPreviewHits');
    if (input) input.value = '';
    if (out) out.textContent = '';
    if (hitList) hitList.textContent = '';
  }

  function bind() {
    const form = el('maskingConfigForm');
    if (!form || form.dataset.crMaskingBound === '1') return;
    form.dataset.crMaskingBound = '1';
    form.addEventListener('submit', save);
    el('maskingEnabled')?.addEventListener('change', renderStatus);
    el('maskingPersonal')?.addEventListener('change', renderStatus);
    el('maskingAddWordBtn')?.addEventListener('click', addWord);
    el('maskingWordInput')?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); addWord(); }
    });
    el('maskingAddAllowBtn')?.addEventListener('click', addAllow);
    el('maskingAllowInput')?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); addAllow(); }
    });
    el('maskingAddRuleBtn')?.addEventListener('click', addRule);
    el('maskingPreviewBtn')?.addEventListener('click', runPreview);
    el('maskingPreviewClearBtn')?.addEventListener('click', clearPreview);
    el('maskingResetBtn')?.addEventListener('click', resetUserConfig);
    const kindInput = el('maskingWordInput');
    if (kindInput) kindInput.addEventListener('change', renderStatus);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bind);
  } else {
    bind();
  }

  window.CrewRouterMaskingConfig = { load, save, runPreview, clearPreview, applyConfig, renderStatus, resetUserConfig, bind };
})();
