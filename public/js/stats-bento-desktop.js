/* =========================================================================
   CrewRouter Desktop Statistics — Refined Editorial Telemetry Renderer
   Shared between User Console (#statsPage) and Admin Console (#adminStatsPage).
   Renders strictly real API metrics with concentric rings, score arcs,
   and an asymmetric two-column editorial layout.
   ========================================================================= */
(function (global) {
  'use strict';

  function esc(val) {
    if (typeof global.escapeHtml === 'function') return global.escapeHtml(val);
    return String(val == null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function tr(key) {
    return typeof global.t === 'function' ? global.t(key) : key;
  }

  function fmtBig(num) {
    const n = Number(num) || 0;
    if (n >= 1e9) return `${Number((n / 1e9).toFixed(2))}B`;
    if (n >= 1e6) return `${Number((n / 1e6).toFixed(2))}M`;
    if (n >= 1e3) return `${Number((n / 1e3).toFixed(1))}K`;
    return Math.round(n).toLocaleString();
  }

  function clampPct(val, showMinWhenPositive) {
    const n = Number(val) || 0;
    if (n <= 0) return 0;
    const min = showMinWhenPositive ? 6 : 0;
    return Math.max(min, Math.min(100, n));
  }

  let _shDateFmt = null;
  let _shHourFmt = null;
  function shanghaiDateStr(offsetDays) {
    const d = new Date(Date.now() + (offsetDays || 0) * 86400000);
    _shDateFmt ||= new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    });
    return _shDateFmt.format(d);
  }

  function shanghaiHourNow() {
    _shHourFmt ||= new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai',
      hour: '2-digit',
      hour12: false
    });
    return parseInt(_shHourFmt.format(new Date()), 10) % 24;
  }

  function formatDayLabel(dateStr, todayStr, yesterdayStr) {
    if (dateStr === todayStr) return tr('今天');
    if (dateStr === yesterdayStr) return tr('昨天');
    return String(dateStr || '').slice(5);
  }

  /* =========================================================================
     Desktop Customization Store & Modal (Stats Bento + Model Library Badges)
     ========================================================================= */
  const DESKTOP_PREF_PREFIX = 'crewrouter.desktop.prefs.v1.';
  const _lastRenderCtx = {};

  const DESKTOP_SCHEMAS = {
    userStats: {
      title: t('自定义统计看板'),
      pills: [
        { id: 'pulse', label: t('趋势脉冲入口'), desc: t('顶部快捷图标胶囊') },
        { id: 'score', label: t('缓存命中 / 识别率'), desc: t('环形效率评分徽章') },
        { id: 'todayReqs', label: t('今日请求'), desc: t('三环微缩与今日请求数') },
        { id: 'pill3', label: t('平均延迟'), desc: t('当前周期平均响应延迟') },
        { id: 'pill4', label: t('总 Token'), desc: t('周期累计 Token 消耗') },
        { id: 'cost', label: t('累计积分'), desc: t('周期累计积分消耗') }
      ],
      cards: [
        { id: 'cardRings', label: t('今日用量三环卡'), desc: t('核心三环进度与周期四格总计') },
        { id: 'cardCompare', label: t('今日与昨日对比卡'), desc: t('实时脉冲曲线与日环比') },
        { id: 'cardScore', label: t('效率与 Token 构成卡'), desc: t('缓存命中/识别率及分段条') },
        { id: 'sideInsight', label: t('深度洞察与 Top 3'), desc: t('24 小时脉冲与周期峰值对比') },
        { id: 'sideDaily', label: t('近期每日趋势'), desc: t('最近活跃日请求/Token/积分列表') },
        { id: 'sideDist', label: t('模型与来源分布'), desc: t('常用模型、客户端与 API Key 占比') }
      ],
      hasGoals: true
    },
    adminStats: {
      title: t('自定义管理统计看板'),
      pills: [
        { id: 'pulse', label: t('趋势脉冲入口'), desc: t('顶部快捷图标胶囊') },
        { id: 'score', label: t('客户端识别率'), desc: t('环形识别率徽章') },
        { id: 'todayReqs', label: t('今日请求'), desc: t('三环微缩与全站今日请求') },
        { id: 'pill3', label: t('活跃模型'), desc: t('活跃模型与供应商数量') },
        { id: 'pill4', label: t('总 Token'), desc: t('全站累计 Token 消耗') },
        { id: 'cost', label: t('累计积分'), desc: t('全站累计积分消耗') }
      ],
      cards: [
        { id: 'cardRings', label: t('今日用量三环卡'), desc: t('核心三环进度与全站四格总计') },
        { id: 'cardCompare', label: t('今日与昨日对比卡'), desc: t('路由负载曲线与日环比') },
        { id: 'cardScore', label: t('客户端识别率卡片'), desc: t('识别率评分与来源分布条') },
        { id: 'sideInsight', label: t('供应商分布与 Top 3'), desc: t('主力供应商柱图与周期峰值') },
        { id: 'sideDaily', label: t('近期每日趋势'), desc: t('全站活跃日请求/Token/积分列表') },
        { id: 'sideDist', label: t('模型/来源/供应商分布'), desc: t('Top 模型、客户端与供应商占比') }
      ],
      hasGoals: true
    },
    userModelPills: {
      title: t('自定义模型库徽章'),
      pills: [
        { id: 'pulse', label: t('统计快捷入口'), desc: t('跳转至使用统计页面') },
        { id: 'available', label: t('可用模型'), desc: t('全部可见模型数量与系列') },
        { id: 'providerTeam', label: t('供应商 · Team'), desc: t('已接入供应商与 Team 数量') },
        { id: 'binding', label: t('当前绑定'), desc: t('当前选中密钥绑定的模型') },
        { id: 'starred', label: t('星标模型'), desc: t('已收藏星标模型数量') },
        { id: 'apiKeys', label: 'API Key', desc: t('当前账号 API Key 数量') },
        { id: 'series', label: t('模型系列'), desc: t('当前可用模型覆盖的系列数量') },
        { id: 'health', label: t('星标测试通过率'), desc: t('已测星标模型中的通过占比') },
        { id: 'providers', label: t('供应商数量'), desc: t('单独展示供应商数量（不与 Team 合并）'), defaultHidden: true },
        { id: 'teams', label: t('Team 数量'), desc: t('当前账号加入的 Team 数量'), defaultHidden: true },
        { id: 'filters', label: t('当前筛选状态'), desc: t('当前模型库筛选条件生效数量'), defaultHidden: true },
        { id: 'bindingKey', label: t('当前密钥'), desc: t('当前在模型库中选中的 API Key'), defaultHidden: true }
      ],
      cards: [],
      hasGoals: false
    },
    adminModelPills: {
      title: t('自定义管理模型库徽章'),
      pills: [
        { id: 'refresh', label: t('刷新快捷入口'), desc: t('快速刷新管理模型库数据') },
        { id: 'available', label: t('可用模型'), desc: t('当前可用模型 / 总模型数') },
        { id: 'sysProviders', label: t('系统启用 · 供应商'), desc: t('系统启用模型与供应商数量') },
        { id: 'scope', label: t('当前作用域'), desc: t('系统全局或指定 Team 作用域') },
        { id: 'filters', label: t('筛选状态 / 系列'), desc: t('当前生效筛选项或模型系列数') },
        { id: 'teams', label: t('TEAM 数量 / 授权'), desc: t('Team 授权模型或 Team 总数') },
        { id: 'series', label: t('模型系列'), desc: t('当前可见模型覆盖的系列总数') },
        { id: 'enabledRate', label: t('系统启用率'), desc: t('系统已启用模型占总模型比例') },
        { id: 'unavailable', label: t('未启用模型'), desc: t('系统启用未开启的模型数量'), defaultHidden: true },
        { id: 'gateways', label: t('上游网关'), desc: t('已接入网关总数与启用网关数'), defaultHidden: true },
        { id: 'viewMode', label: t('当前浏览视图'), desc: t('供应商目录或模型列表视图'), defaultHidden: true },
        { id: 'searchQuery', label: t('当前搜索词'), desc: t('模型库搜索框当前关键词'), defaultHidden: true }
      ],
      cards: [],
      hasGoals: false
    }
  };

  /* ---------- 插件自定义模型库徽章注册表 ---------- */
  const MODEL_PILL_TARGETS = ['userModelPills', 'adminModelPills'];
  const _pluginPills = new Map();
  let _pluginPillSeq = 0;
  let _modelPillsNotifyTimer = null;
  let _activeModelCustomize = null;

  function normalizeModelPillTarget(value) {
    const raw = String(value || '').trim().toLowerCase();
    if (!raw) return '';
    if (raw === 'both' || raw === 'all') return 'both';
    if (['usermodelpills', 'user', 'personal', 'console', 'modellibrary', 'modelpills', 'userpills', 'models'].includes(raw)) return 'userModelPills';
    if (['adminmodelpills', 'admin', 'team', 'adminmodellibrary', 'adminmodel', 'adminpills', 'adminmodels'].includes(raw)) return 'adminModelPills';
    return null;
  }

  function resolveModelPillTargets(value) {
    const norm = normalizeModelPillTarget(value);
    if (norm === 'both') return [...MODEL_PILL_TARGETS];
    if (norm) return [norm];
    return [];
  }

  function defaultHiddenPillIds(schema) {
    return (schema?.pills || []).filter((p) => p.defaultHidden === true).map((p) => p.id);
  }

  function getCustomizeSchema(key) {
    const base = DESKTOP_SCHEMAS[key];
    if (!base) return null;
    if (key !== 'userModelPills' && key !== 'adminModelPills') return base;
    const pluginItems = [..._pluginPills.values()]
      .filter((rec) => rec.target === key)
      .sort((a, b) => (a.priority - b.priority) || (a.seq - b.seq));
    if (!pluginItems.length) return base;
    return {
      ...base,
      pills: [
        ...base.pills,
        ...pluginItems.map((rec) => ({
          id: rec.id,
          label: rec.label || rec.localId,
          desc: rec.desc || tr('插件扩展徽章'),
          defaultHidden: rec.defaultHidden === true,
          pluginId: rec.pluginId
        }))
      ]
    };
  }

  function defaultDesktopPrefs(key) {
    const schema = getCustomizeSchema(key) || { pills: [] };
    return {
      pillOrder: schema.pills.map((p) => p.id),
      hiddenPills: defaultHiddenPillIds(schema),
      hiddenCards: [],
      goalMode: 'auto',
      dailyReqGoal: 1000,
      dailyTokGoalK: 500
    };
  }

  function loadDesktopPrefs(key) {
    const schema = getCustomizeSchema(key);
    const base = defaultDesktopPrefs(key);
    if (!schema) return base;
    try {
      const raw = global.localStorage?.getItem(DESKTOP_PREF_PREFIX + key);
      if (!raw) return base;
      const parsed = JSON.parse(raw);
      const validPills = schema.pills.map((p) => p.id);
      const savedOrder = Array.isArray(parsed.pillOrder) ? parsed.pillOrder : [];
      const pillOrder = savedOrder.filter((id) => validPills.includes(id));
      validPills.forEach((id) => {
        if (!pillOrder.includes(id)) pillOrder.push(id);
      });
      const hiddenPills = Array.isArray(parsed.hiddenPills)
        ? parsed.hiddenPills.filter((id) => validPills.includes(id))
        : [];
      // 默认隐藏的新增项（或新注册的默认隐藏插件徽章）不强行塞进已保存偏好的可见列表
      for (const dh of defaultHiddenPillIds(schema)) {
        if (!savedOrder.includes(dh) && !hiddenPills.includes(dh)) hiddenPills.push(dh);
      }
      if (hiddenPills.length >= pillOrder.length) {
        for (let i = pillOrder.length - 1; i >= 0 && hiddenPills.length >= pillOrder.length; i--) {
          const idx = hiddenPills.indexOf(pillOrder[i]);
          if (idx >= 0) hiddenPills.splice(idx, 1);
        }
      }

      const validCards = schema.cards.map((c) => c.id);
      const hiddenCards = Array.isArray(parsed.hiddenCards)
        ? parsed.hiddenCards.filter((id) => validCards.includes(id))
        : [];

      return {
        pillOrder,
        hiddenPills,
        hiddenCards,
        goalMode: parsed.goalMode === 'custom' ? 'custom' : 'auto',
        dailyReqGoal: Math.max(1, parseInt(parsed.dailyReqGoal || 1000, 10)),
        dailyTokGoalK: Math.max(1, parseInt(parsed.dailyTokGoalK || 500, 10))
      };
    } catch (_) {
      return base;
    }
  }

  function fluentPillIcon(name, size = 18) {
    return global.FluentIcons?.svg?.(name, size)
      || '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="8" cy="8" r="4"/></svg>';
  }

  function scheduleModelPillsRefresh() {
    if (_modelPillsNotifyTimer) return;
    _modelPillsNotifyTimer = setTimeout(() => {
      _modelPillsNotifyTimer = null;
      applyDesktopCustomize('userModelPills');
      applyDesktopCustomize('adminModelPills');
      document.dispatchEvent(new CustomEvent('crewrouter:model-pills-updated'));
      if (_activeModelCustomize && _activeModelCustomize.overlay.isConnected !== false) {
        _activeModelCustomize.refresh();
      }
    }, 16);
  }

  function triggerPluginPillLoad(rec) {
    if (!rec || typeof rec.load !== 'function') return;
    if (rec._loadState.status !== 'idle') return;
    rec._loadState.status = 'loading';
    Promise.resolve()
      .then(() => rec.load({ pluginId: rec.pluginId, target: rec.target, t: tr }))
      .then((res) => {
        if (res && typeof res === 'object') {
          const patch = { ...res };
          if (patch.val === undefined && patch.value !== undefined) patch.val = patch.value;
          rec._runtimeData = { ...(rec._runtimeData || {}), ...patch };
        }
        rec._loadState.status = 'done';
        scheduleModelPillsRefresh();
      })
      .catch((err) => {
        rec._loadState.status = 'done';
        if (global.console?.warn) global.console.warn(`[model-pills] 插件徽章数据加载失败 ${rec.pluginId}/${rec.localId}:`, err);
      });
  }

  function getPluginPillRenderItems(target) {
    return [..._pluginPills.values()]
      .filter((rec) => rec.target === target)
      .sort((a, b) => (a.priority - b.priority) || (a.seq - b.seq))
      .map((rec) => {
        if (typeof rec.load === 'function') triggerPluginPillLoad(rec);
        const data = rec._runtimeData || {};
        const label = String(data.label || rec.label || rec.localId);
        const iconOnly = Boolean(data.iconOnly !== undefined ? data.iconOnly : rec.iconOnly);
        const item = {
          id: rec.id,
          icon: data.icon || rec.icon || fluentPillIcon(data.fluentIcon || rec.fluentIcon || 'puzzle-piece-20-regular'),
          label,
          val: String(data.val ?? data.value ?? rec.val ?? rec.value ?? '…'),
          title: String(data.title || rec.title || (iconOnly ? label : '')),
          iconOnly,
          _pluginItem: true
        };
        if (typeof rec.onClick === 'function') item.pluginOnClick = rec.onClick;
        else if (rec.href) item.pluginHref = String(rec.href);
        else if (typeof rec.onClick === 'string' && rec.onClick.trim()) item.onClick = rec.onClick;
        return item;
      });
  }

  function ensureModelPillHost(host) {
    if (!host || host._crModelPillDelegated) return;
    host._crModelPillDelegated = true;
    host.addEventListener('click', (event) => {
      const btn = event.target.closest?.('.cr-health-pill[data-pill-id]');
      if (!btn || !host.contains(btn)) return;
      const item = host._crModelPillItems?.get(btn.dataset.pillId);
      if (!item) return;
      if (typeof item.pluginOnClick === 'function') {
        event.preventDefault();
        try { item.pluginOnClick(event); } catch (err) { global.console?.warn?.('[model-pills] 插件徽章点击回调失败', err); }
      } else if (item.pluginHref) {
        event.preventDefault();
        const href = item.pluginHref;
        if (/^https?:\/\//i.test(href) && href.indexOf(global.location?.origin || ' ') !== 0) global.open(href, '_blank', 'noopener');
        else global.location.href = href;
      }
    });
  }

  function registerModelPill(pluginId, def) {
    if (pluginId && typeof pluginId === 'object' && def === undefined) {
      def = pluginId;
      pluginId = def.pluginId;
    }
    if (!def || typeof def !== 'object') return () => {};
    const pid = String(pluginId || '').trim();
    const rawTarget = def.target || def.surface || def.page || (normalizeModelPillTarget(def.key) ? def.key : '');
    const targets = resolveModelPillTargets(rawTarget || 'userModelPills');
    const localId = String(def.id || (!normalizeModelPillTarget(def.key) ? def.key : '') || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(pid) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(localId) || !targets.length) {
      global.console?.warn?.('[model-pills] 插件徽章注册参数无效', { pluginId, def });
      return () => {};
    }
    const fullId = `plugin:${pid}:${localId}`;
    const entries = [];
    for (const target of targets) {
      const storeKey = `${target}::${fullId}`;
      const prev = _pluginPills.get(storeKey);
      const priority = Number(def.priority !== undefined ? def.priority : def.order);
      const rec = {
        id: fullId,
        localId,
        pluginId: pid,
        target,
        label: def.label || localId,
        desc: def.desc || def.description || '',
        icon: typeof def.icon === 'string' ? def.icon : '',
        fluentIcon: def.fluentIcon || def.iconName || '',
        val: def.val !== undefined ? def.val : def.value,
        title: def.title || '',
        iconOnly: Boolean(def.iconOnly),
        defaultHidden: def.defaultHidden === true,
        priority: Number.isFinite(priority) ? priority : 0,
        onClick: def.onClick || def.onclick,
        href: def.href,
        load: typeof def.load === 'function' ? def.load : null,
        seq: prev ? prev.seq : ++_pluginPillSeq,
        _runtimeData: prev && prev.load === def.load ? prev._runtimeData : (def.runtimeData || {}),
        _loadState: prev && prev.load === def.load ? prev._loadState : { status: 'idle' }
      };
      _pluginPills.set(storeKey, rec);
      entries.push(storeKey);
    }
    scheduleModelPillsRefresh();
    return () => {
      for (const storeKey of entries) {
        if (_pluginPills.get(storeKey)?.id === fullId) _pluginPills.delete(storeKey);
      }
      scheduleModelPillsRefresh();
    };
  }

  function unregisterModelPill(pluginId, localId, target) {
    const pid = String(pluginId || '').trim();
    const fullId = localId ? `plugin:${pid}:${localId}` : '';
    const prefix = fullId || `plugin:${pid}:`;
    const targets = target ? resolveModelPillTargets(target) : MODEL_PILL_TARGETS;
    let removed = false;
    for (const t of targets) {
      for (const key of [..._pluginPills.keys()]) {
        if (!key.startsWith(`${t}::`)) continue;
        const rec = _pluginPills.get(key);
        if (!rec) continue;
        if ((fullId && rec.id === fullId) || (!fullId && rec.id.startsWith(prefix))) {
          _pluginPills.delete(key);
          removed = true;
        }
      }
    }
    if (removed) scheduleModelPillsRefresh();
  }

  function refreshModelPills(target, pluginId) {
    const targets = target ? resolveModelPillTargets(target) : MODEL_PILL_TARGETS;
    for (const rec of _pluginPills.values()) {
      if (!targets.includes(rec.target)) continue;
      if (pluginId && rec.pluginId !== pluginId) continue;
      if (typeof rec.load === 'function') rec._loadState.status = 'idle';
    }
    scheduleModelPillsRefresh();
  }

  global.CrewRouterModelPills = {
    register: registerModelPill,
    unregister: unregisterModelPill,
    refresh: refreshModelPills,
    list(target) {
      const targets = target ? resolveModelPillTargets(target) : MODEL_PILL_TARGETS;
      return [..._pluginPills.values()]
        .filter((rec) => targets.includes(rec.target))
        .map((rec) => ({ id: rec.id, target: rec.target, pluginId: rec.pluginId, label: rec.label }));
    }
  };

  // 兼容在徽章模块就绪前通过 plugin-runtime 排队的注册请求
  const _queuedModelPills = Array.isArray(global.__CR_MODEL_PILL_QUEUE__) ? global.__CR_MODEL_PILL_QUEUE__ : [];
  global.__CR_MODEL_PILL_QUEUE__ = [];
  for (const entry of _queuedModelPills) {
    try { registerModelPill(entry.pluginId, entry.def); } catch (_) {}
  }

  function saveDesktopPrefs(key, prefs) {
    try {
      global.localStorage?.setItem(DESKTOP_PREF_PREFIX + key, JSON.stringify(prefs));
    } catch (_) {
      // ignore storage errors
    }
  }

  function applyDesktopCustomize(key) {
    const ctx = _lastRenderCtx[key];
    if (!ctx) return;
    if (key === 'userStats') renderUser(ctx.data, ctx.appCtx);
    else if (key === 'adminStats') renderAdmin(ctx.statsData, ctx.ctx);
    else if (key === 'userModelPills') renderUserModelLibraryPills(ctx.appCtx);
    else if (key === 'adminModelPills') renderAdminModelLibraryPills(ctx.libCtx);
  }

  function openCustomize(key) {
    let schema = getCustomizeSchema(key);
    if (!schema) return;
    const existing = document.getElementById('crDesktopCustomizeModal');
    if (existing) existing.remove();

    let draft = loadDesktopPrefs(key);

    const overlay = document.createElement('div');
    overlay.id = 'crDesktopCustomizeModal';
    overlay.className = 'cr-custom-backdrop';

    // 外壳只创建一次：内部重排/切换仅重绘 body，避免重播入场动画并保留对话框上的玻璃装饰节点。
    const shellHtml = `
      <div class="cr-custom-dialog lg-scope" role="dialog" aria-modal="true" aria-label="${esc(tr(schema.title))}">
        <div class="cr-custom-head">
          <button type="button" class="blora-button" data-variant="ghost" data-size="sm" data-reset="1">${esc(tr('恢复默认'))}</button>
          <h3>${esc(tr(schema.title))}</h3>
          <button type="button" class="blora-button" data-variant="primary" data-size="sm" data-save="1">${esc(tr('完成'))}</button>
        </div>
        <div class="cr-custom-body"></div>
      </div>`;
    if (typeof global.setHTML === 'function') global.setHTML(overlay, shellHtml);
    else overlay.innerHTML = shellHtml;

    const dialogEl = overlay.querySelector('.cr-custom-dialog');
    const bodyEl = overlay.querySelector('.cr-custom-body');

    let closing = false;
    const close = () => {
      if (closing) return;
      closing = true;
      if (_activeModelCustomize?.overlay === overlay) _activeModelCustomize = null;
      document.removeEventListener('keydown', onKey);
      const reduced = prefersReducedMotion() || document.documentElement.dataset.reduceMotion === 'true';
      if (reduced) {
        overlay.remove();
        return;
      }
      overlay.classList.add('is-closing');
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        overlay.removeEventListener('transitionend', onTransitionEnd);
        overlay.remove();
      };
      const onTransitionEnd = (e) => {
        if (e.target === dialogEl && e.propertyName === 'opacity') finish();
      };
      const timer = setTimeout(finish, 260);
      overlay.addEventListener('transitionend', onTransitionEnd);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKey);

    const paint = () => {
      schema = getCustomizeSchema(key) || schema;
      const pillMap = Object.fromEntries(schema.pills.map((p) => [p.id, p]));
      const validIds = new Set(schema.pills.map((p) => p.id));
      // 对话框打开期间插件徽章可能动态注册/卸载：同步进草稿，不打乱用户已调整的顺序与勾选
      for (const id of [...draft.pillOrder]) {
        if (!validIds.has(id)) draft.pillOrder = draft.pillOrder.filter((x) => x !== id);
      }
      for (const id of schema.pills.map((p) => p.id)) {
        if (!draft.pillOrder.includes(id)) draft.pillOrder.push(id);
      }
      draft.hiddenPills = draft.hiddenPills.filter((id) => validIds.has(id));
      const visibleCount = draft.pillOrder.filter((id) => !draft.hiddenPills.includes(id)).length;
      const pillsHtml = draft.pillOrder.map((id, idx) => {
        const meta = pillMap[id];
        if (!meta) return '';
        const checked = !draft.hiddenPills.includes(id);
        const pluginTag = meta.pluginId
          ? `<span class="cr-custom-plugin-tag" title="${esc(meta.pluginId)}">${esc(tr('插件'))}</span>`
          : '';
        return `
          <div class="cr-custom-row">
            <div class="cr-custom-row-info">
              <strong>${esc(tr(meta.label))}${pluginTag}</strong>
              <span>${esc(tr(meta.desc))}</span>
            </div>
            <div class="cr-custom-row-ctrl">
              <button type="button" class="blora-button cr-custom-move" data-variant="ghost" data-size="icon" data-move="up" data-idx="${idx}" ${idx === 0 ? 'disabled' : ''} aria-label="${esc(tr('上移'))}">↑</button>
              <button type="button" class="blora-button cr-custom-move" data-variant="ghost" data-size="icon" data-move="down" data-idx="${idx}" ${idx === draft.pillOrder.length - 1 ? 'disabled' : ''} aria-label="${esc(tr('下移'))}">↓</button>
              <blora-switch data-toggle-pill="${id}" aria-label="${esc(tr(meta.label))}" ${checked ? 'checked' : ''} ${checked && visibleCount <= 1 ? 'disabled' : ''}></blora-switch>
            </div>
          </div>`;
      }).join('');

      const cardsHtml = schema.cards.length ? `
        <div class="cr-custom-section">
          <h4>${esc(tr('看板模块显示'))}</h4>
          <div class="cr-custom-group">
            ${schema.cards.map((c) => {
              const checked = !draft.hiddenCards.includes(c.id);
              return `
                <div class="cr-custom-row">
                  <div class="cr-custom-row-info">
                    <strong>${esc(tr(c.label))}</strong>
                    <span>${esc(tr(c.desc))}</span>
                  </div>
                  <blora-switch data-toggle-card="${c.id}" aria-label="${esc(tr(c.label))}" ${checked ? 'checked' : ''}></blora-switch>
                </div>`;
            }).join('')}
          </div>
        </div>` : '';

      const goalsHtml = schema.hasGoals ? `
        <div class="cr-custom-section">
          <h4>${esc(tr('今日用量三环每日目标'))}</h4>
          <div class="cr-custom-group cr-custom-group-pad">
            <div class="cr-custom-seg">
              <button type="button" class="${draft.goalMode === 'auto' ? 'is-active' : ''}" data-goal-mode="auto">${esc(tr('自动（基于日均）'))}</button>
              <button type="button" class="${draft.goalMode === 'custom' ? 'is-active' : ''}" data-goal-mode="custom">${esc(tr('自定义目标'))}</button>
            </div>
            ${draft.goalMode === 'custom' ? `
              <div class="cr-custom-goals">
                <label>
                  <span>${esc(tr('每日请求目标（次）'))}</span>
                  <input class="blora-input" type="number" min="1" step="50" id="crCustomReqGoal" value="${draft.dailyReqGoal}">
                </label>
                <label>
                  <span>${esc(tr('每日 Token 目标（K）'))}</span>
                  <input class="blora-input" type="number" min="1" step="50" id="crCustomTokGoal" value="${draft.dailyTokGoalK}">
                </label>
              </div>` : ''}
          </div>
        </div>` : '';

      const bodyHtml = `
        <div class="cr-custom-section">
          <h4>${esc(tr('顶部徽章显示与排序'))}</h4>
          <div class="cr-custom-group">${pillsHtml}</div>
        </div>
        ${cardsHtml}
        ${goalsHtml}`;

      if (typeof global.setHTML === 'function') global.setHTML(bodyEl, bodyHtml);
      else bodyEl.innerHTML = bodyHtml;
      document.dispatchEvent(new CustomEvent('crewrouter:glass-content', { detail: { roots: [bodyEl] } }));

      bodyEl.querySelectorAll('[data-move]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.getAttribute('data-idx'));
          const target = btn.getAttribute('data-move') === 'up' ? idx - 1 : idx + 1;
          if (target < 0 || target >= draft.pillOrder.length) return;
          const next = [...draft.pillOrder];
          [next[idx], next[target]] = [next[target], next[idx]];
          draft.pillOrder = next;
          paint();
        });
      });

      const syncPillAvailability = () => {
        const controls = [...bodyEl.querySelectorAll('[data-toggle-pill]')];
        const visible = controls.filter(control => control.hasAttribute('checked')).length;
        for (const control of controls) control.toggleAttribute('disabled', visible <= 1 && control.hasAttribute('checked'));
      };
      bodyEl.querySelectorAll('[data-toggle-pill], [data-toggle-card]').forEach(control => {
        const input = control.querySelector('input');
        if (input) {
          input.setAttribute('role', 'switch');
          input.setAttribute('aria-label', control.getAttribute('aria-label'));
        }
        control.addEventListener('change', event => {
          const checked = event.target.checked;
          const pill = control.dataset.togglePill;
          const key = pill ? 'hiddenPills' : 'hiddenCards';
          const id = pill || control.dataset.toggleCard;
          if (checked) draft[key] = draft[key].filter(item => item !== id);
          else if (!draft[key].includes(id)) draft[key].push(id);
          if (pill) syncPillAvailability();
        });
      });

      bodyEl.querySelectorAll('[data-goal-mode]').forEach((btn) => {
        btn.addEventListener('click', () => {
          draft.goalMode = btn.getAttribute('data-goal-mode') === 'custom' ? 'custom' : 'auto';
          paint();
        });
      });

      bodyEl.querySelector('#crCustomReqGoal')?.addEventListener('input', (e) => {
        draft.dailyReqGoal = Math.max(1, parseInt(e.target.value || 1000, 10));
      });
      bodyEl.querySelector('#crCustomTokGoal')?.addEventListener('input', (e) => {
        draft.dailyTokGoalK = Math.max(1, parseInt(e.target.value || 500, 10));
      });
    };

    overlay.querySelector('[data-reset]')?.addEventListener('click', () => {
      draft = defaultDesktopPrefs(key);
      paint();
    });

    overlay.querySelector('[data-save]')?.addEventListener('click', () => {
      saveDesktopPrefs(key, draft);
      applyDesktopCustomize(key);
      close();
    });

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });
    _activeModelCustomize = { key, overlay, refresh: () => paint() };
    document.body.appendChild(overlay);
    paint();
  }

  function formatDelta(cur, prev) {
    if (prev <= 0) {
      return cur > 0 ? { text: tr('新增'), cls: 'is-up' } : { text: tr('持平'), cls: 'is-flat' };
    }
    const pct = ((cur - prev) / prev) * 100;
    if (Math.abs(pct) < 0.05) return { text: '0.0%', cls: 'is-flat' };
    const sign = pct > 0 ? '+' : '';
    return { text: `${sign}${pct.toFixed(1)}%`, cls: pct > 0 ? 'is-up' : 'is-down' };
  }

  function chevronSvg() {
    return '<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  }

  function dotsSvg() {
    return '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.3" fill="currentColor"/><circle cx="8" cy="8" r="1.3" fill="currentColor"/><circle cx="12.5" cy="8" r="1.3" fill="currentColor"/></svg>';
  }

  /* Ensure sleek Filter Toggle button exists in User Stats .section-header */
  function ensureUserFilterToggle(page) {
    if (!page || typeof document === 'undefined' || !page.querySelector) return;
    const header = page.querySelector('.section-header');
    if (!header) return;

    const rangeEl = document.getElementById('statsTimeRange');
    const modelEl = document.getElementById('statsModelFilter');
    const provEl = document.getElementById('statsProviderFilter');
    const teamEl = document.getElementById('statsTeamFilter');
    const srcEl = document.getElementById('statsSourceFilter');

    let activeCount = 0;
    if (rangeEl && rangeEl.value && rangeEl.value !== '30') activeCount++;
    if (modelEl && modelEl.value) activeCount++;
    if (provEl && provEl.value) activeCount++;
    if (teamEl && teamEl.value) activeCount++;
    if (srcEl && srcEl.value) activeCount++;

    let actions = header.querySelector('.cr-header-actions');
    if (!actions) {
      actions = document.createElement('div');
      actions.className = 'cr-header-actions';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cr-filter-toggle-btn';
      btn.onclick = function () {
        const open = page.classList.toggle('cr-filters-open');
        btn.classList.toggle('is-active', open || activeCount > 0);
        btn.setAttribute('aria-expanded', String(open));
      };
      actions.appendChild(btn);
      header.appendChild(actions);
    }

    const btn = actions.querySelector('.cr-filter-toggle-btn');
    if (btn) {
      const isOpen = page.classList.contains('cr-filters-open');
      btn.classList.toggle('is-active', isOpen || activeCount > 0);
      btn.setAttribute('aria-expanded', String(isOpen));
      const badge = activeCount > 0 ? `<span class="cr-filter-badge">${activeCount}</span>` : '';
      const labelHtml = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.5 3.5h11l-4.2 5v4l-2.6 1.2V8.5l-4.2-5z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg><span>${esc(tr('筛选条件'))}</span>${badge}`;
      if (btn._crLabelHtml === labelHtml) return;
      btn._crLabelHtml = labelHtml;
      if (typeof global.setHTML === 'function') {
        global.setHTML(btn, labelHtml);
      } else {
        btn.innerHTML = labelHtml;
      }
    }
  }

  /* Concentric 3-Ring SVG (Outer, Middle, Inner) */
  function threeRingsSvg(outerPct, midPct, innerPct, size) {
    const s = size || 108;
    const cx = s / 2;
    const cy = s / 2;
    const rings = [
      { r: s * 0.41, w: s * 0.095, pct: clampPct(outerPct, outerPct > 0), color: '#fb3b6a' },
      { r: s * 0.295, w: s * 0.095, pct: clampPct(midPct, midPct > 0), color: '#22c55e' },
      { r: s * 0.18, w: s * 0.095, pct: clampPct(innerPct, innerPct > 0), color: '#0ea5e9' }
    ];
    const arcs = rings.map((ring) => {
      const c = 2 * Math.PI * ring.r;
      const arcLen = c * (ring.pct / 100);
      return `
        <circle cx="${cx}" cy="${cy}" r="${ring.r.toFixed(2)}" fill="none" stroke="${ring.color}" stroke-opacity="0.16" stroke-width="${ring.w.toFixed(2)}"/>
        <circle class="cr-ring-arc" cx="${cx}" cy="${cy}" r="${ring.r.toFixed(2)}" fill="none" stroke="${ring.color}" stroke-width="${ring.w.toFixed(2)}"
          stroke-linecap="round" stroke-dasharray="${arcLen.toFixed(2)} ${c.toFixed(2)}"
          style="--cr-ring-dash:${arcLen.toFixed(2)};--cr-ring-circ:${c.toFixed(2)}"
          transform="rotate(-90 ${cx} ${cy})"/>`;
    }).join('');
    return `<svg width="${s}" height="${s}" viewBox="0 0 ${s} ${s}" aria-hidden="true">${arcs}</svg>`;
  }

  /* Mini Ring SVG for Top Pills */
  function miniScoreRingSvg(pct, color, centerText) {
    const s = 26;
    const r = 9.5;
    const c = 2 * Math.PI * r;
    const arcLen = c * (clampPct(pct, pct > 0) / 100);
    const label = centerText != null ? String(centerText) : String(Math.round(pct));
    return `
      <svg width="${s}" height="${s}" viewBox="0 0 ${s} ${s}" aria-hidden="true">
        <circle cx="13" cy="13" r="${r}" fill="none" stroke="${color}" stroke-opacity="0.2" stroke-width="3"/>
        <circle class="cr-ring-arc" cx="13" cy="13" r="${r}" fill="none" stroke="${color}" stroke-width="3" stroke-linecap="round"
          stroke-dasharray="${arcLen.toFixed(2)} ${c.toFixed(2)}"
          style="--cr-ring-dash:${arcLen.toFixed(2)};--cr-ring-circ:${c.toFixed(2)}" transform="rotate(-90 13 13)"/>
        <text x="13" y="16" text-anchor="middle" font-size="8" font-weight="700" fill="currentColor">${esc(label)}</text>
      </svg>`;
  }

  /* Segmented Multi-Arc Score Ring SVG */
  function segmentedScoreRingSvg(scorePct) {
    const s = 86;
    const cx = 43;
    const cy = 43;
    const r = 33;
    const c = 2 * Math.PI * r;
    const pct = clampPct(scorePct, scorePct > 0);
    const activeLen = c * (pct / 100);
    const segColor = pct >= 60 ? '#22c55e' : (pct >= 30 ? '#0ea5e9' : '#f59e0b');
    return `
      <svg width="${s}" height="${s}" viewBox="0 0 ${s} ${s}" aria-hidden="true">
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="rgba(127,127,127,0.16)" stroke-width="7.5" stroke-dasharray="15 5"/>
        <circle class="cr-ring-arc" cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${segColor}" stroke-width="7.5" stroke-linecap="round"
          stroke-dasharray="${activeLen.toFixed(2)} ${(c - activeLen).toFixed(2)}"
          style="--cr-ring-dash:${activeLen.toFixed(2)};--cr-ring-circ:${c.toFixed(2)}" transform="rotate(-90 ${cx} ${cy})"/>
        <text x="${cx}" y="${cy + 7}" text-anchor="middle" font-size="21" font-weight="700" fill="currentColor" style="font-variant-numeric:tabular-nums;">${Math.round(scorePct)}</text>
      </svg>`;
  }

  /* Real-data Sparkline SVG for Card 2 */
  function sparklineVisualSvg(values) {
    const w = 112;
    const h = 66;
    const pts = Array.isArray(values) && values.length ? values : [0, 0, 0, 0];
    const maxV = Math.max(...pts, 1);
    const stepX = pts.length > 1 ? (w - 16) / (pts.length - 1) : 0;
    const coords = pts.map((v, i) => {
      const x = 8 + i * stepX;
      const y = h - 12 - ((v / maxV) * (h - 24));
      return [x, y];
    });
    const poly = coords.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
    const area = `8,${h - 10} ${poly} ${(8 + (pts.length - 1) * stepX).toFixed(1)},${h - 10}`;
    const last = coords[coords.length - 1] || [w / 2, h / 2];
    return `
      <svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">
        <defs>
          <linearGradient id="crPulseFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#fb3b6a" stop-opacity="0.28"/>
            <stop offset="100%" stop-color="#fb3b6a" stop-opacity="0.02"/>
          </linearGradient>
        </defs>
        <polygon class="cr-spark-area" points="${area}" fill="url(#crPulseFill)"/>
        <polyline class="cr-spark-line" points="${poly}" fill="none" stroke="#fb3b6a" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
        <circle class="cr-spark-dot" cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="4" fill="#fb3b6a"/>
        <circle class="cr-spark-pulse" cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="7.5" fill="#fb3b6a" fill-opacity="0.2"/>
      </svg>`;
  }

  function pillPulseIcon() {
    return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 12h4.2l2.4-6.2 4.4 12.4 2.4-6.2H21" stroke="#fb3b6a" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  }

  function pillMatrixIcon() {
    return '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="2.3" fill="#0ea5e9"/><circle cx="16" cy="8" r="2.3" fill="#8b5cf6"/><circle cx="8" cy="16" r="2.3" fill="#22c55e"/><circle cx="16" cy="16" r="2.3" fill="#fb3b6a"/></svg>';
  }

  function pillBoltIcon() {
    return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M13.5 3.5L6.5 13h5l-1 7.5 7-9.5h-5l1-7.5z" fill="#fb3b6a" fill-opacity="0.18" stroke="#fb3b6a" stroke-width="1.8" stroke-linejoin="round"/></svg>';
  }

  function pillCoinIcon() {
    return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="8.5" stroke="#22c55e" stroke-width="1.9"/><path d="M12 7.5v9M9.8 10c0-1 1-1.6 2.2-1.6s2.2.6 2.2 1.6-1 1.4-2.2 1.6-2.2.7-2.2 1.7 1 1.6 2.2 1.6 2.2-.6 2.2-1.6" stroke="#22c55e" stroke-width="1.6" stroke-linecap="round"/></svg>';
  }

  function renderDistGroup(title, rows, emptyText, moreAction) {
    const moreBtn = moreAction
      ? `<button type="button" class="cr-health-dist-more" onclick="${moreAction}">${esc(tr('全部'))} ›</button>`
      : '';
    if (!rows.length) {
      return `
        <div class="cr-health-dist-group">
          <div class="cr-health-dist-head"><span>${esc(title)}</span>${moreBtn}</div>
          <div class="cr-health-empty">${esc(emptyText)}</div>
        </div>`;
    }
    const maxReqs = Math.max(...rows.map((r) => r.requests), 1);
    return `
      <div class="cr-health-dist-group">
        <div class="cr-health-dist-head"><span>${esc(title)}</span>${moreBtn}</div>
        ${rows.map((r, idx) => {
          const w = Math.max(4, Math.round((r.requests / maxReqs) * 100));
          const barStyle = r.color ? `width:${w}%;background:${esc(r.color)}` : `width:${w}%`;
          return `
            <div class="cr-health-dist-row ${r.onClick ? 'is-clickable' : ''}" style="--cr-i:${idx}" ${r.onClick ? `onclick="${r.onClick}"` : ''}>
              <div class="cr-health-dist-top">
                <span class="cr-health-dist-name" title="${esc(r.name)}">${r.iconHtml || `<span>${esc(r.name)}</span>`}</span>
                <span class="cr-health-dist-val">${esc(r.valText)}</span>
              </div>
              <div class="cr-health-dist-bar"><i style="${barStyle}"></i></div>
            </div>`;
        }).join('')}
      </div>`;
  }

  function renderEditorialHtml(vm) {
    const miniBarsHtml = vm.miniBars.length
      ? vm.miniBars.map((b, idx) => `
          <div class="cr-health-mini-bar ${b.isPeak ? 'is-peak' : ''}" style="height:${b.reqs > 0 ? Math.max(12, Math.round(b.pct)) : 8}%;--cr-i:${idx}" title="${esc(b.title)}"></div>`).join('')
      : '<div class="cr-health-mini-bar" style="height:18%"></div><div class="cr-health-mini-bar" style="height:26%"></div><div class="cr-health-mini-bar" style="height:14%"></div>';

    const dailyHtml = vm.dailyRows.length
      ? `
        <div class="cr-health-daily-head">
          <span>${esc(tr('日期'))}</span>
          <span>${esc(tr('请求'))}</span>
          <span></span>
          <span>Token</span>
          <span>${esc(tr('积分'))}</span>
        </div>
        ${vm.dailyRows.map((row, idx) => `
          <div class="cr-health-daily-row ${row.isToday ? 'is-today' : ''}" style="--cr-i:${idx}" title="${esc(row.date)}">
            <span class="cr-health-daily-day">${esc(row.dayLabel)}</span>
            <span class="cr-health-daily-reqs">${esc(fmtBig(row.requests))}${esc(tr('次'))}</span>
            <div class="cr-health-daily-track">
              <div class="cr-health-daily-fill" style="width:${row.requests > 0 ? Math.max(5, Math.round(row.pct)) : 0}%;--cr-i:${idx}"></div>
            </div>
            <span class="cr-health-daily-tok">${esc(row.rightText)}</span>
            <span class="cr-health-daily-cost">${esc(row.costText)}</span>
          </div>`).join('')}`
      : `<div class="cr-health-empty">${esc(tr('暂无每日数据'))}</div>`;

    const reqDelta = formatDelta(vm.todayReqs, vm.yesterdayReqs);
    const tokDelta = formatDelta(vm.todayTokens, vm.yesterdayTokens);
    const costDelta = formatDelta(vm.todayCostNum, vm.yesterdayCostNum);

    const stackBarHtml = vm.stackSegments && vm.stackSegments.length
      ? `
        <div class="cr-health-stack-bar">
          ${vm.stackSegments.map((seg, idx) => `<div class="cr-health-stack-seg" style="width:${seg.pct.toFixed(1)}%;background:${seg.color};--cr-i:${idx}"></div>`).join('')}
        </div>
        <div class="cr-health-stack-legend">
          ${vm.stackSegments.map((seg) => `<span><i style="background:${seg.color}"></i>${esc(seg.label)} ${seg.pct.toFixed(0)}%</span>`).join('')}
        </div>`
      : '';

    const extraDistHtml = vm.extraDistGroup
      ? renderDistGroup(vm.extraDistTitle, vm.extraDistGroup, vm.extraDistEmpty, vm.extraDistAction)
      : '';

    const prefs = vm.prefs || defaultDesktopPrefs(vm.prefKey || 'userStats');
    const prefKey = vm.prefKey || 'userStats';
    const hideCard = (id) => prefs.hiddenCards.includes(id);

    const pillDefs = {
      pulse: {
        iconOnly: true,
        icon: pillPulseIcon(),
        title: tr('近期每日趋势'),
        onClick: vm.dailyAction
      },
      score: {
        icon: miniScoreRingSvg(vm.scorePct, '#0ea5e9'),
        label: vm.scorePillLabel,
        val: `${vm.scoreValue} · ${vm.scoreStatusText}`,
        onClick: vm.scoreAction
      },
      todayReqs: {
        icon: threeRingsSvg(vm.ringOuterPct, vm.ringMidPct, vm.ringInnerPct, 26),
        label: tr('今日请求'),
        val: `${vm.todayReqs.toLocaleString()} ${tr('次')}`,
        onClick: vm.dailyAction
      },
      pill3: {
        icon: pillBoltIcon(),
        label: vm.pill3Label,
        val: vm.pill3Val,
        onClick: vm.stripAction
      },
      pill4: {
        icon: pillMatrixIcon(),
        label: vm.pill4Label,
        val: vm.pill4Val,
        onClick: vm.distAction
      },
      cost: {
        icon: pillCoinIcon(),
        label: tr('累计积分'),
        val: vm.totalCostText,
        onClick: vm.dailyAction
      }
    };

    const visiblePills = prefs.pillOrder
      .filter((id) => pillDefs[id] && !prefs.hiddenPills.includes(id))
      .map((id) => pillDefs[id]);

    const pillsBarHtml = renderPillsHtml(tr('统计指标速览'), visiblePills, prefKey);

    return `
      ${pillsBarHtml}

      <div class="cr-health-grid">
        <div class="cr-health-primary">
          <div class="cr-health-section-head">
            <div>
              <h3 class="cr-health-section-title">${esc(tr('今日用量三环'))}</h3>
              <p class="cr-health-section-sub">${esc(vm.heroSummary)}</p>
            </div>
            <button type="button" class="cr-health-more-btn" onclick="window.CrewRouterStatsBento.openCustomize('${prefKey}')" title="${esc(tr('自定义看板'))}">
              ${dotsSvg()}
            </button>
          </div>

          <div class="cr-health-glow-stack">
            <!-- Card 1: Triple Ring Summary + 4-Cell Totals -->
            ${hideCard('cardRings') ? '' : `<section class="cr-health-card">
              <button type="button" class="cr-health-card-kicker" onclick="${vm.dailyAction}">
                <span>${esc(tr('核心用量与周期总计'))}</span>${chevronSvg()}
              </button>
              <div class="cr-health-card-main">
                <div class="cr-health-card-metrics">
                  <div class="cr-health-ring-row">
                    <span class="cr-health-dot" style="background:#fb3b6a"></span>
                    <span class="cr-health-ring-val">${vm.todayReqs.toLocaleString()} / ${vm.avgDailyReqs.toLocaleString()}</span>
                    <span class="cr-health-ring-label">${esc(tr('今日/日均请求'))}</span>
                  </div>
                  <div class="cr-health-ring-row">
                    <span class="cr-health-dot" style="background:#22c55e"></span>
                    <span class="cr-health-ring-val">${esc(fmtBig(vm.todayTokens))} / ${esc(fmtBig(vm.avgDailyTokens))}</span>
                    <span class="cr-health-ring-label">${esc(tr('今日/日均 Token'))}</span>
                  </div>
                  <div class="cr-health-ring-row">
                    <span class="cr-health-dot" style="background:#0ea5e9"></span>
                    <span class="cr-health-ring-val">${esc(vm.scoreValue)}</span>
                    <span class="cr-health-ring-label">${esc(vm.scoreTitle)}</span>
                  </div>
                </div>
                <div class="cr-health-visual">
                  ${threeRingsSvg(vm.ringOuterPct, vm.ringMidPct, vm.ringInnerPct, 108)}
                </div>
              </div>
              <div class="cr-health-divider"></div>
              <div class="cr-health-subgrid">
                <div class="cr-health-stat-cell">
                  <span class="cr-health-stat-k">${esc(tr('累计请求'))}</span>
                  <span class="cr-health-stat-v">${vm.totalReqs.toLocaleString()}</span>
                  <span class="cr-health-stat-avg">${esc(tr('日均'))} ${vm.avgDailyReqs.toLocaleString()} ${esc(tr('次'))}</span>
                </div>
                <div class="cr-health-stat-cell">
                  <span class="cr-health-stat-k">${esc(tr('累计 Token'))}</span>
                  <span class="cr-health-stat-v">${esc(fmtBig(vm.totalTokens))}</span>
                  <span class="cr-health-stat-avg">${esc(vm.tokenDetailSub)}</span>
                </div>
                <div class="cr-health-stat-cell">
                  <span class="cr-health-stat-k">${esc(tr('累计积分消耗'))}</span>
                  <span class="cr-health-stat-v">${esc(vm.totalCostText)}</span>
                  <span class="cr-health-stat-avg">${esc(tr('日均'))} ${esc(vm.avgDailyCostText)}</span>
                </div>
                <div class="cr-health-stat-cell">
                  <span class="cr-health-stat-k">${esc(vm.cell4Kicker)}</span>
                  <span class="cr-health-stat-v">${esc(vm.cell4Val)}</span>
                  <span class="cr-health-stat-avg">${esc(vm.cell4Sub)}</span>
                </div>
              </div>
              <div class="cr-health-footnote">${esc(vm.card1Footnote)}</div>
            </section>`}

            <!-- Card 2: Today vs Yesterday + Sparkline -->
            ${hideCard('cardCompare') ? '' : `<section class="cr-health-card">
              <button type="button" class="cr-health-card-kicker" onclick="${vm.stripAction}">
                <span>${esc(vm.card2Kicker)}</span>${chevronSvg()}
              </button>
              <div class="cr-health-card-main">
                <div class="cr-health-card-metrics">
                  <div class="cr-health-hero-num">
                    <span class="cr-health-hero-val">${esc(vm.card2HeroVal)}</span>
                    <span class="cr-health-hero-tag">${esc(vm.card2HeroTag)}</span>
                    <span class="cr-health-delta-badge ${reqDelta.cls}">${esc(tr('请求'))} ${esc(reqDelta.text)}</span>
                  </div>
                  <div class="cr-health-sub-block">
                    <div class="cr-health-sub-kicker">${esc(vm.card2RangeKicker)}</div>
                    <div class="cr-health-sub-val">${esc(vm.card2RangeVal)}</div>
                  </div>
                </div>
                <div class="cr-health-visual">
                  ${sparklineVisualSvg(vm.sparkValues)}
                </div>
              </div>
              <div class="cr-health-divider"></div>
              <div class="cr-health-subgrid is-3col">
                <div class="cr-health-stat-cell">
                  <span class="cr-health-stat-k">${esc(tr('今日请求'))}</span>
                  <span class="cr-health-stat-v">${vm.todayReqs.toLocaleString()}</span>
                  <span class="cr-health-stat-avg">${esc(tr('昨日'))} ${vm.yesterdayReqs.toLocaleString()} · ${esc(reqDelta.text)}</span>
                </div>
                <div class="cr-health-stat-cell">
                  <span class="cr-health-stat-k">${esc(tr('今日 Token'))}</span>
                  <span class="cr-health-stat-v">${esc(fmtBig(vm.todayTokens))}</span>
                  <span class="cr-health-stat-avg">${esc(tr('昨日'))} ${esc(fmtBig(vm.yesterdayTokens))} · ${esc(tokDelta.text)}</span>
                </div>
                <div class="cr-health-stat-cell">
                  <span class="cr-health-stat-k">${esc(tr('今日积分'))}</span>
                  <span class="cr-health-stat-v">${esc(vm.todayCostText)}</span>
                  <span class="cr-health-stat-avg">${esc(tr('昨日'))} ${esc(vm.yesterdayCostText)} · ${esc(costDelta.text)}</span>
                </div>
              </div>
              <div class="cr-health-footnote">${esc(vm.card2Footnote)}</div>
            </section>`}

            <!-- Card 3: Efficiency / Recognition Score + Token Composition -->
            ${hideCard('cardScore') ? '' : `<section class="cr-health-card">
              <button type="button" class="cr-health-card-kicker" onclick="${vm.scoreAction}">
                <span>${esc(vm.scoreTitle)}</span>${chevronSvg()}
              </button>
              <div class="cr-health-card-main">
                <div class="cr-health-card-metrics">
                  <div class="cr-health-hero-num">
                    <span class="cr-health-hero-val">${esc(vm.scoreStatusText)}</span>
                    <span class="cr-health-hero-tag">${esc(vm.scoreValue)}</span>
                  </div>
                  <div class="cr-health-sub-block">
                    <div class="cr-health-sub-kicker">${esc(vm.scoreSubKicker)}</div>
                    <div class="cr-health-sub-val">${esc(vm.scoreSubVal)}</div>
                  </div>
                  ${stackBarHtml}
                </div>
                <div class="cr-health-visual">
                  ${segmentedScoreRingSvg(vm.scorePct)}
                </div>
              </div>
              <div class="cr-health-footnote">${esc(vm.scoreFootnote)}</div>
            </section>`}
          </div>
        </div>

        <aside class="cr-health-secondary">
          <div class="cr-health-side-head">
            <h3 class="cr-health-side-title">${esc(tr('深度洞察'))}</h3>
            <button type="button" class="cr-health-side-link" onclick="${vm.distAction}">${esc(tr('查看明细'))}</button>
          </div>

          ${hideCard('sideInsight') ? '' : `<button type="button" class="cr-health-insight-card" onclick="${vm.stripAction}">
            <div class="cr-health-insight-text">
              <div class="cr-health-insight-title">${esc(vm.insightTitle)}</div>
              <div class="cr-health-insight-desc">${esc(vm.insightDesc)}</div>
            </div>
            <div class="cr-health-mini-chart" aria-hidden="true">${miniBarsHtml}</div>
          </button>

          <div class="cr-health-mini-grid">
            <section class="cr-health-mini-box">
              <div class="cr-health-mini-box-title">${esc(vm.miniBox1Title)}</div>
              ${vm.miniBox1Rows.map((r) => `
                <div class="cr-health-mini-kv">
                  <span class="cr-health-mini-kv-k">${esc(r.k)}</span>
                  <span class="cr-health-mini-kv-v">${esc(r.v)}</span>
                </div>`).join('')}
            </section>
            <section class="cr-health-mini-box">
              <div class="cr-health-mini-box-title">${esc(vm.miniBox2Title)}</div>
              ${vm.miniBox2Rows.map((r) => `
                <div class="cr-health-mini-kv">
                  <span class="cr-health-mini-kv-k">${esc(r.k)}</span>
                  <span class="cr-health-mini-kv-v">${esc(r.v)}</span>
                </div>`).join('')}
            </section>
          </div>`}

          ${hideCard('sideDaily') ? '' : `<section class="cr-health-feature-card">
            <div class="cr-health-feature-head">
              <div>
                <h4 class="cr-health-feature-title">${esc(tr('近期每日趋势'))}</h4>
                <p class="cr-health-feature-sub">${esc(tr('最近活跃日请求量、Token 与积分消耗'))}</p>
              </div>
              <span class="cr-health-status-tag">${esc(tr('实时统计'))}</span>
            </div>
            <div class="cr-health-daily-list">${dailyHtml}</div>
          </section>`}

          <button type="button" class="cr-health-action-pill" onclick="${vm.logsAction}">
            <span class="cr-health-action-pill-left">
              <span class="cr-health-action-pill-icon">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <rect x="2" y="2.5" width="12" height="11" rx="2.2" stroke="currentColor" stroke-width="1.5"/>
                  <path d="M5 9.5L7.2 7.2 9 8.8 11.5 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </span>
              <span>${esc(tr('展开完整统计报表与调用记录'))}</span>
            </span>
            ${chevronSvg()}
          </button>

          ${hideCard('sideDist') ? '' : `<section class="cr-health-dist-card">
            ${renderDistGroup(tr('常用模型 Top 5'), vm.modelRows, tr('暂无模型数据'), vm.distAction)}
            ${renderDistGroup(tr('客户端来源'), vm.sourceRows, tr('暂无客户端数据'), vm.sourceAction)}
            ${extraDistHtml}
          </section>`}
        </aside>
      </div>`;
  }

  const SKELETON_HTML = `
    <div class="cr-bento-skeleton" aria-hidden="true">
      <div class="cr-bento-skeleton-pills">
        <span class="cr-bento-skeleton-pill"></span>
        <span class="cr-bento-skeleton-pill"></span>
        <span class="cr-bento-skeleton-pill"></span>
        <span class="cr-bento-skeleton-pill"></span>
      </div>
      <div class="cr-bento-skeleton-grid">
        <div class="cr-bento-skeleton-col">
          <div class="cr-bento-skeleton-card cr-bento-skeleton-card--hero"></div>
          <div class="cr-bento-skeleton-card cr-bento-skeleton-card--tall"></div>
          <div class="cr-bento-skeleton-card cr-bento-skeleton-card--short"></div>
        </div>
        <div class="cr-bento-skeleton-col">
          <div class="cr-bento-skeleton-card cr-bento-skeleton-card--short"></div>
          <div class="cr-bento-skeleton-card cr-bento-skeleton-card--tall"></div>
          <div class="cr-bento-skeleton-card cr-bento-skeleton-card--hero"></div>
        </div>
      </div>
    </div>`;

  function hostIdFor(kind) {
    return kind === 'admin' ? 'adminStatsBentoDesktop' : 'statsBentoDesktop';
  }

  function prefersReducedMotion() {
    return typeof global.matchMedia === 'function' && global.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  const numberFormatCache = new Map();
  function animateNumberText(el) {
    if (!el || el.dataset.crCounting === '1') return;
    const finalText = el.textContent || '';
    const tokens = [];
    const pattern = /-?\d[\d,]*(?:\.\d+)?/g;
    let match;
    while ((match = pattern.exec(finalText))) {
      const raw = match[0];
      const target = parseFloat(raw.replace(/,/g, ''));
      if (!Number.isFinite(target) || target === 0) continue;
      const decimals = raw.includes('.') ? raw.split('.')[1].length : 0;
      tokens.push({
        start: match.index,
        end: match.index + raw.length,
        raw,
        target,
        decimals,
        grouped: raw.includes(',')
      });
    }
    if (!tokens.length) return;
    el.dataset.crCounting = '1';
    const duration = 760;
    const startAt = performance.now();
    const ease = (t) => 1 - Math.pow(1 - t, 3);
    const format = (value, token) => {
      const fixed = value.toFixed(token.decimals);
      if (!token.grouped) return fixed;
      let nf = numberFormatCache.get(token.decimals);
      if (!nf) {
        nf = new Intl.NumberFormat('en-US', { minimumFractionDigits: token.decimals, maximumFractionDigits: token.decimals });
        numberFormatCache.set(token.decimals, nf);
      }
      return nf.format(Number(fixed));
    };
    let lastText = finalText;
    const tick = (now) => {
      if (!el.isConnected) return;
      const progress = Math.min(1, (now - startAt) / duration);
      const eased = ease(progress);
      if (progress >= 1) {
        el.textContent = finalText;
        el.dataset.crCounting = '';
        return;
      }
      let cursor = 0;
      let nextText = '';
      tokens.forEach((token) => {
        nextText += finalText.slice(cursor, token.start);
        nextText += format(token.target * eased, token);
        cursor = token.end;
      });
      nextText += finalText.slice(cursor);
      if (nextText !== lastText) {
        el.textContent = nextText;
        lastText = nextText;
      }
      global.requestAnimationFrame ? global.requestAnimationFrame(tick) : global.setTimeout(() => tick(performance.now()), 16);
    };
    global.requestAnimationFrame ? global.requestAnimationFrame(tick) : global.setTimeout(() => tick(performance.now()), 16);
  }

  function applyTopDownReveal(root, selector, options = {}) {
    if (!root) return;
    const nodes = Array.from(root.querySelectorAll(selector));
    if (!nodes.length) return;
    const step = options.step == null ? 65 : options.step;
    const initial = options.initial == null ? 0 : options.initial;
    const max = options.max == null ? 1000 : options.max;
    const prop = options.prop || '--cr-delay';
    if (options.domOrder) {
      // 刚插入的子树尚未布局：按 DOM 文档顺序分配延迟，避免 getBoundingClientRect 强制同步布局。
      nodes.forEach((el, order) => {
        el.style.setProperty(prop, `${Math.min(max, initial + order * step)}ms`);
      });
      return;
    }
    const metrics = nodes.map((el, index) => {
      const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { top: 0, left: 0 };
      return { el, index, top: rect.top, left: rect.left };
    });
    metrics.sort((a, b) => {
      if (Math.abs(a.top - b.top) > 2) return a.top - b.top;
      if (Math.abs(a.left - b.left) > 2) return a.left - b.left;
      return a.index - b.index;
    });
    metrics.forEach((item, order) => {
      item.el.style.setProperty(prop, `${Math.min(max, initial + order * step)}ms`);
    });
  }

  function animateSkeletonRoot(root) {
    if (!root) return;
    const rect = typeof root.getBoundingClientRect === 'function' ? root.getBoundingClientRect() : { width: 0, height: 0 };
    if (!(rect.width > 0 && rect.height > 0)) {
      if (root._crSkeletonObserver || typeof MutationObserver === 'undefined') return;
      const page = root.closest('.page');
      if (!page) return;
      const observer = new MutationObserver(() => {
        if (!root.isConnected) { observer.disconnect(); root._crSkeletonObserver = null; return; }
        const visible = typeof root.getBoundingClientRect === 'function' ? root.getBoundingClientRect() : { width: 0, height: 0 };
        if (!(visible.width > 0 && visible.height > 0)) return;
        observer.disconnect();
        root._crSkeletonObserver = null;
        animateSkeletonRoot(root);
      });
      observer.observe(page, { attributes: true, attributeFilter: ['class', 'style'] });
      root._crSkeletonObserver = observer;
      return;
    }
    const wasReady = root.classList.contains('cr-skeleton-ready');
    if (wasReady) root.classList.remove('cr-skeleton-ready');
    applyTopDownReveal(root, '.cr-bento-skeleton-pill, .cr-bento-skeleton-card', { step: 58, max: 640 });
    if (wasReady) void root.offsetWidth;
    root.classList.add('cr-skeleton-ready');
  }

  function setupSkeletonReveal() {
    if (typeof document === 'undefined') return;
    document.querySelectorAll('.cr-bento-skeleton').forEach(animateSkeletonRoot);
  }

  function animateBentoNumbers(root) {
    if (!root || prefersReducedMotion()) return;
    const selectors = [
      '.cr-health-pill-val',
      '.cr-health-ring-val',
      '.cr-health-hero-val',
      '.cr-health-stat-v',
      '.cr-health-sub-val',
      '.cr-health-daily-reqs',
      '.cr-health-daily-tok',
      '.cr-health-daily-cost',
      '.cr-health-dist-val',
      '.cr-health-delta-badge',
      '.cr-health-stat-avg'
    ].join(',');
    root.querySelectorAll(selectors).forEach((el) => {
      if (el.closest('.cr-bento-skeleton')) return;
      animateNumberText(el);
    });
  }

  function setContainerHtml(id, html, options = {}) {
    const el = document.getElementById(id);
    if (!el) return;
    if (typeof global.setHTML === 'function') {
      global.setHTML(el, html);
    } else {
      el.innerHTML = html;
    }
    el.removeAttribute('aria-busy');
    el.classList.remove('cr-bento-skeleton-host');
    const animate = options.animate !== false && !prefersReducedMotion();
    if (animate) {
      applyTopDownReveal(
        el,
        '.cr-health-pill, .cr-health-section-head, .cr-health-side-head, .cr-health-glow-stack > .cr-health-card, .cr-health-secondary > *',
        { step: 68, max: 920, domOrder: true }
      );
      const replayEnter = el.classList.contains('cr-bento-enter');
      if (replayEnter) el.classList.remove('cr-bento-enter');
      // force reflow so staggered entrance animations replay on every fresh render
      if (replayEnter) void el.offsetWidth;
      el.classList.add('cr-bento-enter');
      if (el._crEnterTimer) global.clearTimeout(el._crEnterTimer);
      el._crEnterTimer = global.setTimeout(() => el.classList.remove('cr-bento-enter'), 1600);
      if (global.requestAnimationFrame) global.requestAnimationFrame(() => animateBentoNumbers(el));
      else global.setTimeout(() => animateBentoNumbers(el), 16);
    } else if (options.animate === false) {
      el.classList.remove('cr-bento-enter');
    }
    if (el.querySelector('.cr-health-pills')) document.dispatchEvent(new CustomEvent('crewrouter:glass-content', { detail: { roots: [el] } }));
  }

  function showLoading(kind) {
    if (typeof document === 'undefined') return;
    const el = document.getElementById(hostIdFor(kind));
    if (!el) return;
    el.classList.remove('cr-bento-enter');
    el.classList.add('cr-bento-skeleton-host');
    el.setAttribute('aria-busy', 'true');
    if (typeof global.setHTML === 'function') global.setHTML(el, SKELETON_HTML);
    else el.innerHTML = SKELETON_HTML;
    const schedule = () => setupSkeletonReveal();
    if (global.requestAnimationFrame) global.requestAnimationFrame(schedule);
    else global.setTimeout(schedule, 0);
  }

  function renderError(kind, message) {
    if (typeof document === 'undefined') return;
    const el = document.getElementById(hostIdFor(kind));
    if (!el) return;
    el.classList.remove('cr-bento-enter');
    el.removeAttribute('aria-busy');
    const retry = kind === 'admin' ? 'adminApp.loadStats()' : 'app.loadStats()';
    const text = message || tr('加载统计数据失败');
    const html = `
      <div class="cr-bento-error" role="alert">
        <div class="cr-bento-error-icon" aria-hidden="true">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.8"/><path d="M12 7.5v5.2M12 16.2v.2" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
        </div>
        <div class="cr-bento-error-title">${esc(tr('统计信息暂时不可用'))}</div>
        <div class="cr-bento-error-desc">${esc(text)}</div>
        <button type="button" class="cr-bento-error-retry" onclick="${retry}">${esc(tr('重新加载'))}</button>
      </div>`;
    if (typeof global.setHTML === 'function') global.setHTML(el, html);
    else el.innerHTML = html;
  }

  function computeDeltaSummary(todayReqs, yesterdayReqs, totalReqs, avgDailyReqs, scoreLabel, scoreValue) {
    if (yesterdayReqs > 0) {
      const diffPct = ((todayReqs - yesterdayReqs) / yesterdayReqs) * 100;
      const dir = diffPct >= 0 ? tr('较昨日增长') : tr('较昨日回落');
      return `${tr('今日请求')}${dir} ${Math.abs(diffPct).toFixed(1)}%，${scoreLabel} ${scoreValue}。`;
    }
    if (todayReqs > 0) {
      return `${tr('今日已累计')} ${todayReqs.toLocaleString()} ${tr('次请求')}，${scoreLabel} ${scoreValue}。`;
    }
    return `${tr('当前周期共')} ${totalReqs.toLocaleString()} ${tr('次请求')}（${tr('日均')} ${avgDailyReqs.toLocaleString()} ${tr('次')}）。`;
  }

  function buildWowRows(daily) {
    if (daily.length >= 14) {
      const sorted = [...daily].sort((a, b) => String(a.date).localeCompare(String(b.date)));
      const recent7 = sorted.slice(-7);
      const prev7 = sorted.slice(-14, -7);
      const r7Req = recent7.reduce((s, r) => s + parseInt(r.requests || 0, 10), 0);
      const p7Req = prev7.reduce((s, r) => s + parseInt(r.requests || 0, 10), 0);
      const r7Cost = recent7.reduce((s, r) => s + parseFloat(r.cost || 0), 0);
      const p7Cost = prev7.reduce((s, r) => s + parseFloat(r.cost || 0), 0);
      return [
        { k: tr('近7日请求'), v: `${fmtBig(r7Req)} (${formatDelta(r7Req, p7Req).text})` },
        { k: tr('近7日积分'), v: `${r7Cost.toFixed(2)} (${formatDelta(r7Cost, p7Cost).text})` },
        { k: tr('前7日请求'), v: `${fmtBig(p7Req)} ${tr('次')}` }
      ];
    }
    const sortedDesc = [...daily].sort((a, b) => String(b.date).localeCompare(String(a.date)));
    const peakDay = sortedDesc.reduce((best, cur) => (parseInt(cur.requests || 0, 10) > parseInt(best.requests || 0, 10) ? cur : best), sortedDesc[0] || {});
    return [
      { k: tr('统计天数'), v: `${daily.length} ${tr('天')}` },
      { k: tr('单日峰值'), v: peakDay && peakDay.date ? `${String(peakDay.date).slice(5)} · ${fmtBig(peakDay.requests)}` : '-' },
      { k: tr('活跃日均'), v: `${fmtBig(Math.round(daily.reduce((s, r) => s + parseInt(r.requests || 0, 10), 0) / (daily.length || 1)))} ${tr('次')}` }
    ];
  }

  function renderUser(data, appCtx, options = {}) {
    const page = document.getElementById('statsPage');
    const host = document.getElementById('statsBentoDesktop');
    if (!page || !host || !data) return;
    _lastRenderCtx.userStats = { data, appCtx };
    const prefs = loadDesktopPrefs('userStats');
    page.classList.add('cr-bento-enabled');
    ensureUserFilterToggle(page);

    const s = data.summary || {};
    const totalReqs = parseInt(s.total_requests || 0, 10);
    const totalTokens = parseInt(s.total_tokens || 0, 10);
    const totalPrompt = parseInt(s.total_prompt_tokens || 0, 10);
    const totalCompletion = parseInt(s.total_completion_tokens || 0, 10);
    const totalCached = parseInt(s.total_cached_tokens || 0, 10);
    const totalCost = parseFloat(s.total_cost || 0);
    const avgLatency = parseFloat(s.avg_latency || 0);
    const daily = Array.isArray(data.daily) ? data.daily : [];
    const days = daily.length || 1;
    const avgDailyReqs = Math.round(totalReqs / days);
    const avgDailyTokens = Math.round(totalTokens / days);

    const todayStr = shanghaiDateStr(0);
    const yesterdayStr = shanghaiDateStr(-1);
    const todayData = daily.find((r) => r.date === todayStr);
    const yesterdayData = daily.find((r) => r.date === yesterdayStr);
    const todayReqs = todayData ? parseInt(todayData.requests || 0, 10) : 0;
    const todayTokens = todayData ? parseInt(todayData.tokens || 0, 10) : 0;
    const todayCost = todayData ? parseFloat(todayData.cost || 0) : 0;
    const yesterdayReqs = yesterdayData ? parseInt(yesterdayData.requests || 0, 10) : 0;
    const yesterdayTokens = yesterdayData ? parseInt(yesterdayData.tokens || 0, 10) : 0;
    const yesterdayCost = yesterdayData ? parseFloat(yesterdayData.cost || 0) : 0;

    const idRate = parseFloat(s.identified_rate != null ? s.identified_rate : (data.sourceSummary?.identified_rate || 0)) * 100;
    const useCache = totalPrompt > 0 || totalCached > 0;
    const scoreTitle = useCache ? tr('Prompt 缓存命中') : tr('客户端识别率');
    const scorePct = useCache ? (totalPrompt > 0 ? (totalCached / totalPrompt) * 100 : 0) : idRate;
    const scoreValue = `${scorePct.toFixed(1)}%`;
    const scoreStatusText = scorePct >= 60 ? tr('高效') : (scorePct >= 30 ? tr('良好') : tr('待提升'));

    // Token composition segments
    const uncachedPrompt = Math.max(0, totalPrompt - totalCached);
    const compTotal = uncachedPrompt + totalCached + totalCompletion;
    const stackSegments = compTotal > 0 ? [
      { label: tr('缓存命中'), pct: (totalCached / compTotal) * 100, color: '#22c55e' },
      { label: tr('常规输入'), pct: (uncachedPrompt / compTotal) * 100, color: '#0ea5e9' },
      { label: tr('模型输出'), pct: (totalCompletion / compTotal) * 100, color: '#8b5cf6' }
    ].filter((seg) => seg.pct >= 0.5) : [];

    // 24h Hourly data
    const hourlyList = Array.isArray(data.hourly) ? data.hourly : [];
    const hourMap = {};
    hourlyList.forEach((h) => {
      hourMap[parseInt(h.hour, 10)] = parseInt(h.requests || 0, 10);
    });
    const nowHour = shanghaiHourNow();
    const hourSlots = Array.from({ length: 12 }, (_, idx) => {
      const hr = (nowHour - 11 + idx + 24) % 24;
      return { hr, reqs: hourMap[hr] || 0 };
    });
    const maxHourReq = Math.max(...hourSlots.map((x) => x.reqs), 1);
    const peakHourSlot = hourSlots.reduce((best, cur) => (cur.reqs > best.reqs ? cur : best), { hr: nowHour, reqs: 0 });
    const miniBars = hourSlots.map((x) => ({
      reqs: x.reqs,
      pct: (x.reqs / maxHourReq) * 100,
      isPeak: x.reqs > 0 && x.hr === peakHourSlot.hr,
      title: `${x.hr}:00 · ${x.reqs.toLocaleString()} ${tr('次')}`
    }));

    const top3Hours = [...hourlyList]
      .sort((a, b) => parseInt(b.requests || 0, 10) - parseInt(a.requests || 0, 10))
      .slice(0, 3)
      .map((h) => ({
        k: `${parseInt(h.hour, 10)}:00 - ${parseInt(h.hour, 10) + 1}:00`,
        v: `${parseInt(h.requests || 0, 10).toLocaleString()} ${tr('次')}`
      }));

    const recentDaily = [...daily]
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      .slice(0, 7);
    const maxDayReq = Math.max(...recentDaily.map((r) => parseInt(r.requests || 0, 10)), 1);
    const dailyRows = recentDaily.map((r) => {
      const reqs = parseInt(r.requests || 0, 10);
      const toks = parseInt(r.tokens || 0, 10);
      const cst = parseFloat(r.cost || 0);
      return {
        date: r.date,
        isToday: r.date === todayStr,
        dayLabel: formatDayLabel(r.date, todayStr, yesterdayStr),
        requests: reqs,
        pct: (reqs / maxDayReq) * 100,
        rightText: fmtBig(toks),
        costText: `${cst.toFixed(2)}`
      };
    });

    const sparkValues = [...recentDaily].reverse().map((r) => parseInt(r.requests || 0, 10));

    const modelRows = (Array.isArray(data.byModel) ? data.byModel : [])
      .filter((m) => parseInt(m.requests || 0, 10) > 0)
      .slice(0, 5)
      .map((m) => {
        const reqs = parseInt(m.requests || 0, 10);
        const toks = parseInt(m.tokens || 0, 10);
        const pct = totalReqs > 0 ? ((reqs / totalReqs) * 100).toFixed(1) : '0.0';
        return {
          name: m.model_name || tr('(已删除)'),
          iconHtml: window.ModelIcon?.modelDisplayHtml?.(m, m.model_name || tr('(已删除)'), {
            className: 'model-inline-icon',
            escape: esc
          }) || '',
          requests: reqs,
          valText: `${reqs.toLocaleString()} (${pct}%) · ${fmtBig(toks)}`
        };
      });

    const sourceRows = (Array.isArray(data.bySource) ? data.bySource : [])
      .filter((src) => parseInt(src.requests || 0, 10) > 0)
      .slice(0, 4)
      .map((src) => {
        const meta = appCtx && typeof appCtx._usageRequestSourceMeta === 'function'
          ? appCtx._usageRequestSourceMeta(src.request_source)
          : { label: src.request_source || tr('未知'), color: '' };
        const reqs = parseInt(src.requests || 0, 10);
        const pct = totalReqs > 0 ? ((reqs / totalReqs) * 100).toFixed(1) : '0.0';
        const sid = String(src.request_source || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '');
        return {
          name: meta.label || src.request_source,
          requests: reqs,
          color: meta.color || '',
          valText: `${reqs.toLocaleString()} · ${pct}%`,
          onClick: sid ? `app.filterStatsBySource('${sid}')` : ''
        };
      });

    const apiKeyRows = (Array.isArray(data.byApiKey) ? data.byApiKey : [])
      .filter((k) => parseInt(k.requests || 0, 10) > 0)
      .slice(0, 3)
      .map((k) => {
        const reqs = parseInt(k.requests || 0, 10);
        const pct = totalReqs > 0 ? ((reqs / totalReqs) * 100).toFixed(1) : '0.0';
        return {
          name: k.key_name || k.name || tr('未命名密钥'),
          requests: reqs,
          valText: `${reqs.toLocaleString()} · ${pct}%`,
          onClick: "app.switchStatsTab('apikey')"
        };
      });

    const topModel = modelRows[0];
    const avgTokPerReq = totalReqs > 0 ? Math.round(totalTokens / totalReqs) : 0;

    const reqTargetUser = prefs.goalMode === 'custom' ? prefs.dailyReqGoal : avgDailyReqs;
    const tokTargetUser = prefs.goalMode === 'custom' ? prefs.dailyTokGoalK * 1000 : avgDailyTokens;

    setContainerHtml('statsBentoDesktop', renderEditorialHtml({
      prefKey: 'userStats',
      prefs,
      dailyAction: "app.switchStatsTab('daily')",
      stripAction: "app.switchStatsTab('hourly')",
      distAction: "app.switchStatsTab('model')",
      sourceAction: "app.switchStatsTab('source')",
      scoreAction: "app.switchStatsTab('daily')",
      logsAction: "app.switchStatsTab('logs')",
      extraDistAction: "app.switchStatsTab('apikey')",
      scoreTitle,
      scorePillLabel: useCache ? tr('缓存命中') : tr('识别率'),
      scoreValue,
      scorePct,
      scoreStatusText,
      scoreSubKicker: useCache ? tr('缓存命中 / 输入总量') : tr('活跃客户端种类'),
      scoreSubVal: useCache ? `${fmtBig(totalCached)} / ${fmtBig(totalPrompt)}` : `${parseInt(s.active_sources || 0, 10)} ${tr('种')}`,
      scoreFootnote: useCache
        ? `${tr('累计节省输入 Token')} ${fmtBig(totalCached)}（${tr('输入')} ${fmtBig(totalPrompt)} / ${tr('输出')} ${fmtBig(totalCompletion)}）。`
        : `${tr('已识别')} ${parseInt(s.active_sources || 0, 10)} ${tr('类客户端调用来源')}。`,
      stackSegments,
      pill3Label: tr('平均延迟'),
      pill3Val: `${Math.round(avgLatency)} ms`,
      pill4Label: tr('总 Token'),
      pill4Val: fmtBig(totalTokens),
      ringOuterPct: reqTargetUser > 0 ? (todayReqs / reqTargetUser) * 100 : (todayReqs > 0 ? 100 : 0),
      ringMidPct: tokTargetUser > 0 ? (todayTokens / tokTargetUser) * 100 : (todayTokens > 0 ? 100 : 0),
      ringInnerPct: scorePct,
      todayReqs,
      yesterdayReqs,
      avgDailyReqs,
      todayTokens,
      avgDailyTokens,
      yesterdayTokens,
      totalReqs,
      totalTokens,
      tokenDetailSub: `${tr('输入')} ${fmtBig(totalPrompt)} · ${tr('输出')} ${fmtBig(totalCompletion)}`,
      totalCostText: `${totalCost.toFixed(2)} ${tr('积分')}`,
      avgDailyCostText: `${(totalCost / days).toFixed(4)} ${tr('积分')}`,
      todayCostNum: todayCost,
      yesterdayCostNum: yesterdayCost,
      todayCostText: `${todayCost.toFixed(3)}`,
      yesterdayCostText: `${yesterdayCost.toFixed(3)}`,
      cell4Kicker: tr('单次请求均值'),
      cell4Val: `${fmtBig(avgTokPerReq)} Tok`,
      cell4Sub: `${tr('平均延迟')} ${Math.round(avgLatency)} ms`,
      heroSummary: computeDeltaSummary(todayReqs, yesterdayReqs, totalReqs, avgDailyReqs, scoreTitle, scoreValue),
      card1Footnote: `${tr('当前周期共活跃')} ${days} ${tr('天')}，${tr('累计节省缓存 Token')} ${fmtBig(totalCached)}。`,
      card2Kicker: tr('今日与昨日对比 · 实时脉冲'),
      card2HeroVal: `${Math.round(avgLatency)} ms`,
      card2HeroTag: tr('平均延迟'),
      card2RangeKicker: tr('活跃客户端识别率'),
      card2RangeVal: `${idRate.toFixed(1)}% · ${parseInt(s.active_sources || 0, 10)} ${tr('种')}`,
      card2Footnote: topModel
        ? `${tr('主力模型为')} ${topModel.name}（${topModel.valText}）。`
        : tr('当前时间范围内暂无模型调用记录。'),
      sparkValues,
      insightTitle: tr('24 小时时段脉冲'),
      insightDesc: peakHourSlot.reqs > 0
        ? `${tr('近期峰值出现在')} ${peakHourSlot.hr}:00（${peakHourSlot.reqs.toLocaleString()} ${tr('次请求')}），${tr('点击查看分时详情')}。`
        : tr('展示最近 12 个小时的请求分布节律，点击查看完整 24 小时统计。'),
      miniBars,
      miniBox1Title: tr('高峰时段 Top 3'),
      miniBox1Rows: top3Hours.length ? top3Hours : [{ k: tr('暂无时段数据'), v: '-' }],
      miniBox2Title: tr('周期环比与峰值'),
      miniBox2Rows: buildWowRows(daily),
      dailyRows,
      modelRows,
      sourceRows,
      extraDistTitle: tr('常用 API Key Top 3'),
      extraDistGroup: apiKeyRows.length ? apiKeyRows : null,
      extraDistEmpty: tr('暂无密钥数据')
    }), { animate: options.animate !== false });
  }

  function renderAdmin(statsData, ctx, options = {}) {
    const page = document.getElementById('adminStatsPage');
    const host = document.getElementById('adminStatsBentoDesktop');
    if (!page || !host || !statsData) return;
    _lastRenderCtx.adminStats = { statsData, ctx };
    const prefs = loadDesktopPrefs('adminStats');
    page.classList.add('cr-bento-enabled');

    const daily = Array.isArray(statsData.daily) ? statsData.daily : [];
    const totalReqs = daily.reduce((sum, d) => sum + parseInt(d.requests || 0, 10), 0);
    const totalTokens = daily.reduce((sum, d) => sum + parseInt(d.tokens || 0, 10), 0);
    const totalCost = daily.reduce((sum, d) => sum + parseFloat(d.cost || 0), 0);
    const days = daily.length || 1;
    const avgDailyReqs = Math.round(totalReqs / days);
    const avgDailyTokens = Math.round(totalTokens / days);
    const activeModels = Array.isArray(statsData.byModel) ? statsData.byModel.length : 0;
    const activeProviders = Array.isArray(statsData.byProvider) ? statsData.byProvider.length : 0;

    const ss = statsData.sourceSummary || {};
    const idRate = Number(ss.identified_rate || 0) * 100;
    const scoreStatusText = idRate >= 80 ? tr('极佳') : (idRate >= 50 ? tr('良好') : tr('待完善'));

    const knownReqs = parseInt(ss.known_requests || 0, 10);
    const unknownReqs = parseInt(ss.unknown_requests || 0, 10);
    const sourceTotal = knownReqs + unknownReqs;
    const stackSegments = sourceTotal > 0 ? [
      { label: tr('已识别客户端'), pct: (knownReqs / sourceTotal) * 100, color: '#22c55e' },
      { label: tr('未知/其他'), pct: (unknownReqs / sourceTotal) * 100, color: '#94a3b8' }
    ].filter((seg) => seg.pct >= 0.5) : [];

    const todayStr = shanghaiDateStr(0);
    const yesterdayStr = shanghaiDateStr(-1);
    const todayData = daily.find((r) => r.date === todayStr);
    const yesterdayData = daily.find((r) => r.date === yesterdayStr);
    const todayReqs = todayData ? parseInt(todayData.requests || 0, 10) : 0;
    const todayTokens = todayData ? parseInt(todayData.tokens || 0, 10) : 0;
    const todayCost = todayData ? parseFloat(todayData.cost || 0) : 0;
    const yesterdayReqs = yesterdayData ? parseInt(yesterdayData.requests || 0, 10) : 0;
    const yesterdayTokens = yesterdayData ? parseInt(yesterdayData.tokens || 0, 10) : 0;
    const yesterdayCost = yesterdayData ? parseFloat(yesterdayData.cost || 0) : 0;

    const providers = (Array.isArray(statsData.byProvider) ? statsData.byProvider : [])
      .filter((p) => parseInt(p.requests || 0, 10) > 0)
      .slice(0, 10);
    const maxProvReq = Math.max(...providers.map((p) => parseInt(p.requests || 0, 10)), 1);
    const topProvider = providers[0];
    const miniBars = providers.map((p, idx) => {
      const reqs = parseInt(p.requests || 0, 10);
      const name = p.provider_name || p.name || tr('供应商');
      return {
        reqs,
        pct: (reqs / maxProvReq) * 100,
        isPeak: idx === 0,
        title: `${name} · ${reqs.toLocaleString()} ${tr('次')}`
      };
    });

    const top3Providers = providers.slice(0, 3).map((p) => {
      const reqs = parseInt(p.requests || 0, 10);
      const pct = totalReqs > 0 ? ((reqs / totalReqs) * 100).toFixed(1) : '0.0';
      return {
        k: p.provider_name || p.name || tr('供应商'),
        v: `${fmtBig(reqs)} (${pct}%)`
      };
    });

    const providerRows = providers.slice(0, 4).map((p) => {
      const reqs = parseInt(p.requests || 0, 10);
      const pct = totalReqs > 0 ? ((reqs / totalReqs) * 100).toFixed(1) : '0.0';
      return {
        name: p.provider_name || p.name || tr('供应商'),
        requests: reqs,
        valText: `${reqs.toLocaleString()} · ${pct}%`,
        onClick: "adminApp.switchStatsTab('providers')"
      };
    });

    const recentDaily = [...daily]
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      .slice(0, 7);
    const maxDayReq = Math.max(...recentDaily.map((r) => parseInt(r.requests || 0, 10)), 1);
    const dailyRows = recentDaily.map((r) => {
      const reqs = parseInt(r.requests || 0, 10);
      const toks = parseInt(r.tokens || 0, 10);
      const cst = parseFloat(r.cost || 0);
      return {
        date: r.date,
        dayLabel: formatDayLabel(r.date, todayStr, yesterdayStr),
        requests: reqs,
        pct: (reqs / maxDayReq) * 100,
        rightText: fmtBig(toks),
        costText: `${cst.toFixed(1)}`
      };
    });

    const sparkValues = [...recentDaily].reverse().map((r) => parseInt(r.requests || 0, 10));

    const modelRows = (Array.isArray(statsData.byModel) ? statsData.byModel : [])
      .filter((m) => parseInt(m.requests || 0, 10) > 0)
      .slice(0, 5)
      .map((m) => {
        const reqs = parseInt(m.requests || 0, 10);
        const toks = parseInt(m.tokens || 0, 10);
        const pct = totalReqs > 0 ? ((reqs / totalReqs) * 100).toFixed(1) : '0.0';
        return {
          name: m.model_name || m.name || tr('(已删除)'),
          iconHtml: window.ModelIcon?.modelDisplayHtml?.(m, m.model_name || m.name || tr('(已删除)'), {
            className: 'model-inline-icon',
            escape: esc
          }) || '',
          requests: reqs,
          valText: `${reqs.toLocaleString()} (${pct}%) · ${fmtBig(toks)}`
        };
      });

    const sourceRows = (Array.isArray(statsData.bySource) ? statsData.bySource : [])
      .filter((src) => parseInt(src.requests || 0, 10) > 0)
      .slice(0, 4)
      .map((src) => {
        const meta = ctx && typeof ctx._usageRequestSourceMeta === 'function'
          ? ctx._usageRequestSourceMeta(src.request_source)
          : { label: src.request_source || tr('未知'), color: '' };
        const reqs = parseInt(src.requests || 0, 10);
        const pct = totalReqs > 0 ? ((reqs / totalReqs) * 100).toFixed(1) : '0.0';
        return {
          name: meta.label || src.request_source,
          requests: reqs,
          color: meta.color || '',
          valText: `${reqs.toLocaleString()} · ${pct}%`,
          onClick: "adminApp.switchStatsTab('clients')"
        };
      });

    const topModel = modelRows[0];
    const avgTokPerReq = totalReqs > 0 ? Math.round(totalTokens / totalReqs) : 0;

    const reqTargetAdmin = prefs.goalMode === 'custom' ? prefs.dailyReqGoal : avgDailyReqs;
    const tokTargetAdmin = prefs.goalMode === 'custom' ? prefs.dailyTokGoalK * 1000 : avgDailyTokens;

    setContainerHtml('adminStatsBentoDesktop', renderEditorialHtml({
      prefKey: 'adminStats',
      prefs,
      dailyAction: "adminApp.switchStatsTab('daily')",
      stripAction: "adminApp.switchStatsTab('providers')",
      distAction: "adminApp.switchStatsTab('models')",
      sourceAction: "adminApp.switchStatsTab('clients')",
      scoreAction: "adminApp.switchStatsTab('clients')",
      logsAction: "adminApp.switchStatsTab('logs')",
      extraDistAction: "adminApp.switchStatsTab('providers')",
      scoreTitle: tr('客户端识别率'),
      scorePillLabel: tr('识别率'),
      scoreValue: `${idRate.toFixed(1)}%`,
      scorePct: idRate,
      scoreStatusText,
      scoreSubKicker: tr('已识别 / 总请求'),
      scoreSubVal: `${knownReqs.toLocaleString()} / ${(ss.total_requests || 0).toLocaleString()}`,
      scoreFootnote: `${tr('活跃识别客户端类型共')} ${ss.active_sources || 0} ${tr('种')}，${tr('未知请求')} ${unknownReqs.toLocaleString()} ${tr('次')}。`,
      stackSegments,
      pill3Label: tr('活跃模型'),
      pill3Val: `${activeModels} ${tr('个')}`,
      pill4Label: tr('总 Token'),
      pill4Val: fmtBig(totalTokens),
      ringOuterPct: reqTargetAdmin > 0 ? (todayReqs / reqTargetAdmin) * 100 : (todayReqs > 0 ? 100 : 0),
      ringMidPct: tokTargetAdmin > 0 ? (todayTokens / tokTargetAdmin) * 100 : (todayTokens > 0 ? 100 : 0),
      ringInnerPct: idRate,
      todayReqs,
      yesterdayReqs,
      avgDailyReqs,
      todayTokens,
      avgDailyTokens,
      yesterdayTokens,
      totalReqs,
      totalTokens,
      tokenDetailSub: `${tr('日均')} ${fmtBig(avgDailyTokens)}`,
      totalCostText: `${totalCost.toFixed(2)} ${tr('积分')}`,
      avgDailyCostText: `${(totalCost / days).toFixed(2)} ${tr('积分')}`,
      todayCostNum: todayCost,
      yesterdayCostNum: yesterdayCost,
      todayCostText: `${todayCost.toFixed(2)}`,
      yesterdayCostText: `${yesterdayCost.toFixed(2)}`,
      cell4Kicker: tr('活跃模型与供应商'),
      cell4Val: `${activeModels} / ${activeProviders}`,
      cell4Sub: `${tr('均消耗')} ${fmtBig(avgTokPerReq)} ${t('Tok/次')}`,
      heroSummary: computeDeltaSummary(todayReqs, yesterdayReqs, totalReqs, avgDailyReqs, tr('客户端识别率'), `${idRate.toFixed(1)}%`),
      card1Footnote: `${tr('全站累计活跃')} ${days} ${tr('天')}，${tr('覆盖')} ${activeModels} ${tr('个模型与')} ${activeProviders} ${tr('个供应商')}。`,
      card2Kicker: tr('今日与昨日对比 · 路由负载'),
      card2HeroVal: `${activeModels} ${tr('模型')}`,
      card2HeroTag: `${activeProviders} ${tr('活跃供应商')}`,
      card2RangeKicker: tr('单次请求均值'),
      card2RangeVal: `${fmtBig(avgTokPerReq)} ${t('Token/次')}`,
      card2Footnote: topModel
        ? `${tr('当前调用主力为')} ${topModel.name}（${topModel.valText}）。`
        : tr('当前时间范围内暂无模型调用记录。'),
      sparkValues,
      insightTitle: tr('供应商流量分布'),
      insightDesc: topProvider
        ? `${tr('主力供应商')} ${topProvider.provider_name || topProvider.name} ${tr('承担')} ${parseInt(topProvider.requests || 0, 10).toLocaleString()} ${tr('次请求')}。`
        : tr('展示各上游供应商请求占比，点击查看供应商详情。'),
      miniBars,
      miniBox1Title: tr('主力供应商 Top 3'),
      miniBox1Rows: top3Providers.length ? top3Providers : [{ k: tr('暂无供应商数据'), v: '-' }],
      miniBox2Title: tr('周期环比与峰值'),
      miniBox2Rows: buildWowRows(daily),
      dailyRows,
      modelRows,
      sourceRows,
      extraDistTitle: tr('活跃供应商 Top 4'),
      extraDistGroup: providerRows.length ? providerRows : null,
      extraDistEmpty: tr('暂无供应商数据')
    }), { animate: options.animate !== false });
  }

  function renderPillsHtml(ariaLabel, items, customizeKey) {
    let list = items;
    if (customizeKey && items.some((it) => it.id)) {
      const prefs = loadDesktopPrefs(customizeKey);
      const map = Object.fromEntries(items.map((it) => [it.id, it]));
      list = prefs.pillOrder
        .filter((id) => map[id] && !prefs.hiddenPills.includes(id))
        .map((id) => map[id]);
    }
    const customizeBtn = customizeKey ? `
      <button type="button" class="cr-health-pill is-customize-btn" onclick="window.CrewRouterStatsBento.openCustomize('${customizeKey}')" title="${esc(tr('自定义显示与排序'))}">
        <span class="cr-health-pill-icon">
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
            <circle cx="5.5" cy="4.5" r="1.4" fill="currentColor"/>
            <circle cx="10.5" cy="8" r="1.4" fill="currentColor"/>
            <circle cx="6.5" cy="11.5" r="1.4" fill="currentColor"/>
          </svg>
        </span>
        <span class="cr-health-pill-meta">
          <span class="cr-health-pill-val">${esc(tr('自定义'))}</span>
        </span>
      </button>` : '';
    return `
      <nav class="cr-health-pills" aria-label="${esc(ariaLabel)}">
        ${list.map((it, idx) => {
          if (it.iconOnly) {
            return `
              <button type="button" class="cr-health-pill is-icon-only" style="--cr-i:${idx}" ${it.id ? `data-pill-id="${esc(it.id)}"` : ''} ${it.onClick ? `onclick="${esc(it.onClick)}"` : ''} title="${esc(it.title || '')}">
                <span class="cr-health-pill-icon">${it.icon}</span>
              </button>`;
          }
          return `
            <button type="button" class="cr-health-pill" style="--cr-i:${idx}" ${it.id ? `data-pill-id="${esc(it.id)}"` : ''} ${it.onClick ? `onclick="${esc(it.onClick)}"` : ''} title="${esc(it.title || '')}">
              <span class="cr-health-pill-icon">${it.icon}</span>
              <span class="cr-health-pill-meta">
                <span class="cr-health-pill-label">${esc(it.label)}</span>
                <span class="cr-health-pill-val">${esc(it.val)}</span>
              </span>
            </button>`;
        }).join('')}
        ${customizeBtn}
      </nav>`;
  }

  function renderUserModelLibraryPills(appCtx) {
    const host = document.getElementById('userModelLibraryPills');
    if (!host || !appCtx) return;
    ensureModelPillHost(host);
    _lastRenderCtx.userModelPills = { appCtx };
    const libData = appCtx._libraryData || {};
    const teams = Array.isArray(libData.teams) ? libData.teams : [];
    const providerIds = new Set();
    let countedModels = 0;
    teams.forEach((team) => {
      (team.providers || []).forEach((p) => {
        if (p.provider_id != null) providerIds.add(String(p.provider_id));
        countedModels += Number(p.model_count ?? p.visible_model_count ?? (p.models ? p.models.length : 0)) || 0;
      });
    });

    const totalModels = Number(libData.total_models ?? countedModels) || 0;
    const starredList = Array.isArray(libData.starred_models) ? libData.starred_models : [];
    const seriesList = Array.isArray(libData.available_series) ? libData.available_series : [];

    const keys = Array.isArray(appCtx._libraryKeys) ? appCtx._libraryKeys : [];
    const activeKey = typeof appCtx._getSelectedLibraryKey === 'function'
      ? (appCtx._getSelectedLibraryKey() || keys[0])
      : keys[0];
    const curGlobal = appCtx._libraryCurrentModel;
    const currentMatchesKey = curGlobal && activeKey
      && String(curGlobal.id) === String(activeKey.current_model_id || curGlobal.id);
    const curLabel = (activeKey && activeKey.current_model_name)
      || (currentMatchesKey ? (curGlobal.name || curGlobal.display_name) : '')
      || tr('未绑定');
    const shortCur = curLabel.length > 18 ? `${curLabel.slice(0, 17)}…` : curLabel;

    const testedStarred = starredList.filter((m) => m.test_ok === true || m.test_ok === false);
    const passedStarred = starredList.filter((m) => m.test_ok === true);
    const starredPassPct = testedStarred.length > 0
      ? Math.round((passedStarred.length / testedStarred.length) * 100)
      : (totalModels > 0 ? Math.min(100, Math.round((seriesList.length / Math.max(seriesList.length, 1)) * 100)) : 0);

    const keyLabel = activeKey
      ? String(activeKey.name || activeKey.label || activeKey.key_name || `#${activeKey.id || ''}`)
      : tr('未选择');
    const shortKeyLabel = keyLabel.length > 12 ? `${keyLabel.slice(0, 11)}…` : keyLabel;
    const isFilterActive = (v) => v !== undefined && v !== null && v !== '' && v !== 'all';
    const userActiveFilters = (isFilterActive(appCtx.librarySearch) ? 1 : 0)
      + ['libraryProviderFilter', 'librarySeriesFilter', 'libraryTestFilter', 'libraryProviderTagFilter', 'libraryTeamFilter']
        .filter((k) => isFilterActive(appCtx[k])).length;

    const pillItems = [
      {
        id: 'pulse',
        iconOnly: true,
        icon: pillPulseIcon(),
        title: tr('前往统计信息'),
        onClick: "app.navigateTo('stats')"
      },
      {
        id: 'available',
        icon: miniScoreRingSvg(starredPassPct, '#0ea5e9', seriesList.length || totalModels),
        label: tr('可用模型'),
        val: `${totalModels.toLocaleString()} ${tr('个')}${seriesList.length ? ` · ${seriesList.length} ${tr('系列')}` : ''}`,
        title: tr('全部可见模型与系列'),
        onClick: "document.getElementById('modelLibraryFilters')?.scrollIntoView({behavior:'smooth',block:'nearest'})"
      },
      {
        id: 'providerTeam',
        icon: threeRingsSvg(Math.min(100, providerIds.size * 12), Math.min(100, teams.length * 25), starredPassPct, 26),
        label: tr('供应商 · Team'),
        val: `${providerIds.size} ${tr('家')} · ${teams.length}`,
        title: tr('查看供应商额度'),
        onClick: "document.getElementById('providerQuotaSection')?.scrollIntoView({behavior:'smooth',block:'nearest'})"
      },
      {
        id: 'binding',
        icon: pillBoltIcon(),
        label: tr('当前绑定'),
        val: shortCur,
        title: curLabel,
        onClick: "document.getElementById('modelLibraryBindingBar')?.scrollIntoView({behavior:'smooth',block:'nearest'})"
      },
      {
        id: 'starred',
        icon: pillMatrixIcon(),
        label: tr('星标模型'),
        val: `${starredList.length} ${tr('个')}`,
        title: tr('查看已星标模型'),
        onClick: "document.getElementById('modelLibraryContent')?.scrollIntoView({behavior:'smooth',block:'nearest'})"
      },
      {
        id: 'apiKeys',
        icon: pillCoinIcon(),
        label: 'API Key',
        val: `${keys.length} ${tr('个')}`,
        title: tr('管理 API Key'),
        onClick: "app.navigateTo('apiKeys')"
      },
      {
        id: 'series',
        icon: fluentPillIcon('grid-20-regular'),
        label: tr('模型系列'),
        val: `${seriesList.length} ${tr('个')}`,
        title: tr('当前可用模型覆盖的系列数量'),
        onClick: "document.getElementById('modelLibraryFilters')?.scrollIntoView({behavior:'smooth',block:'nearest'})"
      },
      {
        id: 'health',
        icon: miniScoreRingSvg(starredPassPct, '#10b981'),
        label: tr('星标通过率'),
        val: `${starredPassPct}%`,
        title: `${tr('已测星标')} ${testedStarred.length} ${tr('个，通过')} ${passedStarred.length} ${tr('个')}`,
        onClick: "document.getElementById('modelLibraryContent')?.scrollIntoView({behavior:'smooth',block:'nearest'})"
      },
      {
        id: 'providers',
        icon: fluentPillIcon('server-20-regular'),
        label: tr('供应商'),
        val: `${providerIds.size} ${tr('家')}`,
        title: tr('模型库可见供应商数量'),
        onClick: "document.getElementById('modelLibraryFilters')?.scrollIntoView({behavior:'smooth',block:'nearest'})"
      },
      {
        id: 'teams',
        icon: fluentPillIcon('people-team-20-regular'),
        label: 'Team',
        val: `${teams.length} ${tr('个')}`,
        title: tr('当前账号加入的 Team 数量'),
        onClick: "document.getElementById('modelLibraryFilters')?.scrollIntoView({behavior:'smooth',block:'nearest'})"
      },
      {
        id: 'filters',
        icon: fluentPillIcon('options-20-regular'),
        label: tr('筛选条件'),
        val: userActiveFilters > 0 ? `${userActiveFilters} ${tr('项生效')}` : tr('全部模型'),
        title: tr('当前模型库筛选条件生效数量'),
        onClick: "document.getElementById('modelLibraryFilters')?.scrollIntoView({behavior:'smooth',block:'nearest'})"
      },
      {
        id: 'bindingKey',
        icon: fluentPillIcon('key-20-regular'),
        label: tr('当前密钥'),
        val: shortKeyLabel,
        title: `${tr('当前选中的 API Key')}：${keyLabel}`,
        onClick: "document.getElementById('modelLibraryBindingBar')?.scrollIntoView({behavior:'smooth',block:'nearest'})"
      }
    ];
    const pluginItems = getPluginPillRenderItems('userModelPills');
    const allItems = [...pillItems, ...pluginItems];
    const pillsHtml = renderPillsHtml(tr('模型库概览'), allItems, 'userModelPills');
    const itemMap = new Map(allItems.map((item) => [item.id, item]));
    host._crModelPillItems = itemMap;
    if (host._crModelLibraryPillsHtml === pillsHtml) return;
    const prefs = loadDesktopPrefs('userModelPills');
    const visibleItems = prefs.pillOrder
      .filter((id) => !prefs.hiddenPills.includes(id))
      .map((id) => itemMap.get(id))
      .filter(Boolean);
    const nav = host.firstElementChild;
    const buttons = nav ? [...nav.children].filter((child) => child.matches('.cr-health-pill[data-pill-id]')) : [];
    if (nav && buttons.length === visibleItems.length
      && buttons.every((button, index) => button.dataset.pillId === visibleItems[index].id)) {
      buttons.forEach((button, index) => {
        const item = visibleItems[index];
        if (button.title !== (item.title || '')) button.title = item.title || '';
        if (item.onClick && button.getAttribute('onclick') !== item.onClick) {
          button.setAttribute('onclick', item.onClick);
        } else if (!item.onClick && button.hasAttribute('onclick')) {
          button.removeAttribute('onclick');
        }
        const icon = button.querySelector('.cr-health-pill-icon');
        if (icon && icon.dataset.crPillIcon !== item.icon) {
          icon.dataset.crPillIcon = item.icon;
          if (typeof global.setHTML === 'function') global.setHTML(icon, item.icon);
          else icon.innerHTML = item.icon;
        }
        if (item.iconOnly) return;
        const label = button.querySelector('.cr-health-pill-label');
        const val = button.querySelector('.cr-health-pill-val');
        if (label && label.textContent !== item.label) label.textContent = item.label;
        if (val && val.textContent !== item.val) val.textContent = item.val;
      });
      host._crModelLibraryPillsHtml = pillsHtml;
      return;
    }
    host._crModelLibraryPillsHtml = pillsHtml;
    setContainerHtml('userModelLibraryPills', pillsHtml);
  }

  function renderAdminModelLibraryPills(libCtx) {
    const host = document.getElementById('adminModelLibraryPills');
    if (!host || !libCtx) return;
    ensureModelPillHost(host);
    _lastRenderCtx.adminModelPills = { libCtx };
    const stats = libCtx.stats || {};
    const totalModels = Number(stats.model_count ?? stats.total_models ?? stats.models ?? 0) || 0;
    const systemEnabled = Number(stats.system_enabled_count ?? 0) || 0;
    const availableCount = Number(stats.available_count ?? systemEnabled) || 0;
    const teamEnabled = stats.team_enabled_count != null ? Number(stats.team_enabled_count) : null;
    const totalProviders = Number(stats.provider_count ?? libCtx.total ?? (libCtx.providers || []).length) || 0;
    const teams = Array.isArray(libCtx.teams) ? libCtx.teams : [];
    const seriesCount = Array.isArray(libCtx.optionData?.series) && libCtx.optionData.series.length
      ? libCtx.optionData.series.length
      : (Array.isArray(libCtx.optionData?.series_options) ? libCtx.optionData.series_options.length : 0);
    const gateways = Array.isArray(libCtx.gateways) ? libCtx.gateways : [];
    const enabledGateways = gateways.filter((g) => g && g.enabled !== false).length;

    const activeTeam = libCtx.teamId
      ? (teams.find((tm) => String(tm.id) === String(libCtx.teamId))?.name || `TEAM #${libCtx.teamId}`)
      : tr('系统全局');
    const shortTeam = activeTeam.length > 14 ? `${activeTeam.slice(0, 13)}…` : activeTeam;

    const filters = libCtx.filters || {};
    const activeFilterCount = ['q', 'provider', 'series', 'tag', 'test', 'systemEnabled', 'teamEnabled']
      .filter((k) => Boolean(filters[k])).length;
    const searchText = String(filters.q || '');
    const shortSearch = searchText.length > 10 ? `${searchText.slice(0, 9)}…` : searchText;

    const availPct = totalModels > 0 ? Math.round((availableCount / totalModels) * 100) : 0;
    const sysPct = totalModels > 0 ? Math.round((systemEnabled / totalModels) * 100) : 0;
    const teamPct = teamEnabled != null && totalModels > 0 ? Math.round((teamEnabled / totalModels) * 100) : availPct;

    const adminItems = [
      {
        id: 'refresh',
        iconOnly: true,
        icon: pillPulseIcon(),
        title: tr('刷新模型库'),
        onClick: "document.querySelector('#adminModelLibraryPage [data-action=\"refresh\"]')?.click()"
      },
      {
        id: 'available',
        icon: miniScoreRingSvg(availPct, '#0ea5e9'),
        label: tr('可用模型'),
        val: `${availableCount.toLocaleString()} / ${totalModels.toLocaleString()}`,
        title: tr('当前可用模型 / 总模型数'),
        onClick: "document.querySelector('#adminModelLibraryPage [data-action=\"manage-models\"]')?.click()"
      },
      {
        id: 'sysProviders',
        icon: threeRingsSvg(sysPct, availPct, teamPct, 26),
        label: tr('系统启用 · 供应商'),
        val: `${systemEnabled.toLocaleString()} ${tr('个')} · ${totalProviders} ${tr('家')}`,
        title: tr('打开供应商管理'),
        onClick: "document.querySelector('#adminModelLibraryPage [data-action=\"manage-providers\"]')?.click()"
      },
      {
        id: 'scope',
        icon: pillBoltIcon(),
        label: tr('当前作用域'),
        val: shortTeam,
        title: activeTeam,
        onClick: "document.querySelector('#adminModelLibraryPage .aml-scope')?.scrollIntoView({behavior:'smooth',block:'nearest'})"
      },
      {
        id: 'filters',
        icon: pillMatrixIcon(),
        label: activeFilterCount > 0 ? tr('筛选状态') : tr('模型系列'),
        val: activeFilterCount > 0 ? `${activeFilterCount} ${tr('项生效')}` : `${seriesCount} ${tr('个系列')}`,
        title: tr('跳转筛选栏'),
        onClick: "document.getElementById('adminModelLibraryFilters')?.scrollIntoView({behavior:'smooth',block:'nearest'})"
      },
      {
        id: 'teams',
        icon: pillCoinIcon(),
        label: teamEnabled != null ? tr('TEAM 已授权') : tr('TEAM 数量'),
        val: teamEnabled != null ? `${teamEnabled.toLocaleString()} ${tr('个')}` : `${teams.length} ${tr('个')}`,
        title: tr('管理 TEAM'),
        onClick: "document.querySelector('#adminModelLibraryPage [data-action=\"manage-teams\"]')?.click()"
      },
      {
        id: 'series',
        icon: fluentPillIcon('grid-20-regular'),
        label: tr('模型系列'),
        val: `${seriesCount} ${tr('个')}`,
        title: tr('当前可见模型覆盖的系列总数'),
        onClick: "document.getElementById('adminModelLibraryFilters')?.scrollIntoView({behavior:'smooth',block:'nearest'})"
      },
      {
        id: 'enabledRate',
        icon: miniScoreRingSvg(sysPct, '#10b981'),
        label: tr('系统启用率'),
        val: `${sysPct}%`,
        title: `${systemEnabled.toLocaleString()} / ${totalModels.toLocaleString()} ${tr('已系统启用')}`,
        onClick: "document.querySelector('#adminModelLibraryPage [data-action=\"manage-models\"]')?.click()"
      },
      {
        id: 'unavailable',
        icon: fluentPillIcon('warning-20-regular'),
        label: tr('未启用模型'),
        val: `${Math.max(0, totalModels - systemEnabled).toLocaleString()} ${tr('个')}`,
        title: tr('未开启系统启用的模型数量'),
        onClick: "document.getElementById('adminModelLibraryFilters')?.scrollIntoView({behavior:'smooth',block:'nearest'})"
      },
      {
        id: 'gateways',
        icon: fluentPillIcon('globe-20-regular'),
        label: tr('上游网关'),
        val: `${enabledGateways} / ${gateways.length}`,
        title: `${tr('启用网关')} ${enabledGateways} · ${tr('全部网关')} ${gateways.length}`,
        onClick: "document.getElementById('adminModelLibraryFilters')?.scrollIntoView({behavior:'smooth',block:'nearest'})"
      },
      {
        id: 'viewMode',
        icon: fluentPillIcon('eye-20-regular'),
        label: tr('当前视图'),
        val: libCtx.viewMode === 'models' ? tr('模型列表') : tr('供应商'),
        title: libCtx.viewMode === 'models' ? tr('当前为模型列表视图') : tr('当前为供应商目录视图'),
        onClick: "document.getElementById('adminModelLibraryFilters')?.scrollIntoView({behavior:'smooth',block:'nearest'})"
      },
      {
        id: 'searchQuery',
        icon: fluentPillIcon('search-20-regular'),
        label: tr('搜索词'),
        val: shortSearch || tr('无'),
        title: searchText ? `${tr('当前搜索词')}：${searchText}` : tr('当前未设置搜索关键词'),
        onClick: "document.querySelector('#adminModelLibraryFilters input[type=search], #adminModelLibraryFilters input')?.focus()"
      }
    ];
    const allItems = [...adminItems, ...getPluginPillRenderItems('adminModelPills')];
    const itemMap = new Map(allItems.map((item) => [item.id, item]));
    host._crModelPillItems = itemMap;
    host._crModelLibraryPillsHtml = renderPillsHtml(tr('管理模型库概览'), allItems, 'adminModelPills');
    setContainerHtml('adminModelLibraryPills', host._crModelLibraryPillsHtml);
  }

  global.CrewRouterStatsBento = {
    renderUser,
    renderAdmin,
    renderUserModelLibraryPills,
    renderAdminModelLibraryPills,
    openCustomize,
    showLoading,
    renderError
  };

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => {
        if (global.requestAnimationFrame) global.requestAnimationFrame(setupSkeletonReveal);
        else global.setTimeout(setupSkeletonReveal, 0);
      }, { once: true });
    } else if (global.requestAnimationFrame) {
      global.requestAnimationFrame(setupSkeletonReveal);
    } else {
      global.setTimeout(setupSkeletonReveal, 0);
    }
  }
})(window);
