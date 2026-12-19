// public/js/app/api-keys-00-oauth-cards.js — extracted API key methods.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async loadApiKeys() {
      const container = setBloraState('apiKeysList', 'loading');
      const hadRenderedKeys = Boolean(container?.querySelector('.api-key-groups'));
      if (container && !hadRenderedKeys) {
        setHTML(container, pageLoadingHtml(t('加载 API 密钥...')));
      }
      const seq = (this._apiKeysLoadSeq = (this._apiKeysLoadSeq || 0) + 1);
      try {
        const [, res] = await Promise.all([
          this.loadKeyTags(),
          fetch('/api/user/api-keys')
        ]);
        if (seq !== this._apiKeysLoadSeq) return;
        if (!res.ok) return;
        const apiKeys = await res.json();
        if (!Array.isArray(apiKeys)) return;
        if (seq !== this._apiKeysLoadSeq) return;
        this._lastApiKeys = apiKeys;

        const signature = JSON.stringify(apiKeys);
        const canReuseRenderedKeys = signature === this._apiKeysDataSignature
          && hadRenderedKeys
          && Boolean(container?.querySelector('.api-key-groups'));
        if (canReuseRenderedKeys) {
          setBloraState('apiKeysList', 'success');
          this._applyKeyTagFilter();
          return;
        }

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
          [['totalRequests', t('我的 Key 调用次数')], ['totalTokens', t('我的 Key Token 消耗')], ['totalCost', t('我的 Key 积分消耗')]]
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
          this._apiKeysDataSignature = signature;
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
        this._apiKeysDataSignature = signature;
        this._applyKeyTagFilter();
        // 等布局完成后再计算标签溢出
        requestAnimationFrame(() => this._fitAllApiKeyTags());
        this._bindApiKeyTagsResizeObserver();
      } catch (error) {
        if (seq !== this._apiKeysLoadSeq) return;
        console.error(t('加载API密钥失败:'), error);
        this._apiKeysDataSignature = null;
        setBloraState('apiKeysList', 'error');
        if (container) setHTML(container, '<p style="text-align:center;color:var(--destructive);padding:40px;">' + t('加载失败，请刷新重试') + '</p>');
      }
    },

    // ===== OAuth 授权管理（自有 OAuth 服务，与 Passport 无关） =====

    async loadAuthorizations() {
      const container = document.getElementById('oauthAuthorizationsList');
      if (!container) return;
      container.setAttribute('aria-busy', 'true');
      if (!this._lastAuthorizations?.length) setHTML(container, pageLoadingHtml(t('正在加载授权应用…')));
      try {
        const res = await fetch('/oauth/authorizations');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const list = Array.isArray(data?.authorizations) ? data.authorizations : [];
        this._lastAuthorizations = list;
        if (list.length === 0) {
          setHTML(container, '<p style="text-align:center;color:var(--muted-foreground);padding:24px;">' + t('暂无活跃授权') + '</p>');
          return;
        }
        setHTML(container, `<div class="api-key-groups">${list.map(a => this._renderAuthorizationCard(a)).join('')}</div>`);
        container.querySelectorAll('[data-revoke-app]').forEach(button => {
          button.addEventListener('click', () => this.revokeAuthorization(button.dataset.revokeApp, button.dataset.revokeLabel));
        });
      } catch {
        setHTML(container, `<p role="alert">${escapeHtml(t('加载授权应用失败，请刷新重试。'))}</p>`);
      } finally {
        container.removeAttribute('aria-busy');
      }
    },

    async revokeAuthorization(id, label = '') {
      const isLegacyMerged = Boolean(this._lastAuthorizations?.find(item => String(item.id) === String(id))?.legacy_merged);
      const message = String(id).startsWith('app:')
        ? (isLegacyMerged
          ? t('撤销此应用的授权？该应用的所有设备将立即失效。')
          : (label ? `${t('撤销此设备的授权？')}` + `“${label}” · ` + t('对应设备的令牌将立即失效。') : t('撤销此设备的授权？对应设备的令牌将立即失效。')))
        : t('撤销此旧版授权？这条授权下的令牌将立即失效。');
      if (!await confirm(message)) return;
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
      const fallbackId = String(a.id || '').replace(/^app:/, '').slice(-6);
      const deviceLabel = a.device_name || a.device_label || (fallbackId ? `${t('设备')} #${fallbackId}` : t('未知设备'));
      const deviceTarget = a.device_id || (a.device_name && fallbackId ? `#${fallbackId}` : '');
      const deviceLine = String(a.id).startsWith('app:')
        ? `<div class="ak-auth-device"><span>${t('设备')}</span><strong>${escapeHtml(deviceLabel)}</strong>${deviceTarget ? `<code>${escapeHtml(deviceTarget)}</code>` : ''}</div>`
        : '';
      const revokeLabel = String(a.id).startsWith('app:')
        ? (a.legacy_merged ? t('撤销此应用') : t('仅撤销此设备'))
        : t('撤销');
      return `
        <section class="api-key-group api-key-group-normal">
          <div class="api-key-group-header">
            <div>
              <h3 class="api-key-group-title">${window.OAuthClientIcon.markup(a.logo_uri)} ${escapeHtml(a.client_name || a.client_id)}</h3>
              <p class="api-key-group-hint">${deviceLine}<code>${escapeHtml(a.client_id)}</code></p>
            </div>
            <button type="button" class="blora-button" data-variant="danger" data-size="sm" data-revoke-app="${escapeHtml(String(a.id))}" data-revoke-label="${escapeHtml(deviceTarget ? `${deviceLabel} · ${deviceTarget}` : deviceLabel)}">${escapeHtml(revokeLabel)}</button>
          </div>
          <div style="padding:12px 16px;">
            ${statusChip} ${scopeChips}
            <div style="margin-top:10px;font-size:12px;color:var(--muted-foreground);line-height:1.9;">
              <div>${t('授权时间')}：${escapeHtml(this._formatOAuthTime(a.authorized_at || a.created_at))}</div>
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
      const filterHost = document.getElementById('apiKeysFilterHost');
      if (filterHost) filterHost.hidden = !visible;
      if (visible) this._apiKeysFilterBar?.recheckSticky?.();
      else this._apiKeysFilterBar?._setSticky?.(false);
      const filterEmpty = document.getElementById('apiKeysFilterEmpty');
      if (!visible && filterEmpty) filterEmpty.hidden = true;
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
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
