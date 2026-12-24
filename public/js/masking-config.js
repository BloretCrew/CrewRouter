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

  const ACTION_ICONS = {
    mask: 'eye-off-16-regular',
    warn: 'warning-16-regular',
    block: 'prohibited-16-regular',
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

  const KIND_COLOR_CLASS = {
    API_KEY: 'API_KEY',
    PRIVATE_KEY: 'PRIVATE_KEY',
    TOKEN: 'TOKEN',
    SECRET: 'SECRET',
    PASSWORD: 'PASSWORD',
    EMAIL: 'EMAIL',
    PHONE: 'PHONE',
    ID_CARD: 'ID_CARD',
    BANK_CARD: 'BANK_CARD',
    IP: 'IP',
    TERM: 'TERM',
    CUSTOM: 'CUSTOM',
  };

  const CATEGORY_KIND = {
    email: 'EMAIL',
    phone: 'PHONE',
    id_card: 'ID_CARD',
    bank_card: 'BANK_CARD',
    ip: 'IP',
  };

  const SAMPLE_TEXTS = {
    env: [
      'OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz1234567890',
      'DATABASE_URL=postgres://admin:S3cretPass99@db.acme-corp.cn:5432/app',
      'ADMIN_EMAIL=alice@acme-corp.cn',
      'CONTACT_PHONE=13800138000',
      '内部项目代号：nightjar',
    ].join('\n'),
    chat: [
      '帮我看看这个报错：请求头里带了 Authorization: Bearer abcdef1234567890xyz，',
      '我本地配置的 Key 是 sk-proj-abcdefghijklmnopqrstuvwxyz1234567890，',
      '联系邮箱 bob@acme.com，手机 13800138000，公网 IP 8.8.4.4。',
    ].join('\n'),
    personal: [
      '姓名：张三',
      '身份证号：11010519491231002X',
      '银行卡：4111 1111 1111 1111',
      '邮箱：zhangsan@acme-corp.cn',
      '手机：+86-13800138000',
      '公网 IP：8.8.4.4',
    ].join('\n'),
  };

  let meta = null;
  let state = null;
  let previewHits = [];
  let personalized = false;
  let globalEnabled = false;
  let dirty = false;
  let previewTimer = null;
  let previewSeq = 0;

  // 同一份脚本同时服务管理后台（全局设置）与用户控制台（个人设置）
  function scope() {
    return el('maskingConfigForm')?.dataset?.maskingScope === 'user' ? 'user' : 'admin';
  }

  function apiBase() {
    return scope() === 'user' ? '/api/user/masking' : '/api/admin/masking';
  }

  function kindLabel(kind) {
    return tr(KIND_LABELS[kind] || kind || '');
  }

  function kindClass(kind) {
    return 'masking-kind-' + (KIND_COLOR_CLASS[kind] || 'CUSTOM');
  }

  function actionLabel(action) {
    return tr(ACTION_LABELS[action] || '脱敏');
  }

  function hasOwn(obj, key) {
    return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
  }

  function iconSpan(name, size = 16) {
    const span = document.createElement('span');
    span.dataset.fluentIcon = name;
    span.dataset.fluentSize = String(size);
    span.setAttribute('aria-hidden', 'true');
    return span;
  }

  /* ---------- 轻量提示 ---------- */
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

  function markDirty(next = true) {
    dirty = next;
    const hint = el('maskingDirtyHint');
    if (hint) hint.hidden = !dirty;
  }

  /* ---------- 通用组件 ---------- */
  function chip(text, cls) {
    const span = document.createElement('span');
    span.className = 'masking-chip' + (cls ? ' ' + cls : '');
    const label = document.createElement('span');
    label.className = 'masking-chip-label';
    label.textContent = text;
    label.title = text;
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
    const frag = document.createDocumentFragment();
    if (!items.length) {
      const empty = document.createElement('p');
      empty.className = 'masking-empty';
      empty.textContent = tr('暂无条目');
      frag.appendChild(empty);
    } else {
      for (const item of items) {
        const { span, remove } = chip(item);
        remove.addEventListener('click', () => onRemove(item));
        frag.appendChild(span);
      }
    }
    container.textContent = '';
    container.appendChild(frag);
  }

  function renderWords() {
    renderChips(el('maskingWordList'), state.words, (word) => {
      state.words = state.words.filter((w) => w !== word);
      renderWords();
      renderStats();
      markDirty();
      schedulePreview();
    });
    renderStats();
  }

  function renderAllow() {
    renderChips(el('maskingAllowList'), state.allow, (word) => {
      state.allow = state.allow.filter((w) => w !== word);
      renderAllow();
      renderStats();
      markDirty();
      schedulePreview();
    });
    renderStats();
  }

  function categoryEnabled(cat) {
    const kinds = state?.kinds;
    if (!kinds || typeof kinds !== 'object') return cat.defaultOn === true;
    let anyExplicit = false;
    for (const k of cat.kinds) {
      if (hasOwn(kinds, k) || hasOwn(kinds, cat.id)) anyExplicit = true;
    }
    if (!anyExplicit) return cat.defaultOn === true;
    if (hasOwn(kinds, cat.id)) return kinds[cat.id] === true;
    return cat.kinds.some((k) => kinds[k] === true);
  }

  function renderSecretBadges() {
    const container = el('maskingSecretBadges');
    if (!container) return;
    container.textContent = '';
    const frag = document.createDocumentFragment();
    for (const item of meta?.secretKinds || []) {
      const span = document.createElement('span');
      span.className = 'masking-kind-badge ' + kindClass(item.kind);
      span.textContent = tr(item.label || KIND_LABELS[item.kind] || item.kind);
      frag.appendChild(span);
    }
    container.appendChild(frag);
  }

  function renderKinds() {
    const container = el('maskingKindsList');
    if (!container) return;
    container.textContent = '';
    const frag = document.createDocumentFragment();
    for (const cat of meta?.personalCategories || []) {
      const label = document.createElement('label');
      label.className = 'masking-kind-option ' + kindClass(CATEGORY_KIND[cat.id] || 'CUSTOM');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = cat.id;
      input.checked = categoryEnabled(cat);
      input.addEventListener('change', () => {
        state.kinds = state.kinds || {};
        for (const k of cat.kinds) delete state.kinds[k];
        state.kinds[cat.id] = input.checked;
        renderStats();
        markDirty();
        schedulePreview();
      });
      const text = document.createElement('span');
      text.textContent = tr(cat.label);
      label.append(input, text);
      frag.appendChild(label);
    }
    container.appendChild(frag);
  }

  function customKindList() {
    const kinds = [...new Set((meta?.secretKinds || []).map((k) => k.kind)
      .concat((meta?.personalCategories || []).flatMap((c) => c.kinds))
      .concat(['CUSTOM']))];
    for (const rule of state.rules || []) {
      if (rule.kind && !kinds.includes(rule.kind)) kinds.push(rule.kind);
    }
    for (const kind of Object.keys(state.actions || {})) {
      if (kind && !kinds.includes(kind)) kinds.push(kind);
    }
    return kinds;
  }

  function isRegexRule(rule) {
    return hasOwn(rule, 'regex');
  }

  function validateRule(rule) {
    const prefix = String(rule.prefix || '').trim();
    const regex = String(rule.regex || '').trim();
    if (!prefix && !regex) return tr('请填写值前缀或正则表达式');
    if (prefix) {
      if (prefix.length < 3 || prefix.length > (meta?.maxRulePrefix || 64)) {
        return tr('前缀长度需为 3–64 个字符');
      }
      return '';
    }
    if (regex.length > (meta?.maxRuleRegex || 300)) {
      return tr('正则表达式最长 300 个字符');
    }
    try {
      const re = new RegExp(regex);
      if (re.test('')) return tr('正则表达式不能匹配空字符串');
    } catch (error) {
      return tr('正则表达式无法编译') + '：' + error.message;
    }
    return '';
  }

  function applyRuleError(row, rule) {
    const err = validateRule(rule);
    row.classList.toggle('is-invalid', !!err);
    const node = row.querySelector('.masking-rule-error');
    if (node) {
      node.textContent = err;
      node.hidden = !err;
    }
    return err;
  }

  function renderRules() {
    const container = el('maskingRulesList');
    if (!container) return;
    container.textContent = '';
    if (!state.rules.length) {
      const empty = document.createElement('p');
      empty.className = 'masking-empty';
      empty.textContent = tr('暂无自定义规则，点击下方按钮添加');
      container.appendChild(empty);
    }
    state.rules.forEach((rule, index) => {
      const row = document.createElement('div');
      row.className = 'masking-rule-card';
      row.dataset.index = String(index);

      const head = document.createElement('div');
      head.className = 'masking-rule-head';
      const idx = document.createElement('span');
      idx.className = 'masking-rule-index';
      idx.textContent = `${tr('规则')} ${index + 1}`;

      const modeWrap = document.createElement('div');
      modeWrap.className = 'masking-rule-mode';
      modeWrap.setAttribute('role', 'group');
      modeWrap.setAttribute('aria-label', tr('匹配方式'));

      const kindInput = document.createElement('input');
      kindInput.type = 'text';
      kindInput.className = 'input masking-rule-kind';
      kindInput.placeholder = tr('类型名，如 MY_API');
      kindInput.value = rule.kind || 'CUSTOM';
      kindInput.maxLength = 24;
      kindInput.setAttribute('aria-label', tr('占位符类型名'));
      kindInput.addEventListener('input', () => {
        rule.kind = kindInput.value;
        markDirty();
      });

      const modeButtons = {};
      for (const [mode, label] of [['prefix', '前缀匹配'], ['regex', '正则表达式']]) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'masking-rule-mode-btn';
        btn.dataset.mode = mode;
        btn.textContent = tr(label);
        btn.addEventListener('click', () => {
          if ((isRegexRule(rule) ? 'regex' : 'prefix') === mode) return;
          const current = valueInput.value;
          if (mode === 'regex') {
            delete rule.prefix;
            rule.regex = current;
          } else {
            delete rule.regex;
            rule.prefix = current;
          }
          syncMode();
          applyRuleError(row, rule);
          markDirty();
          schedulePreview();
        });
        modeButtons[mode] = btn;
        modeWrap.appendChild(btn);
      }

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'masking-icon-btn masking-rule-remove';
      remove.title = tr('删除规则');
      remove.setAttribute('aria-label', tr('删除规则') + ' ' + (index + 1));
      remove.appendChild(iconSpan('delete-16-regular', 16));
      remove.addEventListener('click', () => {
        state.rules.splice(index, 1);
        renderRules();
        renderActions();
        renderStats();
        markDirty();
        schedulePreview();
      });

      head.append(idx, modeWrap, remove);

      const body = document.createElement('div');
      body.className = 'masking-rule-body';

      const kindField = document.createElement('label');
      kindField.className = 'masking-field';
      const kindLabelNode = document.createElement('span');
      kindLabelNode.className = 'masking-field-label';
      kindLabelNode.textContent = tr('占位符类型');
      kindField.append(kindLabelNode, kindInput);

      const valueField = document.createElement('label');
      valueField.className = 'masking-field';
      const valueLabel = document.createElement('span');
      valueLabel.className = 'masking-field-label';
      const valueInput = document.createElement('input');
      valueInput.type = 'text';
      valueInput.className = 'input masking-rule-value';
      valueInput.value = rule.regex || rule.prefix || '';

      const syncMode = () => {
        const regex = isRegexRule(rule);
        modeButtons.prefix.classList.toggle('is-active', !regex);
        modeButtons.regex.classList.toggle('is-active', regex);
        modeButtons.prefix.setAttribute('aria-pressed', String(!regex));
        modeButtons.regex.setAttribute('aria-pressed', String(regex));
        valueLabel.textContent = regex ? tr('正则表达式') : tr('值前缀');
        valueInput.placeholder = regex ? tr('正则表达式，如 QID-[0-9]{8}') : tr('值前缀（3–64 个字符）');
        valueInput.maxLength = regex ? (meta?.maxRuleRegex || 300) : (meta?.maxRulePrefix || 64);
      };
      syncMode();

      valueInput.addEventListener('input', () => {
        if (isRegexRule(rule)) {
          rule.regex = valueInput.value;
        } else {
          rule.prefix = valueInput.value;
        }
        applyRuleError(row, rule);
        markDirty();
        schedulePreview();
      });
      valueField.append(valueLabel, valueInput);
      body.append(kindField, valueField);

      const error = document.createElement('p');
      error.className = 'masking-rule-error';
      error.hidden = true;

      row.append(head, body, error);
      container.appendChild(row);
      if (valueInput.value || rule.kind !== 'CUSTOM') applyRuleError(row, rule);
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
      const dot = document.createElement('span');
      dot.className = 'masking-kind-dot ' + kindClass(kind);
      dot.style.color = 'var(--mask-kind-color)';
      const label = document.createElement('span');
      label.textContent = kindLabel(kind);
      const code = document.createElement('code');
      code.textContent = kind;
      name.append(dot, label, code);

      const segment = document.createElement('div');
      segment.className = 'masking-action-segment';
      segment.setAttribute('role', 'group');
      segment.setAttribute('aria-label', tr('命中该类型后的处理方式') + '：' + kindLabel(kind));
      const current = state.actions?.[kind] || 'mask';
      for (const action of ['mask', 'warn', 'block']) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'masking-action-btn';
        btn.dataset.action = action;
        btn.classList.toggle('is-active', action === current);
        btn.setAttribute('aria-pressed', String(action === current));
        btn.title = actionLabel(action);
        btn.append(iconSpan(ACTION_ICONS[action], 14));
        const text = document.createElement('span');
        text.textContent = actionLabel(action);
        btn.appendChild(text);
        btn.addEventListener('click', () => {
          state.actions = state.actions || {};
          if (action === 'mask') delete state.actions[kind];
          else state.actions[kind] = action;
          for (const sibling of segment.querySelectorAll('.masking-action-btn')) {
            const active = sibling.dataset.action === action;
            sibling.classList.toggle('is-active', active);
            sibling.setAttribute('aria-pressed', String(active));
          }
          markDirty();
          schedulePreview();
        });
        segment.appendChild(btn);
      }

      row.append(name, segment);
      container.appendChild(row);
    }
  }

  function renderStats() {
    if (!state) return;
    const secretsOn = el('maskingSecrets')?.checked !== false;
    const personalOn = el('maskingPersonal')?.checked === true;
    let kindCount = 0;
    if (secretsOn) kindCount += (meta?.secretKinds || []).length;
    if (personalOn) {
      for (const cat of meta?.personalCategories || []) {
        if (categoryEnabled(cat)) kindCount += cat.kinds.length;
      }
    }
    const set = (id, value) => {
      const node = el(id);
      if (node) node.textContent = String(value);
    };
    set('maskingStatKinds', kindCount);
    set('maskingStatWords', state.words.length);
    set('maskingStatRules', state.rules.length);
    set('maskingStatAllow', state.allow.length);
    set('maskingWordCount', state.words.length);
    set('maskingRuleCount', state.rules.length);
    set('maskingAllowCount', state.allow.length);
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
    const form = el('maskingConfigForm');
    const enabled = el('maskingEnabled')?.checked === true;
    const secretsOn = el('maskingSecrets')?.checked !== false;
    const personalOn = el('maskingPersonal')?.checked === true;
    if (form) form.dataset.enabled = enabled ? '1' : '0';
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
    const secretsCard = el('maskingSecretsCard');
    if (secretsCard) {
      secretsCard.classList.toggle('is-active', secretsOn);
      secretsCard.classList.toggle('is-off', !secretsOn);
    }
    const personalCard = el('maskingPersonalCard');
    if (personalCard) {
      personalCard.classList.toggle('is-active', personalOn);
      personalCard.classList.toggle('is-off', !personalOn);
    }
    renderUserSource();
    const personalGroup = el('maskingPersonalKinds');
    if (personalGroup) personalGroup.hidden = !personalOn;
    const actionsDetails = el('maskingActionsDetails');
    if (actionsDetails) actionsDetails.hidden = !enabled;
    const previewSection = el('maskingPreviewSection');
    if (previewSection) previewSection.hidden = !enabled;
    renderStats();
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
    renderSecretBadges();
    renderWords();
    renderAllow();
    renderKinds();
    renderRules();
    renderActions();
    renderStatus();
    markDirty(false);
  }

  /* ---------- 默认值 / 预览工作台 ---------- */
  function sampleFor(kind) {
    if (kind !== 'custom') return SAMPLE_TEXTS[kind] || '';
    const parts = [];
    const word = state?.words?.[0] || 'nightjar';
    parts.push(`请确认项目代号 ${word} 的发布计划。`);
    const rule = state?.rules?.[0];
    if (rule?.prefix) {
      parts.push(`匹配到的值：${rule.prefix}12345678`);
    } else if (rule?.regex) {
      parts.push(`自定义规则：${tr('命中的内容会替换为占位符')}`);
    } else {
      parts.push('补充一条自定义词或自定义规则后，这里会出现对应的命中示例。');
    }
    return parts.join('\n');
  }

  function renderPreviewPlaceholder(message) {
    const out = el('maskingPreviewOutput');
    if (!out) return;
    out.textContent = '';
    const p = document.createElement('p');
    p.className = 'masking-preview-placeholder';
    p.textContent = message || tr('脱敏后的文本会在这里高亮显示');
    out.appendChild(p);
  }

  function renderPreviewLegend(hits) {
    const legend = el('maskingPreviewLegend');
    if (!legend) return;
    legend.textContent = '';
    const counts = new Map();
    for (const hit of hits) counts.set(hit.kind, (counts.get(hit.kind) || 0) + 1);
    for (const [kind, count] of counts) {
      const chipNode = document.createElement('span');
      chipNode.className = 'masking-legend-chip ' + kindClass(kind);
      chipNode.textContent = `${kindLabel(kind)} ×${count}`;
      legend.appendChild(chipNode);
    }
  }

  function renderPreviewHits(hits) {
    const hitList = el('maskingPreviewHits');
    if (!hitList) return;
    hitList.textContent = '';
    if (!hits.length) {
      const p = document.createElement('p');
      p.className = 'masking-empty';
      p.textContent = tr('未发现需要脱敏的内容');
      hitList.appendChild(p);
      return;
    }
    const frag = document.createDocumentFragment();
    for (const hit of hits) {
      const item = document.createElement('span');
      item.className = 'masking-hit-chip ' + kindClass(hit.kind);
      const kind = document.createElement('span');
      kind.className = 'masking-hit-kind';
      kind.textContent = kindLabel(hit.kind);
      const action = document.createElement('span');
      action.className = 'masking-hit-action';
      action.textContent = actionLabel(hit.action);
      const metaText = document.createElement('span');
      metaText.className = 'masking-hit-meta';
      const head = hit.head ? `${hit.head}…` : '—';
      metaText.textContent = `${tr('首字符')} ${head} · ${hit.len} ${tr('字符')}`;
      item.append(kind, action, metaText);
      if (hit.placeholder) item.title = hit.placeholder;
      frag.appendChild(item);
    }
    hitList.appendChild(frag);
  }

  function renderPreviewResult(masked, hits) {
    const out = el('maskingPreviewOutput');
    const summary = el('maskingPreviewSummary');
    if (!out) return;
    out.textContent = '';
    out.classList.remove('is-loading');
    if (!masked) {
      renderPreviewPlaceholder();
      if (summary) summary.textContent = '';
      renderPreviewLegend([]);
      renderPreviewHits([]);
      return;
    }
    const sorted = [...hits]
      .filter((h) => Number.isInteger(h.start) && Number.isInteger(h.end) && h.end > h.start)
      .sort((a, b) => a.start - b.start);
    const frag = document.createDocumentFragment();
    let cursor = 0;
    for (const hit of sorted) {
      const start = Math.max(cursor, Math.min(hit.start, masked.length));
      const end = Math.max(start, Math.min(hit.end, masked.length));
      if (start > cursor) frag.appendChild(document.createTextNode(masked.slice(cursor, start)));
      if (end > start) {
        const token = document.createElement('span');
        token.className = `masking-hit-token ${kindClass(hit.kind)} masking-action-${hit.action || 'mask'}`;
        token.textContent = masked.slice(start, end);
        token.title = `${kindLabel(hit.kind)} · ${actionLabel(hit.action)} · ${tr('首字符')} ${hit.head || '—'} · ${hit.len} ${tr('字符')}`;
        frag.appendChild(token);
      }
      cursor = end;
    }
    if (cursor < masked.length) frag.appendChild(document.createTextNode(masked.slice(cursor)));
    out.appendChild(frag);
    if (summary) {
      summary.textContent = hits.length
        ? `${hits.length} ${tr('处命中')}`
        : tr('未发现敏感内容');
    }
    renderPreviewLegend(hits);
    renderPreviewHits(hits);
  }

  function updatePreviewInputInfo() {
    const info = el('maskingPreviewInputInfo');
    const input = el('maskingPreviewText');
    if (info && input) info.textContent = `${input.value.length} ${tr('字符')}`;
  }

  function previewAvailable() {
    return !!el('maskingConfigForm') && el('maskingEnabled')?.checked === true
      && !!(el('maskingPreviewText')?.value || '').trim();
  }

  function schedulePreview(delay = 450) {
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = null;
    if (!previewAvailable()) return;
    previewTimer = setTimeout(() => { runPreview({ auto: true }); }, delay);
  }

  function clearPreview() {
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = null;
    previewSeq += 1;
    const input = el('maskingPreviewText');
    if (input) input.value = '';
    updatePreviewInputInfo();
    const summary = el('maskingPreviewSummary');
    if (summary) summary.textContent = '';
    const out = el('maskingPreviewOutput');
    if (out) out.classList.remove('is-loading');
    renderPreviewPlaceholder();
    renderPreviewLegend([]);
    renderPreviewHits([]);
    previewHits = [];
  }

  async function csrfHeaders(extra = {}) {
    try {
      const response = await fetch('/api/csrf-token', { credentials: 'same-origin' });
      const data = response.ok ? await response.json() : {};
      if (data.token) return { ...extra, 'X-CSRF-Token': data.token };
    } catch (_) { /* 交给同源校验 */ }
    return extra;
  }

  async function runPreview() {
    const input = el('maskingPreviewText');
    const out = el('maskingPreviewOutput');
    const hitList = el('maskingPreviewHits');
    const button = el('maskingPreviewBtn');
    if (!input || !out) return;
    const text = input.value;
    if (!text.trim()) {
      previewSeq += 1;
      if (out) out.classList.remove('is-loading');
      if (hitList) hitList.textContent = '';
      renderPreviewPlaceholder();
      const summary = el('maskingPreviewSummary');
      if (summary) summary.textContent = '';
      renderPreviewLegend([]);
      return;
    }
    const seq = ++previewSeq;
    if (button) button.disabled = true;
    out.classList.add('is-loading');
    try {
      const response = await fetch(`${apiBase()}/preview`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: await csrfHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ text, config: collectConfig() }),
      });
      const data = await response.json().catch(() => ({}));
      if (seq !== previewSeq) return;
      if (!response.ok) throw new Error(data.error || tr('预览失败'));
      previewHits = Array.isArray(data.hits) ? data.hits : [];
      renderPreviewResult(data.masked || '', previewHits);
    } catch (error) {
      if (seq !== previewSeq) return;
      out.classList.remove('is-loading');
      out.textContent = '';
      if (hitList) {
        hitList.textContent = '';
        const p = document.createElement('p');
        p.className = 'masking-empty';
        p.textContent = error.message || tr('预览失败');
        hitList.appendChild(p);
      }
    } finally {
      if (button && seq === previewSeq) button.disabled = false;
    }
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
        setStatus(tr('当前跟随管理员全局设置，保存后将使用你的个人设置'));
      } else {
        setStatus('');
      }
      applyConfig(data.config || {}, data);
      updatePreviewInputInfo();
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
      rules: (state?.rules || [])
        .map((r) => ({ ...r }))
        .filter((r) => String(r.prefix || '').trim() || String(r.regex || '').trim()),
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
      schedulePreview(50);
    } catch (error) {
      setStatus(error.message || tr('隐私脱敏配置保存失败'), true);
    } finally {
      if (button) button.disabled = false;
    }
  }

  function addWord() {
    const input = el('maskingWordInput');
    if (!input || !state) return;
    const value = input.value.trim();
    if (value.length < 2) {
      setStatus(tr('自定义词至少需要 2 个字符'), true);
      return;
    }
    if (!state.words.includes(value)) {
      state.words.push(value);
      renderWords();
      markDirty();
      schedulePreview();
    }
    input.value = '';
    input.focus();
  }

  function addAllow() {
    const input = el('maskingAllowInput');
    if (!input || !state) return;
    const value = input.value.trim();
    if (!value) return;
    if (!state.allow.includes(value)) {
      state.allow.push(value);
      renderAllow();
      markDirty();
      schedulePreview();
    }
    input.value = '';
    input.focus();
  }

  function addRule() {
    if (!state) return;
    if (state.rules.length >= (meta?.maxRules || 32)) return;
    state.rules.push({ kind: 'CUSTOM', prefix: '' });
    renderRules();
    renderActions();
    renderStats();
    markDirty();
    const rows = el('maskingRulesList')?.querySelectorAll('.masking-rule-card');
    const last = rows?.[rows.length - 1];
    last?.querySelector('.masking-rule-value')?.focus();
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
      schedulePreview(50);
    } catch (error) {
      setStatus(error.message || tr('重置隐私脱敏设置失败'), true);
    } finally {
      if (button) button.disabled = false;
    }
  }

  function onFormInput(event) {
    const target = event.target;
    if (!target || target.closest?.('#maskingPreviewSection')) return;
    markDirty();
    renderStats();
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => { if (previewAvailable()) runPreview({ auto: true }); }, 600);
  }

  function onFormChange(event) {
    const target = event.target;
    if (!target || target.closest?.('#maskingPreviewSection')) return;
    if (target.id === 'maskingEnabled'
      || target.id === 'maskingSecrets'
      || target.id === 'maskingPersonal') {
      renderStatus();
    }
    markDirty();
    renderStats();
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => { if (previewAvailable()) runPreview({ auto: true }); }, 400);
  }

  function bind() {
    const form = el('maskingConfigForm');
    if (!form || form.dataset.crMaskingBound === '1') return;
    form.dataset.crMaskingBound = '1';
    form.addEventListener('submit', save);
    form.addEventListener('input', onFormInput);
    form.addEventListener('change', onFormChange);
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
    el('maskingPreviewText')?.addEventListener('input', () => {
      updatePreviewInputInfo();
      schedulePreview();
    });
    form.querySelectorAll('[data-masking-sample]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = el('maskingPreviewText');
        if (!input) return;
        input.value = sampleFor(btn.dataset.maskingSample);
        updatePreviewInputInfo();
        runPreview();
        input.focus();
      });
    });
    updatePreviewInputInfo();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bind);
  } else {
    bind();
  }

  window.CrewRouterMaskingConfig = { load, save, runPreview, clearPreview, applyConfig, renderStatus, resetUserConfig, bind };
})();
