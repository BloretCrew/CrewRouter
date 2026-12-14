// public/js/admin/settings.js — 26 domain method(s) for ADMIN.
// Loaded before the entry module; merged onto the shared prototype there.
(function (parts) {
  'use strict';
  Object.assign(parts, {
    async saveAdminSettings(e) {
      e.preventDefault();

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

      // 登录状态上报开关（默认开启）
      const loginReportEl = document.getElementById('loginReportEnabled');
      if (loginReportEl) settings['login_report_enabled'] = loginReportEl.checked;

      // 统计信息上报开关（默认开启）+ 上报粒度（默认 detailed）
      const statsReportEl = document.getElementById('statsReportEnabled');
      if (statsReportEl) settings['stats_report_enabled'] = statsReportEl.checked;
      const statsGranularityEl = document.getElementById('statsReportGranularity');
      if (statsGranularityEl) settings['stats_report_granularity'] = statsGranularityEl.value;

      // 模型列表自动同步：全局总开关与统一间隔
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
      const response = await fetch('/api/admin/billing-rates');
      if (!response.ok) return;
      const data = await response.json();
      const values = { automaticBillingRatesInterval: data.settings.interval_days, automaticBillingRatesMaxChange: data.settings.max_change_percent, automaticBillingRatesWindow: data.settings.window_days, automaticBillingRatesOfficialUrl: data.settings.official_url, automaticBillingRatesChannelUrl: data.settings.channel_url };
      for (const [id, value] of Object.entries(values)) {
        const element = document.getElementById(id);
        if (!element) continue;
        if (element.type === 'checkbox') element.checked = value === true; else element.value = String(value ?? '');
      }
      const credentialFields = [
        ['automaticBillingRatesOfficialBearerToken', data.settings.official_bearer_token_set],
        ['automaticBillingRatesChannelBearerToken', data.settings.channel_bearer_token_set],
        ['automaticBillingRatesOfficialApiKey', data.settings.official_api_key_set],
        ['automaticBillingRatesChannelApiKey', data.settings.channel_api_key_set],
      ];
      for (const [id, configured] of credentialFields) {
        const element = document.getElementById(id);
        if (!element) continue;
        element.value = '';
        element.placeholder = configured ? '已配置，留空保持现有密钥' : '未配置';
      }
      for (const id of ['automaticBillingRatesClearOfficialCredentials', 'automaticBillingRatesClearChannelCredentials']) {
        const element = document.getElementById(id);
        if (element) element.checked = false;
      }
      const status = document.getElementById('automaticBillingRatesStatus');
      if (status) status.textContent = (data.sources || []).map(source => {
        const detail = source.error ? '，' + source.error : '';
        const sourceName = { official: '官方价', channel: '渠道价', openrouter: 'OpenRouter', models_dev: 'models.dev' }[source.source] || source.source;
        const sourceStatus = {
          ok: '正常',
          no_matches: '未匹配启用模型',
          not_configured: '未配置',
          error: '抓取失败',
        }[source.status] || source.status;
        return sourceName + ': ' + sourceStatus + '（' + source.quote_count + ' 个报价）' + detail;
      }).join(' · ');
      const credentialStatus = document.getElementById('automaticBillingRatesCredentialStatus');
      if (credentialStatus) {
        const names = [
          ['official_bearer_token_set', '官方价 Bearer Token'],
          ['official_api_key_set', '官方价 API Key'],
          ['channel_bearer_token_set', '渠道价 Bearer Token'],
          ['channel_api_key_set', '渠道价 API Key'],
        ];
        credentialStatus.textContent = names.filter(([key]) => data.settings[key] === true).map(([, name]) => name + '已配置').join(' · ') || '价格源认证密钥未配置';
      }
      const quotesBox = document.getElementById('automaticBillingRatesQuotes');
      if (quotesBox) {
        const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
        const rows = (data.quotes || []).map(quote => {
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
          return '<tr><td>' + escape(quote.model_name) + '</td><td>' + escape(quote.source) + '<br>' + escape(sourceStatus) + '</td><td>' + escape(prices) + '</td><td>' + escape(rate) + '</td><td>' + escape(new Date(quote.fetched_at).toLocaleString()) + '</td></tr>';
        }).join('');
        quotesBox.innerHTML = '<table class="data-table"><thead><tr><th>模型</th><th>来源</th><th>原始报价</th><th>人民币汇率</th><th>抓取时间</th></tr></thead><tbody>' + rows + '</tbody></table>';
      }
      if (data.pending_preview) this.renderAutomaticBillingRatesPreview(data.pending_preview);
      const disable = document.getElementById('disableAutomaticBillingRates');
      if (disable) disable.hidden = data.settings.enabled !== true;
    },
    async createAutomaticBillingRatesPreview() {
      const status = document.getElementById('automaticBillingRatesStatus');
      if (status) status.textContent = '正在抓取价格并计算预览…';
      const response = await fetch('/api/admin/billing-rates/preview', { method: 'POST' });
      const data = await response.json();
      if (!response.ok) { if (status) status.textContent = data.error || '预览生成失败'; return; }
      this.renderAutomaticBillingRatesPreview(data);
      if (status) status.textContent = '预览已生成，请检查后确认应用';
    },
    async saveAutomaticBillingRatesSettings() {
      const status = document.getElementById('automaticBillingRatesStatus');
      const body = {
        interval_days: Number(document.getElementById('automaticBillingRatesInterval')?.value) || 7,
        max_change_percent: Number(document.getElementById('automaticBillingRatesMaxChange')?.value) || 10,
        window_days: Number(document.getElementById('automaticBillingRatesWindow')?.value) || 30,
        official_url: document.getElementById('automaticBillingRatesOfficialUrl')?.value || '',
        channel_url: document.getElementById('automaticBillingRatesChannelUrl')?.value || '',
        official_bearer_token: document.getElementById('automaticBillingRatesOfficialBearerToken')?.value || '',
        channel_bearer_token: document.getElementById('automaticBillingRatesChannelBearerToken')?.value || '',
        official_api_key: document.getElementById('automaticBillingRatesOfficialApiKey')?.value || '',
        channel_api_key: document.getElementById('automaticBillingRatesChannelApiKey')?.value || '',
        clear_official_credentials: document.getElementById('automaticBillingRatesClearOfficialCredentials')?.checked === true,
        clear_channel_credentials: document.getElementById('automaticBillingRatesClearChannelCredentials')?.checked === true,
      };
      const response = await fetch('/api/admin/billing-rates/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok) await this.loadAutomaticBillingRatesSettings();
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
    renderAutomaticBillingRatesPreview(preview) {
      const box = document.getElementById('automaticBillingRatesPreview');
      if (!box) return;
      const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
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
        return '<tr><td>' + escape(item.name) + '</td><td>' + escape(modelStatus) + '</td><td>' + escape(multiplier) + '</td><td>' + escape(item.source || '—') + (sourceLabel ? '<br>' + sourceLabel : '') + escape(fallback) + '</td><td>' + price + '</td><td>' + escape(item.window_days ? item.window_days + ' 天' : '—') + '</td></tr>';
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
    },
    async approveAutomaticBillingRates() {
      const response = await fetch('/api/admin/billing-rates/approve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ approved: true }) });
      const data = await response.json();
      const status = document.getElementById('automaticBillingRatesStatus');
      if (status) status.textContent = response.ok ? '倍率已应用，自动更新已启用' : (data.error || '应用失败');
      if (response.ok) await this.loadAutomaticBillingRatesSettings();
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

    showAdminSettingsOverview() {
      const overview = document.getElementById('adminSettingsOverview');
      const detail = document.getElementById('adminSettingsDetail');
      if (overview) overview.hidden = false;
      if (detail) detail.hidden = true;
      document.querySelectorAll('.admin-settings-section').forEach(section => { section.hidden = true; });
    },

    showAdminSettingsCategory(category) {
      const overview = document.getElementById('adminSettingsOverview');
      const detail = document.getElementById('adminSettingsDetail');
      const title = document.getElementById('adminSettingsDetailTitle');
      const sections = [...document.querySelectorAll(`.admin-settings-category-${category}`)];
      if (!sections.length) return;
      if (overview) overview.hidden = true;
      if (detail) detail.hidden = false;
      if (title) title.textContent = document.querySelector(`[data-admin-settings-category="${category}"] strong`)?.textContent || '';
      document.querySelectorAll('.admin-settings-section').forEach(item => { item.hidden = !sections.includes(item); });
      if (category === 'auth') this.loadInvites();
      if (category === 'database') this.loadDatabaseStats();
      if (category === 'popups') this.loadPopupNotices();
      sections[0].scrollIntoView({ behavior: 'smooth', block: 'start' });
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
      this.showAdminSettingsOverview();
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
