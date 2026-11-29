// public/js/app/api-keys.js — 153 domain method(s) for CONSOLE.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async loadApiKeys() {
      const container = setBloraState('apiKeysList', 'loading');
      if (container && !(this._lastApiKeys || []).length) {
        setHTML(container, pageLoadingHtml(t('加载 API 密钥...')));
      }
      await this.loadKeyTags();
      try {
        const res = await fetch('/api/user/api-keys');
        if (!res.ok) return;
        const apiKeys = await res.json();
        if (!Array.isArray(apiKeys)) return;
        this._lastApiKeys = apiKeys;

        // 计费和用量归发起者；成员仅能查看共享 Key，不能将其消费计入个人概览。
        let totalReqs = 0, totalTokens = 0, totalCost = 0;
        apiKeys.filter(k => k.is_owner !== false).forEach(k => {
          totalReqs += parseInt(k.total_requests) || 0;
          totalTokens += parseInt(k.total_tokens) || 0;
          totalCost += parseFloat(k.total_cost) || 0;
        });

        const overview = document.getElementById('usageOverview');
        if (apiKeys.length > 0) {
          overview.hidden = false;
          [['totalRequests', '我的 Key 调用次数'], ['totalTokens', '我的 Key Token 消耗'], ['totalCost', '我的 Key 积分消耗']]
            .forEach(([id, label]) => document.getElementById(id).setAttribute('label', t(label)));
          document.getElementById('totalCost').setAttribute('suffix', t('积分'));
          document.getElementById('totalRequests').value = totalReqs.toLocaleString();
          document.getElementById('totalTokens').value = this._formatBigNumber(totalTokens);
          document.getElementById('totalCost').value = totalCost.toFixed(4);
        } else {
          overview.hidden = true;
        }

        if (apiKeys.length === 0) {
          this._setApiKeysSearchVisible(false);
          setBloraState('apiKeysList', 'empty');
          setHTML(container, '<p style="text-align:center;color:var(--muted-foreground);padding:40px;">' + t('暂无 API 密钥，点击上方按钮一键创建') + '</p>');
          return;
        }
        this._setApiKeysSearchVisible(true);

        const normalKeys = apiKeys.filter(key => key.key_type === 'normal' && this._keyHasAiCapability(key));
        const coKeys = apiKeys.filter(key => key.key_type === 'co_key' && this._keyHasAiCapability(key));
        const nonAiKeys = apiKeys.filter(key => !this._keyHasAiCapability(key));
        const renderGroup = (title, hint, keys, groupClass) => !keys.length ? '' : `
          <section class="api-key-group ${groupClass}">
            <div class="api-key-group-header">
              <div>
                <h3 class="api-key-group-title">${title}</h3>
                <p class="api-key-group-hint">${hint}</p>
              </div>
              <span class="blora-tag api-key-group-count" data-variant="neutral">${keys.length}</span>
            </div>
            <div class="api-keys-list">${keys.map(key => this._renderApiKeyCard(key)).join('')}</div>
          </section>`;
        setBloraState('apiKeysList', 'success');
        const groupedNormalKeys = new Map();
        for (const key of normalKeys) {
          const groupName = typeof key.key_group === 'string' ? key.key_group.trim() : '';
          if (!groupedNormalKeys.has(groupName)) groupedNormalKeys.set(groupName, []);
          groupedNormalKeys.get(groupName).push(key);
        }
        setHTML(container, `<div class="api-key-groups">
          ${[...groupedNormalKeys.entries()].map(([name, keys]) => renderGroup(name ? escapeHtml(name) : t('未分组'), name ? t('API Key 分组') : t('仅自己管理的密钥'), keys, 'api-key-group-normal')).join('')}
          ${renderGroup('Co-Key', t('已共享给成员，或由其他用户共享给您'), coKeys, 'api-key-group-cokey')}
          ${renderGroup(t('无 AI 功能'), t('未开放 AI 接口，可继续用于其他已授权功能'), nonAiKeys, 'api-key-group-no-ai')}
        </div>
        <div id="apiKeysFilterEmpty" class="ak-filter-empty" hidden>
          <strong>${escapeHtml(t('没有匹配的密钥'))}</strong>
          <p>${escapeHtml(t('试试其他关键词，或清除搜索与标签筛选'))}</p>
          <button type="button" class="blora-button" data-variant="secondary" data-size="sm" onclick="app.clearApiKeyFilters()">${escapeHtml(t('清除筛选'))}</button>
        </div>`);
        this._applyKeyTagFilter();
        // 等布局完成后再计算标签溢出
        requestAnimationFrame(() => this._fitAllApiKeyTags());
        this._bindApiKeyTagsResizeObserver();
      } catch (error) {
        console.error(t('加载API密钥失败:'), error);
        setBloraState('apiKeysList', 'error');
        if (container) setHTML(container, '<p style="text-align:center;color:var(--destructive);padding:40px;">' + t('加载失败，请刷新重试') + '</p>');
      }
    },

    // ===== OAuth 授权管理（自有 OAuth 服务，与 Passport 无关） =====

    async loadAuthorizations() {
      const container = document.getElementById('oauthAuthorizationsList');
      if (!container) return;
      try {
        const res = await fetch('/oauth/authorizations');
        if (res.status === 401) return;
        if (!res.ok) return;
        const data = await res.json();
        const list = Array.isArray(data?.authorizations) ? data.authorizations : [];
        this._lastAuthorizations = list;
        if (list.length === 0) {
          setHTML(container, '<p style="text-align:center;color:var(--muted-foreground);padding:24px;">' + t('暂无活跃授权') + '</p>');
          return;
        }
        setHTML(container, `<div class="api-key-groups">${list.map(a => this._renderAuthorizationCard(a)).join('')}</div>`);
      } catch (error) {
        console.error(t('加载授权列表失败:'), error);
      }
    },

    async revokeAuthorization(id) {
      if (!await confirm(t('确定吊销该客户端的全部授权？其所有令牌将立即失效。'))) return;
      try {
        const res = await fetch('/oauth/authorizations/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          this.showToast(data.error || t('吊销失败'), 'error');
          return;
        }
        this.showToast(t('授权已吊销'), 'success');
        await this.loadAuthorizations();
      } catch (error) {
        console.error(t('吊销失败:'), error);
        this.showToast(t('吊销失败'), 'error');
      }
    },

    _formatOAuthTime(v, emptyText) {
      if (!v) return emptyText;
      const d = new Date(v);
      return isNaN(d.getTime()) ? '—' : CRTime.formatTime(d);
    },

    _renderAuthorizationCard(a) {
      const statusChip = a.expired
        ? this._renderApiKeyChip(t('已过期'), 'danger')
        : this._renderApiKeyChip(t('有效'), 'ok');
      const scopeChips = String(a.scope || '').split(/\s+/).filter(Boolean)
        .map(s => this._renderApiKeyChip(s, 'info')).join('');
      return `
        <section class="api-key-group api-key-group-normal">
          <div class="api-key-group-header">
            <div>
              <h3 class="api-key-group-title">${escapeHtml(a.client_name || a.client_id)}</h3>
              <p class="api-key-group-hint"><code>${escapeHtml(a.client_id)}</code></p>
            </div>
            <button type="button" class="blora-button" data-variant="danger" data-size="sm" onclick="app.revokeAuthorization(${Number(a.id)})">${t('吊销')}</button>
          </div>
          <div style="padding:12px 16px;">
            ${statusChip} ${scopeChips}
            <div style="margin-top:10px;font-size:12px;color:var(--muted-foreground);line-height:1.9;">
              <div>${t('绑定密钥')}：${escapeHtml(a.api_key_name || (a.api_key_id ? '#' + a.api_key_id : t('未知')))}</div>
              <div>${t('最后使用')}：${escapeHtml(this._formatOAuthTime(a.last_used_at, t('从未使用')))}</div>
              <div>${t('过期时间')}：${escapeHtml(this._formatOAuthTime(a.expires_at))}</div>
            </div>
          </div>
        </section>`;
    },

    // ===== API Key 卡片渲染（清晰简明） =====

    _formatKeyScheduleSummary(key) {
      if (!key?.schedule_enabled) return '';
      const dayNames = [t('日'), t('一'), t('二'), t('三'), t('四'), t('五'), t('六')];
      const days = key.schedule_days;
      let dayLabel = t('每天');
      if (days && days.length && days.length < 7) {
        const sorted = [...days].sort((a, b) => a - b);
        if (sorted.length === 5 && sorted.join(',') === '1,2,3,4,5') dayLabel = t('工作日');
        else if (sorted.length === 2 && sorted.join(',') === '0,6') dayLabel = t('周末');
        else dayLabel = sorted.map(d => dayNames[d]).join('');
      }
      const on = key.schedule_on_time ? String(key.schedule_on_time).substring(0, 5) : '?';
      const off = key.schedule_off_time ? String(key.schedule_off_time).substring(0, 5) : '?';
      return `${on}–${off} · ${dayLabel}`;
    },

    _renderApiKeyChip(text, kind = 'muted') {
      const variant = { ok: 'success', warn: 'warning', danger: 'danger', info: 'info' }[kind] || 'neutral';
      return `<span class="blora-tag api-key-chip" data-variant="${variant}">${escapeHtml(text)}</span>`;
    },

    _setApiKeysSearchVisible(visible) {
      const searchBar = document.querySelector('#apiKeysPage .ak-search-bar');
      if (searchBar) searchBar.hidden = !visible;
      const filterEmpty = document.getElementById('apiKeysFilterEmpty');
      if (!visible && filterEmpty) filterEmpty.hidden = true;
      const summary = document.getElementById('apiKeysSearchSummary');
      if (!visible && summary) summary.hidden = true;
    },

    _buildApiKeySearchIndex(key) {
      const queue = Array.isArray(key?.model_queue) ? key.model_queue : [];
      const members = Array.isArray(key?.members) ? key.members : [];
      const tags = Array.isArray(key?.tags) ? key.tags : [];
      const permissions = Array.isArray(key?.permissions) ? key.permissions : [];
      const parts = [
        key?.name,
        key?.key_value,
        key?.key_prefix,
        key?.custom_model_name,
        key?.current_model_name,
        key?.current_model_provider_name,
        key?.owner?.username,
        ...queue.flatMap(item => [item?.name, item?.model_id, item?.id]),
        ...members.map(member => member?.username || member?.name),
        ...tags.map(tag => tag?.name),
        ...permissions,
        key?.key_type === 'co_key' ? 'co-key' : '',
        key?.enabled === false ? t('已禁用') : '',
        this.getKeyStatus(key).text,
      ];
      return parts.filter(Boolean).join(' ').toLowerCase();
    },

    _renderApiKeyCard(key) {
      const status = this.getKeyStatus(key);
      const reqs = parseInt(key.total_requests) || 0;
      const tokens = parseInt(key.total_tokens) || 0;
      const cost = parseFloat(key.total_cost) || 0;
      const tokenDisplay = tokens >= 1000000
        ? (tokens / 1000000).toFixed(1) + 'M'
        : tokens >= 1000 ? (tokens / 1000).toFixed(1) + 'K' : String(tokens);
      const isOwner = key.is_owner !== false;
      const fullKey = isOwner ? (key.key_value || '') : '';
      const maskedKey = fullKey
        ? (fullKey.length > 16 ? fullKey.slice(0, 10) + ' ··· ' + fullKey.slice(-4) : fullKey.slice(0, 12) + '····')
        : (isOwner ? '—' : t('仅发起者可见'));
      const permissionCount = Array.isArray(key.permissions) ? key.permissions.length : 0;
      const modelDisplay = key.current_model_name || '';
      const queue = Array.isArray(key.model_queue) ? key.model_queue : [];
      const queueLen = queue.length;
      const isEnabled = key.enabled !== false;
      const hasSchedule = !!key.schedule_enabled;
      const scheduleText = this._formatKeyScheduleSummary(key);

      const sigExplicit = key.signature_enabled !== null && key.signature_enabled !== undefined;
      const sigOn = sigExplicit ? key.signature_enabled === true : key.api_signature_enabled === true;
      const sigLabel = sigExplicit
        ? (sigOn ? t('签名开') : t('签名关'))
        : `${t('签名继承')} · ${sigOn ? t('签名开') : t('签名关')}`;
      const sigKind = sigOn ? 'ok' : 'off';
      const swallowOn = key.swallow_images === true;
      const quotaWarningOn = key.quota_warning_enabled === true;
      const crewrouterOn = key.crewrouter_commands === true;

      const chips = [
        this._renderApiKeyChip(status.text, status.class === 'active' ? 'ok' : status.class === 'expiring' ? 'warn' : status.class === 'expired' ? 'danger' : 'muted'),
        key.key_type === 'co_key' ? this._renderApiKeyChip('Co-Key', 'info') : '',
        !isEnabled ? this._renderApiKeyChip(t('已禁用'), 'danger') : '',
        this._renderApiKeyChip(permissionCount ? `${t('权限')} ${permissionCount}` : t('无权限'), permissionCount ? 'info' : 'danger'),
        this._renderApiKeyChip(sigLabel, sigKind),
        swallowOn ? this._renderApiKeyChip(t('吞图'), 'warn') : '',
        quotaWarningOn ? this._renderApiKeyChip(t('额度预警'), 'warn') : '',
        crewrouterOn ? this._renderApiKeyChip('@CrewRouter', 'ok') : '',
        hasSchedule ? this._renderApiKeyChip(t('定时'), 'info') : ''
      ].filter(Boolean).join('');

      const displayName = key.name || 'API Key';
      const searchIndex = this._buildApiKeySearchIndex(key);
      const ownerName = key.owner?.username || '';
      const memberCount = Array.isArray(key.members) ? key.members.length : 0;
      const coKeyMeta = key.is_co_key
        ? `${'<span class="api-key-dot">·</span><span class="api-key-sub-muted">' + t('由')}${escapeHtml(ownerName)}${t('发起')}</span>`
        : (memberCount ? `<span class="api-key-dot">·</span><span class="api-key-sub-muted">Co-Key · ${memberCount}${t('位成员')}</span>` : '');
      const moreItems = [
        ...(isOwner ? [
          { label: t('客户端配置'), onClick: `app.generateClaudeConfig(${key.id})` },
          { label: t('额度脚本'), onClick: `app.generateUsageScript(${key.id})` },
          { label: t('设置分组'), onClick: `app.editApiKeyGroup(${key.id})` },
        ] : []),
        { label: t('Fusion 配置'), onClick: `app.showKeyFusionConfig(${key.id})` },
        { label: t('选项'), onClick: `app.showKeyOptions(${key.id})` },
        { label: t('签名设置'), onClick: `app.showKeySignature(${key.id})` },
        ...(isOwner ? [{ label: t('权限管理'), onClick: `app.showKeyPermissions(${key.id})` }] : []),
        { label: t('用量详情'), onClick: `window.location.href='/usage?keyId=${encodeURIComponent(String(key.id))}'` },
        ...(isOwner ? [
          { label: t('成员管理'), onClick: `app.showKeyMembers(${key.id})` },
          ...(/^crewrouter$/i.test(String(key.name || '')) ? [] : [
            { type: 'divider' },
            { label: t('删除密钥'), className: 'danger', onClick: `app.deleteApiKey(${key.id})` }
          ])
        ] : (key.is_co_key ? [
          { type: 'divider' },
          { label: t('退出 Co-Key'), className: 'danger', onClick: `app.leaveCoKey(${key.id})` }
        ] : []))
      ];

      return `
        <div class="blora-card api-key-card ${isEnabled ? '' : 'key-disabled'}" data-key-id="${key.id}"
             data-search="${escapeHtml(searchIndex)}"
             ondragover="app.handleApiKeyDragOver(event);app.handleApiKeySortOver(event)" ondragleave="app.handleApiKeyDragLeave(event);app.handleApiKeySortLeave(event)" ondrop="app.handleApiKeyDrop(event, ${key.id});app.handleApiKeySortDrop(event, ${key.id})">
          <div class="api-key-header">
            <div class="api-key-title">
              <span class="api-key-drag-handle" draggable="true" title="${t('拖拽调整顺序')}" aria-hidden="true"
                ondragstart="app.handleApiKeySortStart(event, this)" ondragend="app.handleApiKeySortEnd(event)">⠿</span>
              ${/^crewrouter$/i.test(String(key.name || '')) ? '' : `
              <blora-switch class="api-key-enable-toggle" aria-label="${isEnabled ? t('点击禁用') : t('点击启用')}" ${isEnabled ? 'checked' : ''} onchange="event.stopPropagation();app.toggleKeyEnabled(${key.id}, this.checked)"></blora-switch>`}
              <div class="api-key-title-text">
                <div class="api-key-name-row">
                  <span class="api-key-name" data-key-id="${key.id}">${escapeHtml(displayName)}</span>
                  ${/^crewrouter$/i.test(String(key.name || '')) ? '<span class="blora-tag key-system-badge" data-variant="primary" title="' + t('系统依赖密钥，不可删除/改名/启停') + '">' + t('系统') + '</span>' : ''}
                  <div class="api-key-chips">${chips}</div>
                  <span class="api-key-meta-divider" aria-hidden="true"></span>
                  ${this.renderApiKeyTags(key)}
                </div>
                <div class="api-key-subline">
                  ${key.last_used_at
                    ? `${'<span>' + t('最近')}${escapeHtml(this.formatRelativeTime(key.last_used_at))}</span>`
                    : '<span class="api-key-sub-muted">' + t('尚未使用') + '</span>'}
                  <span class="api-key-dot">·</span>
                  <span class="api-key-sub-muted">创建于 ${CRTime.formatDate(key.created_at)}</span>
                  ${hasSchedule ? `<span class="api-key-dot">·</span><span class="api-key-sub-muted" title="${t('定时开关')}">${escapeHtml(scheduleText)}</span>` : ''}
                  ${coKeyMeta}
                  <span class="api-key-dot">·</span>
                  <span class="api-key-metrics">
                    <span class="api-key-metric"><b>${reqs.toLocaleString()}</b> 次</span>
                    <span class="api-key-metric"><b>${escapeHtml(tokenDisplay)}</b> Token</span>
                    <span class="api-key-metric"><b>${cost.toFixed(4)}</b> 积分</span>
                  </span>
                </div>
              </div>
            </div>
          </div>

          <div class="api-key-prefix">
            <code class="api-key-value" data-visible="false" data-fullkey="${escapeHtml(fullKey)}"
                  ${fullKey ? `onclick="app.toggleKeyVisibility(this)" title="${t('点击显示/隐藏完整密钥')}"` : ''}>${escapeHtml(maskedKey)}</code>
            ${fullKey ? `<div class="api-key-secret-actions">
              <button type="button" class="blora-button copy-btn" data-variant="ghost" data-size="icon" aria-label="${t('显示/隐藏')}" onclick="app.toggleKeyVisibility(this.closest('.api-key-prefix').querySelector('.api-key-value'))" title="${t('显示/隐藏')}">
                <span data-icon="eye" aria-hidden="true"></span>
              </button>
              <button type="button" class="blora-button copy-btn" data-variant="ghost" data-size="sm" onclick="app.copyFullKey(this.closest('.api-key-prefix').querySelector('.api-key-value').dataset.fullkey, this)" title="${t('复制密钥')}">
                <span data-icon="copy" aria-hidden="true"></span>
                <span>复制</span>
              </button>
            </div>` : ''}
          </div>

          <div class="api-key-footer">
            ${this._renderApiKeyRoutePill(key, modelDisplay, queueLen)}
            <div class="api-key-actions">
              <button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app.showKeyModels(${key.id})">模型队列</button>
              ${this._renderApiKeyMoreMenu(key.id, moreItems)}
            </div>
          </div>
        </div>`;
    },

    _renderApiKeyRoutePill(key, modelDisplay, queueLen) {
      const hasModel = !!modelDisplay;
      const hasQueue = queueLen > 1;
      const label = hasModel ? modelDisplay : t('未绑定模型');
      const hoverAttrs = hasQueue
        ? ` onmouseenter="app.showApiKeyRouteQueueTip(event, ${key.id})" onmouseleave="app.hideApiKeyRouteQueueTip(event)"`
        : '';
      const title = hasQueue
        ? `${t('模型队列共')}${queueLen}${t('个，悬停查看 · 失败时按顺序回退')}`
        : (hasModel ? modelDisplay : t('尚未绑定模型，可点击「模型队列」配置'));

      return `
        <div class="api-key-route-pill-wrap">
          <button type="button"
            class="blora-button api-key-route-pill${!hasModel ? ' is-empty' : ''}${hasQueue ? ' has-queue' : ''}" data-variant="outline" data-size="sm"
            title="${escapeHtml(title)}"
            onclick="app.showKeyModels(${key.id})"
            ${hoverAttrs}>
            <span class="api-key-route-pill-label">路由</span>
            <span class="api-key-route-pill-model">${escapeHtml(label)}</span>
            ${hasQueue ? `<span class="blora-tag api-key-route-pill-count" data-variant="neutral">${queueLen}</span>` : ''}
          </button>
        </div>`;
    },

    showApiKeyRouteQueueTip(event, keyId) {
      if (this._routeQueueTipLeaveTimer) {
        clearTimeout(this._routeQueueTipLeaveTimer);
        this._routeQueueTipLeaveTimer = null;
      }
      const existing = document.getElementById('apiKeyRouteQueueTip');
      if (existing && Number(existing.dataset.keyId) === Number(keyId)) return;

      this.hideApiKeyRouteQueueTip({ force: true });

      const key = this._lastApiKeys?.find(k => Number(k.id) === Number(keyId));
      const queue = Array.isArray(key?.model_queue) ? key.model_queue : [];
      if (queue.length <= 1) return;

      const anchor = event.currentTarget;
      const tip = document.createElement('div');
      tip.id = 'apiKeyRouteQueueTip';
      tip.dataset.keyId = String(keyId);
      tip.className = 'api-key-route-queue-tip';
      tip.innerHTML = `
        <div class="api-key-route-queue-tip-title">模型队列 · 按序回退</div>
        <ol class="api-key-route-queue-tip-list">
          ${queue.map((item, i) => {
            const name = item.name || item.model_id || item.id || t('未知模型');
            const isPrimary = i === 0;
            return `<li class="api-key-route-queue-tip-item${isPrimary ? ' is-primary' : ''}">
              <span class="api-key-route-queue-tip-order">${i + 1}</span>
              <span class="api-key-route-queue-tip-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
              ${isPrimary ? '<span class="api-key-route-queue-tip-badge">' + t('首选') + '</span>' : ''}
            </li>`;
          }).join('')}
        </ol>
      `;

      tip.addEventListener('mouseenter', () => {
        if (this._routeQueueTipLeaveTimer) {
          clearTimeout(this._routeQueueTipLeaveTimer);
          this._routeQueueTipLeaveTimer = null;
        }
      });
      tip.addEventListener('mouseleave', () => {
        this._routeQueueTipLeaveTimer = setTimeout(() => this.hideApiKeyRouteQueueTip({ force: true }), 120);
      });

      document.body.appendChild(tip);
      const rect = anchor.getBoundingClientRect();
      const tipW = tip.offsetWidth || 240;
      const tipH = tip.offsetHeight || 120;
      let left = rect.left;
      if (left + tipW > window.innerWidth - 8) left = Math.max(8, window.innerWidth - tipW - 8);
      let top = rect.top - tipH - 8;
      if (top < 8) top = rect.bottom + 8;
      tip.style.left = `${left}px`;
      tip.style.top = `${top}px`;
    },

    hideApiKeyRouteQueueTip(eventOrOpts) {
      const force = eventOrOpts && eventOrOpts.force === true;
      if (!force && eventOrOpts && eventOrOpts.relatedTarget) {
        const tip = document.getElementById('apiKeyRouteQueueTip');
        if (tip && tip.contains(eventOrOpts.relatedTarget)) return;
      }
      if (!force && eventOrOpts && eventOrOpts.type === 'mouseleave') {
        this._routeQueueTipLeaveTimer = setTimeout(() => {
          const tip = document.getElementById('apiKeyRouteQueueTip');
          if (tip && tip.matches(':hover')) return;
          tip?.remove();
        }, 140);
        return;
      }
      if (this._routeQueueTipLeaveTimer) {
        clearTimeout(this._routeQueueTipLeaveTimer);
        this._routeQueueTipLeaveTimer = null;
      }
      document.getElementById('apiKeyRouteQueueTip')?.remove();
    },

    _renderApiKeyMoreMenu(keyId, items) {
      const itemsHtml = (items || []).map(item => {
        if (item.type === 'divider') return '<div class="blora-dropdown__sep" role="separator"></div>';
        return `<button type="button" class="blora-dropdown__item" onclick="${item.onClick}">${escapeHtml(item.label)}</button>`;
      }).join('');
      return `
        <blora-dropdown id="keyMoreMenu-${keyId}" class="api-key-more" align="end" placement="top">
          <button slot="trigger" type="button" class="blora-button" data-variant="outline" data-size="sm">${t('更多')}</button>
          ${itemsHtml}
        </blora-dropdown>`;
    },

    closeApiKeyMoreMenus() {
      document.querySelectorAll('#apiKeysList blora-dropdown.api-key-more').forEach(el => el.close?.());
    },

    async editApiKeyGroup(keyId) {
      const key = (this._lastApiKeys || []).find(item => Number(item.id) === Number(keyId));
      if (!key || key.is_owner === false) return;
      const proposedGroup = window.prompt(t('输入 API Key 分组名称；留空表示未分组'), key.key_group || '');
      if (proposedGroup === null) return;
      const group = proposedGroup.trim();
      if (group.length > 100) return this.showToast(t('分组名称最多 100 个字符'), 'error');
      try {
        const response = await fetch(`/api/user/api-keys/${keyId}/group`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ group })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) return this.showToast(result.error || t('保存分组失败'), 'error');
        this.showToast(t('API Key 分组已保存'), 'success');
        await this.loadApiKeys();
      } catch (_) {
        this.showToast(t('保存分组失败'), 'error');
      }
    },

    // ===== API Key 标签系统 =====

    async loadKeyTags() {
      try {
        const res = await fetch('/api/user/key-tags');
        if (!res.ok) { this._keyTags = []; this.renderKeyTagBar(); return; }
        const tags = await res.json();
        this._keyTags = Array.isArray(tags) ? tags : [];
      } catch (e) {
        console.warn(t('[标签] 加载失败:'), e);
        this._keyTags = [];
      }
      this.renderKeyTagBar();
    },

    _renderKeyTagChipsHtml() {
      return (this._keyTags || []).map(tag => `
        <div class="key-tag-chip"
             style="border-color:${safeColor(tag.color)};"
             draggable="true"
             data-tag-id="${tag.id}"
             role="button" tabindex="0" aria-pressed="${String(this._keyTagFilter === tag.id)}"
             ${this._keyTagFilter === tag.id ? 'data-active' : ''}
             onclick="app.toggleKeyTagFilter(${tag.id})"
             onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();app.toggleKeyTagFilter(${tag.id})}"
             ondragstart="app.handleKeyTagDragStart(event, ${tag.id})"
             ondragend="app.handleKeyTagDragEnd(event)"
             title="${t('拖拽到 Key 卡片来分配 · 点击铅笔编辑')}">
          <span style="color:${safeColor(tag.color)};">●</span>
          ${escapeHtml(tag.name)}
          <span class="edit-tag-def" onclick="event.stopPropagation();app.showEditKeyTagPopover(${tag.id}, this)" title="${t('编辑标签')}">✎</span>
          <span class="remove-tag-def" onclick="event.stopPropagation();app.deleteKeyTag(${tag.id})" title="${t('删除此标签')}">&times;</span>
        </div>`
      ).join('') + `<div class="key-tag-chip key-tag-add-btn" onclick="app.showCreateKeyTagPopover(this)" title="${t('创建标签')}">+</div>`;
    },

    renderKeyTagBar() {
      const container = document.getElementById('keyTagBar');
      const chips = document.getElementById('keyTagChips');
      const stickyChips = document.getElementById('apiKeysStickyTags');
      if (!container && !chips && !stickyChips) return;

      // 始终显示标签栏（至少显示 + 按钮）
      if (container) container.style.display = 'flex';
      const html = this._renderKeyTagChipsHtml();
      if (chips) setHTML(chips, html);
      if (stickyChips) setHTML(stickyChips, html);
    },

    // apiKeys step0b：点击标签按标签筛选 Key 卡片，再点一次取消（main 上标签只能拖拽，不能筛选）
    toggleKeyTagFilter(tagId) {
      if (this._keyTagDragActive) return;
      this._keyTagFilter = this._keyTagFilter === tagId ? null : tagId;
      if (this._keyTagFilter != null && !(this._keyTags || []).some(tag => tag.id === this._keyTagFilter)) this._keyTagFilter = null;
      this.renderKeyTagBar();
      this._applyKeyTagFilter();
    },

    _setApiKeySearchFieldValue(el, value) {
      if (!el) return;
      el.setAttribute('value', value);
      const input = el.querySelector('input');
      if (input && input.value !== value) input.value = value;
      const clear = el.querySelector('.blora-search__clear');
      if (clear) clear.hidden = !value;
    },

    _bindApiKeysSearch() {
      if (this._apiKeysSearchBound) return;
      this._apiKeysSearchBound = true;
      const bind = (el, source) => {
        if (!el) return;
        el.addEventListener('input', () => this._onApiKeySearchInput(el.value, source));
        el.addEventListener('change', () => this._onApiKeySearchInput(el.value, source));
        // blora-search 的清除按钮只清空输入框、不发 input 事件，所以另外监听它的点击
        el.addEventListener('click', (e) => {
          if (e.target.closest('.blora-search__clear')) setTimeout(() => this._onApiKeySearchInput(el.value, source), 0);
        });
        el.addEventListener('keydown', (e) => {
          if (e.key === 'Escape' && el.value) {
            e.stopPropagation();
            this._setApiKeySearchFieldValue(el, '');
            this._onApiKeySearchInput('', source);
          }
        });
      };
      bind(document.getElementById('apiKeysSearch'), 'main');
      bind(document.getElementById('apiKeysStickySearch'), 'sticky');
    },

    _onApiKeySearchInput(value, source) {
      this._apiKeysSearch = String(value || '');
      // 悬浮栏里搜索时，结果变少页面变短也要让悬浮栏留着，才能在里面清空
      this._apiKeysStickySearchActive = source === 'sticky' && !!this._apiKeysSearch;
      if (source !== 'main') this._setApiKeySearchFieldValue(document.getElementById('apiKeysSearch'), this._apiKeysSearch);
      if (source !== 'sticky') this._setApiKeySearchFieldValue(document.getElementById('apiKeysStickySearch'), this._apiKeysSearch);
      this._applyKeyTagFilter();
      // 过滤后页面高度变化，需要重新确认悬浮栏显隐（悬浮栏内搜索时保持可见）
      if (this.currentPage === 'apiKeys') this._resyncApiKeysStickyByScroll();
    },

    clearApiKeyFilters() {
      this._keyTagFilter = null;
      this._apiKeysSearch = '';
      this._apiKeysStickySearchActive = false;
      this._setApiKeySearchFieldValue(document.getElementById('apiKeysSearch'), '');
      this._setApiKeySearchFieldValue(document.getElementById('apiKeysStickySearch'), '');
      this.renderKeyTagBar();
      this._applyKeyTagFilter();
    },

    _applyKeyTagFilter() {
      const list = document.getElementById('apiKeysList');
      if (!list) return;
      const tagId = this._keyTagFilter;
      const keyword = String(this._apiKeysSearch || '').trim().toLowerCase();
      const terms = keyword.split(/\s+/).filter(Boolean);
      let totalVisible = 0;
      let totalCards = 0;
      list.querySelectorAll('.api-key-group').forEach(group => {
        let visible = 0;
        group.querySelectorAll('.api-key-card[data-key-id]').forEach(card => {
          totalCards++;
          const ids = [...card.querySelectorAll('.key-tag-chip-sm[data-tag-id]')].map(el => Number(el.dataset.tagId));
          const tagOk = tagId == null || ids.includes(tagId);
          // 多个关键词按 AND 匹配，任一命中卡片搜索索引即可继续
          const haystack = card.dataset.search || '';
          const searchOk = !terms.length || terms.every(term => haystack.includes(term));
          const show = tagOk && searchOk;
          card.style.display = show ? '' : 'none';
          if (show) { visible++; totalVisible++; }
        });
        group.style.display = visible === 0 ? 'none' : '';
        const count = group.querySelector('.api-key-group-count');
        if (count) count.textContent = String(visible);
      });

      const filtering = !!terms.length || tagId != null;
      const empty = document.getElementById('apiKeysFilterEmpty');
      if (empty) empty.hidden = !(filtering && totalCards > 0 && totalVisible === 0);
      if (filtering && totalCards > 0) list.classList.add('is-filtering');
      else list.classList.remove('is-filtering');

      const summary = document.getElementById('apiKeysSearchSummary');
      const summaryText = document.getElementById('apiKeysSearchSummaryText');
      if (summary && summaryText) {
        if (filtering) {
          summary.hidden = false;
          summaryText.textContent = t('显示 {shown} / {total} 个 Key', { shown: totalVisible, total: totalCards });
        } else {
          summary.hidden = true;
          summaryText.textContent = '';
        }
      }
      return totalVisible;
    },

    handleKeyTagDragStart(event, tagId) {
      this._keyTagDragActive = true;
      try {
        event.dataTransfer.setData('text/tag-id', String(tagId));
        event.dataTransfer.effectAllowed = 'copy';
      } catch (_) { /* ignore */ }
      document.getElementById('apiKeysList')?.classList.add('api-keys-compact-drag');
      // 悬浮顶栏内拖拽时，提高列表接收区可见性
      document.getElementById('apiKeysPage')?.classList.add('is-tag-dragging');
    },

    handleKeyTagDragEnd() {
      this._keyTagDragActive = false;
      document.getElementById('apiKeysList')?.classList.remove('api-keys-compact-drag');
      document.getElementById('apiKeysPage')?.classList.remove('is-tag-dragging');
      document.querySelectorAll('.api-key-drag-over').forEach(el => el.classList.remove('api-key-drag-over'));
    },

    // ===== API 密钥悬浮顶栏 =====

    _initApiKeysStickyBar() {
      const sentinel = document.getElementById('apiKeysStickySentinel');
      if (!sentinel) return;

      if (this._apiKeysStickyObserver) {
        this._apiKeysStickyObserver.disconnect();
        this._apiKeysStickyObserver = null;
      }

      // 页面重新进入时把上一次的关键词回填到悬浮栏搜索框
      this._setApiKeySearchFieldValue(document.getElementById('apiKeysStickySearch'), this._apiKeysSearch || '');

      this._bindApiKeysSearch();
      if (!this._apiKeysStickyEventsBound) {
        this._apiKeysStickyEventsBound = true;
        // 焦点离开悬浮栏且搜索为空时，回到按滚动位置判断显隐
        document.getElementById('apiKeysStickyBar')?.addEventListener('focusout', () => {
          setTimeout(() => this._resyncApiKeysStickyByScroll(), 0);
        });
        // 滚动后哨兵进出视口时重新判断（悬浮栏内操作或仍有搜索词时保持）
        window.addEventListener('scroll', () => {
          if (this.currentPage !== 'apiKeys') return;
          const bar = document.getElementById('apiKeysStickyBar');
          if (bar && bar.contains(document.activeElement)) return;
          if (this._apiKeysStickySearchActive && this._apiKeysSearch) return;
          this._resyncApiKeysStickyByScroll();
        }, { passive: true });
      }

      this._apiKeysStickyObserver = new IntersectionObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        // 仅当哨兵滚过视口顶部（筛选区已离开屏幕上方）才显示
        const show = this._isStickySentinelPastTop(entry) && this.currentPage === 'apiKeys';
        this._syncApiKeysStickyVisibility(show);
      }, { root: null, threshold: [0, 0.01, 1], rootMargin: '0px' });

      this._apiKeysStickyObserver.observe(sentinel);
      this._syncApiKeysStickyVisibility(
        this._isStickySentinelPastTop(sentinel) && this.currentPage === 'apiKeys'
      );
    },

    _isStickySentinelPastTop(entryOrEl) {
      const rect = entryOrEl?.boundingClientRect || entryOrEl?.getBoundingClientRect?.();
      return !!(rect && rect.bottom < 0);
    },

    _resyncApiKeysStickyByScroll() {
      const bar = document.getElementById('apiKeysStickyBar');
      const sentinel = document.getElementById('apiKeysStickySentinel');
      if (!bar || !sentinel) return;
      if (!this._apiKeysSearch) this._apiKeysStickySearchActive = false;
      this._syncApiKeysStickyVisibility(
        this._isStickySentinelPastTop(sentinel) && this.currentPage === 'apiKeys'
      );
    },

    _syncApiKeysStickyVisibility(visible) {
      const bar = document.getElementById('apiKeysStickyBar');
      if (!bar) return;
      const onPage = this.currentPage === 'apiKeys';
      // 悬浮栏内搜索时保持可见，否则清空搜索后页面变短，悬浮栏会跟着消失
      const keep = bar.contains(document.activeElement) || this._apiKeysStickySearchActive;
      const shouldShow = onPage && (!!visible || keep);
      const wasVisible = bar.classList.contains('is-visible');
      if (shouldShow === wasVisible) return;
      bar.classList.toggle('is-visible', shouldShow);
      bar.setAttribute('aria-hidden', shouldShow ? 'false' : 'true');
    },

    selectKeyTag(tagId) {
      // 拖拽模式下无需点击选中，保留为 noop
    },

    _openKeyTagPopover(btnEl, { title, name, color, editing = false }) {
      const dialog = document.getElementById('createKeyTagPopover');
      if (!dialog) return;
      const titleEl = document.getElementById('keyTagPopoverTitle');
      if (titleEl) titleEl.textContent = title || t('新建标签');
      const deleteBtn = document.getElementById('keyTagDeleteBtn');
      if (deleteBtn) deleteBtn.style.display = editing ? '' : 'none';
      document.getElementById('createKeyTagName').value = name || '';
      const radios = Array.from(document.querySelectorAll('#createKeyTagColors input[type="radio"]'));
      const match = radios.find(r => r.value === (color || 'var(--info)')) || radios[0];
      if (match) match.checked = true;
      this.updateKeyTagPreview();
      this.showModal('createKeyTagPopover');
      setTimeout(() => document.getElementById('createKeyTagName').focus(), 100);
    },

    showCreateKeyTagPopover(btnEl) {
      this._editingKeyTagId = null;
      this._openKeyTagPopover(btnEl, { title: t('新建标签'), name: '', color: 'var(--info)' });
    },

    showEditKeyTagPopover(tagId, btnEl) {
      const tag = (this._keyTags || []).find(t => Number(t.id) === Number(tagId));
      if (!tag) return;
      this._editingKeyTagId = Number(tagId);
      this._openKeyTagPopover(btnEl, { title: t('编辑标签'), name: tag.name || '', color: tag.color || 'var(--info)', editing: true });
    },

    hideCreateKeyTagPopover() {
      this._editingKeyTagId = null;
      document.getElementById('createKeyTagPopover')?.close?.();
    },

    async deleteEditingKeyTag() {
      const id = this._editingKeyTagId;
      if (!id) return;
      this.hideCreateKeyTagPopover();
      await this.deleteKeyTag(id);
    },

    updateKeyTagPreview() {
      const name = document.getElementById('createKeyTagName')?.value.trim() || t('标签名称');
      const color = document.querySelector('#createKeyTagColors input[type="radio"]:checked')?.value || 'var(--info)';
      const chip = document.getElementById('keyTagPreview');
      if (!chip) return;
      chip.style.borderColor = safeColor(color);
      document.getElementById('keyTagPreviewDot').style.color = safeColor(color);
      document.getElementById('keyTagPreviewName').textContent = name;
    },

    selectTagColor(el) {
      const input = el?.querySelector?.('input[type="radio"]') || el;
      if (input) input.checked = true;
    },

    async saveKeyTag() {
      const name = document.getElementById('createKeyTagName').value.trim();
      if (!name) { this.showToast(t('请输入标签名称'), 'error'); return; }
      const colorEl = document.querySelector('#createKeyTagColors input[type="radio"]:checked');
      const color = colorEl ? colorEl.value : 'var(--info)';
      const editingId = this._editingKeyTagId;
      try {
        const res = editingId
          ? await fetch('/api/user/key-tags/' + editingId, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name, color })
            })
          : await fetch('/api/user/key-tags', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name, color })
            });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          this.showToast(err.error || (editingId ? t('保存失败') : t('创建失败')), 'error');
          return;
        }
        const data = await res.json();
        if (editingId) {
          const idx = this._keyTags.findIndex(t => Number(t.id) === Number(editingId));
          if (idx >= 0) this._keyTags[idx] = { ...this._keyTags[idx], ...data };
          await this.loadApiKeys();
        } else {
          this._keyTags.push(data);
        }
        this.renderKeyTagBar();
        this.hideCreateKeyTagPopover();
        this.showToast(editingId ? t('标签已更新') : t('标签已创建'), 'success');
      } catch (e) {
        this.showToast(editingId ? t('保存标签失败') : t('创建标签失败'), 'error');
      }
    },

    async createKeyTag() {
      return this.saveKeyTag();
    },

    async deleteKeyTag(tagId) {
      if (!await Dialog.confirm(t('删除标签'), t('确定删除此标签？将从所有 API Key 上移除。'), { danger: true, size: 'sm', confirmText: t('删除') })) return;
      try {
        const res = await fetch('/api/user/key-tags/' + tagId, { method: 'DELETE' });
        if (!res.ok) { this.showToast(t('删除失败'), 'error'); return; }
        this._keyTags = this._keyTags.filter(t => t.id !== tagId);
        this.renderKeyTagBar();
        await this.loadApiKeys();
        this.showToast(t('标签已删除'), 'success');
      } catch (e) {
        this.showToast(t('删除标签失败'), 'error');
      }
    },

    renderApiKeyTags(key) {
      const tags = key.tags || [];
      const isOwner = key.is_owner !== false;
      return `<div class="api-key-inline-tags" data-key-id="${key.id}">
        <div class="api-key-inline-tags-track">
          ${tags.map(tag => `
            <span class="key-tag-chip-sm" data-tag-id="${tag.id}" style="border-color:${safeColor(tag.color)};color:${safeColor(tag.color)};background:${safeColor(tag.color)}10;">
              ${escapeHtml(tag.name)}
              ${isOwner ? `<span class="remove-tag" onclick="event.stopPropagation();app.removeTagFromKey(${key.id},${tag.id})" title="${t('移除')}">&times;</span>` : ''}
            </span>`).join('')}
        </div>
        <button type="button" class="api-key-tags-more" style="display:none;"
          data-key-id="${key.id}"
          title="${t('查看更多标签')}"
          onmouseenter="app.onApiKeyTagsMoreEnter(event, ${key.id})"
          onmouseleave="app.onApiKeyTagsMoreLeave(event)"
          onclick="event.stopPropagation();app.toggleApiKeyTagsOverflow(${key.id}, this)">…</button>
        ${isOwner ? `<span class="key-tag-chip-sm key-tag-add-tag-btn" onclick="event.stopPropagation();app.showTagAssignDropdown(${key.id}, this)" title="${t('管理标签')}">+</span>` : ''}
      </div>`;
    },

    _getKeyTagIds(keyId) {
      const fromData = this._lastApiKeys?.find(k => Number(k.id) === Number(keyId));
      if (fromData && Array.isArray(fromData.tags)) {
        return fromData.tags.map(t => Number(t.id)).filter(n => Number.isFinite(n));
      }
      const card = document.querySelector(`.api-key-card[data-key-id="${keyId}"]`);
      if (!card) return [];
      return [...card.querySelectorAll('.key-tag-chip-sm[data-tag-id]')]
        .map(el => parseInt(el.getAttribute('data-tag-id'), 10))
        .filter(n => Number.isFinite(n));
    },

    _bindApiKeyTagsResizeObserver() {
      const list = document.getElementById('apiKeysList');
      if (!list) return;
      if (this._apiKeyTagsResizeObserver) {
        this._apiKeyTagsResizeObserver.disconnect();
      }
      if (typeof ResizeObserver === 'undefined') {
        if (!this._apiKeyTagsResizeBound) {
          this._apiKeyTagsResizeBound = true;
          window.addEventListener('resize', () => this._fitAllApiKeyTags());
        }
        return;
      }
      let timer = null;
      this._apiKeyTagsResizeObserver = new ResizeObserver(() => {
        clearTimeout(timer);
        timer = setTimeout(() => this._fitAllApiKeyTags(), 50);
      });
      this._apiKeyTagsResizeObserver.observe(list);
    },

    _fitAllApiKeyTags() {
      document.querySelectorAll('.api-key-inline-tags').forEach(wrap => this._fitApiKeyTags(wrap));
    },

    _fitApiKeyTags(wrap) {
      if (!wrap) return;
      const track = wrap.querySelector('.api-key-inline-tags-track');
      const moreBtn = wrap.querySelector('.api-key-tags-more');
      const addBtn = wrap.querySelector('.key-tag-add-tag-btn');
      if (!track || !moreBtn || !addBtn) return;

      const chips = [...track.querySelectorAll('.key-tag-chip-sm[data-tag-id]')];
      chips.forEach(c => { c.hidden = false; c.style.display = ''; });
      moreBtn.style.display = 'none';
      moreBtn.textContent = '…';
      delete moreBtn.dataset.hiddenCount;

      if (!chips.length) return;

      // 先全部显示测量
      const wrapStyle = getComputedStyle(wrap);
      const gap = parseFloat(wrapStyle.columnGap || wrapStyle.gap) || 4;
      const addW = addBtn.offsetWidth;
      const wrapW = wrap.clientWidth;
      if (wrapW <= 0) return;

      // 测量 more 按钮宽度（临时显示）
      moreBtn.style.display = 'inline-flex';
      moreBtn.textContent = `+${chips.length}`;
      const moreW = moreBtn.offsetWidth || 28;
      moreBtn.style.display = 'none';
      moreBtn.textContent = '…';

      // 不需要 more 时的可用宽度
      let avail = wrapW - addW - gap;
      let used = 0;
      let overflowFrom = chips.length;
      for (let i = 0; i < chips.length; i++) {
        const w = chips[i].offsetWidth + (i > 0 ? gap : 0);
        if (used + w <= avail + 0.5) {
          used += w;
        } else {
          overflowFrom = i;
          break;
        }
      }

      if (overflowFrom >= chips.length) {
        // 全部放得下
        chips.forEach(c => { c.hidden = false; });
        moreBtn.style.display = 'none';
        return;
      }

      // 需要 more：预留 more 按钮空间重新计算
      avail = wrapW - addW - moreW - gap * 2;
      used = 0;
      overflowFrom = chips.length;
      for (let i = 0; i < chips.length; i++) {
        const w = chips[i].offsetWidth + (i > 0 ? gap : 0);
        if (used + w <= avail + 0.5) {
          used += w;
        } else {
          overflowFrom = i;
          break;
        }
      }
      // 至少一个 more 可见时，确保至少显示 0 个 tag 也能露出 more
      if (overflowFrom === 0 && chips.length > 0) {
        // 若连 1 个都放不下，仍隐藏全部，只显示 more
        overflowFrom = 0;
      }

      chips.forEach((c, i) => {
        c.hidden = i >= overflowFrom;
        c.style.display = i >= overflowFrom ? 'none' : '';
      });
      const hiddenCount = chips.length - overflowFrom;
      moreBtn.style.display = 'inline-flex';
      moreBtn.textContent = hiddenCount > 0 ? `+${hiddenCount}` : '…';
      moreBtn.dataset.hiddenCount = String(hiddenCount);
      moreBtn.title = `${t('还有')}${hiddenCount}${t('个标签，点击或悬停查看')}`;
    },

    _closeApiKeyTagsOverflow() {
      const el = document.getElementById('apiKeyTagsOverflowPopover');
      if (el) el.remove();
      if (this._apiKeyTagsOverflowCloser) {
        document.removeEventListener('click', this._apiKeyTagsOverflowCloser, true);
        this._apiKeyTagsOverflowCloser = null;
      }
      if (this._apiKeyTagsOverflowLeaveTimer) {
        clearTimeout(this._apiKeyTagsOverflowLeaveTimer);
        this._apiKeyTagsOverflowLeaveTimer = null;
      }
    },

    onApiKeyTagsMoreEnter(event, keyId) {
      if (this._apiKeyTagsOverflowLeaveTimer) {
        clearTimeout(this._apiKeyTagsOverflowLeaveTimer);
        this._apiKeyTagsOverflowLeaveTimer = null;
      }
      this.showApiKeyTagsOverflow(keyId, event.currentTarget, { fromHover: true });
    },

    onApiKeyTagsMoreLeave(event) {
      // 若移入浮层则不关
      const related = event.relatedTarget;
      const pop = document.getElementById('apiKeyTagsOverflowPopover');
      if (pop && related && pop.contains(related)) return;
      this._apiKeyTagsOverflowLeaveTimer = setTimeout(() => {
        const p = document.getElementById('apiKeyTagsOverflowPopover');
        if (p && p.matches(':hover')) return;
        // 仅关闭 hover 打开的（带 data-hover）
        if (p && p.dataset.mode === 'hover') this._closeApiKeyTagsOverflow();
      }, 180);
    },

    toggleApiKeyTagsOverflow(keyId, btnEl) {
      const existing = document.getElementById('apiKeyTagsOverflowPopover');
      if (existing && Number(existing.dataset.keyId) === Number(keyId)) {
        this._closeApiKeyTagsOverflow();
        return;
      }
      this.showApiKeyTagsOverflow(keyId, btnEl, { fromHover: false });
    },

    showApiKeyTagsOverflow(keyId, anchorEl, options = {}) {
      const fromHover = !!options.fromHover;
      const existing = document.getElementById('apiKeyTagsOverflowPopover');
      if (existing && Number(existing.dataset.keyId) === Number(keyId)) {
        // 点击升级为 sticky
        if (!fromHover) existing.dataset.mode = 'click';
        return;
      }
      this._closeApiKeyTagsOverflow();

      const key = this._lastApiKeys?.find(k => Number(k.id) === Number(keyId));
      const tags = key?.tags || [];
      const isOwner = key?.is_owner !== false;
      const pop = document.createElement('div');
      pop.id = 'apiKeyTagsOverflowPopover';
      pop.dataset.keyId = String(keyId);
      pop.dataset.mode = fromHover ? 'hover' : 'click';
      pop.className = 'api-key-tags-overflow-popover';

      const listHtml = tags.length
        ? tags.map(tag => `
            <div class="api-key-tags-overflow-item" data-tag-id="${tag.id}">
              <span class="key-tag-chip-sm" style="border-color:${escapeHtml(tag.color)};color:${escapeHtml(tag.color)};background:${escapeHtml(tag.color)}10;">
                ${escapeHtml(tag.name)}
              </span>
              ${isOwner ? `<button type="button" class="api-key-tags-overflow-remove" title="${t('移除标签')}"
                onclick="event.stopPropagation();app.removeTagFromKey(${keyId},${tag.id})">${t('移除')}</button>` : ''}
            </div>`).join('')
        : '<div class="api-key-tags-overflow-empty">' + t('暂无标签') + '</div>';

      setHTML(pop, `
        <div class="api-key-tags-overflow-title">已绑定标签（${tags.length}）</div>
        <div class="api-key-tags-overflow-list">${listHtml}</div>
        ${isOwner ? '<button type="button" class="blora-button api-key-tags-overflow-manage" data-variant="secondary" data-size="sm">' + t('管理全部标签') + '</button>' : ''}
      `);

      pop.querySelector('.api-key-tags-overflow-manage')?.addEventListener('click', (e) => {
        e.stopPropagation();
        this._closeApiKeyTagsOverflow();
        const b = document.querySelector(`.api-key-card[data-key-id="${keyId}"] .key-tag-add-tag-btn`);
        if (b) this.showTagAssignDropdown(keyId, b);
      });

      pop.addEventListener('mouseenter', () => {
        if (this._apiKeyTagsOverflowLeaveTimer) {
          clearTimeout(this._apiKeyTagsOverflowLeaveTimer);
          this._apiKeyTagsOverflowLeaveTimer = null;
        }
      });
      pop.addEventListener('mouseleave', () => {
        if (pop.dataset.mode === 'hover') {
          this._apiKeyTagsOverflowLeaveTimer = setTimeout(() => this._closeApiKeyTagsOverflow(), 120);
        }
      });

      document.body.appendChild(pop);
      const rect = anchorEl.getBoundingClientRect();
      const popW = pop.offsetWidth || 220;
      const left = Math.min(Math.max(8, rect.left), window.innerWidth - popW - 8);
      let top = rect.bottom + 6;
      if (top + pop.offsetHeight > window.innerHeight - 8) {
        top = Math.max(8, rect.top - pop.offsetHeight - 6);
      }
      pop.style.left = `${left}px`;
      pop.style.top = `${top}px`;

      this._apiKeyTagsOverflowCloser = (e) => {
        if (pop.contains(e.target) || anchorEl.contains?.(e.target) || e.target === anchorEl) return;
        this._closeApiKeyTagsOverflow();
      };
      setTimeout(() => document.addEventListener('click', this._apiKeyTagsOverflowCloser, true), 0);
    },

    showTagAssignDropdown(keyId, btnEl) {
      // 先关闭已有浮层
      const existing = document.getElementById('tagAssignDropdown');
      if (existing) existing.remove();
      this._closeApiKeyTagsOverflow();

      const key = this._lastApiKeys?.find(k => Number(k.id) === Number(keyId));
      const currentTagIds = new Set((key?.tags || []).map(t => Number(t.id)));

      const dropdown = document.createElement('div');
      dropdown.id = 'tagAssignDropdown';
      dropdown.className = 'api-key-tag-assign-dropdown';

      const rect = btnEl.getBoundingClientRect();
      dropdown.style.top = (rect.bottom + 4) + 'px';
      dropdown.style.left = Math.max(8, rect.left) + 'px';

      if (this._keyTags.length === 0) {
        setHTML(dropdown, '<div class="api-key-tag-assign-empty">' + t('暂无标签，请先在上方创建') + '</div>');
      } else {
        setHTML(dropdown, this._keyTags.map(tag => {
          const has = currentTagIds.has(Number(tag.id));
          return `<div class="api-key-tag-assign-item${has ? ' is-on' : ''}"
                       onclick="app.toggleTagInDropdown(${keyId},${tag.id})">
            <span style="color:${escapeHtml(tag.color)};">${has ? '✓' : '○'}</span>
            <span>${escapeHtml(tag.name)}</span>
          </div>`;
        }).join(''));
      }

      document.body.appendChild(dropdown);

      // 点击外部关闭
      const closer = (e) => {
        if (!dropdown.contains(e.target) && e.target !== btnEl) {
          dropdown.remove();
          document.removeEventListener('click', closer);
        }
      };
      setTimeout(() => document.addEventListener('click', closer), 0);
    },

    async toggleTagInDropdown(keyId, tagId) {
      await this.toggleKeyTag(keyId, tagId);
      // loadApiKeys 已刷新；若浮层还在则重开
      const dropdown = document.getElementById('tagAssignDropdown');
      if (dropdown) {
        const btnEl = document.querySelector(`.api-key-card[data-key-id="${keyId}"] .key-tag-add-tag-btn`);
        if (btnEl) {
          dropdown.remove();
          this.showTagAssignDropdown(keyId, btnEl);
        }
      }
    },

    handleApiKeyDragOver(event) {
      if (!event.dataTransfer?.types?.includes('text/tag-id') && !this._keyTagDragActive) return;
      event.preventDefault();
      try { event.dataTransfer.dropEffect = 'copy'; } catch (_) { /* ignore */ }
      event.currentTarget.closest('.api-key-card')?.classList.add('api-key-drag-over');
    },

    handleApiKeyDragLeave(event) {
      const card = event.currentTarget.closest('.api-key-card');
      if (!card) return;
      if (card.contains(event.relatedTarget)) return;
      card.classList.remove('api-key-drag-over');
    },

    handleApiKeyDrop(event, keyId) {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.closest('.api-key-card')?.classList.remove('api-key-drag-over');
      const tagId = parseInt(event.dataTransfer.getData('text/tag-id'));
      if (!tagId) return;
      this.toggleKeyTag(keyId, tagId);
    },

    // ===== API Key 卡片拖拽排序 =====

    handleApiKeySortStart(event, handleEl) {
      const card = handleEl.closest('.api-key-card');
      if (!card) return;
      // 与标签拖拽（text/tag-id）区分
      try {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/key-sort', card.dataset.keyId);
      } catch (_) { /* ignore */ }
      this._keySortDragId = Number(card.dataset.keyId);
      card.classList.add('api-key-sort-dragging');
    },

    handleApiKeySortEnd() {
      this._keySortDragId = null;
      document.querySelectorAll('.api-key-card.api-key-sort-dragging, .api-key-card.api-key-sort-over-top, .api-key-card.api-key-sort-over-bottom')
        .forEach(el => el.classList.remove('api-key-sort-dragging', 'api-key-sort-over-top', 'api-key-sort-over-bottom'));
    },

    _isApiKeySortDrag(event) {
      return this._keySortDragId != null || (event.dataTransfer?.types || []).includes('text/key-sort');
    },

    handleApiKeySortOver(event) {
      if (!this._isApiKeySortDrag(event)) return;
      const card = event.currentTarget.closest('.api-key-card');
      if (!card || Number(card.dataset.keyId) === this._keySortDragId) return;
      event.preventDefault();
      try { event.dataTransfer.dropEffect = 'move'; } catch (_) { /* ignore */ }
      const rect = card.getBoundingClientRect();
      const before = event.clientY < rect.top + rect.height / 2;
      this._keySortDropBefore = before;
      card.classList.toggle('api-key-sort-over-top', before);
      card.classList.toggle('api-key-sort-over-bottom', !before);
    },

    handleApiKeySortLeave(event) {
      if (!this._isApiKeySortDrag(event)) return;
      const card = event.currentTarget.closest('.api-key-card');
      if (!card || card.contains(event.relatedTarget)) return;
      card.classList.remove('api-key-sort-over-top', 'api-key-sort-over-bottom');
    },

    async handleApiKeySortDrop(event, targetKeyId) {
      if (!this._isApiKeySortDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const fromId = this._keySortDragId ?? Number(event.dataTransfer.getData('text/key-sort'));
      this.handleApiKeySortEnd();
      const toId = Number(targetKeyId);
      if (!fromId || !toId || fromId === toId) return;

      const list = document.querySelectorAll('#apiKeysList .api-key-card');
      const idsInOrder = Array.from(list).map(el => Number(el.dataset.keyId)).filter(Boolean);
      const fromIdx = idsInOrder.indexOf(fromId);
      const toIdx = idsInOrder.indexOf(toId);
      if (fromIdx < 0 || toIdx < 0) return;
      idsInOrder.splice(fromIdx, 1);
      const before = this._keySortDropBefore !== false;
      let insertIdx = idsInOrder.indexOf(toId);
      if (!before) insertIdx += 1;
      idsInOrder.splice(insertIdx, 0, fromId);

      try {
        const res = await fetch('/api/user/api-keys/reorder', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderedIds: idsInOrder })
        });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || t('保存失败'));
        this.showToast(t('顺序已保存'), 'success');
      } catch (e) {
        this.showToast(e.message || t('保存顺序失败'), 'error');
      }
      await this.loadApiKeys();
    },

    async toggleKeyTag(keyId, tagId) {
      try {
        const tid = Number(tagId);
        const existingIds = this._getKeyTagIds(keyId);
        const hasTag = existingIds.includes(tid);
        const newTagIds = hasTag ? existingIds.filter(id => id !== tid) : [...existingIds, tid];

        const res = await fetch('/api/user/api-keys/' + keyId + '/tags', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tagIds: newTagIds })
        });
        if (!res.ok) { this.showToast(t('操作失败'), 'error'); return; }
        this.showToast(hasTag ? t('标签已移除') : t('标签已添加'), 'success');
        await this.loadApiKeys();
      } catch (e) {
        this.showToast(t('操作失败'), 'error');
      }
    },

    async removeTagFromKey(keyId, tagId) {
      if (!await Dialog.confirm(t('移除标签'), t('确定移除此标签？'), { danger: true, size: 'sm', confirmText: t('移除') })) return;
      try {
        const tid = Number(tagId);
        const newTagIds = this._getKeyTagIds(keyId).filter(id => id !== tid);
        const res = await fetch('/api/user/api-keys/' + keyId + '/tags', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tagIds: newTagIds })
        });
        if (!res.ok) { this.showToast(t('移除标签失败'), 'error'); return; }
        this.showToast(t('标签已移除'), 'success');
        await this.loadApiKeys();
      } catch (e) {
        this.showToast(t('移除标签失败'), 'error');
      }
    },

    copyKeyPrefix(prefix, btnEl) {
      if (!prefix) return;
      const doCopy = async () => {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(prefix);
          return true;
        }
        const ta = document.createElement('textarea');
        ta.value = prefix;
        ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      };
      doCopy().then(ok => {
        if (ok) {
          const btn = btnEl || event?.target?.closest('.copy-btn');
          if (btn) {
            btn.classList.add('copied');
            setHTML(btn, `${this.getSFIcon('checkmark', 14)}${t('已复制')}`);
            setTimeout(() => {
              btn.classList.remove('copied');
              setHTML(btn, `${this.getSFIcon('document.on.document', 14)}${t('复制')}`);
            }, 2000);
          }
          this.showToast(t('已复制到剪贴板'), 'success');
        }
      }).catch(() => {
        this.showToast(t('复制失败，请手动复制'), 'error');
      });
    },

    _maskApiKey(fullKey) {
      if (!fullKey) return '—';
      if (fullKey.length > 16) return fullKey.slice(0, 10) + ' ··· ' + fullKey.slice(-4);
      return fullKey.slice(0, 12) + '····';
    },

    toggleKeyVisibility(el) {
      if (!el) return;
      const isVisible = el.dataset.visible === 'true';
      if (isVisible) {
        el.textContent = this._maskApiKey(el.dataset.fullkey || '');
        el.dataset.visible = 'false';
      } else {
        el.dataset.visible = 'true';
        el.textContent = el.dataset.fullkey || el.textContent;
      }
      // 更新同区域的眼睛按钮图标状态
      const prefix = el.closest('.api-key-prefix');
      if (prefix) {
        const eyeBtn = prefix.querySelector('.copy-btn[title="显示/隐藏"], .copy-btn[data-i18n-title="显示/隐藏"]');
        if (eyeBtn) {
          const iconName = el.dataset.visible === 'true' ? 'eye-off' : 'eye';
          setHTML(eyeBtn, `<span data-icon="${iconName}" aria-hidden="true"></span>`);
        }
      }
    },

    copyFullKey(key, btnEl) {
      if (!key) return;
      const doCopy = async () => {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(key);
          return true;
        }
        const ta = document.createElement('textarea');
        ta.value = key;
        ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      };
      doCopy().then(ok => {
        if (ok) {
          const btn = btnEl || event?.target?.closest('.copy-btn');
          if (btn) {
            const origChildren = [...btn.childNodes].map(node => node.cloneNode(true));
            setHTML(btn, raw(`<span data-icon="check" aria-hidden="true"></span><span>${t('已复制')}</span>`));
            setTimeout(() => {
              clearChildren(btn);
              origChildren.forEach(node => btn.appendChild(node.cloneNode(true)));
            }, 2000);
          }
          this.showToast(t('已复制到剪贴板'), 'success');
        }
      }).catch(() => {
        this.showToast(t('复制失败，请手动复制'), 'error');
      });
    },

    async showKeyModels(keyId) {
      const container = setBloraState('keyModelsContent', 'loading');
      this._configureKeyModelsModal({
        title: t('模型队列（失败按顺序回退）'),
        picker: true,
        saveVisible: true,
        saveText: t('保存队列'),
        cancelText: t('关闭')
      });
      this._editingKeyModelsId = keyId;
      this._saveKeyModelsOverride = null;
      this._keyModelPicker = null;
      setHTML(container, pageLoadingHtml(t('加载中...')));
      this.showModal('keyModelsModal');

      try {
        const [libraryRes, assignedRes, tagsRes] = await Promise.all([
          fetch('/api/user/model-library'),
          fetch(`/api/user/api-keys/${keyId}/models`),
          fetch('/api/user/provider-tags').catch(() => null)
        ]);
        if (!libraryRes.ok || !assignedRes.ok) {
          setBloraState('keyModelsContent', 'error');
          setHTML(container, '<p style="color:var(--destructive);text-align:center;padding:32px;">' + t('加载失败') + '</p>');
          return;
        }

        const libraryData = await libraryRes.json();
        const assignedPayload = await assignedRes.json();
        const assignedModels = this._normalizeKeyModelsPayload(assignedPayload);
        const queue = this._normalizeKeyModelQueue(assignedPayload);
        const selectedModel = queue[0] || assignedModels.find(m => m.assigned);
        const tags = tagsRes && tagsRes.ok ? await tagsRes.json().catch(() => []) : [];

        this._keyModelPicker = {
          keyId,
          data: libraryData,
          queue: queue.map(m => ({
            id: String(m.model_id || m.id),
            name: m.name || m.model_id || m.id
          })),
          currentModel: selectedModel
            ? { id: selectedModel.id || selectedModel.model_id, name: selectedModel.name || selectedModel.id || selectedModel.model_id }
            : null,
          assignedModelIds: new Set(queue.map(m => String(m.model_id || m.id))),
          providerTags: Array.isArray(tags) ? tags : [],
          search: '',
          providerFilter: 'all',
          seriesFilter: 'all',
          testFilter: 'all',
          providerTagFilter: 'all',
          sort: 'default',
          loadingProviders: new Set(),
          loadingPromises: new Map(),
          searchRafPending: false
        };

        this._renderKeyModelPickerShell();
        setBloraState('keyModelsContent', 'success');
        this._populateKeyModelPickerFilters();
        this.filterAndRenderKeyModelPicker();
      } catch (error) {
        console.error(t('加载密钥模型列表失败:'), error);
        setBloraState('keyModelsContent', 'error');
        setHTML(container, '<p style="color:var(--destructive);text-align:center;padding:32px;">' + t('加载失败') + '</p>');
      }
    },

    async saveKeyModels() {
      // Fusion 配置有独立的保存逻辑
      if (this._saveKeyModelsOverride) {
        await this._saveKeyModelsOverride();
        return;
      }

      const keyId = this._editingKeyModelsId;
      if (!keyId) return;

      // 有序模型队列
      if (this._keyModelPicker?.keyId) {
        const modelIds = (this._keyModelPicker.queue || []).map(m => m.id);
        try {
          const res = await fetch(`/api/user/api-keys/${keyId}/models`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ modelIds })
          });
          if (res.ok) {
            this.closeModals();
            await this.loadApiKeys();
            this.showToast(modelIds.length ? `${t('已保存模型队列（')}${modelIds.length}${t('个）')}` : t('已清空模型绑定'), 'success');
          } else {
            const err = await res.json().catch(() => ({}));
            this.showToast(err.error || t('保存失败'), 'error');
          }
        } catch (error) {
          console.error(t('保存密钥模型队列失败:'), error);
          this.showToast(t('保存失败'), 'error');
        }
        return;
      }

      const selected = document.querySelector('input[name="keyModelRadio"]:checked');
      const modelId = selected ? selected.value : null;

      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/models`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelId })
        });
        if (res.ok) {
          this.closeModals();
          this.loadApiKeys();
        } else {
          alert(t('保存失败'));
        }
      } catch (error) {
        console.error(t('保存密钥模型失败:'), error);
        alert(t('保存失败'));
      }
    },

    _normalizeKeyModelsPayload(payload) {
      if (Array.isArray(payload)) return payload;
      if (!Array.isArray(payload?.models)) return [];
      return payload.models.map(item => {
        if (item && typeof item === 'object') return item;
        return { id: item, model_id: item, name: item, assigned: true };
      });
    },

    _normalizeKeyModelQueue(payload) {
      const pickName = (item, id) => {
        const n = item?.name || item?.alias || item?.upstream_model_id || '';
        if (n && String(n).trim() && String(n) !== String(id)) return String(n).trim();
        return String(id);
      };
      if (Array.isArray(payload?.queue) && payload.queue.length) {
        return payload.queue.map((item, idx) => {
          const id = item.model_id || item.id;
          return {
            model_id: id,
            id,
            name: pickName(item, id),
            sort_order: item.sort_order != null ? item.sort_order : idx
          };
        });
      }
      // 兼容旧数组响应：用 assigned 项作为队列
      const models = this._normalizeKeyModelsPayload(payload);
      const assigned = models.filter(m => m.assigned);
      assigned.sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
      return assigned.map((m, idx) => {
        const id = m.model_id || m.id;
        return {
          model_id: id,
          id,
          name: pickName(m, id),
          sort_order: m.sort_order != null ? m.sort_order : idx
        };
      });
    },

    _configureKeyModelsModal({ title, picker = false, saveVisible = true, saveText = t('保存'), cancelText = t('取消') }) {
      const dialog = document.getElementById('keyModelsModal');
      const titleEl = document.getElementById('keyModelsTitle');
      const saveBtn = document.getElementById('keyModelsSaveBtn');
      const cancelBtn = document.getElementById('keyModelsCancelBtn');
      if (dialog) dialog.toggleAttribute('data-picker', picker);
      if (cancelBtn) cancelBtn.textContent = cancelText;
      if (titleEl) titleEl.textContent = title || t('管理可用模型');
      if (saveBtn) {
        saveBtn.style.display = saveVisible ? '' : 'none';
        saveBtn.textContent = saveText;
      }
    },

    _jsString(value) {
      return String(value ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029')
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026');
    },

    _renderKeyModelPickerShell() {
      const container = document.getElementById('keyModelsContent');
      if (!container) return;
      setHTML(container, `
        <div class="model-picker key-model-picker kp-stack">
          <div class="kp-filters">
            <blora-search id="keyModelPickerSearch" class="kp-filters__search" label="${escapeHtml(t('搜索模型'))}" placeholder="${escapeHtml(t('搜索模型、供应商、Team...'))}"></blora-search>
            <blora-select id="keyModelPickerProvider"><blora-option value="all">全部供应商</blora-option></blora-select>
            <blora-select id="keyModelPickerSeries"><blora-option value="all">全部系列</blora-option></blora-select>
            <blora-select id="keyModelPickerProviderTag"><blora-option value="all">全部标签</blora-option></blora-select>
            <blora-select id="keyModelPickerTest" value="all">
              <blora-option value="all">全部状态</blora-option>
              <blora-option value="pass">测试通过</blora-option>
              <blora-option value="fail">测试失败</blora-option>
              <blora-option value="untested">未测试</blora-option>
            </blora-select>
            <blora-select id="keyModelPickerSort" value="default">
              <blora-option value="default">默认排序</blora-option>
              <blora-option value="price_asc">价格低→高</blora-option>
              <blora-option value="price_desc">价格高→低</blora-option>
              <blora-option value="name_asc">名称 A-Z</blora-option>
              <blora-option value="name_desc">名称 Z-A</blora-option>
              <blora-option value="test_latency_asc">测试最快</blora-option>
              <blora-option value="test_latency_desc">测试最慢</blora-option>
              <blora-option value="test_tps_desc">吞吐最高</blora-option>
            </blora-select>
          </div>
          <section class="kp-queue" aria-labelledby="kpQueueTitle">
            <div class="kp-queue__head">
              <span id="kpQueueTitle" class="kp-queue__title">${t('请求队列')}</span>
              <span class="kp-queue__hint">${t('拖拽排序 · 从左到右依次尝试，失败自动回退（最多 10 个）')}</span>
            </div>
            <div id="keyModelQueueList" class="kp-queue__list"></div>
          </section>
          <div id="keyModelPickerCount" class="kp-count" hidden></div>
          <div id="keyModelPickerContent" class="model-library-grid model-picker-scroll key-model-picker-grid kp-list"></div>
        </div>
      `);
      this._renderKeyModelQueueList();
      this._ensureKeyModelQueueDragBound();

      document.getElementById('keyModelPickerSearch')?.addEventListener('input', (e) => {
        if (!this._keyModelPicker) return;
        this._keyModelPicker.search = e.target.value;
        if (this._keyModelPicker.searchTimer) clearTimeout(this._keyModelPicker.searchTimer);
        this._keyModelPicker.searchTimer = setTimeout(() => this.filterAndRenderKeyModelPicker(), 280);
      });
      document.getElementById('keyModelPickerProvider')?.addEventListener('change', (e) => {
        if (!this._keyModelPicker) return;
        this._keyModelPicker.providerFilter = e.target.value;
        this.filterAndRenderKeyModelPicker();
      });
      document.getElementById('keyModelPickerSeries')?.addEventListener('change', (e) => {
        if (!this._keyModelPicker) return;
        this._keyModelPicker.seriesFilter = e.target.value;
        this.filterAndRenderKeyModelPicker();
      });
      document.getElementById('keyModelPickerProviderTag')?.addEventListener('change', (e) => {
        if (!this._keyModelPicker) return;
        this._keyModelPicker.providerTagFilter = e.target.value;
        this.filterAndRenderKeyModelPicker();
      });
      document.getElementById('keyModelPickerTest')?.addEventListener('change', (e) => {
        if (!this._keyModelPicker) return;
        this._keyModelPicker.testFilter = e.target.value;
        this.filterAndRenderKeyModelPicker();
      });
      document.getElementById('keyModelPickerSort')?.addEventListener('change', (e) => {
        if (!this._keyModelPicker) return;
        this._keyModelPicker.sort = e.target.value;
        this.filterAndRenderKeyModelPicker();
      });
    },

    _populateKeyModelPickerFilters() {
      const ctx = this._keyModelPicker;
      if (!ctx?.data?.teams) return;
      const providers = new Set();
      for (const team of ctx.data.teams || []) {
        for (const provider of team.providers || []) providers.add(provider.provider_name);
      }
      const providerSelect = document.getElementById('keyModelPickerProvider');
      if (providerSelect) {
        setHTML(providerSelect, '<blora-option value="all">' + t('全部供应商') + '</blora-option>' +
          [...providers].sort().map(p => `<blora-option value="${escapeHtml(p)}">${escapeHtml(p)}</blora-option>`).join(''));
        providerSelect.value = providers.has(ctx.providerFilter) ? ctx.providerFilter : 'all';
        ctx.providerFilter = providerSelect.value;
      }

      const tagSelect = document.getElementById('keyModelPickerProviderTag');
      if (tagSelect) {
        const tags = ctx.providerTags || [];
        setHTML(tagSelect, '<blora-option value="all">' + t('全部标签') + '</blora-option>' +
          tags.map(t => `<blora-option value="tag:${t.id}">${escapeHtml(t.name)}</blora-option>`).join(''));
        const values = ['all', ...tags.map(t => `tag:${t.id}`)];
        tagSelect.value = values.includes(ctx.providerTagFilter) ? ctx.providerTagFilter : 'all';
        ctx.providerTagFilter = tagSelect.value;
      }

      this._rebuildKeyModelPickerSeriesFilter();
    },

    _rebuildKeyModelPickerSeriesFilter() {
      const ctx = this._keyModelPicker;
      const series = new Set();
      if (ctx?.data) {
        for (const team of ctx.data.teams || []) {
          for (const provider of team.providers || []) {
            if (!provider.models_loaded) continue;
            for (const model of provider.models || []) {
              if (model.series) series.add(model.series);
            }
          }
        }
      }
      const select = document.getElementById('keyModelPickerSeries');
      if (!select) return;
      const prev = ctx?.seriesFilter || 'all';
      setHTML(select, '<blora-option value="all">' + t('全部系列') + '</blora-option>' +
        [...series].sort().map(s => `<blora-option value="${escapeHtml(s)}">${escapeHtml(s)}</blora-option>`).join(''));
      select.value = prev === 'all' || series.has(prev) ? prev : 'all';
      if (ctx) ctx.seriesFilter = select.value;
    },

    _shouldUseKeyPickerGlobalSearch(ctx) {
      return !!(ctx.search || '').trim() ||
        (ctx.seriesFilter && ctx.seriesFilter !== 'all') ||
        (ctx.testFilter && ctx.testFilter !== 'all');
    },

    async filterAndRenderKeyModelPicker() {
      const ctx = this._keyModelPicker;
      if (!ctx?.data) return;
      const search = (ctx.search || '').toLowerCase();
      const providerFilter = ctx.providerFilter;
      const seriesFilter = ctx.seriesFilter;
      const testFilter = ctx.testFilter;
      const tagFilter = ctx.providerTagFilter;
      const sort = ctx.sort;

      // 搜索/系列/测试状态：服务端全局搜索（与模型库同接口）
      if (this._shouldUseKeyPickerGlobalSearch(ctx)) {
        await this._runKeyPickerGlobalSearch(ctx);
        return;
      }

      if (providerFilter !== 'all') this._ensureKeyPickerProviderModelsLoadedByName(providerFilter);

      const filtered = {
        ...ctx.data,
        teams: (ctx.data.teams || []).map(team => ({
          ...team,
          providers: (team.providers || [])
            .filter(provider => {
              if (providerFilter !== 'all' && provider.provider_name !== providerFilter) return false;
              if (tagFilter !== 'all' && tagFilter.startsWith('tag:')) {
                const filterTagId = parseInt(tagFilter.replace('tag:', ''), 10);
                if (!(provider.tags || []).some(t => t.id === filterTagId)) return false;
              }
              return true;
            })
            .map(provider => ({
              ...provider,
              models: provider.models_loaded ? (provider.models || []) : []
            }))
        })).filter(team => team.providers && team.providers.length > 0)
      };

      if (sort !== 'default') {
        filtered.teams.forEach(team => {
          this._sortKeyPickerProviders(team.providers, sort);
          team.providers.forEach(provider => this._sortKeyPickerModels(provider.models, sort));
        });
      }

      const countEl = document.getElementById('keyModelPickerCount');
      if (countEl) {
        const hasFilter = providerFilter !== 'all' || tagFilter !== 'all';
        countEl.hidden = !hasFilter;
        if (hasFilter) {
          let totalModels = 0;
          filtered.teams.forEach(team => team.providers.forEach(provider => {
            totalModels += provider.model_count ?? provider.models?.length ?? 0;
          }));
          countEl.textContent = `${t('共')}${totalModels}${t('个模型（骨架统计）')}`;
        }
      }

      const expandedState = this._captureKeyPickerExpandedState();
      setBloraState('keyModelsContent', filtered.teams.some(team => team.providers?.some(provider => (provider.models || []).length)) ? 'success' : 'empty');
      this._renderKeyModelPickerLibrary(filtered);
      this._restoreKeyPickerExpandedState(expandedState);
    },

    async _runKeyPickerGlobalSearch(ctx) {
      const seq = (ctx.globalSearchSeq = (ctx.globalSearchSeq || 0) + 1);
      const container = document.getElementById('keyModelPickerContent');
      const countEl = document.getElementById('keyModelPickerCount');
      if (container) {
        setHTML(container, '<div class="empty-state" style="padding:32px 16px;text-align:center;"><p style="color:var(--muted-foreground);margin:0;">' + t('搜索中...') + '</p></div>');
      }
      try {
        const params = new URLSearchParams();
        params.set('page', '1');
        params.set('limit', '40');
        const q = (ctx.search || '').trim();
        if (q) params.set('q', q);
        if (ctx.providerFilter && ctx.providerFilter !== 'all') params.set('provider', ctx.providerFilter);
        if (ctx.seriesFilter && ctx.seriesFilter !== 'all') params.set('series', ctx.seriesFilter);
        if (ctx.testFilter && ctx.testFilter !== 'all') params.set('test', ctx.testFilter);
        if (ctx.providerTagFilter && ctx.providerTagFilter !== 'all') params.set('tag', ctx.providerTagFilter);
        if (ctx.sort && ctx.sort !== 'default') params.set('sort', ctx.sort);

        const res = await fetch(`/api/user/model-library/search?${params.toString()}`);
        if (!res.ok) throw new Error(t('搜索失败'));
        const data = await res.json();
        if (!data || typeof data !== 'object' || !Array.isArray(data.models)) throw new Error(t('搜索失败'));
        if (seq !== ctx.globalSearchSeq || this._keyModelPicker !== ctx) return;
        if (!this._shouldUseKeyPickerGlobalSearch(ctx)) return;

        const models = data.models || [];
        // 缓存搜索结果，供加入队列时解析展示名
        ctx._globalSearchModels = models;
        if (countEl) {
          countEl.hidden = false;
          countEl.textContent = `${t('找到')}${data.pagination?.total ?? models.length}${t('个模型')}`;
        }
        if (!models.length) {
          setBloraState('keyModelsContent', 'empty');
          if (container) {
            setHTML(container, `<blora-empty title="${escapeHtml(t('没有符合条件的模型'))}"></blora-empty>`);
          }
          return;
        }

        // 扁平结果：按 team 分组后直接列模型（不走供应商展开）
        const teamMap = new Map();
        for (const model of models) {
          const tid = model.team_id;
          if (!teamMap.has(tid)) {
            teamMap.set(tid, {
              team_id: tid,
              team_name: model.team_name || 'Team',
              is_personal: model.is_personal,
              is_default: model.is_default,
              models: []
            });
          }
          teamMap.get(tid).models.push(model);
        }

        if (!container) return;
        setBloraState('keyModelsContent', 'success');
        setHTML(container, [...teamMap.values()].map(team => `
          <div class="model-library-team model-search-team">
            <div class="model-library-team-header" style="cursor:default;">
              <h3>${escapeHtml(team.team_name)}</h3>
              ${team.is_personal ? '<span class="team-badge">' + t('个人') + '</span>' : ''}
            </div>
            <div class="model-library-list model-search-list">
              ${team.models.map(model => this._renderModelLibraryItem(model, team, ctx.currentModel, model.provider_enabled === false, {
                mode: 'keyPicker',
                onClick: `app.selectKeyModelFromPicker('${this._jsString(model.model_id || model.id)}','${this._jsString(model.name || model.alias || model.upstream_model_id || '')}')`,
                subtitle: ''
              })).join('')}
            </div>
          </div>
        `).join(''));
      } catch (e) {
        if (seq !== ctx.globalSearchSeq) return;
        setBloraState('keyModelsContent', 'error');
        console.warn(t('[API Key 模型选择] 全局搜索失败:'), e);
        if (container) {
          setHTML(container, '<div class="empty-state" style="padding:32px 16px;text-align:center;"><p style="color:var(--destructive);margin:0;">' + t('搜索失败，请重试') + '</p></div>');
        }
      }
    },

    _modelMatchesKeyPickerSearch(model, search) {
      return (model.name || '').toLowerCase().includes(search) ||
        (model.description || '').toLowerCase().includes(search) ||
        (model.alias || '').toLowerCase().includes(search) ||
        (model.series || '').toLowerCase().includes(search) ||
        (model.upstream_model_id || '').toLowerCase().includes(search);
    },

    _sortKeyPickerProviders(providers, sort) {
      if (!providers || providers.length < 2) return;
      if (sort === 'name_asc') providers.sort((a, b) => (a.provider_name || '').localeCompare(b.provider_name || ''));
      else if (sort === 'name_desc') providers.sort((a, b) => (b.provider_name || '').localeCompare(a.provider_name || ''));
      else if (sort === 'price_asc' || sort === 'price_desc') {
        const minPrice = provider => {
          const prices = (provider.models || []).map(model => model.input_price_per_1k_tokens ?? Infinity);
          return prices.length ? Math.min(...prices) : Infinity;
        };
        providers.sort((a, b) => sort === 'price_asc' ? minPrice(a) - minPrice(b) : minPrice(b) - minPrice(a));
      }
    },

    _sortKeyPickerModels(models, sort) {
      if (!models || models.length < 2) return;
      if (sort === 'price_asc') models.sort((a, b) => (a.input_price_per_1k_tokens || 0) - (b.input_price_per_1k_tokens || 0));
      else if (sort === 'price_desc') models.sort((a, b) => (b.input_price_per_1k_tokens || 0) - (a.input_price_per_1k_tokens || 0));
      else if (sort === 'name_asc') models.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
      else if (sort === 'name_desc') models.sort((a, b) => (b.name || '').localeCompare(a.name || ''));
      else if (sort === 'test_latency_asc') this._sortTestModels(models, 'latency', 'asc');
      else if (sort === 'test_latency_desc') this._sortTestModels(models, 'latency', 'desc');
      else if (sort === 'test_tps_desc') this._sortTestModels(models, 'tps');
    },

    _renderKeyModelPickerLibrary(libraryData) {
      const container = document.getElementById('keyModelPickerContent');
      if (!container) return;
      if (!libraryData.teams || libraryData.teams.length === 0) {
        setBloraState('keyModelsContent', 'empty');
        setHTML(container, '<div class="empty-state" style="padding:48px 20px;text-align:center;"><p style="font-size:15px;color:var(--muted-foreground);margin:0;">' + t('暂无可用模型') + '</p></div>');
        return;
      }

      const hasProviders = libraryData.teams.some(team => team.providers && team.providers.length > 0);
      if (!hasProviders) {
        setBloraState('keyModelsContent', 'empty');
        setHTML(container, '<div class="empty-state" style="padding:48px 20px;text-align:center;"><p style="font-size:15px;color:var(--muted-foreground);margin:0;">' + t('请尝试调整筛选条件') + '</p></div>');
        return;
      }

      setHTML(container, libraryData.teams.map((team, teamIndex) => {
        if (!team.providers || team.providers.length === 0) return '';
        return `
          <div class="model-library-team" data-picker-team-index="${teamIndex}" data-team-id="${escapeHtml(String(team.team_id))}">
            <div class="model-library-team-header" onclick="app.toggleKeyModelPickerTeam(${teamIndex})">
              <svg class="collapse-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
              <h3>${escapeHtml(team.team_name)}</h3>
              ${team.is_personal ? '<span class="blora-badge team-badge" data-variant="info">' + t('个人') + '</span>' : ''}
              ${team.is_default ? '<span class="blora-badge team-badge" data-variant="neutral">' + t('默认') + '</span>' : ''}
            </div>
            <div class="model-library-team-content">
              ${team.providers.map((provider, providerIndex) => this._renderKeyPickerProvider(team, provider, teamIndex, providerIndex)).join('')}
            </div>
          </div>
        `;
      }).join(''));
    },

    _renderKeyPickerProvider(team, provider, teamIndex, providerIndex) {
      const isProviderDisabled = provider.provider_enabled === false;
      const providerKey = this._keyPickerProviderKey(team, provider);
      const hasModels = provider.models_loaded && provider.models && provider.models.length > 0;
      const totalCount = provider.model_count != null ? provider.model_count : (provider.pagination?.total ?? (provider.models ? provider.models.length : 0));
      return `
        <div class="blora-card model-library-provider collapsed ${isProviderDisabled ? 'provider-disabled' : ''}" data-variant="hover"
             data-picker-provider-index="${teamIndex}-${providerIndex}"
             data-team-id="${escapeHtml(String(team.team_id))}"
             data-provider-id="${escapeHtml(String(provider.provider_id))}"
             style="${isProviderDisabled ? 'position:relative;' : ''}">
          ${isProviderDisabled ? '<div class="provider-disabled-overlay"></div>' : ''}
          <div class="model-library-provider-header" onclick="app.toggleKeyModelPickerProvider(${teamIndex}, ${providerIndex})">
            <div class="model-library-provider-title">
              <svg class="collapse-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
              ${renderProviderNameTag(provider.provider_name)}
              ${this._renderProviderTestSummary(provider)}
              ${(provider.tags || []).map(t =>
                `<span class="blora-badge model-item-badge" data-variant="neutral" style="--badge-accent:${safeColor(t.color)};">${escapeHtml(t.name)}</span>`
              ).join('')}
              ${isProviderDisabled ? '<span class="blora-badge" data-variant="danger">' + t('已禁用') + '</span>' : ''}
            </div>
            <div class="model-library-provider-actions">
              <span class="provider-model-count">${totalCount} 个模型</span>
            </div>
          </div>
          <div class="model-library-list">
            ${hasModels
              ? `<div class="model-library-placeholder" data-placeholder="${escapeHtml(providerKey)}"><span class="placeholder-text">${provider.models.length}${t('个模型')}</span></div>`
              : `<div class="model-library-placeholder" data-placeholder="${escapeHtml(providerKey)}"><span class="placeholder-text">${provider.models_loaded ? t('该供应商下暂无模型') : t('点击展开以加载模型')}</span></div>`}
          </div>
        </div>
      `;
    },

    toggleKeyModelPickerTeam(teamIndex) {
      const root = document.getElementById('keyModelPickerContent');
      const teamEl = root?.querySelector(`[data-picker-team-index="${teamIndex}"]`);
      if (teamEl) teamEl.classList.toggle('collapsed');
    },

    async toggleKeyModelPickerProvider(teamIndex, providerIndex) {
      const root = document.getElementById('keyModelPickerContent');
      const providerEl = root?.querySelector(`[data-picker-provider-index="${teamIndex}-${providerIndex}"]`);
      if (!providerEl) return;
      if (!providerEl.classList.contains('collapsed')) {
        providerEl.classList.add('collapsed');
        return;
      }

      const teamId = providerEl.getAttribute('data-team-id');
      const providerId = providerEl.getAttribute('data-provider-id');
      const { team, provider } = this._findKeyPickerTeamProvider(teamId, providerId);
      if (!team || !provider) return;
      providerEl.classList.remove('collapsed');
      if (!provider.models_loaded || provider.models_query_key !== this._getKeyPickerProviderModelsQueryKey(team, provider)) {
        await this._loadKeyPickerProviderModels(team, provider, providerEl, { page: 1, force: true });
      } else {
        this._renderKeyPickerProviderModelsInto(providerEl, provider, team);
      }
    },

    _findKeyPickerTeamProvider(teamId, providerId) {
      const team = (this._keyModelPicker?.data?.teams || []).find(t => String(t.team_id) === String(teamId));
      const provider = team?.providers?.find(p => String(p.provider_id) === String(providerId));
      return { team, provider };
    },

    _keyPickerProviderKey(team, provider) {
      return `keyPicker::${team.team_id}::${provider.provider_id}`;
    },

    _getKeyPickerProviderModelsQuery(team, provider, page = 1) {
      const ctx = this._keyModelPicker || {};
      const rawSearch = (ctx.search || '').trim();
      const normalizedSearch = rawSearch.toLowerCase();
      const teamMatch = normalizedSearch && (team.team_name || '').toLowerCase().includes(normalizedSearch);
      const providerMatch = normalizedSearch && (provider.provider_name || '').toLowerCase().includes(normalizedSearch);
      return {
        page: Math.max(parseInt(page, 10) || 1, 1),
        limit: this._libraryProviderPageSize,
        search: teamMatch || providerMatch ? '' : rawSearch,
        series: ctx.seriesFilter || 'all',
        test: ctx.testFilter || 'all',
        sort: ctx.sort || 'default'
      };
    },

    _getKeyPickerProviderModelsQueryKey(team, provider) {
      const query = this._getKeyPickerProviderModelsQuery(team, provider, 1);
      return JSON.stringify({
        search: query.search,
        series: query.series,
        test: query.test,
        sort: query.sort
      });
    },

    _buildKeyPickerProviderModelsUrl(team, provider, page) {
      const query = this._getKeyPickerProviderModelsQuery(team, provider, page);
      const params = new URLSearchParams();
      params.set('page', query.page);
      params.set('limit', query.limit);
      if (query.search) params.set('search', query.search);
      if (query.series && query.series !== 'all') params.set('series', query.series);
      if (query.test && query.test !== 'all') params.set('test', query.test);
      if (query.sort && query.sort !== 'default') params.set('sort', query.sort);
      return `/api/user/team/${encodeURIComponent(team.team_id)}/provider/${encodeURIComponent(provider.provider_id)}/models?${params.toString()}`;
    },

    async _loadKeyPickerProviderModels(team, provider, providerEl, options = {}) {
      const ctx = this._keyModelPicker;
      if (!ctx) return;
      const providerKey = this._keyPickerProviderKey(team, provider);
      const page = Math.max(parseInt(options.page || provider.models_page || 1, 10) || 1, 1);
      const queryKey = this._getKeyPickerProviderModelsQueryKey(team, provider);
      if (!options.force && provider.models_loaded && provider.models_page === page && provider.models_query_key === queryKey) return;
      const existingLoad = ctx.loadingPromises.get(providerKey);
      if (existingLoad) {
        await existingLoad.catch(() => {});
        if (provider.models_loaded && provider.models_page === page && provider.models_query_key === queryKey) {
          const freshEl = providerEl
            ? document.getElementById('keyModelPickerContent')?.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(provider.provider_id))}"]`) || providerEl
            : null;
          if (freshEl) {
            freshEl.classList.remove('collapsed');
            this._renderKeyPickerProviderModelsInto(freshEl, provider, team);
          }
          return;
        }
        if (ctx.loadingProviders.has(providerKey)) return;
      }

      ctx.loadingProviders.add(providerKey);
      let resolveLoad;
      const loadPromise = new Promise(resolve => { resolveLoad = resolve; });
      ctx.loadingPromises.set(providerKey, loadPromise);
      if (providerEl) {
        const list = providerEl.querySelector('.model-library-list');
        if (list) setHTML(list, `<div class="model-library-placeholder" data-placeholder="${escapeHtml(providerKey)}">${inlineLoadingHtml(t('正在加载模型...'), 'sm')}</div>`);
      }

      try {
        const res = await fetch(this._buildKeyPickerProviderModelsUrl(team, provider, page));
        if (!res.ok) {
          let detail = '';
          try { const b = await res.json(); detail = b?.error || ''; } catch (_) { /* ignore */ }
          throw new Error(`HTTP ${res.status}${detail ? ': ' + detail : ''}`);
        }
        const data = await res.json();
        provider.models = Array.isArray(data.models) ? data.models : [];
        provider.models_loaded = true;
        provider.models_page = data.pagination?.page || page;
        provider.models_query_key = queryKey;
        provider.pagination = data.pagination || {
          page,
          limit: this._libraryProviderPageSize,
          total: provider.models.length,
          total_pages: 1,
          has_prev: false,
          has_next: false
        };
        if (!ctx.search && ctx.seriesFilter === 'all' && ctx.testFilter === 'all') {
          provider.model_count = data.pagination?.total ?? provider.model_count ?? provider.models.length;
        }

        const freshEl = document.getElementById('keyModelPickerContent')?.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(provider.provider_id))}"]`)
          || (providerEl && providerEl.isConnected ? providerEl : null);
        // 不依赖原始 providerEl 是否仍有效，否则成功后不渲染
        if (freshEl) {
          freshEl.classList.remove('collapsed');
          try {
            this._renderKeyPickerProviderModelsInto(freshEl, provider, team);
          } catch (renderErr) {
            console.warn(t('[API Key 模型选择] 渲染失败:'), renderErr?.message || renderErr);
          }
        }
        try { this._refreshKeyPickerProviderTestSummary(team, provider); } catch (_) { /* ignore */ }
        try { this._rebuildKeyModelPickerSeriesFilter(); } catch (_) { /* ignore */ }
      } catch (e) {
        console.warn(t('[API Key 模型选择] 加载供应商模型失败:'), {
          teamId: team.team_id,
          providerId: provider.provider_id,
          page,
          error: e?.message || String(e)
        });
        const failEl = document.getElementById('keyModelPickerContent')?.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(provider.provider_id))}"]`)
          || (providerEl && providerEl.isConnected ? providerEl : null);
        if (failEl) {
          const listEl = failEl.querySelector('.model-library-list');
          if (listEl) setHTML(listEl, `<div class="model-library-placeholder"><span class="placeholder-text" style="color:var(--destructive);">${t('加载失败，')}<a href="#" onclick="event.preventDefault();app.retryKeyModelPickerProviderModels('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}\')">${t('重试')}</a></span></div>`);
        }
      } finally {
        ctx.loadingProviders.delete(providerKey);
        if (ctx.loadingPromises.get(providerKey) === loadPromise) ctx.loadingPromises.delete(providerKey);
        resolveLoad();
        if (ctx.search && !ctx.searchRafPending) {
          ctx.searchRafPending = true;
          requestAnimationFrame(() => {
            if (!this._keyModelPicker) return;
            this._keyModelPicker.searchRafPending = false;
            if (this._keyModelPicker.search) this.filterAndRenderKeyModelPicker();
          });
        }
      }
    },

    async retryKeyModelPickerProviderModels(teamId, providerId) {
      const providerEl = document.getElementById('keyModelPickerContent')?.querySelector(`.model-library-provider[data-team-id="${CSS.escape(teamId)}"][data-provider-id="${CSS.escape(providerId)}"]`);
      if (!providerEl) return;
      const { team, provider } = this._findKeyPickerTeamProvider(teamId, providerId);
      if (!team || !provider) return;
      provider.models_loaded = false;
      await this._loadKeyPickerProviderModels(team, provider, providerEl, { page: 1, force: true });
    },

    _renderKeyPickerProviderModelsInto(providerEl, provider, team) {
      const listEl = providerEl.querySelector('.model-library-list');
      const ctx = this._keyModelPicker;
      if (!listEl || !ctx) return;
      const queryKey = this._getKeyPickerProviderModelsQueryKey(team, provider);
      if (!provider.models_loaded || provider.models_query_key !== queryKey) {
        this._loadKeyPickerProviderModels(team, provider, providerEl, { page: 1, force: true });
        return;
      }
      if (!provider.models || provider.models.length === 0) {
        const hasActiveFilter = ctx.search || ctx.seriesFilter !== 'all' || ctx.testFilter !== 'all';
        setHTML(listEl, `<div class="model-library-placeholder"><span class="placeholder-text">${hasActiveFilter ? t('没有符合筛选条件的模型') : t('该供应商下暂无模型')}</span></div>`);
        return;
      }

      const isProviderDisabled = provider.provider_enabled === false;
      setHTML(listEl, provider.models.map(model => this._renderModelLibraryItem(model, team, ctx.currentModel, isProviderDisabled, {
        mode: 'keyPicker',
        onClick: `app.selectKeyModelFromPicker('${this._jsString(model.model_id || model.id)}','${this._jsString(model.name || model.alias || model.upstream_model_id || '')}')`
      })).join('') + this._renderKeyPickerProviderPagination(team, provider));
      this._loadModelUptimeForIds(provider.models.map(m => m.model_id || m.id));
      const countEl = providerEl.querySelector('.provider-model-count');
      if (countEl) countEl.textContent = `${provider.model_count ?? provider.pagination?.total ?? provider.models.length}${t('个模型')}`;
    },

    _renderKeyPickerProviderPagination(team, provider) {
      const pagination = provider.pagination;
      if (!pagination || pagination.total <= pagination.limit) return '';
      const current = pagination.page || 1;
      const totalPages = pagination.total_pages || 1;
      const pages = [];
      const addPage = (p) => {
        if (p >= 1 && p <= totalPages && !pages.includes(p)) pages.push(p);
      };
      addPage(1);
      addPage(current - 1);
      addPage(current);
      addPage(current + 1);
      addPage(totalPages);
      pages.sort((a, b) => a - b);
      let lastPage = 0;
      const pageButtons = pages.map(p => {
        const gap = p - lastPage > 1 ? '<span class="model-library-page-ellipsis">...</span>' : '';
        lastPage = p;
        return `${gap}<button class="blora-button model-library-page-btn ${p === current ? 'active' : ''}" ${p === current ? 'disabled' : ''} onclick="event.stopPropagation();app.loadKeyModelPickerProviderPage('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}',${p})">${p}</button>`;
      }).join('');
      return `
        <div class="model-library-pagination">
          <button class="blora-button model-library-page-btn" ${pagination.has_prev ? '' : 'disabled'} onclick="event.stopPropagation();app.loadKeyModelPickerProviderPage('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}',${current - 1})">上一页</button>
          ${pageButtons}
          <button class="blora-button model-library-page-btn" ${pagination.has_next ? '' : 'disabled'} onclick="event.stopPropagation();app.loadKeyModelPickerProviderPage('${this._jsString(team.team_id)}','${this._jsString(provider.provider_id)}',${current + 1})">下一页</button>
          <span class="model-library-page-summary">共 ${pagination.total} 个</span>
        </div>
      `;
    },

    _refreshKeyPickerProviderTestSummary(team, provider) {
      if (!team || !provider) return;
      const root = document.getElementById('keyModelPickerContent');
      const providerEl = root?.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(provider.provider_id))}"]`);
      const summaryEl = providerEl?.querySelector('.provider-test-summary');
      if (!summaryEl) return;
      const summary = this._computeProviderTestSummary(provider);
      const formatted = this._formatProviderTestSummary(summary);
      summaryEl.className = `provider-test-summary ${formatted.className}`;
      summaryEl.title = formatted.title;
      summaryEl.textContent = formatted.text;
    },

    async loadKeyModelPickerProviderPage(teamId, providerId, page) {
      const { team, provider } = this._findKeyPickerTeamProvider(teamId, providerId);
      if (!team || !provider) return;
      const providerEl = document.getElementById('keyModelPickerContent')?.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(teamId))}"][data-provider-id="${CSS.escape(String(providerId))}"]`);
      if (!providerEl) return;
      providerEl.classList.remove('collapsed');
      await this._loadKeyPickerProviderModels(team, provider, providerEl, { page, force: true });
    },

    _ensureKeyPickerProviderModelsLoadedByName(providerName) {
      const ctx = this._keyModelPicker;
      if (!ctx?.data) return;
      for (const team of ctx.data.teams || []) {
        for (const provider of team.providers || []) {
          if (provider.provider_name !== providerName) continue;
          if (provider.models_loaded && provider.models_query_key === this._getKeyPickerProviderModelsQueryKey(team, provider)) continue;
          const providerEl = document.getElementById('keyModelPickerContent')?.querySelector(`.model-library-provider[data-team-id="${CSS.escape(String(team.team_id))}"][data-provider-id="${CSS.escape(String(provider.provider_id))}"]`);
          if (providerEl) {
            providerEl.classList.remove('collapsed');
            this._loadKeyPickerProviderModels(team, provider, providerEl, { page: 1, force: true });
          }
        }
      }
    },

    _captureKeyPickerExpandedState() {
      const root = document.getElementById('keyModelPickerContent');
      return {
        collapsedTeams: new Set([...(root?.querySelectorAll('.model-library-team.collapsed') || [])].map(el => String(el.getAttribute('data-team-id')))),
        expandedProviders: new Set([...(root?.querySelectorAll('.model-library-provider:not(.collapsed)') || [])].map(el => `${el.getAttribute('data-team-id')}::${el.getAttribute('data-provider-id')}`))
      };
    },

    _restoreKeyPickerExpandedState(state) {
      if (!state) return;
      const root = document.getElementById('keyModelPickerContent');
      if (!root) return;
      root.querySelectorAll('.model-library-team').forEach(el => {
        if (state.collapsedTeams?.has(String(el.getAttribute('data-team-id')))) el.classList.add('collapsed');
      });
      root.querySelectorAll('.model-library-provider').forEach(el => {
        const key = `${el.getAttribute('data-team-id')}::${el.getAttribute('data-provider-id')}`;
        if (!state.expandedProviders?.has(key)) return;
        el.classList.remove('collapsed');
        const { team, provider } = this._findKeyPickerTeamProvider(el.getAttribute('data-team-id'), el.getAttribute('data-provider-id'));
        // 同主库：未加载时让渲染函数触发按需加载，避免展开卡片空白
        if (team && provider) this._renderKeyPickerProviderModelsInto(el, provider, team);
      });
    },

    _renderKeyModelQueueList() {
      const listEl = document.getElementById('keyModelQueueList');
      const ctx = this._keyModelPicker;
      if (!listEl || !ctx) return;
      const queue = ctx.queue || [];
      if (!queue.length) {
        setHTML(listEl, '<span class="kp-queue__empty">' + t('点击下方模型加入队列；拖拽调整顺序，第一项为首选') + '</span>');
        return;
      }
      // 渲染前尽量把「只显示了 id」的项解析成可读名称
      for (const item of queue) {
        if (!item) continue;
        if (!item.name || this._looksLikeBareModelId(item.name, item.id)) {
          const resolved = this._resolveKeyPickerModelName(item.id, item.name);
          if (resolved) item.name = resolved;
        }
      }
      setHTML(listEl, queue.map((item, index) => {
        const displayName = item.name || item.id;
        return `<span class="blora-tag blora-tag--removable kp-queue__tag" draggable="true" data-model-id="${escapeHtml(item.id)}"${index === 0 ? ' data-variant="primary"' : ''} title="${escapeHtml(displayName)}">${index + 1}. ${escapeHtml(displayName)}${index === 0 ? ' · ' + t('首选') : ''}<button type="button" class="blora-tag__close" aria-label="${escapeHtml(t('移除') + ' ' + displayName)}" onclick="event.stopPropagation();app.removeKeyModelFromQueue('${this._jsString(item.id)}')"></button></span>`;
      }).join(''));
    },

    _ensureKeyModelQueueDragBound() {
      const listEl = document.getElementById('keyModelQueueList');
      if (!listEl || listEl.dataset.dragBound === '1') return;
      listEl.dataset.dragBound = '1';

      listEl.addEventListener('dragstart', (e) => {
        const item = e.target.closest('.kp-queue__tag');
        if (!item || !listEl.contains(item)) return;
        // 点在移除按钮上不启动拖拽
        if (e.target.closest('button, a, input')) {
          e.preventDefault();
          return;
        }
        const modelId = item.getAttribute('data-model-id');
        if (!modelId) return;
        this._keyQueueDragId = modelId;
        this._keyQueueDropTargetId = null;
        this._keyQueueDropBefore = true;
        item.classList.add('kp-queue__tag--dragging');
        try {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', modelId);
          // 半透明拖拽预览
          if (e.dataTransfer.setDragImage) {
            e.dataTransfer.setDragImage(item, 24, 16);
          }
        } catch (_) { /* ignore */ }
      });

      listEl.addEventListener('dragover', (e) => {
        if (!this._keyQueueDragId) return;
        e.preventDefault();
        try { e.dataTransfer.dropEffect = 'move'; } catch (_) { /* ignore */ }
        const target = e.target.closest('.kp-queue__tag');
        listEl.querySelectorAll('.kp-queue__tag--over, .kp-queue__tag--before, .kp-queue__tag--after')
          .forEach(el => el.classList.remove('kp-queue__tag--over', 'kp-queue__tag--before', 'kp-queue__tag--after'));
        if (!target || target.classList.contains('kp-queue__tag--dragging')) return;
        const rect = target.getBoundingClientRect();
        const before = e.clientX < rect.left + rect.width / 2;
        target.classList.add('kp-queue__tag--over', before ? 'kp-queue__tag--before' : 'kp-queue__tag--after');
        this._keyQueueDropTargetId = target.getAttribute('data-model-id');
        this._keyQueueDropBefore = before;
      });

      listEl.addEventListener('dragleave', (e) => {
        // 仅在真正离开列表时清理高亮
        if (!listEl.contains(e.relatedTarget)) {
          listEl.querySelectorAll('.kp-queue__tag--over, .kp-queue__tag--before, .kp-queue__tag--after')
            .forEach(el => el.classList.remove('kp-queue__tag--over', 'kp-queue__tag--before', 'kp-queue__tag--after'));
        }
      });

      listEl.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const fromId = this._keyQueueDragId || (e.dataTransfer && e.dataTransfer.getData('text/plain'));
        const toId = this._keyQueueDropTargetId;
        const before = this._keyQueueDropBefore !== false;
        if (fromId && toId && String(fromId) !== String(toId)) {
          this.reorderKeyModelQueue(fromId, toId, before);
        } else {
          this._cleanupKeyQueueDrag();
        }
      });

      listEl.addEventListener('dragend', () => {
        this._cleanupKeyQueueDrag();
      });
    },

    _cleanupKeyQueueDrag() {
      this._keyQueueDragId = null;
      this._keyQueueDropTargetId = null;
      this._keyQueueDropBefore = true;
      const listEl = document.getElementById('keyModelQueueList');
      if (!listEl) return;
      listEl.querySelectorAll('.kp-queue__tag--dragging, .kp-queue__tag--over, .kp-queue__tag--before, .kp-queue__tag--after')
        .forEach(el => el.classList.remove('kp-queue__tag--dragging', 'kp-queue__tag--over', 'kp-queue__tag--before', 'kp-queue__tag--after'));
    },

    reorderKeyModelQueue(fromId, toId, before = true) {
      const ctx = this._keyModelPicker;
      if (!ctx?.queue?.length) return;
      const fromIdx = ctx.queue.findIndex(m => String(m.id) === String(fromId));
      if (fromIdx < 0) return;
      const [item] = ctx.queue.splice(fromIdx, 1);
      let insertIdx = ctx.queue.findIndex(m => String(m.id) === String(toId));
      if (insertIdx < 0) {
        ctx.queue.push(item);
      } else {
        if (!before) insertIdx += 1;
        ctx.queue.splice(insertIdx, 0, item);
      }
      this._syncKeyModelPickerQueueState();
    },

    _syncKeyModelPickerQueueState() {
      const ctx = this._keyModelPicker;
      if (!ctx) return;
      ctx.assignedModelIds = new Set((ctx.queue || []).map(m => String(m.id)));
      ctx.currentModel = ctx.queue?.[0]
        ? { id: ctx.queue[0].id, name: ctx.queue[0].name }
        : null;
      this._renderKeyModelQueueList();
      this.filterAndRenderKeyModelPicker();
    },

    moveKeyModelQueueItem(modelId, delta) {
      const ctx = this._keyModelPicker;
      if (!ctx?.queue) return;
      const idx = ctx.queue.findIndex(m => String(m.id) === String(modelId));
      if (idx < 0) return;
      const next = idx + delta;
      if (next < 0 || next >= ctx.queue.length) return;
      const [item] = ctx.queue.splice(idx, 1);
      ctx.queue.splice(next, 0, item);
      this._syncKeyModelPickerQueueState();
    },

    removeKeyModelFromQueue(modelId) {
      const ctx = this._keyModelPicker;
      if (!ctx?.queue) return;
      ctx.queue = ctx.queue.filter(m => String(m.id) !== String(modelId));
      this._syncKeyModelPickerQueueState();
    },

    selectKeyModelFromPicker(modelId, modelName) {
      const ctx = this._keyModelPicker;
      if (!ctx?.keyId || !modelId) return;
      const id = String(modelId);
      const existingIdx = (ctx.queue || []).findIndex(m => String(m.id) === id);
      if (existingIdx >= 0) {
        // 再次点击已在队列中的模型：移除
        ctx.queue.splice(existingIdx, 1);
        this._syncKeyModelPickerQueueState();
        return;
      }
      if ((ctx.queue || []).length >= 10) {
        this.showToast(t('模型队列最多 10 个'), 'error');
        return;
      }
      const resolvedName = this._resolveKeyPickerModelName(modelId, modelName);
      if (!ctx.queue) ctx.queue = [];
      ctx.queue.push({ id, name: resolvedName });
      this._syncKeyModelPickerQueueState();
    },

    _resolveKeyPickerModelName(modelId, hintName) {
      const hint = (hintName != null && String(hintName).trim()) ? String(hintName).trim() : '';
      // 提示名若不像裸 UUID/长 id，优先使用
      if (hint && hint !== String(modelId) && !this._looksLikeBareModelId(hint, modelId)) {
        return hint;
      }
      const model = this._findModelInKeyPicker(modelId);
      const fromModel = model?.name || model?.alias || model?.upstream_model_id || '';
      if (fromModel && String(fromModel).trim()) return String(fromModel).trim();
      return hint || String(modelId);
    },

    _looksLikeBareModelId(name, modelId) {
      if (!name) return true;
      if (String(name) === String(modelId)) return true;
      // 常见 UUID
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(name));
    },

    _findModelInKeyPicker(modelId) {
      const ctx = this._keyModelPicker;
      if (!ctx || modelId == null) return null;
      const want = String(modelId);

      const matchInList = (list) => {
        if (!Array.isArray(list)) return null;
        return list.find(m => String(m?.model_id || m?.id) === want) || null;
      };

      // 1) 已加载的供应商模型明细
      for (const team of ctx.data?.teams || []) {
        for (const provider of team.providers || []) {
          const found = matchInList(provider.models);
          if (found) return found;
        }
      }

      // 2) 全局搜索结果（按需搜索时模型不在 provider.models 里）
      if (ctx._globalSearchModels) {
        const found = matchInList(ctx._globalSearchModels);
        if (found) return found;
      }

      // 3) 主模型库缓存（若用户已在模型库页加载过）
      for (const team of this._libraryData?.teams || []) {
        for (const provider of team.providers || []) {
          const found = matchInList(provider.models);
          if (found) return found;
        }
      }

      return null;
    },

    async showKeyFusionConfig(keyId) {
      const container = document.getElementById('keyModelsContent');
      this._configureKeyModelsModal({
        title: t('Fusion 配置'),
        picker: false,
        saveVisible: true,
        saveText: t('保存'),
        cancelText: t('取消')
      });
      this._keyModelPicker = null;
      setHTML(container, pageLoadingHtml(t('加载中...'), { compact: true }));
      this.showModal('keyModelsModal');

      try {
        // 并行加载当前配置和所有模型
        const [configRes, modelsRes] = await Promise.all([
          fetch(`/api/user/api-keys/${keyId}/fusion-config`),
          fetch('/api/user/api-keys/' + keyId + '/models')
        ]);
        if (!configRes.ok) { setHTML(container, '<p style="color:var(--destructive);text-align:center;padding:20px;">' + t('加载失败') + '</p>'); return; }
        const config = await configRes.json();
        const modelsPayload = modelsRes.ok ? await modelsRes.json() : [];
        const models = this._normalizeKeyModelsPayload(modelsPayload);

        const selectedPanels = new Set(config.panel_models || []);
        const currentJudge = config.judge_model_id || '';
        const currentOuter = config.outer_model_id || '';
        const fusionEnabled = config.fusion_enabled !== false;
        const synthesisPromptEnabled = config.fusion_synthesis_prompt_enabled !== false;

        // 按供应商分组
        const byProvider = {};
        models.forEach(m => {
          const p = m.provider || t('其他');
          if (!byProvider[p]) byProvider[p] = [];
          byProvider[p].push(m);
        });
        const providerEntries = Object.entries(byProvider);

        setHTML(container, `
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px;padding:10px 12px;background:var(--secondary);border-radius:8px;">
            <div>
              <div style="font-size:14px;font-weight:500;">启用 Fusion</div>
              <div style="font-size:12px;color:var(--muted-foreground);">禁用后，请求 fusion 模型将回退到当前绑定模型</div>
            </div>
            <blora-switch id="fusionEnabledToggle" ${fusionEnabled ? 'checked' : ''} aria-label="启用 Fusion"></blora-switch>
          </div>

          <div id="fusionConfigBody" style="${fusionEnabled ? '' : 'opacity:0.4;pointer-events:none;'}">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px;padding:10px 12px;border:1px solid var(--border);border-radius:8px;">
            <div style="padding-right:16px;">
              <div style="font-size:14px;font-weight:500;">${t('启用 Fusion 综合提示')}</div>
              <div id="fusionSynthesisPromptRisk" style="font-size:12px;color:${synthesisPromptEnabled ? 'var(--muted-foreground)' : 'var(--destructive)'};">${synthesisPromptEnabled ? t('开启时，Panel 仅作为不可信结构化参考，不会拼入 system prompt。') : t('关闭后会保留原始 Panel 内容，但内容未经净化，存在提示注入风险。')}</div>
            </div>
            <blora-switch id="fusionSynthesisPromptToggle" ${synthesisPromptEnabled ? 'checked' : ''} aria-label="${escapeHtml(t('启用 Fusion 综合提示'))}"></blora-switch>
          </div>
          <div style="margin-bottom:16px;">
            <div style="font-size:13px;color:var(--muted-foreground);margin-bottom:8px;">Panel 模型（多选，并行调用）</div>
            <div style="display:flex;gap:8px;margin-bottom:8px;">
              <input type="text" id="fusionPanelSearch" class="blora-input input" placeholder="${escapeHtml(t('搜索模型...'))}" style="flex:1;font-size:13px;" oninput="app._filterFusionPanelModels()">
              <button type="button" class="blora-button" onclick="app._toggleAllFusionPanels()" data-variant="secondary" data-size="sm">全选/取消</button>
            </div>
            <div id="fusionPanelList" class="kp-fusion-list" style="border:1px solid var(--border);border-radius:8px;padding:8px;">
              ${providerEntries.map(([provider, pModels]) => `
                <div class="fusion-provider-group" style="margin-bottom:8px;">
                  <div style="font-size:11px;font-weight:600;color:var(--muted-foreground);text-transform:uppercase;margin-bottom:4px;">${escapeHtml(provider)}</div>
                  ${pModels.map(m => {
                    const label = m.name || m.upstream_model_id || m.id;
                    const checked = selectedPanels.has(m.id) ? 'checked' : '';
                    return `
                      <label class="blora-card fusion-panel-item" data-search="${escapeHtml((label + ' ' + m.id).toLowerCase())}" style="display:flex;align-items:center;gap:6px;padding:4px 6px;cursor:pointer;border-radius:4px;font-size:13px;">
                        <input type="checkbox" class="blora-input fusion-panel-cb" value="${escapeHtml(String(m.id))}" ${checked}>
                        <span>${escapeHtml(label)}</span>
                      </label>
                    `;
                  }).join('')}
                </div>
              `).join('')}
            </div>
            <div id="fusionPanelCount" style="font-size:12px;color:var(--muted-foreground);margin-top:4px;">${selectedPanels.size} 个模型已选</div>
          </div>

          <div style="display:flex;gap:12px;margin-bottom:16px;">
            <div style="flex:1;">
              <div style="font-size:13px;color:var(--muted-foreground);margin-bottom:6px;">Judge 模型</div>
              <blora-select id="fusionJudgeSelect" name="judge_model_id" class="blora-select select" style="font-size:13px;">
                ${models.map(m => `<blora-option value="${escapeHtml(String(m.id))}">${escapeHtml(m.name || m.id)}</blora-option>`).join('')}
              </blora-select>
            </div>
            <div style="flex:1;">
              <div style="font-size:13px;color:var(--muted-foreground);margin-bottom:6px;">合成模型</div>
              <blora-select id="fusionOuterSelect" name="outer_model_id" class="blora-select select" style="font-size:13px;">
                ${models.map(m => `<blora-option value="${escapeHtml(String(m.id))}">${escapeHtml(m.name || m.id)}</blora-option>`).join('')}
              </blora-select>
            </div>
          </div>

          <div style="font-size:12px;color:var(--muted-foreground);background:var(--secondary);padding:10px;border-radius:8px;">
            💡 <strong>Fusion</strong> 会将请求同时发送给多个 Panel 模型，由 Judge 模型分析差异后，由合成模型生成最终回答。留空则使用系统默认配置。
          </div>
          </div>
        `);
        const judgeSelect = document.getElementById('fusionJudgeSelect');
        const outerSelect = document.getElementById('fusionOuterSelect');
        if (judgeSelect) judgeSelect.value = String(currentJudge || models[0]?.id || '');
        if (outerSelect) outerSelect.value = String(currentOuter || models[0]?.id || '');

        // 绑定 Fusion 启用开关
        const toggleEl = document.getElementById('fusionEnabledToggle');
        if (toggleEl) {
          toggleEl.addEventListener('change', () => {
            const on = toggleEl.checked;
            const body = document.getElementById('fusionConfigBody');
            if (body) { body.style.opacity = on ? '' : '0.4'; body.style.pointerEvents = on ? '' : 'none'; }
          });
        }

        const synthesisToggleEl = document.getElementById('fusionSynthesisPromptToggle');
        if (synthesisToggleEl) {
          synthesisToggleEl.addEventListener('change', () => {
            const on = synthesisToggleEl.checked;
            const risk = document.getElementById('fusionSynthesisPromptRisk');
            if (risk) {
              risk.textContent = on
                ? t('开启时，Panel 仅作为不可信结构化参考，不会拼入 system prompt。')
                : t('关闭后会保留原始 Panel 内容，但内容未经净化，存在提示注入风险。');
              risk.style.color = on ? 'var(--muted-foreground)' : 'var(--destructive)';
            }
          });
        }

        // 绑定 panel checkbox 变化事件
        container.querySelectorAll('.fusion-panel-cb').forEach(cb => {
          cb.addEventListener('change', () => {
            const count = container.querySelectorAll('.fusion-panel-cb:checked').length;
            document.getElementById('fusionPanelCount').textContent = `${count}${t('个模型已选')}`;
          });
        });

        // 存储 keyId 并重写保存逻辑
        this._editingKeyModelsId = keyId;
        this._saveKeyModelsOverride = async () => {
          const panelModels = Array.from(container.querySelectorAll('.fusion-panel-cb:checked')).map(cb => cb.value);
          const judgeModelId = document.getElementById('fusionJudgeSelect').value;
          const outerModelId = document.getElementById('fusionOuterSelect').value;

          try {
            const saveRes = await fetch(`/api/user/api-keys/${keyId}/fusion-config`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                panel_models: panelModels,
                judge_model_id: judgeModelId,
                outer_model_id: outerModelId,
                fusion_enabled: document.getElementById('fusionEnabledToggle')?.checked ?? true,
                fusion_synthesis_prompt_enabled: document.getElementById('fusionSynthesisPromptToggle')?.checked ?? true
              })
            });
            if (saveRes.ok) {
              this.closeModals();
              this._saveKeyModelsOverride = null;
              this.loadApiKeys();
            } else {
              alert(t('保存失败'));
            }
          } catch (e) {
            console.error(t('保存 Fusion 配置失败:'), e);
            alert(t('保存失败'));
          }
        };
      } catch (error) {
        console.error(t('加载 Fusion 配置失败:'), error);
        setHTML(container, '<p style="color:var(--destructive);text-align:center;padding:20px;">' + t('加载失败') + '</p>');
      }
    },

    _filterFusionPanelModels() {
      const keyword = (document.getElementById('fusionPanelSearch')?.value || '').toLowerCase();
      document.querySelectorAll('#fusionPanelList .fusion-panel-item').forEach(item => {
        item.style.display = item.dataset.search.includes(keyword) ? '' : 'none';
      });
    },

    _toggleAllFusionPanels() {
      const visible = document.querySelectorAll('#fusionPanelList .fusion-panel-item:not([style*="display: none"]) .fusion-panel-cb');
      const allChecked = Array.from(visible).every(cb => cb.checked);
      visible.forEach(cb => cb.checked = !allChecked);
      const count = document.querySelectorAll('#fusionPanelList .fusion-panel-cb:checked').length;
      document.getElementById('fusionPanelCount').textContent = `${count}${t('个模型已选')}`;
    },

    async showKeySignature(keyId) {
      const request = this._keySignatureRequest = (this._keySignatureRequest || 0) + 1;
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/signature`);
        const data = await res.json();
        if (!res.ok || data.error || !data.inherited || !data.effective) {
          throw new Error(data.error || t('加载签名配置失败'));
        }
        if (request !== this._keySignatureRequest) return;
        this._currentSignatureKeyId = keyId;
        const mode = document.getElementById('keySignatureMode');
        const template = document.getElementById('keySignatureTemplate');
        mode.value = data.enabled == null ? 'inherit' : data.enabled === true ? 'enable' : 'disable';
        template.value = data.template || '';
        this._keySignatureInherited = data.inherited;
        this._keySignatureEffective = data.effective;
        this._keySignatureUserEnabled = data.user_signature_enabled === true;
        const note = document.getElementById('keySignaturePolicyNote');
        if (note) note.textContent = this._keySignatureUserEnabled
          ? t('用户默认签名已开启；此 Key 可继承或单独关闭。')
          : t('用户默认签名已关闭；所有 Key 均不会追加签名。打开用户默认签名后，此 Key 才能继承启用。');
        document.getElementById('keySignatureSaveStatus').textContent = '';
        this._renderSignatureVariables();
        this.toggleKeySignatureMode();
        template.oninput = () => this._updateKeySignaturePreview();
        this.showModal('keySignatureModal');
      } catch (error) {
        if (request === this._keySignatureRequest) this.showToast(error.message || t('加载签名配置失败'), 'error');
      }
    },

    toggleKeySignatureMode() {
      // 开关继承和模板继承相互独立：inherit + 自定义模板仍然有效。
      this._updateKeySignaturePreview();
    },

    _updateKeySignaturePreview() {
      const preview = document.getElementById('keySignaturePreview');
      if (!preview) return;
      const mode = document.getElementById('keySignatureMode').value;
      const inherited = this._keySignatureInherited || { enabled: false, template: '' };
      const enabled = mode === 'inherit' ? inherited.enabled === true : mode === 'enable';
      const template = document.getElementById('keySignatureTemplate').value.trim() || inherited.template;
      if (!this._keySignatureUserEnabled && mode !== 'disable') {
        preview.textContent = mode === 'enable'
          ? t('预览：Key 强制开启，但用户总开关关闭，因此不会注入签名。')
          : t('预览：用户默认签名已关闭，不会注入签名；需要先在用户设置中开启。');
        return;
      }
      preview.textContent = this._signaturePreviewText(enabled, template);
    },

    async saveKeySignature() {
      if (this._currentSignatureKeyId == null || this._keySignatureSaving) return;
      const mode = document.getElementById('keySignatureMode').value;
      const template = document.getElementById('keySignatureTemplate').value.trim();
      const status = document.getElementById('keySignatureSaveStatus');
      if (template.length > 2000) {
        status.textContent = t('签名模板不能超过 2000 个字符');
        return;
      }
      const enabled = mode === 'inherit' ? null : mode === 'enable';
      const keyId = this._currentSignatureKeyId;
      this._keySignatureSaving = true;
      const button = document.querySelector('[onclick="app.saveKeySignature()"]');
      button.disabled = true;
      status.textContent = t('保存中...');
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/signature`, {
          method: 'PUT',
          headers: await this._csrfHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ enabled, template: template || null })
        });
        const data = await res.json();
        if (!res.ok || data.success !== true || data.error) throw new Error(data.error || t('保存失败'));
        if (this._currentSignatureKeyId === keyId) this.closeModals();
        this.loadApiKeys();
      } catch (error) {
        status.textContent = error.message || t('保存失败，请稍后重试');
      } finally {
        this._keySignatureSaving = false;
        button.disabled = false;
      }
    },

    async toggleKeySwallowImages(keyId, swallowImages) {
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/swallow-images`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ swallow_images: !!swallowImages })
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || t('操作失败'));
        }
        this.showToast(
          swallowImages
            ? t('已启用吞图：请求中的图片不会转发给上游供应商')
            : t('已关闭吞图'),
          'success'
        );
        await this.loadApiKeys();
      } catch (err) {
        console.error(t('切换吞图失败:'), err);
        this.showToast(err.message || t('切换吞图失败'), 'error');
      }
    },

    showKeyOptions(keyId) {
      const key = (this._lastApiKeys || []).find(item => Number(item.id) === Number(keyId));
      if (!key) return;
      this._currentOptionsKeyId = keyId;
      const warning = document.getElementById('keyOptionQuotaWarning');
      const swallow = document.getElementById('keyOptionSwallowImages');
      const commands = document.getElementById('keyOptionCrewRouterCommands');
      if (warning) warning.checked = key.quota_warning_enabled === true;
      if (swallow) swallow.checked = key.swallow_images === true;
      if (commands) commands.checked = key.crewrouter_commands === true;
      this.showModal('keyOptionsModal');
    },

    async saveKeyOptions() {
      const keyId = this._currentOptionsKeyId;
      if (!keyId) return;
      const settings = [
        ['quota-warning', 'quota_warning_enabled', document.getElementById('keyOptionQuotaWarning')?.checked === true],
        ['swallow-images', 'swallow_images', document.getElementById('keyOptionSwallowImages')?.checked === true],
        ['crewrouter-commands', 'crewrouter_commands', document.getElementById('keyOptionCrewRouterCommands')?.checked === true]
      ];
      try {
        for (const [endpoint, field, value] of settings) {
          const res = await fetch(`/api/user/api-keys/${keyId}/${endpoint}`, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [field]: value })
          });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            throw new Error(data.error || t('保存失败'));
          }
        }
        this.closeModals();
        this.showToast(t('API Key 选项已保存'), 'success');
        await this.loadApiKeys();
      } catch (err) {
        this.showToast(err.message || t('保存 API Key 选项失败'), 'error');
      }
    },

    async toggleKeyQuotaWarning(keyId, enabled) {
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/quota-warning`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ quota_warning_enabled: !!enabled })
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || t('操作失败'));
        }
        this.showToast(enabled ? t('已启用额度预警') : t('已关闭额度预警'), 'success');
        await this.loadApiKeys();
      } catch (err) {
        console.error(t('切换额度预警失败:'), err);
        this.showToast(err.message || t('切换额度预警失败'), 'error');
      }
    },

    async toggleKeyCrewRouterCommands(keyId, enabled) {
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/crewrouter-commands`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ crewrouter_commands: !!enabled })
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || t('操作失败'));
        }
        this.showToast(
          enabled
            ? t('已允许此 Key 使用 @CrewRouter 指令')
            : t('已禁止此 Key 使用 @CrewRouter 指令'),
          'success'
        );
        await this.loadApiKeys();
      } catch (err) {
        console.error(t('切换 CrewRouter 指令失败:'), err);
        this.showToast(err.message || t('切换失败'), 'error');
      }
    },

    async toggleKeyEnabled(keyId, enabled) {
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/enabled`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled })
        });
        if (!res.ok) {
          const data = await res.json();
          throw new Error(data.error || t('操作失败'));
        }
        await this.loadApiKeys();
      } catch (err) {
        alert(t('更新失败: ') + err.message);
        await this.loadApiKeys();
      }
    },

    async showKeySchedule(keyId) {
      this._currentScheduleKeyId = keyId;
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/schedule`);
        if (!res.ok) {
          alert(t('加载定时配置失败'));
          return;
        }
        const data = await res.json();

        document.getElementById('scheduleEnabled').checked = data.schedule_enabled || false;
        document.getElementById('scheduleOnTime').value = data.schedule_on_time ? data.schedule_on_time.substring(0, 5) : '09:00';
        document.getElementById('scheduleOffTime').value = data.schedule_off_time ? data.schedule_off_time.substring(0, 5) : '18:00';
        document.getElementById('scheduleTimezone').value = data.schedule_timezone || 'Asia/Shanghai';

        const days = data.schedule_days || [0, 1, 2, 3, 4, 5, 6];
        document.querySelectorAll('.schedule-day').forEach(cb => {
          cb.checked = days.includes(parseInt(cb.getAttribute('value'), 10));
        });

        this._toggleScheduleFields();
        document.getElementById('scheduleEnabled').onchange = () => this._toggleScheduleFields();
        this.showModal('keyScheduleModal');
      } catch (error) {
        console.error(t('加载定时配置失败:'), error);
        alert(t('加载定时配置失败'));
      }
    },

    _toggleScheduleFields() {
      const enabled = document.getElementById('scheduleEnabled').checked;
      document.getElementById('scheduleFields').style.display = enabled ? '' : 'none';
    },

    async saveKeySchedule() {
      const schedule_enabled = document.getElementById('scheduleEnabled').checked;
      const schedule_on_time = document.getElementById('scheduleOnTime').value;
      const schedule_off_time = document.getElementById('scheduleOffTime').value;
      const schedule_timezone = document.getElementById('scheduleTimezone').value;
      const schedule_days = Array.from(document.querySelectorAll('.schedule-day')).filter(cb => cb.checked).map(cb => parseInt(cb.getAttribute('value'), 10));

      if (schedule_enabled && (!schedule_on_time || !schedule_off_time)) {
        alert(t('请设置开启和关闭时间'));
        return;
      }
      if (schedule_enabled && schedule_days.length === 0) {
        alert(t('请至少选择一天'));
        return;
      }

      try {
        const res = await fetch(`/api/user/api-keys/${this._currentScheduleKeyId}/schedule`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            schedule_enabled,
            schedule_on_time: schedule_on_time || null,
            schedule_off_time: schedule_off_time || null,
            schedule_days: schedule_days.length > 0 ? schedule_days : [0, 1, 2, 3, 4, 5, 6],
            schedule_timezone
          })
        });

        if (res.ok) {
          this.closeModals();
          this.loadApiKeys();
        } else {
          const data = await res.json();
          alert(t('保存失败: ') + (data.error || t('未知错误')));
        }
      } catch (error) {
        console.error(t('保存定时配置失败:'), error);
        alert(t('保存失败'));
      }
    },

    async loadApiKeyPermissionCatalog() {
      if (this._apiKeyPermissionCatalog) return this._apiKeyPermissionCatalog;
      if (!this._apiKeyPermissionCatalogPromise) {
        this._apiKeyPermissionCatalogPromise = fetch('/js/api-key-permissions.json?v=1')
          .then((res) => { if (!res.ok) throw new Error('permission catalog'); return res.json(); })
          .then((data) => { this._apiKeyPermissionCatalog = data; return data; })
          .catch((error) => { console.error('[API Key 权限] 加载失败:', error); return { groups: [] }; });
      }
      return this._apiKeyPermissionCatalogPromise;
    },

    _permissionPickerItems() {
      const items = [];
      for (const group of (this._apiKeyPermissionCatalog?.groups || [])) {
        for (const permission of (group.permissions || [])) {
          items.push({
            ...permission,
            groupId: group.id,
            groupName: group.name,
            groupDescription: group.description || '',
          });
        }
      }
      return items;
    },

    _permissionPickerFiltered(containerId) {
      const state = this._permissionPickerStates?.get(containerId);
      if (!state) return [];
      const query = String(state.query || '').trim().toLowerCase();
      return this._permissionPickerItems().filter((item) => {
        if (state.group && item.groupId !== state.group) return false;
        if (state.onlySelected && !state.selected.has(item.id)) return false;
        if (!query) return true;
        const haystack = [
          item.id,
          item.name,
          item.description,
          item.groupName,
          t(item.name),
          t(item.description || ''),
          t(item.groupName),
        ].join(' ').toLowerCase();
        return haystack.includes(query);
      });
    },

    _permissionPickerGroupSidebarHtml(containerId) {
      const state = this._permissionPickerStates?.get(containerId);
      if (!state) return '';
      const items = this._permissionPickerItems();
      const groups = this._apiKeyPermissionCatalog?.groups || [];
      const countFor = (groupId) => {
        const groupItems = groupId ? items.filter((item) => item.groupId === groupId) : items;
        const selected = groupItems.filter((item) => state.selected.has(item.id)).length;
        return { selected, total: groupItems.length };
      };
      const all = countFor('');
      const groupButton = (id, name, counts) => `
        <button type="button" class="ak-perm-group-item ${state.group === id ? 'active' : ''}" data-perm-group="${escapeHtml(id)}">
          <span class="ak-perm-group-name">${escapeHtml(name)}</span>
          <span class="ak-perm-group-count">${counts.selected}/${counts.total}</span>
        </button>`;
      return [
        groupButton('', t('全部权限'), all),
        ...groups.map((group) => groupButton(group.id, t(group.name), countFor(group.id))),
      ].join('');
    },

    _renderPermissionPickerBody(containerId) {
      const container = document.getElementById(containerId);
      const state = this._permissionPickerStates?.get(containerId);
      if (!container || !state) return;
      const items = this._permissionPickerFiltered(containerId);
      const pages = Math.max(1, Math.ceil(items.length / state.pageSize));
      state.page = Math.min(Math.max(1, state.page), pages);
      const start = (state.page - 1) * state.pageSize;
      const pageItems = items.slice(start, start + state.pageSize);

      const sidebar = container.querySelector('.ak-perm-sidebar');
      if (sidebar) sidebar.innerHTML = this._permissionPickerGroupSidebarHtml(containerId);

      const list = container.querySelector('.ak-perm-list');
      if (list) {
        list.innerHTML = pageItems.length ? pageItems.map((permission) => `
          <label class="ak-perm-item">
            <input type="checkbox" class="ak-perm-check" data-perm-id="${escapeHtml(permission.id)}"
              ${state.selected.has(permission.id) ? 'checked' : ''} ${state.disabled ? 'disabled' : ''}>
            <span class="ak-perm-item__body">
              <span class="ak-perm-item__head">
                <strong>${escapeHtml(t(permission.name))}</strong>
                <code>${escapeHtml(permission.id)}</code>
                <span class="ak-perm-item__group">${escapeHtml(t(permission.groupName))}</span>
              </span>
              ${permission.description ? `<span class="ak-perm-item__desc">${escapeHtml(t(permission.description))}</span>` : ''}
            </span>
          </label>`).join('') : `<p class="ak-dialog-note">${escapeHtml(t('无匹配权限'))}</p>`;
      }

      const count = container.querySelector('.ak-perm-count');
      if (count) count.textContent = t('已选 {count} 项', { count: state.selected.size });

      const pager = container.querySelector('.ak-perm-pager');
      if (pager) {
        pager.innerHTML = `
          <button type="button" class="blora-button" data-variant="secondary" data-size="sm"
            data-perm-page="prev" ${state.page <= 1 ? 'disabled' : ''}>${escapeHtml(t('上一页'))}</button>
          <span class="ak-perm-page-label">${escapeHtml(t('第 {page} / {pages} 页', { page: state.page, pages }))}</span>
          <button type="button" class="blora-button" data-variant="secondary" data-size="sm"
            data-perm-page="next" ${state.page >= pages ? 'disabled' : ''}>${escapeHtml(t('下一页'))}</button>
          <select class="input ak-perm-size" aria-label="${escapeHtml(t('每页数量'))}">
            ${[6, 8, 10, 12, 20].map((size) => `<option value="${size}" ${state.pageSize === size ? 'selected' : ''}>${size}</option>`).join('')}
          </select>`;
      }
    },

    _wirePermissionPicker(containerId) {
      const container = document.getElementById(containerId);
      const state = this._permissionPickerStates?.get(containerId);
      if (!container || !state) return;

      container.oninput = (event) => {
        if (!event.target.classList.contains('ak-perm-search')) return;
        state.query = event.target.value;
        state.page = 1;
        this._renderPermissionPickerBody(containerId);
      };
      container.onchange = (event) => {
        const target = event.target;
        if (target.classList.contains('ak-perm-group')) {
          state.group = target.value;
          state.page = 1;
          this._renderPermissionPickerBody(containerId);
          return;
        }
        if (target.classList.contains('ak-perm-only-check')) {
          state.onlySelected = target.checked;
          state.page = 1;
          this._renderPermissionPickerBody(containerId);
          return;
        }
        if (target.classList.contains('ak-perm-size')) {
          state.pageSize = Number(target.value) || 8;
          state.page = 1;
          this._renderPermissionPickerBody(containerId);
          return;
        }
        if (target.classList.contains('ak-perm-check')) {
          const id = target.getAttribute('data-perm-id');
          if (!id) return;
          if (target.checked) state.selected.add(id);
          else state.selected.delete(id);
          this._renderPermissionPickerBody(containerId);
        }
      };
      container.onclick = (event) => {
        const group = event.target.closest('[data-perm-group]')?.getAttribute('data-perm-group');
        if (group !== undefined) {
          state.group = group || '';
          state.page = 1;
          this._renderPermissionPickerBody(containerId);
          return;
        }
        const action = event.target.closest('[data-perm-action]')?.getAttribute('data-perm-action');
        if (action) {
          const filtered = this._permissionPickerFiltered(containerId);
          const pageStart = (state.page - 1) * state.pageSize;
          const pageItems = filtered.slice(pageStart, pageStart + state.pageSize);
          if (action === 'select-page') pageItems.forEach((item) => state.selected.add(item.id));
          if (action === 'clear-page') pageItems.forEach((item) => state.selected.delete(item.id));
          if (action === 'select-filtered') filtered.forEach((item) => state.selected.add(item.id));
          if (action === 'clear-all') state.selected.clear();
          this._renderPermissionPickerBody(containerId);
          return;
        }
        const page = event.target.closest('[data-perm-page]')?.getAttribute('data-perm-page');
        if (page) {
          state.page += page === 'next' ? 1 : -1;
          this._renderPermissionPickerBody(containerId);
        }
      };
    },

    renderApiKeyPermissionGroups(containerId, selected = [], { disabled = false, pageSize = 8, layout = 'compact', preserve = null } = {}) {
      const container = document.getElementById(containerId);
      if (!container) return;
      const state = preserve && preserve.selected instanceof Set
        ? {
          selected: preserve.selected,
          disabled: preserve.disabled === true,
          pageSize: Number(preserve.pageSize) || pageSize,
          page: preserve.page || 1,
          query: preserve.query || '',
          group: preserve.group || '',
          onlySelected: preserve.onlySelected === true,
          layout: preserve.layout || layout,
        }
        : {
          selected: new Set(selected || []),
          disabled: disabled === true,
          pageSize: Number(pageSize) || 8,
          page: 1,
          query: '',
          group: '',
          onlySelected: false,
          layout,
        };
      this._permissionPickerStates = this._permissionPickerStates || new Map();
      this._permissionPickerStates.set(containerId, state);

      const groups = this._apiKeyPermissionCatalog?.groups || [];
      const groupSelect = state.layout === 'compact'
        ? `<select class="input ak-perm-group" aria-label="${escapeHtml(t('权限组'))}">
            <option value="">${escapeHtml(t('全部权限组'))}</option>
            ${groups.map((group) => `<option value="${escapeHtml(group.id)}" ${state.group === group.id ? 'selected' : ''}>${escapeHtml(t(group.name))}</option>`).join('')}
          </select>`
        : '';
      const toolbar = `
        <div class="ak-perm-toolbar ${state.layout === 'sidebar' ? 'ak-perm-toolbar--sidebar' : ''}">
          <input type="search" class="input ak-perm-search" value="${escapeHtml(state.query)}"
            placeholder="${escapeHtml(t('搜索权限 ID、名称或说明'))}">
          ${groupSelect}
          <label class="ak-perm-only">
            <input type="checkbox" class="ak-perm-only-check" ${state.onlySelected ? 'checked' : ''}>
            <span>${escapeHtml(t('仅显示已选'))}</span>
          </label>
          <span class="ak-perm-count"></span>
        </div>`;
      const actions = `
        <div class="ak-perm-actions">
          <button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-perm-action="select-page">${escapeHtml(t('全选当前页'))}</button>
          <button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-perm-action="clear-page">${escapeHtml(t('清空当前页'))}</button>
          <button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-perm-action="select-filtered">${escapeHtml(t('全选筛选结果'))}</button>
          <button type="button" class="blora-button" data-variant="ghost" data-size="sm" data-perm-action="clear-all">${escapeHtml(t('清空全部'))}</button>
        </div>`;
      const content = `${toolbar}${actions}<div class="ak-perm-list"></div><div class="ak-perm-pager"></div>`;
      container.innerHTML = state.layout === 'sidebar'
        ? `<div class="ak-perm-layout"><div class="ak-perm-sidebar"></div><div class="ak-perm-main">${content}</div></div>`
        : content;
      this._wirePermissionPicker(containerId);
      this._renderPermissionPickerBody(containerId);
    },

    rerenderApiKeyPermissionPickers() {
      if (!this._permissionPickerStates) return;
      for (const [containerId, state] of [...this._permissionPickerStates.entries()]) {
        if (!document.getElementById(containerId)) {
          this._permissionPickerStates.delete(containerId);
          continue;
        }
        this.renderApiKeyPermissionGroups(containerId, [], { preserve: state });
      }
    },

    selectedApiKeyPermissions(containerId) {
      const state = this._permissionPickerStates?.get(containerId);
      return state ? [...state.selected] : [];
    },

    defaultApiKeyPermissions(catalog = this._apiKeyPermissionCatalog) {
      const gateway = (catalog?.groups || []).find((group) => group.id === 'gateway');
      return gateway ? (gateway.permissions || []).map((permission) => permission.id) : [];
    },

    async openCreateApiKeyModal() {
      const name = document.getElementById('apiKeyName');
      if (name) name.value = '';
      const expiry = document.getElementById('apiKeyExpiry');
      if (expiry) expiry.value = 'never';
      const catalog = await this.loadApiKeyPermissionCatalog();
      this.renderApiKeyPermissionGroups('apiKeyPermissionGroups', this.defaultApiKeyPermissions(catalog), { layout: 'compact' });
      this.showModal('createApiKeyModal');
    },

    async showKeyPermissions(keyId) {
      const key = (this._lastApiKeys || []).find((item) => Number(item.id) === Number(keyId));
      if (!key || key.is_owner === false) return;
      this._currentPermissionsKeyId = keyId;
      await this.loadApiKeyPermissionCatalog();
      this.renderApiKeyPermissionGroups('keyPermissionGroups', Array.isArray(key.permissions) ? key.permissions : [], { layout: 'sidebar', pageSize: 10 });
      this.showModal('keyPermissionsModal');
    },

    async saveKeyPermissions() {
      const keyId = this._currentPermissionsKeyId;
      if (!keyId) return;
      const permissions = this.selectedApiKeyPermissions('keyPermissionGroups');
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ permissions }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('保存失败'));
        this.closeModals();
        this.showToast(t('API Key 权限已保存'), 'success');
        await this.loadApiKeys();
      } catch (error) {
        this.showToast(error.message || t('保存 API Key 权限失败'), 'error');
      }
    },

    async createApiKey() {
      const name = document.getElementById('apiKeyName').value;
      const expiresIn = document.getElementById('apiKeyExpiry').value;
      const permissions = this.selectedApiKeyPermissions('apiKeyPermissionGroups');
      try {
        const res = await fetch('/api/user/api-keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, expiresIn: expiresIn && expiresIn !== 'never' ? parseInt(expiresIn) : null, permissions })
        });
        const data = await res.json();
        if (res.ok) {
          this.closeModals();
          this.loadApiKeys();
        } else {
          alert(t('创建失败: ') + (data.error || t('未知错误')));
        }
      } catch (error) {
        alert(t('创建失败'));
      }
    },

    async showKeyMembers(keyId) {
      this._currentMembersKeyId = keyId;
      const identity = document.getElementById('keyMemberIdentity');
      if (identity) identity.value = '';
      this.showModal('keyMembersModal');
      await this.loadKeyMembers();
    },

    async loadKeyMembers() {
      const list = document.getElementById('keyMembersList');
      if (!list || !this._currentMembersKeyId) return;
      setHTML(list, pageLoadingHtml(t('加载成员...')));
      try {
        const res = await fetch(`/api/user/api-keys/${this._currentMembersKeyId}/members`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || t('加载失败'));
        const members = Array.isArray(data.members) ? data.members : [];
        setHTML(list, members.length ? members.map(member => `
          <div class="ak-member-row">
            <div class="ak-member-id"><span class="ak-member-name">${escapeHtml(member.username || '—')}</span><span class="ak-member-email">${escapeHtml(member.email || '—')}</span></div>
            <button type="button" class="blora-button" onclick="app.removeKeyMember(${member.id})" data-variant="secondary" data-size="sm">${t('移除')}</button>
          </div>`).join('') : `<div class="blora-empty" role="status"><div class="blora-empty__icon"><span data-icon="inbox"></span></div><div class="blora-empty__title">${t('暂无共同成员')}</div></div>`);
        window.bloraHydrateIcons?.(list);
      } catch (error) {
        setHTML(list, `<div class="ak-dialog-error" role="alert">${escapeHtml(error.message)}</div>`);
      }
    },

    async addKeyMember() {
      const input = document.getElementById('keyMemberIdentity');
      const identity = input?.value?.trim();
      if (!identity || !this._currentMembersKeyId) return this.showToast(t('请输入完整用户名或邮箱'), 'error');
      try {
        const res = await fetch(`/api/user/api-keys/${this._currentMembersKeyId}/members`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identity })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || t('添加失败'));
        input.value = '';
        this.showToast(t('共同成员已添加'), 'success');
        await Promise.all([this.loadKeyMembers(), this.loadApiKeys()]);
      } catch (error) { this.showToast(error.message, 'error'); }
    },

    async removeKeyMember(userId) {
      if (!await Dialog.confirm(t('移除成员'), t('确定移除此共同成员？'), { danger: true, size: 'sm', confirmText: t('移除') })) return;
      try {
        const res = await fetch(`/api/user/api-keys/${this._currentMembersKeyId}/members/${userId}`, { method: 'DELETE' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || t('移除失败'));
        this.showToast(t('共同成员已移除'), 'success');
        await Promise.all([this.loadKeyMembers(), this.loadApiKeys()]);
      } catch (error) { this.showToast(error.message, 'error'); }
    },

    async leaveCoKey(keyId) {
      const confirmed = await Dialog.confirm(t('退出 Co-Key'), t('退出后将立即失去此 Co-Key 的查看、复制和配置权限。若要重新加入，必须由发起者再次邀请。确定退出吗？'), { danger: true, size: 'sm', confirmText: t('退出') });
      if (!confirmed) return;
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}/members/me`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        // owner 并发移除时，成员实际上已无权访问；刷新列表给出一致结果。
        if (res.status === 404) {
          this.showToast(t('您已退出或已被移除 Co-Key'), 'success');
          this.closeApiKeyMoreMenus();
          await this.loadApiKeys();
          return;
        }
        if (!res.ok) throw new Error(data.error || t('退出失败'));
        this.showToast(t('已退出 Co-Key'), 'success');
        this.closeApiKeyMoreMenus();
        this.hideModal('keyMembersModal');
        await this.loadApiKeys();
      } catch (error) {
        this.showToast(error.message || t('退出失败'), 'error');
      }
    },

    async deleteApiKey(id) {
      if (!await Dialog.confirm(t('删除 API Key'), t('确定要删除此 API 密钥吗？此操作不可撤销。'), { danger: true, size: 'sm', confirmText: t('删除') })) return;
      try {
        const res = await fetch(`/api/user/api-keys/${id}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t('删除失败'));
        this.showToast(t('密钥已删除'), 'success');
        this.closeApiKeyMoreMenus?.();
        await this.loadApiKeys();
      } catch (error) {
        this.showToast(error.message || t('删除失败'), 'error');
      }
    },

    startApiKeyInlineRename(keyId, nameEl) {
      if (!nameEl || nameEl.dataset.editing === '1') return;
      // 若已有其它编辑中的名称，先取消
      if (this._inlineRename && this._inlineRename.input) {
        this._cancelApiKeyInlineRename(false);
      }

      const key = this._lastApiKeys?.find(k => Number(k.id) === Number(keyId));
      const current = (key?.name || nameEl.textContent || 'API Key').trim() || 'API Key';

      nameEl.dataset.editing = '1';
      nameEl.classList.add('is-editing');
      nameEl.removeAttribute('title');
      nameEl.setAttribute('aria-hidden', 'true');

      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'api-key-name-input';
      input.maxLength = 100;
      input.value = current;
      input.setAttribute('aria-label', t('重命名 API Key'));
      input.placeholder = t('输入名称');
      // 用当前显示宽度作起点，避免布局跳动过大
      const w = Math.max(nameEl.offsetWidth || 0, 96);
      input.style.width = Math.min(Math.max(w + 16, 96), 240) + 'px';

      nameEl.replaceWith(input);
      this._inlineRename = {
        keyId: Number(keyId),
        input,
        original: current,
        finished: false
      };

      const finish = (save) => this._finishApiKeyInlineRename(save);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          finish(true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          finish(false);
        }
      });
      // mousedown 选中文字时 blur 会误触发：延迟一帧再绑 blur
      setTimeout(() => {
        if (this._inlineRename?.input !== input) return;
        input.addEventListener('blur', () => finish(true));
      }, 0);

      input.focus();
      input.select();
    },

    _cancelApiKeyInlineRename(restoreUi = true) {
      const state = this._inlineRename;
      if (!state) return;
      state.finished = true;
      this._inlineRename = null;
      if (restoreUi) {
        // 重新渲染列表恢复文案
        this.loadApiKeys().catch(() => {});
      }
    },

    async _finishApiKeyInlineRename(save) {
      const state = this._inlineRename;
      if (!state || state.finished) return;
      state.finished = true;
      this._inlineRename = null;

      const { keyId, input, original } = state;
      const name = (input?.value || '').trim();

      if (!save) {
        await this.loadApiKeys();
        return;
      }
      if (!name) {
        this.showToast(t('名称不能为空'), 'error');
        await this.loadApiKeys();
        return;
      }
      if (name === original) {
        await this.loadApiKeys();
        return;
      }

      if (input) input.disabled = true;
      try {
        const res = await fetch(`/api/user/api-keys/${keyId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          this.showToast(data.error || t('重命名失败'), 'error');
          await this.loadApiKeys();
          return;
        }
        // 同步本地缓存，避免闪一下旧名
        const key = this._lastApiKeys?.find(k => Number(k.id) === Number(keyId));
        if (key) key.name = name;
        this.showToast(t('重命名成功'), 'success');
        await this.loadApiKeys();
      } catch (e) {
        this.showToast(t('重命名失败'), 'error');
        await this.loadApiKeys();
      }
    },

    renameApiKey(id) {
      const el = document.querySelector(`.api-key-card[data-key-id="${id}"] .api-key-name-editable`);
      if (el) this.startApiKeyInlineRename(id, el);
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
