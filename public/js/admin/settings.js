// public/js/admin/settings.js — 26 domain method(s) for ADMIN.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async saveAdminSettings(e) {
      e.preventDefault();
      const rawTarget = e.target || null;
      const form = rawTarget?.closest?.('form[data-settings-scope]') || rawTarget || null;
      const syncSection = rawTarget?.matches?.('.admin-settings-section') && rawTarget.querySelector?.('#modelSyncEnabled')
        ? rawTarget
        : null;
      const scope = form?.dataset?.settingsScope || (syncSection ? 'models' : null);
      if (scope) {
        return this._saveAdminSettingsScope(scope, form || syncSection);
      }
      const billingMode = document.querySelector('input[name="billingMode"]:checked')?.value || 'token';
      let refreshSec = parseInt(document.getElementById('statsRefreshInterval')?.value, 10);
      if (!Number.isFinite(refreshSec)) refreshSec = 10;
      refreshSec = Math.min(300, Math.max(3, refreshSec));
      // 收集模型列表
      const modelTags = document.querySelectorAll('#modelListTags .model-tag');
      const modelList = [];
      modelTags.forEach(tag => {
        modelList.push(tag.dataset.model);
      });
      const settings = {
        'app.name': document.getElementById('systemName').value,
        'defaultBalance': parseFloat(document.getElementById('defaultBalance').value),
        'defaultKeyExpiry': parseInt(document.getElementById('apiKeyExpiry').value),
        'billing_mode': billingMode,
        'rate_price_per_request': parseFloat(document.getElementById('ratePricePerRequest').value) || 0,
        'stats_refresh_interval_sec': refreshSec,
        'model_list': modelList
      };
      // 兼容旧界面与无 scope 的测试桩：没有表单上下文时保持全量收集。
      const loginReportEl = document.getElementById('loginReportEnabled');
      if (loginReportEl) settings['login_report_enabled'] = loginReportEl.checked;
      const statsReportEl = document.getElementById('statsReportEnabled');
      if (statsReportEl) settings['stats_report_enabled'] = statsReportEl.checked;
      const statsGranularityEl = document.getElementById('statsReportGranularity');
      if (statsGranularityEl) settings['stats_report_granularity'] = statsGranularityEl.value;
      const modelSyncEnabledEl = document.getElementById('modelSyncEnabled');
      if (modelSyncEnabledEl) settings['model_sync_enabled'] = modelSyncEnabledEl.checked;
      const modelSyncIntervalEl = document.getElementById('modelSyncInterval');
      if (modelSyncIntervalEl) settings['model_sync_interval_sec'] = parseInt(modelSyncIntervalEl.value, 10) || 21600;
      try {
        const response = await fetch('/api/admin/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(settings)
        });

        if (response.ok) {
          this._statsRefreshIntervalSec = refreshSec;
          // 若当前在统计信息页，按新间隔重启轮询
          this._startStatsRefreshTimer();
          const input = document.getElementById('statsRefreshInterval');
          if (input) input.value = String(refreshSec);
          alert(t('设置已保存'));
        } else {
          alert(t('保存失败'));
        }
      } catch (error) {
        console.error(t('保存设置失败:'), error);
        alert(t('保存失败'));
      }
    },

    async loadAutomaticBillingRatesSettings() {
      this._automaticBillingRatesPage = Math.max(1, Number(this._automaticBillingRatesPage) || 1);
      const status = document.getElementById('automaticBillingRatesStatus');
      const setStatus = text => {
        if (status) status.textContent = text;
      };
      try {
        const response = await fetch(`/api/admin/billing-rates?view=summary&page=${this._automaticBillingRatesPage}&page_size=20`, { credentials: 'same-origin', cache: 'no-store' });
        const data = await response.json().catch(() => null);
        if (!response.ok) {
          setStatus(data?.error || '自动倍率状态读取失败，其他设置不受影响');
          return;
        }
        if (!data || typeof data !== 'object' || !data.settings || typeof data.settings !== 'object') {
          setStatus('自动倍率状态数据格式异常，其他设置不受影响');
          return;
        }
        const sources = Array.isArray(data.sources) ? data.sources : [];
        setStatus(sources.map(source => {
        const detail = source.error ? '，' + source.error : '';
        const sourceName = source.provider_id ? (source.provider_name || source.source) : ({ openrouter: 'OpenRouter', models_dev: 'models.dev' }[source.source] || source.source);
        const sourceStatus = {
          ok: '正常',
          no_matches: '未匹配启用模型',
          not_configured: '未配置',
          error: '抓取失败',
        }[source.status] || source.status;
        return sourceName + ': ' + sourceStatus + '（' + source.quote_count + ' 个报价）' + detail;
        }).join(' · '));
        await this.loadAutomaticBillingRatesQuotes(1);
        if (data.pending_preview?.model_count > 0) {
          await this.loadAutomaticBillingRatesPreviewPage(1);
        } else if (data.pending_preview) {
          this.renderAutomaticBillingRatesPreview(data.pending_preview);
        }
        const disable = document.getElementById('disableAutomaticBillingRates');
        if (disable) disable.hidden = data.settings.enabled !== true;
      } catch (error) {
        console.error(t('加载自动倍率状态失败:'), error);
        setStatus('自动倍率状态加载失败，其他设置不受影响');
      }
    },
    _escapeBillingText(value) {
      return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
    },
    _renderBillingPagination(host, pagination, label, handler) {
      if (!host) return;
      const page = Number(pagination?.page) || 1;
      const totalPages = Math.max(1, Number(pagination?.total_pages) || 0);
      const total = Number(pagination?.total) || 0;
      const wrap = document.createElement('div');
      wrap.className = 'settings-pagination';
      wrap.setAttribute('aria-label', label + '分页');
      const prev = document.createElement('button');
      prev.type = 'button';
      prev.className = 'blora-button';
      prev.dataset.variant = 'outline';
      prev.dataset.size = 'sm';
      prev.textContent = '上一页';
      prev.disabled = page <= 1;
      prev.addEventListener('click', () => handler(page - 1));
      const info = document.createElement('span');
      info.className = 'settings-pagination-info';
      info.textContent = `第 ${page} / ${totalPages} 页 · 共 ${total} 条`;
      const next = document.createElement('button');
      next.type = 'button';
      next.className = 'blora-button';
      next.dataset.variant = 'outline';
      next.dataset.size = 'sm';
      next.textContent = '下一页';
      next.disabled = page >= totalPages;
      next.addEventListener('click', () => handler(page + 1));
      wrap.append(prev, info, next);
      host.append(wrap);
    },
    async loadAutomaticBillingRatesQuotes(page = 1) {
      const box = document.getElementById('automaticBillingRatesQuotes');
      if (!box) return;
      const safePage = Math.max(1, Number(page) || 1);
      this._automaticBillingRatesQuotePage = safePage;
      const response = await fetch(`/api/admin/billing-rates?view=quotes&page=${safePage}&page_size=20`, { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) {
        box.innerHTML = `<p class="settings-error">${this._escapeBillingText(data?.error || '报价加载失败')}</p>`;
        return;
      }
      const escape = value => this._escapeBillingText(value);
      const quotes = Array.isArray(data.quotes) ? data.quotes : [];
      const rows = quotes.map(quote => {
        const rate = quote.exchange_rate == null ? '汇率不可用' : '汇率 ' + Number(quote.exchange_rate).toFixed(6);
        const prices = [
          '输入 ' + quote.currency + ' ' + quote.input_price,
          '输出 ' + quote.currency + ' ' + quote.output_price,
          quote.cached_input_price == null ? '' : '缓存 ' + quote.currency + ' ' + quote.cached_input_price,
          quote.image_input_price == null ? '' : '图片 ' + quote.currency + ' ' + quote.image_input_price,
        ].filter(Boolean).join(' / ');
        const sourceStatus = quote.eligible_for_fit === true
          ? '当前可用于拟合'
          : (quote.source_status === 'ok' ? '报价已超过 14 天有效期' : '当前来源状态 ' + (quote.source_status || 'unknown')) + '，此报价不用于倍率拟合' + (quote.source_error ? '：' + quote.source_error : '');
        return '<tr><td>' + escape(quote.model_name) + '</td><td>' + escape(quote.provider_name || quote.source) + '<br>' + escape(sourceStatus) + '</td><td>' + escape(prices) + '</td><td>' + escape(rate) + '</td><td>' + escape(new Date(quote.fetched_at).toLocaleString()) + '</td></tr>';
      }).join('');
      box.innerHTML = '<table class="data-table"><thead><tr><th>模型</th><th>来源</th><th>原始报价</th><th>人民币汇率</th><th>抓取时间</th></tr></thead><tbody>' + rows + '</tbody></table>';
      this._renderBillingPagination(box, data.pagination, '报价', nextPage => this.loadAutomaticBillingRatesQuotes(nextPage));
    },
    async loadAutomaticBillingRatesPreviewPage(page = 1) {
      const box = document.getElementById('automaticBillingRatesPreview');
      if (!box) return;
      const safePage = Math.max(1, Number(page) || 1);
      this._automaticBillingRatesPreviewPage = safePage;
      const response = await fetch(`/api/admin/billing-rates?view=preview&page=${safePage}&page_size=20`, { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        box.innerHTML = `<p class="settings-error">${this._escapeBillingText(data?.error || '倍率预览加载失败')}</p>`;
        return;
      }
      this.renderAutomaticBillingRatesPreview(data?.pending_preview || null, data?.pagination || null);
    },
    async createAutomaticBillingRatesPreview() {
      const status = document.getElementById('automaticBillingRatesStatus');
      if (status) status.textContent = '正在抓取价格并计算预览…';
      const response = await fetch('/api/admin/billing-rates/preview', { method: 'POST' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) { if (status) status.textContent = data.error || '预览生成失败'; return; }
      if (data.models) {
        await this.loadAutomaticBillingRatesPreviewPage(1);
      } else {
        this.renderAutomaticBillingRatesPreview(data, null);
      }
      if (status) status.textContent = '预览已生成，请检查后确认应用';
    },
    async saveAutomaticBillingRatesSettings() {
      const status = document.getElementById('automaticBillingRatesStatus');
      const body = {};
      const response = await fetch('/api/admin/billing-rates/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok) {
        this._automaticBillingRatesPage = 1;
        await this.loadAutomaticBillingRatesSettings();
      }
      const refresh = data.source_refresh;
      const refreshMessage = refresh?.error
        ? '，来源立即刷新失败：' + refresh.error
        : refresh?.skipped === 'locked'
          ? '，已有价格同步任务运行中，请稍后检查来源状态'
          : refresh?.failedSources?.length
            ? '，来源抓取失败：' + refresh.failedSources.map(source => source.source + (source.error ? '（' + source.error + '）' : '')).join('、')
          : refresh?.updatedSources?.length
            ? '，已刷新来源：' + refresh.updatedSources.join('、')
            : '';
      if (status) status.textContent = response.ok ? '自动倍率设置已保存' + refreshMessage : (data.error || '设置保存失败');
    },
    renderAutomaticBillingRatesPreview(preview, pagination = null) {
      const box = document.getElementById('automaticBillingRatesPreview');
      if (!box) return;
      if (!preview) { box.innerHTML = ''; return; }
      const escape = value => this._escapeBillingText(value);
      const rows = (preview.models || []).map(item => {
        const modelStatus = item.status === 'ready'
          ? (item.zero_multiplier_requires_confirmation ? '零倍率待人工确认，定时更新保留零值' : '可计算')
          : (item.reason || item.status || '无法计算');
        const price = item.status === 'ready'
          ? escape(item.quote_currency + ' ' + item.input_price_cny_per_million + ' / ' + item.output_price_cny_per_million + ' 元/M Token，汇率 ' + Number(item.exchange_rate).toFixed(6))
          : escape(item.reason);
        const multiplier = item.status === 'ready'
          ? Number(item.current_multiplier).toFixed(4) + ' → ' + Number(item.proposed_multiplier).toFixed(4) + '（目标 ' + Number(item.target_multiplier).toFixed(4) + '）'
          : '保持当前值';
        const cacheMultiplier = item.status === 'ready' && item.proposed_cache_multiplier != null
          ? '；缓存倍率 ' + Number(item.current_cache_multiplier ?? 1).toFixed(4) + ' → ' + Number(item.proposed_cache_multiplier).toFixed(4)
          : '';
        const sourceLabel = (item.quotes || []).map(quote => {
          const prices = [
            '输入 ' + quote.currency + ' ' + quote.input_price,
            '输出 ' + quote.currency + ' ' + quote.output_price,
            quote.cached_input_price == null ? '' : '缓存 ' + quote.currency + ' ' + quote.cached_input_price,
            quote.image_input_price == null ? '' : '图片 ' + quote.currency + ' ' + quote.image_input_price,
          ].filter(Boolean).join(' / ');
          const rate = Number(quote.exchange_rate);
          const converted = Number.isFinite(rate) ? '；人民币输入/输出 ' + (Number(quote.input_price) * rate) + ' / ' + (Number(quote.output_price) * rate) + ' 元/百万 Token' : '；人民币汇率不可用';
          const fetched = quote.fetched_at ? '；抓取于 ' + new Date(quote.fetched_at).toLocaleString() : '';
          const fitStatus = quote.eligible_for_fit !== true
            ? '；当前来源状态 ' + (quote.source_status || 'unknown') + '，或缺少完整报价/有效汇率，此报价不参与拟合'
            : '';
          return escape(quote.source_label + '，上游模型 ' + quote.upstream_model_id + '（' + quote.unit + '）' + prices + converted + fetched + fitStatus);
        }).join(' · ');
        const fallback = item.image_price_fallback ? ' · 图片价按普通输入价回退' : '';
        return '<tr><td>' + escape(item.name) + '</td><td>' + escape(modelStatus) + '</td><td>' + escape(multiplier + cacheMultiplier) + '</td><td>' + escape(item.source || '—') + (sourceLabel ? '<br>' + sourceLabel : '') + escape(fallback) + '</td><td>' + price + '</td><td>' + escape(item.window_days ? item.window_days + ' 天' : '—') + '</td></tr>';
      }).join('');
      const reviewNotice = preview.zero_multiplier_preserved
        ? '<p role="status">零倍率表示该模型不扣积分。自动更新已保留这些模型的零倍率，其他模型仍按计划更新。</p>'
        : '';
      const skippedCount = Number(preview.skipped_model_count) || (preview.models || []).filter(item => item.status !== 'ready').length;
      const skippedNotice = skippedCount
        ? '<p role="status">' + skippedCount + ' 个模型当前无法计算，已保持原倍率。请根据状态说明补充报价、汇率或可用用量。</p>'
        : '';
      const button = preview.scheduled ? '' : '<button type="button" class="btn btn-primary" id="approveAutomaticBillingRates">确认并启用自动倍率</button>';
      box.innerHTML = reviewNotice + skippedNotice + '<div><table class="data-table"><thead><tr><th>模型</th><th>状态</th><th>当前 → 建议倍率</th><th>报价来源</th><th>折算价格</th><th>用量窗口</th></tr></thead><tbody>' + rows + '</tbody></table></div>' + button;
      document.getElementById('approveAutomaticBillingRates')?.addEventListener('click', () => this.approveAutomaticBillingRates());
      const meta = pagination || (preview.pagination ? preview.pagination : null);
      if (meta) this._renderBillingPagination(box, meta, '预览', nextPage => this.loadAutomaticBillingRatesPreviewPage(nextPage));
      else if (Array.isArray(preview.models) && preview.models.length > 20) {
        const total = preview.models.length;
        this._renderBillingPagination(box, { page: 1, page_size: 20, total, total_pages: Math.ceil(total / 20) }, '预览', nextPage => this.loadAutomaticBillingRatesPreviewPage(nextPage));
      }
    },
    async approveAutomaticBillingRates() {
      const response = await fetch('/api/admin/billing-rates/approve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ approved: true }) });
      const data = await response.json();
      const status = document.getElementById('automaticBillingRatesStatus');
      if (status) status.textContent = response.ok ? '倍率已应用，自动更新已启用' : (data.error || '应用失败');
      if (response.ok) {
        this._automaticBillingRatesPage = 1;
        await this.loadAutomaticBillingRatesSettings();
      }
    },
    async disableAutomaticBillingRates() {
      const response = await fetch('/api/admin/billing-rates/disable', { method: 'POST' });
      const data = await response.json().catch(() => ({}));
      const status = document.getElementById('automaticBillingRatesStatus');
      if (status) status.textContent = response.ok ? '自动倍率已关闭，价格采集继续运行' : (data.error || '停用失败');
      if (response.ok) await this.loadAutomaticBillingRatesSettings();
    },

    toggleModelSyncSettings() {
      const enabled = !!document.getElementById('modelSyncEnabled')?.checked;
      const group = document.getElementById('modelSyncIntervalGroup');
      if (group) group.style.display = enabled ? 'block' : 'none';
    },

    bindRetentionThresholdControls() {
      const controls = [
        ['CompressDays', 'compress_days'], ['CompressSizeGb', 'compress_size_gb'],
        ['PurgeDays', 'purge_days'], ['PurgeSizeGb', 'purge_size_gb'],
      ];
      for (const [suffix] of controls) {
        const input = document.getElementById(`retention${suffix}`);
        const range = document.getElementById(`retention${suffix}Range`);
        const enabled = document.getElementById(`retention${suffix}Enabled`);
        if (!input || !range || !enabled || input.dataset.retentionBound) continue;
        input.dataset.retentionBound = '1';
        const sync = (source) => {
          const min = Number(input.min) || 1;
          const max = Number(input.max);
          const value = Math.min(max, Math.max(min, Number(source.value) || min));
          input.value = String(value);
          range.value = String(value);
        };
        range.addEventListener('input', () => sync(range));
        input.addEventListener('input', () => sync(input));
        enabled.addEventListener('change', () => {
          input.disabled = range.disabled = !enabled.checked;
        });
      }
    },

    setRetentionThreshold(field, value) {
      const input = document.getElementById(`retention${field}`);
      const range = document.getElementById(`retention${field}Range`);
      const enabled = document.getElementById(`retention${field}Enabled`);
      if (!input || !range || !enabled) return;
      const active = Number(value) > 0;
      enabled.checked = active;
      input.value = String(active ? value : input.min);
      range.value = String(active ? value : range.min);
      input.disabled = range.disabled = !active;
    },

    async saveRetentionConfig(e) {
      e.preventDefault();
      const fields = ['CompressDays', 'CompressSizeGb', 'PurgeDays', 'PurgeSizeGb', 'ProviderQuotaDays'];
      const values = {};
      for (const field of fields) {
        const control = document.getElementById(`retention${field}`);
        const value = ['CompressDays', 'CompressSizeGb', 'PurgeDays', 'PurgeSizeGb'].includes(field)
          && !document.getElementById(`retention${field}Enabled`)?.checked ? 0 : Number(control?.value);
        if (!Number.isInteger(value) || value < 0) {
          alert(t('数据保留配置必须是非负整数'));
          return;
        }
        values[field] = value;
      }
      if (values.CompressDays && values.PurgeDays && values.CompressDays >= values.PurgeDays) {
        alert(t('压缩天数必须小于删除天数'));
        return;
      }
      if (values.CompressSizeGb && values.PurgeSizeGb && values.CompressSizeGb >= values.PurgeSizeGb) {
        alert(t('压缩大小必须小于删除大小'));
        return;
      }
      const btn = document.getElementById('retentionSaveBtn');
      if (btn) btn.disabled = true;
      try {
        const response = await fetch('/api/admin/retention-config', {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            compress_days: values.CompressDays, compress_size_gb: values.CompressSizeGb,
            purge_days: values.PurgeDays, purge_size_gb: values.PurgeSizeGb,
            provider_quota_days: values.ProviderQuotaDays,
            agg_enabled: document.getElementById('retentionAggEnabled')?.checked === true,
          }),
        });
        const data = await response.json().catch(() => ({}));
        const message = document.getElementById('retentionConfigMessage');
        if (!response.ok) throw new Error(t(data.code || '') || data.error || t('保存失败'));
        if (message) { message.textContent = t('数据保留配置已保存'); message.style.color = 'var(--status-success)'; }
      } catch (error) {
        const message = document.getElementById('retentionConfigMessage');
        if (message) { message.textContent = error.message; message.style.color = 'var(--status-danger)'; }
      } finally { if (btn) btn.disabled = false; }
    },

    async runRetentionTask(kind, dryRun = false) {
      const suffix = kind === 'compress' ? 'Compress' : 'Purge';
      const button = document.getElementById(`retentionRun${dryRun ? suffix + 'Preview' : suffix}Btn`);
      if (!dryRun && !confirm(t('确认立即执行数据保留任务？'))) return;
      if (button) button.disabled = true;
      try {
        const response = await fetch(`/api/admin/retention/run-${kind}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dry_run: dryRun }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(t(data.code || '') || data.error || t('执行失败'));
        if (data.taskId) await this.pollRetentionTask(data.taskId);
      } catch (error) { alert(error.message); }
      finally { if (button) button.disabled = false; }
    },

    async pollRetentionTask(taskId) {
      for (let i = 0; i < 600; i++) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        const response = await fetch(`/api/admin/retention/tasks/${encodeURIComponent(taskId)}`);
        const task = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(task.error || t('任务状态获取失败'));
        if (task.status === 'completed') { alert(`${t('任务完成')}\n${JSON.stringify(task.result || {}, null, 2)}`); return; }
        if (task.status === 'failed') throw new Error(t(task.error?.code || '') || task.error?.message || t('执行失败'));
      }
      throw new Error(t('任务执行超时'));
    },

    showAdminSettingsOverview(options = {}) {
      const shell = document.querySelector('#adminSettingsPage .settings-shell');
      if (!shell) return;
      const navItems = [...shell.querySelectorAll('[data-admin-settings-category]')];
      const panels = [...shell.querySelectorAll('.settings-panel[data-admin-settings-panel]')];
      if (!this._isCompactAdminSettingsViewport()) {
        const current = shell.querySelector('.settings-nav-item.is-active:not([hidden])') || navItems[0];
        if (current) {
          if (shell.dataset.settingsView !== 'detail' || !current.classList.contains('is-active')) {
            this.showAdminSettingsCategory(current.dataset.adminSettingsCategory, { skipHistory: options.preserveCategory === true });
          }
          return;
        }
      }
      shell.dataset.settingsView = 'list';
      this._activeAdminSettingsCategory = null;
      panels.forEach(panel => { panel.hidden = true; });
      navItems.forEach(item => {
        item.classList.remove('is-active');
        item.removeAttribute('aria-current');
      });
      const title = document.getElementById('adminSettingsDetailTitle');
      if (title) title.textContent = '';
      if (!options.preserveCategory) this._writeAdminSettingsQuery(null);
    },

    closeAdminSettingsDetail(options = {}) {
      const shell = document.querySelector('#adminSettingsPage .settings-shell');
      if (!shell) return;
      const navItems = [...shell.querySelectorAll('[data-admin-settings-category]')];
      if (!this._isCompactAdminSettingsViewport()) {
        const current = shell.querySelector('.settings-nav-item.is-active:not([hidden])')
          || shell.querySelector('.settings-nav-item:not([hidden])');
        if (current) {
          this.showAdminSettingsCategory(current.dataset.adminSettingsCategory, { skipHistory: options.keepCategory === true });
          return;
        }
      }
      shell.dataset.settingsView = 'list';
      this._activeAdminSettingsCategory = null;
      shell.querySelectorAll('.settings-panel[data-admin-settings-panel]').forEach(panel => { panel.hidden = true; });
      navItems.forEach(item => {
        item.classList.remove('is-active');
        item.removeAttribute('aria-current');
      });
      const title = document.getElementById('adminSettingsDetailTitle');
      if (title) title.textContent = '';
      if (!options.keepCategory) this._writeAdminSettingsQuery(null);
    },

    isAdminSettingsDetailOpen() {
      return document.querySelector('#adminSettingsPage .settings-shell')?.dataset.settingsView === 'detail';
    },

    _isCompactAdminSettingsViewport() {
      if (typeof window.matchMedia === 'function') return window.matchMedia('(max-width: 640px)').matches;
      return Number(window.innerWidth) <= 640;
    },

    _adminSettingsQueryUrl(category) {
      const params = new URLSearchParams(location.search);
      if (category) params.set('adminSettings', category);
      else params.delete('adminSettings');
      const query = params.toString();
      return `${location.pathname}${query ? `?${query}` : ''}${location.hash}`;
    },

    _writeAdminSettingsQuery(category) {
      const next = this._adminSettingsQueryUrl(category);
      const current = `${location.pathname}${location.search}${location.hash}`;
      if (next === current) return;
      history.replaceState(null, '', next);
    },

    showAdminSettingsCategory(category, options = {}) {
      const shell = document.querySelector('#adminSettingsPage .settings-shell');
      if (!shell || !category) return false;
      const aliases = { popups: 'notifications', events: 'notifications', retention: 'data' };
      category = aliases[category] || category;
      const navItems = [...shell.querySelectorAll('[data-admin-settings-category]')];
      const panels = [...shell.querySelectorAll('.settings-panel[data-admin-settings-panel]')];
      const navItem = navItems.find(item => item.dataset.adminSettingsCategory === category);
      const panel = panels.find(item => item.dataset.adminSettingsPanel === category);
      if (!panel || !navItem) return false;
      this._activeAdminSettingsCategory = category;
      shell.dataset.settingsView = 'detail';
      panels.forEach(item => { item.hidden = item !== panel; });
      navItems.forEach(item => {
        const active = item === navItem;
        item.classList.toggle('is-active', active);
        if (active) item.setAttribute('aria-current', 'page');
        else item.removeAttribute('aria-current');
      });
      const title = document.getElementById('adminSettingsDetailTitle');
      if (title) title.textContent = navItem.querySelector('strong')?.textContent?.trim() || navItem.textContent.trim();
      if (!options.skipHistory) this._writeAdminSettingsQuery(category);
      this._loadAdminSettingsCategory(category, options);
      window.dispatchEvent(new CustomEvent('crewrouter:admin-settings-category', { detail: { category } }));
      return true;
    },

    async _loadAdminSettingsCache(force = false) {
      if (this._adminSettingsCache && !force) return this._adminSettingsCache;
      if (this._adminSettingsPromise) return this._adminSettingsPromise;
      this._adminSettingsPromise = (async () => {
        const response = await fetch('/api/admin/settings');
        if (!response.ok) throw new Error('settings');
        const cached = await response.json();
        if (cached && typeof cached === 'object') this._adminSettingsCache = cached;
        return cached || {};
      })().finally(() => { this._adminSettingsPromise = null; });
      return this._adminSettingsPromise;
    },

    _applyAdminSettingsGeneral(settings) {
      if (settings['app.name']) document.getElementById('systemName').value = settings['app.name'];
      if (settings['defaultBalance'] !== undefined) document.getElementById('defaultBalance').value = settings['defaultBalance'];
      if (settings['defaultKeyExpiry'] !== undefined) document.getElementById('apiKeyExpiry').value = settings['defaultKeyExpiry'];
      let refreshSec = parseInt(settings['stats_refresh_interval_sec'], 10);
      if (!Number.isFinite(refreshSec)) refreshSec = 10;
      refreshSec = Math.min(300, Math.max(3, refreshSec));
      this._statsRefreshIntervalSec = refreshSec;
      const refreshInput = document.getElementById('statsRefreshInterval');
      if (refreshInput) refreshInput.value = String(refreshSec);
      this._startStatsRefreshTimer();
    },

    _applyAdminSettingsBilling(settings) {
      const billingMode = settings['billing_mode'] || 'token';
      const radio = document.querySelector(`input[name="billingMode"][value="${billingMode}"]`);
      if (radio) radio.checked = true;
      const price = document.getElementById('ratePricePerRequest');
      if (price) price.value = settings['rate_price_per_request'] || 0.01;
      const group = document.getElementById('ratePriceGroup');
      if (group) group.style.display = billingMode === 'rate' ? '' : 'none';
    },

    _applyAdminSettingsModels(settings) {
      const syncEl = document.getElementById('modelSyncEnabled');
      if (syncEl) syncEl.checked = settings['model_sync_enabled'] === true;
      const intervalEl = document.getElementById('modelSyncInterval');
      if (intervalEl) intervalEl.value = String(settings['model_sync_interval_sec'] || 21600);
      this.toggleModelSyncSettings();
      this._modelList = settings['model_list'] || ['claude-fable-5', 'crew-router'];
      this.renderModelList();
    },

    _applyAdminSettingsNetwork(settings) {
      const sysEnabledEl = document.getElementById('systemProxyEnabled');
      if (sysEnabledEl) sysEnabledEl.checked = !!settings['system_proxy_enabled'];
      const sysUrlEl = document.getElementById('systemProxyUrl');
      if (sysUrlEl) sysUrlEl.value = settings['system_proxy_url'] || '';
      const subEl = document.getElementById('globalProxySubUrl');
      if (subEl) subEl.value = settings['proxy_pool_subscription_url'] || '';
      this._globalProxyPool = settings['proxy_pool_manual_proxies'] || [];
      this.renderGlobalProxyPoolList?.();
      this.checkGlobalProxyPoolStatus?.();
    },

    _applyAdminSettingsPrivacy(settings) {
      const loginEl = document.getElementById('loginReportEnabled');
      if (loginEl) loginEl.checked = settings['login_report_enabled'] !== false;
      const statsEl = document.getElementById('statsReportEnabled');
      if (statsEl) statsEl.checked = settings['stats_report_enabled'] !== false;
      const granularityEl = document.getElementById('statsReportGranularity');
      if (granularityEl) granularityEl.value = settings['stats_report_granularity'] || 'detailed';
    },

    async _loadAdminSettingsCategory(category, options = {}) {
      this._adminSettingsCategoryLoaded = this._adminSettingsCategoryLoaded || {};
      if (this._adminSettingsCategoryLoaded[category] && !options.force) return;
      const requestId = (this._adminSettingsCategoryRequestId = (this._adminSettingsCategoryRequestId || 0) + 1);
      const isCurrent = () => this._activeAdminSettingsCategory === category
        && this._adminSettingsCategoryRequestId === requestId;
      try {
        if (category === 'general' || category === 'billing' || category === 'models' || category === 'network' || category === 'privacy') {
          const settings = await this._loadAdminSettingsCache(options.force);
          if (!isCurrent()) return;
          if (category === 'general') this._applyAdminSettingsGeneral(settings);
          if (category === 'billing') { this._applyAdminSettingsBilling(settings); await this.loadAutomaticBillingRatesSettings(); }
          if (category === 'models') {
            this._applyAdminSettingsModels(settings);
            await window.CrewRouterBenchmarkRankingConfig?.load?.();
          }
          if (category === 'network') this._applyAdminSettingsNetwork(settings);
          if (category === 'privacy') this._applyAdminSettingsPrivacy(settings);
        } else if (category === 'appearance') {
          window.CrewRouterLiquid?.scan?.();
          window.CrewThemes?.refreshPickers?.();
        } else if (category === 'notifications') {
          await this.loadPopupNotices();
        } else if (category === 'updates') {
          const currentVersion = document.getElementById('updateCurrentVersion')?.textContent;
          const version = document.getElementById('adminSettingsVersionLabel');
          if (version) version.textContent = currentVersion && currentVersion !== '-' ? currentVersion : '-';
          await this.loadUpdatePanel?.();
        } else if (category === 'auth') {
          await Promise.allSettled([
            this.loadInvites?.(),
            this.loadFeishuLoginSettings?.(),
            this.loadClaudeLoginSettings?.(),
            this.loadOAuthClients?.(),
          ]);
        } else if (category === 'agent') {
          await window.CrewRouterAgentWebConfig?.load?.();
        } else if (category === 'data') {
          const retentionResponse = await fetch('/api/admin/retention-config');
          if (!isCurrent()) return;
          if (retentionResponse.ok) {
            const retention = await retentionResponse.json();
            this.setRetentionThreshold('CompressDays', retention.compress_days);
            this.setRetentionThreshold('CompressSizeGb', retention.compress_size_gb);
            this.setRetentionThreshold('PurgeDays', retention.purge_days);
            this.setRetentionThreshold('PurgeSizeGb', retention.purge_size_gb);
            const quotaDays = document.getElementById('retentionProviderQuotaDays');
            if (quotaDays) quotaDays.value = retention.provider_quota_days ?? 90;
            const agg = document.getElementById('retentionAggEnabled');
            if (agg) agg.checked = retention.agg_enabled !== false;
          }
          await window.CrewRouterRequestQuotaConfig?.load?.();
        } else if (category === 'database') {
          await this.loadDatabaseStats();
        }
        if (isCurrent()) this._adminSettingsCategoryLoaded[category] = true;
      } catch (error) {
        console.error(t('加载设置分类失败:'), error);
      }
    },

    async _saveAdminSettingsScope(scope, form) {
      const settings = {};
      const textValue = id => document.getElementById(id)?.value ?? '';
      if (scope === 'general') {
        const refreshSecRaw = parseInt(textValue('statsRefreshInterval'), 10);
        const refreshSec = Math.min(300, Math.max(3, Number.isFinite(refreshSecRaw) ? refreshSecRaw : 10));
        settings['app.name'] = textValue('systemName');
        settings['defaultBalance'] = parseFloat(textValue('defaultBalance'));
        settings['defaultKeyExpiry'] = parseInt(textValue('apiKeyExpiry'), 10);
        settings['stats_refresh_interval_sec'] = refreshSec;
        this._statsRefreshIntervalSec = refreshSec;
        const input = document.getElementById('statsRefreshInterval');
        if (input) input.value = String(refreshSec);
        this._startStatsRefreshTimer();
      } else if (scope === 'billing') {
        settings['billing_mode'] = document.querySelector('input[name="billingMode"]:checked')?.value || 'token';
        settings['rate_price_per_request'] = parseFloat(textValue('ratePricePerRequest')) || 0;
      } else if (scope === 'models') {
        const modelList = [...document.querySelectorAll('#modelListTags .model-tag')].map(tag => tag.dataset.model);
        settings['model_list'] = modelList;
        settings['model_sync_enabled'] = document.getElementById('modelSyncEnabled')?.checked === true;
        settings['model_sync_interval_sec'] = parseInt(textValue('modelSyncInterval'), 10) || 21600;
      } else if (scope === 'privacy') {
        settings['login_report_enabled'] = document.getElementById('loginReportEnabled')?.checked !== false;
        settings['stats_report_enabled'] = document.getElementById('statsReportEnabled')?.checked !== false;
        settings['stats_report_granularity'] = document.getElementById('statsReportGranularity')?.value || 'detailed';
      }
      return this._persistAdminSettings(settings, form);
    },

    async _persistAdminSettings(settings, form) {
      try {
        const response = await fetch('/api/admin/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(settings)
        });
        if (!response.ok) { alert(t('保存失败')); return false; }
        if (this._adminSettingsCache) Object.assign(this._adminSettingsCache, settings);
        alert(t('设置已保存'));
        return true;
      } catch (error) {
        console.error(t('保存设置失败:'), error);
        alert(t('保存失败'));
        return false;
      }
    },

    async loadDatabaseStats() {
      const element = name => document.getElementById('databaseStats' + name);
      const refresh = element('RefreshBtn');
      if (!refresh || refresh.disabled) return;
      const dashboard = element('Dashboard');
      const status = element('Updated');
      refresh.disabled = true;
      status.textContent = t('加载中...');
      try {
        const response = await fetch('/api/admin/database-stats', { credentials: 'same-origin', cache: 'no-store' });
        if (!response.ok) throw new Error('Database statistics request failed');
        this.renderDatabaseStats(await response.json());
        dashboard.hidden = false;
      } catch (_) {
        const failure = t('数据库信息获取失败');
        status.textContent = status.dataset.lastUpdate ? failure + ' · ' + status.dataset.lastUpdate : failure;
      } finally {
        refresh.disabled = false;
      }
    },

    renderDatabaseStats(data) {
      const element = name => document.getElementById('databaseStats' + name);
      const locale = document.documentElement.lang || 'zh-CN';
      const number = new Intl.NumberFormat(locale);
      const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
      const time = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
      const formatNumber = value => value == null ? '—' : number.format(value);
      const formatTime = value => value ? time.format(new Date(value)) : '—';
      const formatBytes = bytes => {
        if (bytes == null) return '—';
        let value = Number(bytes);
        const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
        let unit = 0;
        while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
        return number.format(Number(value.toFixed(unit ? 2 : 0))) + ' ' + units[unit];
      };
      const set = (name, value) => { element(name).textContent = value; };
      const renderMetrics = (name, entries) => {
        element(name).replaceChildren(...entries.map(([label, value]) => {
          const item = document.createElement('div');
          const term = document.createElement('dt');
          const count = document.createElement('dd');
          term.textContent = t(label);
          count.textContent = formatNumber(value);
          item.append(term, count);
          return item;
        }));
      };
      const renderMeter = (name, value, max) => {
        const meter = element(name);
        meter.hidden = value == null || !(max > 0);
        if (!meter.hidden) { meter.max = max; meter.value = value; }
      };
      const connections = data.connections || {};
      const activity = data.activity || {};
      set('Name', data.name || '—');
      set('Version', data.version ? 'PostgreSQL ' + data.version : 'PostgreSQL');
      set('Size', formatBytes(data.size_bytes));
      set('Started', t('实例启动时间') + ' · ' + formatTime(data.started_at));
      set('Connections', formatNumber(connections.instance_total) + ' / ' + formatNumber(connections.max));
      renderMeter('ConnectionMeter', connections.instance_total, connections.max);
      set('Cache', activity.cache_hit_ratio == null ? '—' : percent.format(activity.cache_hit_ratio));
      renderMeter('CacheMeter', activity.cache_hit_ratio, 1);
      renderMetrics('Sessions', [
        [t('客户端连接总数'), connections.database_total], [t('执行中'), connections.running],
        [t('空闲'), connections.idle], [t('事务内空闲'), connections.idle_in_transaction],
        [t('等待锁'), connections.waiting_on_lock], [t('状态未知'), connections.unknown],
      ]);
      renderMetrics('Activity', [
        [t('事务提交'), activity.commits], [t('事务回滚'), activity.rollbacks], [t('死锁次数'), activity.deadlocks],
      ]);
      set('Reset', t('统计重置时间') + ' · ' + (activity.stats_reset ? formatTime(activity.stats_reset) : t('无记录')));

      const rows = Array.isArray(data.tables) ? data.tables : [];
      const maxBytes = Math.max(0, ...rows.map(row => row.size_bytes));
      element('Legend').hidden = !maxBytes || !rows.some(row => row.index_bytes != null);
      const table = document.createElement('table');
      table.className = 'data-table';
      const heading = table.createTHead().insertRow();
      for (const label of [t('数据表'), t('总占用'), t('索引占用'), t('估算有效行'), t('估算死元组'), t('上次清理')]) {
        const th = document.createElement('th');
        th.scope = 'col';
        th.textContent = t(label);
        heading.append(th);
      }
      const body = table.createTBody();
      for (const row of rows) {
        const tr = body.insertRow();
        const values = [row.schema + '.' + row.name, formatBytes(row.size_bytes), formatBytes(row.index_bytes),
          formatNumber(row.estimated_rows), formatNumber(row.estimated_dead_rows),
          row.last_vacuum_at ? formatTime(row.last_vacuum_at) : t('无记录')];
        for (const value of values) tr.insertCell().textContent = value;
        if (maxBytes && row.index_bytes != null) {
          const bar = document.createElement('div');
          bar.className = 'database-stats-bar';
          bar.setAttribute('aria-hidden', 'true');
          const indexBytes = Math.min(row.size_bytes, row.index_bytes);
          for (const [kind, bytes] of [['data', row.size_bytes - indexBytes], ['index', indexBytes]]) {
            const segment = document.createElement('span');
            segment.className = 'database-stats-' + kind;
            segment.style.width = (100 * bytes / maxBytes) + '%';
            bar.append(segment);
          }
          tr.cells[0].append(bar);
        }
      }
      element('Tables').replaceChildren(rows.length ? table : t('暂无数据表信息'));
      const status = element('Updated');
      status.dataset.lastUpdate = t('更新时间') + ' · ' + formatTime(data.updated_at);
      status.textContent = status.dataset.lastUpdate;
    },

    async _popupNoticeRequest(url, options = {}) {
      const csrf = await fetch('/api/csrf-token', { credentials: 'same-origin' }).then(r => r.ok ? r.json() : {}).catch(() => ({}));
      const headers = { ...(options.headers || {}) };
      if (csrf.token) headers['X-CSRF-Token'] = csrf.token;
      const response = await fetch(url, { credentials: 'same-origin', ...options, headers });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `${t('请求失败（')}${response.status}）`);
      return data;
    },

    async loadPopupNotices() {
      const listEl = document.getElementById('adminPopupNoticesList');
      if (listEl && !this._popupNoticesData) {
        setHTML(listEl, pageLoadingHtml(t('加载中...'), { compact: true }));
      }
      try {
        const data = await this._popupNoticeRequest('/api/admin/popup-notices');
        this._popupNoticesData = Array.isArray(data.items) ? data.items : [];
        this.renderPopupNotices();
      } catch (error) {
        this._popupNoticesData = [];
        if (listEl) setHTML(listEl, `<div class="cr-admin-pn-empty">${escapeHtml(error.message || t('弹窗通知加载失败'))}</div>`);
      }
    },

    renderPopupNotices() {
      const listEl = document.getElementById('adminPopupNoticesList');
      if (!listEl) return;
      const items = this._popupNoticesData || [];
      if (!items.length) {
        setHTML(listEl, `<div class="cr-admin-pn-empty">${escapeHtml(t('暂无弹窗通知'))}</div>`);
        return;
      }
      listEl.textContent = '';
      items.forEach(item => {
        const row = document.createElement('div');
        row.className = 'cr-admin-pn-row';
        row.dataset.id = String(item.id);

        const main = document.createElement('div');
        main.className = 'cr-admin-pn-main';

        const head = document.createElement('div');
        head.className = 'cr-admin-pn-head';
        const title = document.createElement('strong');
        title.textContent = item.title;
        head.appendChild(title);
        const badge = document.createElement('span');
        badge.className = 'blora-badge';
        badge.dataset.variant = item.enabled ? 'success' : 'neutral';
        badge.textContent = item.enabled ? t('已启用') : t('已停用');
        head.appendChild(badge);
        main.appendChild(head);

        if (item.body) {
          const excerpt = document.createElement('p');
          excerpt.className = 'cr-admin-pn-excerpt';
          excerpt.textContent = item.body;
          main.appendChild(excerpt);
        }

        const meta = document.createElement('p');
        meta.className = 'cr-admin-pn-meta';
        meta.textContent = `${t('已读 {n} 人', { n: Number(item.seenCount || 0) })} · ${t('关闭按钮：')}${item.closeText || t('知道了')}`;
        main.appendChild(meta);
        row.appendChild(main);

        const actions = document.createElement('div');
        actions.className = 'cr-admin-pn-actions';
        const addButton = (label, variant, handler, disabled) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'blora-button';
          btn.dataset.variant = variant;
          btn.dataset.size = 'sm';
          btn.textContent = label;
          if (disabled) btn.disabled = true;
          btn.addEventListener('click', handler);
          actions.appendChild(btn);
          return btn;
        };
        addButton(t('预览'), 'secondary', () => this.previewPopupNotice(item));
        addButton(t('编辑'), 'outline', () => this.openPopupNoticeEditor(item.id));
        addButton(item.enabled ? t('停用') : t('启用'), 'outline', (event) => this.setPopupNoticeEnabled(item.id, !item.enabled, event.currentTarget));
        addButton(t('重置已读'), 'outline', (event) => this.resetPopupNoticeSeen(item.id, event.currentTarget));
        addButton(t('删除'), 'danger', (event) => this.deletePopupNotice(item.id, event.currentTarget));
        row.appendChild(actions);

        listEl.appendChild(row);
      });
    },

    openPopupNoticeEditor(id) {
      const item = id != null
        ? (this._popupNoticesData || []).find(entry => Number(entry.id) === Number(id))
        : null;
      this._popupNoticeEditingId = item ? item.id : null;
      document.getElementById('popupNoticeId').value = item ? String(item.id) : '';
      document.getElementById('popupNoticeTitle').value = item ? item.title : '';
      document.getElementById('popupNoticeBody').value = item ? item.body : '';
      document.getElementById('popupNoticeCloseText').value = item ? item.closeText : '';
      document.getElementById('popupNoticeEnabled').checked = item ? item.enabled !== false : true;
      const heading = document.getElementById('popupNoticeEditorTitle');
      if (heading) heading.textContent = item ? t('编辑弹窗通知') : t('新建弹窗通知');
      this.showModal('popupNoticeEditorModal');
    },

    closePopupNoticeEditor() {
      const modal = document.getElementById('popupNoticeEditorModal');
      if (modal && typeof modal.close === 'function') modal.close('api');
      else modal?.removeAttribute('open');
      this._popupNoticeEditingId = null;
    },

    _readPopupNoticeDraft() {
      return {
        title: (document.getElementById('popupNoticeTitle')?.value || '').trim(),
        body: (document.getElementById('popupNoticeBody')?.value || '').trim(),
        closeText: (document.getElementById('popupNoticeCloseText')?.value || '').trim(),
        enabled: document.getElementById('popupNoticeEnabled')?.checked !== false,
      };
    },

    async savePopupNotice() {
      const draft = this._readPopupNoticeDraft();
      if (!draft.title) {
        Dialog.alert(t('标题不能为空'));
        document.getElementById('popupNoticeTitle')?.focus();
        return;
      }
      const btn = document.getElementById('popupNoticeSaveBtn');
      if (btn) btn.disabled = true;
      try {
        const id = this._popupNoticeEditingId;
        if (id != null) {
          await this._popupNoticeRequest(`/api/admin/popup-notices/${encodeURIComponent(id)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(draft),
          });
        } else {
          await this._popupNoticeRequest('/api/admin/popup-notices', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(draft),
          });
        }
        this.closePopupNoticeEditor();
        this.showToast(t('保存成功'), 'success');
        await this.loadPopupNotices();
      } catch (error) {
        Dialog.alert(error.message || t('保存失败'));
      } finally {
        if (btn) btn.disabled = false;
      }
    },

    async setPopupNoticeEnabled(id, enabled, button) {
      if (button) button.disabled = true;
      try {
        await this._popupNoticeRequest(`/api/admin/popup-notices/${encodeURIComponent(id)}/enabled`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !!enabled }),
        });
        await this.loadPopupNotices();
      } catch (error) {
        Dialog.alert(error.message || t('保存失败'));
        if (button) button.disabled = false;
      }
    },

    async resetPopupNoticeSeen(id, button) {
      if (button) button.disabled = true;
      try {
        await this._popupNoticeRequest(`/api/admin/popup-notices/${encodeURIComponent(id)}/reset`, { method: 'POST' });
        this.showToast(t('已重置该通知的已读记录'), 'success');
        await this.loadPopupNotices();
      } catch (error) {
        Dialog.alert(error.message || t('操作失败'));
        if (button) button.disabled = false;
      }
    },

    async deletePopupNotice(id, button) {
      const item = (this._popupNoticesData || []).find(entry => Number(entry.id) === Number(id));
      const ok = await Dialog.confirm(
        t('删除弹窗通知'),
        `${t('确定删除')}「${escapeHtml(item?.title || '')}」？${t('已读记录会一并清除。')}`,
        { confirmText: t('确认删除'), danger: true }
      );
      if (!ok) return;
      if (button) button.disabled = true;
      try {
        await this._popupNoticeRequest(`/api/admin/popup-notices/${encodeURIComponent(id)}`, { method: 'DELETE' });
        this.showToast(t('删除成功'), 'success');
        await this.loadPopupNotices();
      } catch (error) {
        Dialog.alert(error.message || t('删除失败'));
        if (button) button.disabled = false;
      }
    },

    previewPopupNotice(item) {
      if (!window.CrewRouterPopupNotices) return;
      window.CrewRouterPopupNotices.preview([{
        id: item.id,
        title: item.title,
        body: item.body,
        closeText: item.closeText || t('知道了'),
      }]);
    },

    previewPopupNoticeDraft() {
      if (!window.CrewRouterPopupNotices) return;
      const draft = this._readPopupNoticeDraft();
      if (!draft.title) {
        Dialog.alert(t('标题不能为空'));
        document.getElementById('popupNoticeTitle')?.focus();
        return;
      }
      window.CrewRouterPopupNotices.preview([{
        id: 'draft',
        title: draft.title,
        body: draft.body,
        closeText: draft.closeText || t('知道了'),
      }]);
    },

    async loadSettings() {
      const shell = document.querySelector('#adminSettingsPage .settings-shell');
      if (!shell) return;
      if (this._adminSettingsLoading) return;
      this._adminSettingsLoading = true;
      try {
        const params = new URLSearchParams(location.search);
        const requestedCategory = params.get('adminSettings');
        if (requestedCategory && this.showAdminSettingsCategory(requestedCategory, { skipHistory: true })) {
          return;
        }
        if (this._activeAdminSettingsCategory) {
          this.showAdminSettingsCategory(this._activeAdminSettingsCategory, { skipHistory: true });
        } else {
          this.showAdminSettingsOverview();
        }
      } finally {
        this._adminSettingsLoading = false;
      }
    },

    async loadLegacySettingsData() {
      const version = document.getElementById('adminSettingsVersionLabel');
      const currentVersion = document.getElementById('updateCurrentVersion')?.textContent;
      if (version) version.textContent = currentVersion && currentVersion !== '-' ? currentVersion : '-';
      try {
        const response = await fetch('/api/admin/settings');
        if (!response.ok) return;
        const settings = await response.json();

        if (settings['app.name']) {
          document.getElementById('systemName').value = settings['app.name'];
        }
        if (settings['defaultBalance'] !== undefined) {
          document.getElementById('defaultBalance').value = settings['defaultBalance'];
        }
        if (settings['defaultKeyExpiry'] !== undefined) {
          document.getElementById('apiKeyExpiry').value = settings['defaultKeyExpiry'];
        }
        // 计费模式
        const billingMode = settings['billing_mode'] || 'token';
        const radio = document.querySelector(`input[name="billingMode"][value="${billingMode}"]`);
        if (radio) radio.checked = true;
        document.getElementById('ratePricePerRequest').value = settings['rate_price_per_request'] || 0.01;
        document.getElementById('ratePriceGroup').style.display = billingMode === 'rate' ? '' : 'none';

        // 统计信息刷新间隔
        let refreshSec = parseInt(settings['stats_refresh_interval_sec'], 10);
        if (!Number.isFinite(refreshSec)) refreshSec = 10;
        refreshSec = Math.min(300, Math.max(3, refreshSec));
        this._statsRefreshIntervalSec = refreshSec;
        const refreshInput = document.getElementById('statsRefreshInterval');
        if (refreshInput) refreshInput.value = String(refreshSec);
        // 若已在统计页，应用最新间隔
        this._startStatsRefreshTimer();

        // 模型列表自动同步
        const modelSyncEl = document.getElementById('modelSyncEnabled');
        if (modelSyncEl) modelSyncEl.checked = settings['model_sync_enabled'] === true;
        const modelSyncIntervalEl = document.getElementById('modelSyncInterval');
        if (modelSyncIntervalEl) modelSyncIntervalEl.value = String(settings['model_sync_interval_sec'] || 21600);
        this.toggleModelSyncSettings();
        await this.loadAutomaticBillingRatesSettings();

        // 数据保留配置
        const retentionResponse = await fetch('/api/admin/retention-config');
        if (retentionResponse.ok) {
          const retention = await retentionResponse.json();
          this.setRetentionThreshold('CompressDays', retention.compress_days);
          this.setRetentionThreshold('CompressSizeGb', retention.compress_size_gb);
          this.setRetentionThreshold('PurgeDays', retention.purge_days);
          this.setRetentionThreshold('PurgeSizeGb', retention.purge_size_gb);
          document.getElementById('retentionProviderQuotaDays').value = retention.provider_quota_days ?? 90;
          document.getElementById('retentionAggEnabled').checked = retention.agg_enabled !== false;
        }

        // 系统单代理
        const sysEnabledEl = document.getElementById('systemProxyEnabled');
        if (sysEnabledEl) sysEnabledEl.checked = !!settings['system_proxy_enabled'];
        const sysUrlEl = document.getElementById('systemProxyUrl');
        if (sysUrlEl) sysUrlEl.value = settings['system_proxy_url'] || '';

        // 登录状态上报开关（默认开启）
        const loginReportEl = document.getElementById('loginReportEnabled');
        if (loginReportEl) loginReportEl.checked = settings['login_report_enabled'] !== false;

        // 统计信息上报开关（默认开启）+ 上报粒度（默认 detailed）
        const statsReportEl = document.getElementById('statsReportEnabled');
        if (statsReportEl) statsReportEl.checked = settings['stats_report_enabled'] !== false;
        const statsGranularityEl = document.getElementById('statsReportGranularity');
        if (statsGranularityEl) statsGranularityEl.value = settings['stats_report_granularity'] || 'detailed';

        // 全局代理池设置
        const subEl = document.getElementById('globalProxySubUrl');
        if (subEl) subEl.value = settings['proxy_pool_subscription_url'] || '';
        this._globalProxyPool = settings['proxy_pool_manual_proxies'] || [];
        this.renderGlobalProxyPoolList();

        // 可用模型列表
        this._modelList = settings['model_list'] || ['claude-fable-5', 'crew-router'];
        this.renderModelList();

        // 飞书登录配置
        await this.loadFeishuLoginSettings();
        // Claude 登录配置
        await this.loadClaudeLoginSettings?.();
        // 外部榜单同步配置
        await window.CrewRouterBenchmarkRankingConfig?.load?.();
        // 自有 OAuth 应用
        await this.loadOAuthClients();
      } catch (error) {
        console.error(t('加载设置失败:'), error);
      }
    },

    async loadFeishuLoginSettings() {
      try {
        console.log(t('[飞书配置] 正在加载…'));
        const response = await fetch('/api/admin/feishu-login');
        if (!response.ok) {
          console.warn(t('[飞书配置] 加载失败, status='), response.status);
          return;
        }
        const data = await response.json();
        console.log(t('[飞书配置] 加载成功:'), {
          enabled: data.enabled,
          hasAppId: !!data.appId,
          hasAppSecret: data.hasAppSecret,
          source: data.source,
          redirectUri: data.redirectUri,
        });

        const enabledEl = document.getElementById('feishuEnabled');
        const appIdEl = document.getElementById('feishuAppId');
        const secretEl = document.getElementById('feishuAppSecret');
        const tenantEl = document.getElementById('feishuTenantKey');
        const redirectEl = document.getElementById('feishuRedirectUri');
        const secretHint = document.getElementById('feishuSecretHint');
        const sourceEl = document.getElementById('feishuConfigSource');

        if (enabledEl) enabledEl.checked = !!data.enabled;
        if (appIdEl) appIdEl.value = data.appId || '';
        if (secretEl) secretEl.value = '';
        if (tenantEl) tenantEl.value = data.tenantKey || '';
        if (redirectEl) redirectEl.value = data.redirectUri || '';
        if (secretHint) secretHint.style.display = data.hasAppSecret ? 'block' : 'none';
        if (sourceEl) {
          const sourceLabel = data.source === 'config' ? t('配置文件/环境变量（尚未在后台保存）') : t('数据库设置');
          sourceEl.textContent = `${t('当前配置来源：')}${sourceLabel}`;
        }
        this._feishuHasSecret = !!data.hasAppSecret;
      } catch (error) {
        console.error(t('[飞书配置] 加载异常:'), error);
      }
    },

    async loadClaudeLoginSettings() {
      try {
        const response = await fetch('/api/admin/claude-login');
        if (!response.ok) return;
        const data = await response.json();
        const enabledEl = document.getElementById('claudeEnabled');
        const clientIdEl = document.getElementById('claudeClientId');
        const secretEl = document.getElementById('claudeClientSecret');
        const redirectEl = document.getElementById('claudeRedirectUri');
        const secretHint = document.getElementById('claudeSecretHint');
        const sourceEl = document.getElementById('claudeConfigSource');
        if (enabledEl) enabledEl.checked = data.enabled === true;
        if (clientIdEl) clientIdEl.value = data.clientId || '';
        if (secretEl) secretEl.value = '';
        if (redirectEl) redirectEl.value = data.redirectUri || '';
        if (secretHint) secretHint.style.display = data.hasClientSecret ? 'block' : 'none';
        if (sourceEl) {
          const sourceLabel = data.source === 'config' ? t('配置文件/环境变量（尚未在后台保存）') : t('数据库设置');
          sourceEl.textContent = `${t('当前配置来源：')}${sourceLabel}`;
        }
        this._claudeHasSecret = !!data.hasClientSecret;
      } catch (error) {
        console.error(t('[Claude 配置] 加载异常:'), error);
      }
    },

    async saveClaudeLoginSettings() {
      const enabled = document.getElementById('claudeEnabled')?.checked === true;
      const clientId = (document.getElementById('claudeClientId')?.value || '').trim();
      const clientSecret = (document.getElementById('claudeClientSecret')?.value || '').trim();
      const redirectUri = (document.getElementById('claudeRedirectUri')?.value || '').trim();
      const btn = document.getElementById('claudeSaveBtn');
      if (enabled && !clientId) {
        alert(t('启用 Claude 登录时必须填写 Client ID'));
        return;
      }
      if (enabled && !clientSecret && !this._claudeHasSecret) {
        alert(t('启用 Claude 登录时必须填写 Client Secret'));
        return;
      }
      if (enabled && !redirectUri) {
        alert(t('启用 Claude 登录时必须填写 OAuth 回调地址'));
        return;
      }
      const payload = { enabled, clientId, clientSecret: clientSecret || undefined, redirectUri };
      if (btn) { btn.disabled = true; setButtonLoading(btn, t('保存中…')); }
      try {
        const response = await fetch('/api/admin/claude-login', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          alert(data.error || t('保存失败'));
          return;
        }
        alert(t('Claude 登录配置已保存'));
        await this.loadClaudeLoginSettings();
      } catch (error) {
        console.error(t('[Claude 配置] 保存异常:'), error);
        alert(t('保存失败'));
      } finally {
        if (btn) { btn.disabled = false; clearButtonLoading(btn, t('保存 Claude 配置')); }
      }
    },

    async copyClaudeRedirectUri() {
      const el = document.getElementById('claudeRedirectUri');
      const value = el?.value || '';
      if (!value) {
        alert(t('回调地址为空'));
        return;
      }
      try {
        await navigator.clipboard.writeText(value);
        alert(t('回调地址已复制'));
      } catch (err) {
        el.select();
        document.execCommand('copy');
        alert(t('回调地址已复制'));
      }
    },

    // 渲染可用模型列表标签
    renderModelList() {
      const container = document.getElementById('modelListTags');
      if (!container) return;
      const modelList = this._modelList || [];
      container.innerHTML = modelList.map(m => `
        <span class="model-tag" data-model="${escapeHtml(m)}" style="display:inline-flex;align-items:center;gap:4px;background:var(--primary);color:#fff;padding:2px 10px;border-radius:12px;font-size:12px;">
          ${escapeHtml(m)}
          ${m !== 'fusion' ? `<span class="model-tag-remove" style="cursor:pointer;margin-left:2px;opacity:0.7;" title="${t('删除')}">&times;</span>` : ''}
        </span>
      `).join('');

      // 绑定删除事件
      container.querySelectorAll('.model-tag-remove').forEach(btn => {
        btn.addEventListener('click', () => {
          const tag = btn.closest('.model-tag');
          const model = tag.dataset.model;
          this._modelList = this._modelList.filter(m => m !== model);
          this.renderModelList();
        });
      });
    },

    async saveFeishuLoginSettings() {
      const enabled = document.getElementById('feishuEnabled')?.checked === true;
      const appId = (document.getElementById('feishuAppId')?.value || '').trim();
      const appSecret = (document.getElementById('feishuAppSecret')?.value || '').trim();
      const tenantKey = (document.getElementById('feishuTenantKey')?.value || '').trim();
      const btn = document.getElementById('feishuSaveBtn');

      if (enabled && !appId) {
        alert(t('启用飞书登录时必须填写 App ID'));
        return;
      }
      if (enabled && !appSecret && !this._feishuHasSecret) {
        alert(t('启用飞书登录时必须填写 App Secret'));
        return;
      }

      const payload = {
        enabled,
        appId,
        appSecret: appSecret || undefined,
        tenantKey,
      };
      console.log(t('[飞书配置] 正在保存…'), {
        enabled,
        appId: appId ? appId.slice(0, 8) + '…' : '',
        secretProvided: !!appSecret,
        tenantKey: tenantKey ? t('已设置') : t('未设置'),
      });

      if (btn) {
        btn.disabled = true;
        setButtonLoading(btn, t('保存中…'));
      }

      try {
        const response = await fetch('/api/admin/feishu-login', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          console.error(t('[飞书配置] 保存失败:'), data);
          alert(data.error || t('保存失败'));
          return;
        }
        console.log(t('[飞书配置] 保存成功:'), data);
        alert(t('飞书登录配置已保存'));
        await this.loadFeishuLoginSettings();
      } catch (error) {
        console.error(t('[飞书配置] 保存异常:'), error);
        alert(t('保存失败'));
      } finally {
        if (btn) {
          btn.disabled = false;
          clearButtonLoading(btn, t('保存飞书配置'));
        }
      }
    },

    async copyFeishuRedirectUri() {
      const el = document.getElementById('feishuRedirectUri');
      const value = el?.value || '';
      if (!value) {
        alert(t('回调地址为空'));
        return;
      }
      try {
        await navigator.clipboard.writeText(value);
        console.log(t('[飞书配置] 已复制回调地址:'), value);
        alert(t('回调地址已复制'));
      } catch (err) {
        console.warn(t('[飞书配置] 剪贴板复制失败，尝试选中输入框'), err);
        el.select();
        document.execCommand('copy');
        alert(t('回调地址已复制'));
      }
    }
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
