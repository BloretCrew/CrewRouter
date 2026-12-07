// public/js/app/api-keys-01-tags.js — extracted API key methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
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
                  <span class="api-key-sub-muted">${t('创建于')} ${CRTime.formatDate(key.created_at)}</span>
                  ${hasSchedule ? `<span class="api-key-dot">·</span><span class="api-key-sub-muted" title="${t('定时开关')}">${escapeHtml(scheduleText)}</span>` : ''}
                  ${coKeyMeta}
                  <span class="api-key-dot">·</span>
                  <span class="api-key-metrics">
                    <span class="api-key-metric"><b>${reqs.toLocaleString()}</b> ${t('次')}</span>
                    <span class="api-key-metric"><b>${escapeHtml(tokenDisplay)}</b> Token</span>
                    <span class="api-key-metric"><b>${cost.toFixed(4)}</b> ${t('积分')}</span>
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
                <span data-fluent-icon="eye-16-regular" data-fluent-size="16" aria-hidden="true"></span>
              </button>
              <button type="button" class="blora-button copy-btn" data-variant="ghost" data-size="sm" onclick="app.copyFullKey(this.closest('.api-key-prefix').querySelector('.api-key-value').dataset.fullkey, this)" title="${t('复制密钥')}">
                <span data-fluent-icon="copy-16-regular" data-fluent-size="16" aria-hidden="true"></span>
                <span>${t('复制')}</span>
              </button>
            </div>` : ''}
          </div>

          <div class="api-key-footer">
            ${this._renderApiKeyRoutePill(key, modelDisplay, queueLen)}
            <div class="api-key-actions">
              <button type="button" class="blora-button" data-variant="primary" data-size="sm" onclick="app.showKeyModels(${key.id})">${t('模型队列')}</button>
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
            <span class="api-key-route-pill-label">${t('路由')}</span>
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
        <div class="api-key-route-queue-tip-title">${t('模型队列 · 按序回退')}</div>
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
      event.dataTransfer.setData('text/tag-id', String(tagId));
      event.dataTransfer.effectAllowed = 'copy';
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
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
