// public/js/admin/billing-data.js — lazy billing rate data for the admin stats page.
(function (parts) {
  'use strict';
  Object.assign(parts, {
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
        const prices = quote.pricing_mode === 'fixed'
          ? '固定 ' + quote.currency + ' ' + quote.fixed_price + ' / ' + (quote.fixed_unit || '单位')
          : [
            '输入 ' + quote.currency + ' ' + quote.input_price,
            '输出 ' + quote.currency + ' ' + quote.output_price,
            quote.cached_input_price == null ? '' : '缓存 ' + quote.currency + ' ' + quote.cached_input_price,
            quote.image_input_price == null ? '' : '图片 ' + quote.currency + ' ' + quote.image_input_price,
          ].filter(Boolean).join(' / ');
        const sourceStatus = quote.eligible_for_fit === true
          ? (quote.pricing_mode === 'fixed' ? '当前可用于固定单价' : '当前可用于拟合')
          : (quote.source_status === 'ok' ? '报价已超过 14 天有效期' : '当前来源状态 ' + (quote.source_status || 'unknown')) + '，此报价不用于倍率拟合' + (quote.source_error ? '：' + quote.source_error : '');
        const modelCell = window.ModelIcon?.modelDisplayHtml?.(quote, quote.model_name || '', { className: 'model-inline-icon', escape }) || escape(quote.model_name);
        return '<tr><td>' + modelCell + '</td><td>' + escape(quote.provider_name || quote.source) + '<br>' + escape(sourceStatus) + '</td><td>' + escape(prices) + '</td><td>' + escape(rate) + '</td><td>' + escape(new Date(quote.fetched_at).toLocaleString()) + '</td></tr>';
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

    async loadAutomaticBillingRateAliases() {
      const box = document.getElementById('automaticBillingRatesAliases');
      if (!box) return;
      const response = await fetch('/api/admin/billing-rates/aliases', { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) {
        box.innerHTML = `<p class="settings-error">${this._escapeBillingText(data?.error || '价格映射加载失败')}</p>`;
        return;
      }
      this._billingRateAliasData = data;
      const escape = value => this._escapeBillingText(value);
      const aliases = Array.isArray(data.aliases) ? data.aliases : [];
      const unpriced = Array.isArray(data.unpriced_models) ? data.unpriced_models : [];
      const rows = aliases.map(alias => {
        const target = alias.mode === 'reference'
          ? '引用 ' + (alias.reference_source ? alias.reference_source + ' / ' : '') + alias.reference_model_id
          : (alias.pricing_mode === 'fixed'
            ? '固定 ' + alias.currency + ' ' + alias.fixed_price + ' / ' + alias.fixed_unit
            : '固定 ' + alias.currency + ' ' + alias.input_price + ' / ' + alias.output_price + ' 每百万 token' + (alias.cached_input_price == null ? '' : '（缓存 ' + alias.cached_input_price + '）'));
        return '<tr><td>' + escape(alias.model_name || alias.model_id) + '<br><small>' + escape(alias.provider_name || '') + ' · ' + escape(alias.model_id) + '</small></td><td>' + escape(target) + '<br><small>' + escape(alias.note || '') + '</small></td><td>' + escape(alias.enabled ? '启用' : '停用') + '</td><td><button type="button" class="blora-button" data-variant="outline" data-size="sm" data-delete-alias="' + escape(alias.model_id) + '">删除</button></td></tr>';
      }).join('');
      const empty = '<p class="settings-hint">暂无价格映射。' + (unpriced.length ? '当前有 ' + unpriced.length + ' 个模型没有新鲜报价，可点击“新增价格映射”补充。' : '') + '</p>';
      box.innerHTML = (aliases.length
        ? '<table class="data-table"><thead><tr><th>模型</th><th>映射规则</th><th>状态</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table>'
        : empty)
        + (aliases.length && unpriced.length ? '<p class="settings-hint">另有 ' + unpriced.length + ' 个启用模型没有新鲜报价。</p>' : '');
      box.querySelectorAll('[data-delete-alias]').forEach(button => {
        button.addEventListener('click', () => this.deleteBillingRateAlias(button.dataset.deleteAlias));
      });
      const select = document.getElementById('aliasModelId');
      if (select && Array.isArray(data.models)) {
        const current = select.value;
        select.innerHTML = data.models.map(model => '<option value="' + escape(model.id) + '">' + escape(model.name || model.upstream_model_id || model.id) + ' · ' + escape(model.id) + '</option>').join('');
        if (current && data.models.some(model => String(model.id) === String(current))) select.value = current;
      }
    },

    onAliasModeChange() {
      const mode = document.getElementById('aliasMode')?.value || 'reference';
      const referenceFields = document.getElementById('aliasReferenceFields');
      const fixedFields = document.getElementById('aliasFixedFields');
      if (referenceFields) referenceFields.hidden = mode !== 'reference';
      if (fixedFields) fixedFields.hidden = mode !== 'fixed';
    },

    onAliasPricingModeChange() {
      const pricingMode = document.getElementById('aliasPricingMode')?.value || 'token';
      const tokenFields = document.getElementById('aliasTokenFields');
      const fixedUnitFields = document.getElementById('aliasFixedUnitFields');
      if (tokenFields) tokenFields.hidden = pricingMode !== 'token';
      if (fixedUnitFields) fixedUnitFields.hidden = pricingMode !== 'fixed';
    },

    showBillingRateAliasForm(modelId = '') {
      const form = document.getElementById('billingRateAliasForm');
      if (!form) return;
      const setValue = (id, value) => { const el = document.getElementById(id); if (el) el.value = value; };
      setValue('aliasMode', 'reference');
      setValue('aliasReferenceSource', '');
      setValue('aliasReferenceModelId', '');
      setValue('aliasPricingMode', 'token');
      setValue('aliasCurrency', 'USD');
      setValue('aliasInputPrice', '');
      setValue('aliasOutputPrice', '');
      setValue('aliasCachedInputPrice', '');
      setValue('aliasFixedUnit', 'call');
      setValue('aliasFixedPrice', '');
      setValue('aliasNote', '');
      form.hidden = false;
      this.onAliasModeChange();
      this.onAliasPricingModeChange();
      if (!this._billingRateAliasData) {
        this.loadAutomaticBillingRateAliases().then(() => {
          const select = document.getElementById('aliasModelId');
          if (select && modelId) select.value = modelId;
        });
      } else if (modelId) {
        const select = document.getElementById('aliasModelId');
        if (select) select.value = modelId;
      }
      const select = document.getElementById('aliasModelId');
      if (select) select.focus?.();
    },

    hideBillingRateAliasForm() {
      const form = document.getElementById('billingRateAliasForm');
      if (form) form.hidden = true;
    },

    async saveBillingRateAlias() {
      const status = document.getElementById('automaticBillingRatesStatus');
      const modelId = document.getElementById('aliasModelId')?.value || '';
      const mode = document.getElementById('aliasMode')?.value || 'reference';
      const body = { model_id: modelId, mode };
      if (!modelId) { if (status) status.textContent = '请选择模型'; return; }
      if (mode === 'reference') {
        body.reference_source = document.getElementById('aliasReferenceSource')?.value.trim() || '';
        body.reference_model_id = document.getElementById('aliasReferenceModelId')?.value.trim() || '';
      } else {
        const pricingMode = document.getElementById('aliasPricingMode')?.value || 'token';
        body.pricing_mode = pricingMode;
        body.currency = document.getElementById('aliasCurrency')?.value.trim().toUpperCase() || 'USD';
        if (pricingMode === 'fixed') {
          body.fixed_unit = document.getElementById('aliasFixedUnit')?.value || 'call';
          body.fixed_price = document.getElementById('aliasFixedPrice')?.value;
        } else {
          body.unit = 'per_million_tokens';
          body.input_price = document.getElementById('aliasInputPrice')?.value;
          body.output_price = document.getElementById('aliasOutputPrice')?.value;
          const cached = document.getElementById('aliasCachedInputPrice')?.value;
          if (cached !== '' && cached != null) body.cached_input_price = cached;
        }
      }
      body.note = document.getElementById('aliasNote')?.value || '';
      try {
        const response = await fetch('/api/admin/billing-rates/aliases', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) { if (status) status.textContent = data.error || '价格映射保存失败'; return; }
        this.hideBillingRateAliasForm();
        this._automaticBillingDataLoaded = false;
        await this.loadAutomaticBillingRateAliases();
        if (status) status.textContent = '价格映射已保存并同步，重新生成预览后生效';
        if (this.currentPage === 'adminStats') await this.reloadAutomaticBillingData();
        else await this.loadAutomaticBillingRatesSettings?.();
      } catch (error) {
        if (status) status.textContent = '价格映射保存失败';
      }
    },

    async deleteBillingRateAlias(modelId) {
      if (!modelId || !window.confirm('确认删除该模型的价格映射？')) return;
      const status = document.getElementById('automaticBillingRatesStatus');
      try {
        const response = await fetch('/api/admin/billing-rates/aliases/' + encodeURIComponent(modelId), { method: 'DELETE' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) { if (status) status.textContent = data.error || '价格映射删除失败'; return; }
        this._automaticBillingDataLoaded = false;
        await this.loadAutomaticBillingRateAliases();
        if (status) status.textContent = '价格映射已删除，重新生成预览后生效';
      } catch (error) {
        if (status) status.textContent = '价格映射删除失败';
      }
    },

    async loadAutomaticBillingData(options = {}) {
      if (this._automaticBillingDataPromise) return this._automaticBillingDataPromise;
      const quotePage = Math.max(1, Number(options.quotePage || 1) || 1);
      const previewPage = Math.max(1, Number(options.previewPage || 1) || 1);
      this._automaticBillingDataPromise = (async () => {
        await this.loadAutomaticBillingRatesQuotes(quotePage);
        await this.loadAutomaticBillingRateAliases();
        const summaryResponse = await fetch('/api/admin/billing-rates?view=summary&page=1&page_size=20', { credentials: 'same-origin', cache: 'no-store' });
        const summary = await summaryResponse.json().catch(() => null);
        if (summaryResponse.ok && summary?.pending_preview?.model_count > 0) {
          await this.loadAutomaticBillingRatesPreviewPage(previewPage);
        } else if (summary?.pending_preview) {
          this.renderAutomaticBillingRatesPreview(summary.pending_preview, null);
        } else {
          const box = document.getElementById('automaticBillingRatesPreview');
          if (box) box.innerHTML = '<p class="settings-hint">暂无待确认的倍率预览。</p>';
        }
        this._automaticBillingDataLoaded = true;
      })().finally(() => { this._automaticBillingDataPromise = null; });
      return this._automaticBillingDataPromise;
    },

    async reloadAutomaticBillingData() {
      this._automaticBillingDataLoaded = false;
      await this.loadAutomaticBillingData({ quotePage: 1, previewPage: 1 });
    },

    async createAutomaticBillingRatesPreview() {
      const status = document.getElementById('automaticBillingRatesStatus');
      const button = document.getElementById('createAutomaticBillingRatesPreview');
      if (button) { button.disabled = true; button.setAttribute('aria-busy', 'true'); }
      if (status) status.textContent = '正在抓取价格并计算预览，可能需要十几秒…';
      try {
        const response = await fetch('/api/admin/billing-rates/preview', { method: 'POST' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) { if (status) status.textContent = data.error || '预览生成失败'; return; }
        if (data.models) {
          this._automaticBillingDataLoaded = false;
          if (this.currentPage === 'adminStats') await this.reloadAutomaticBillingData();
          else await this.loadAutomaticBillingRatesSettings();
        } else {
          this.renderAutomaticBillingRatesPreview(data, null);
        }
        if (status) status.textContent = '预览已生成，请查看摘要并点击“确认并启用自动倍率”';
      } finally {
        if (button) { button.disabled = false; button.removeAttribute('aria-busy'); }
      }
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
        ? '失败：' + refresh.error
        : refresh?.skipped === 'locked'
          ? '已有价格同步任务运行中，请稍后检查来源状态'
          : refresh?.failedSources?.length
            ? '来源抓取失败：' + refresh.failedSources.map(source => source.source + (source.error ? '（' + source.error + '）' : '')).join('、')
          : refresh?.updatedSources?.length
            ? '已刷新来源：' + refresh.updatedSources.join('、')
            : '当前没有配置供应商价格源，已使用内置 OpenRouter 与 models.dev 来源';
      if (status) status.textContent = response.ok ? refreshMessage : (data.error || '设置保存失败');
      if (response.ok && this.currentPage === 'adminStats') await this.reloadAutomaticBillingData();
    },

    renderAutomaticBillingRatesPreview(preview, pagination = null) {
      const box = document.getElementById('automaticBillingRatesPreview');
      if (!box) return;
      if (!preview) { box.innerHTML = ''; return; }
      const escape = value => this._escapeBillingText(value);
      const UNIT_LABELS = { call: '次', second: '秒', '10k_chars': '万字符', image: '张' };
      const rows = (preview.models || []).map(item => {
        const fixed = item.status === 'ready' && item.pricing_mode === 'fixed';
        const fixedUnitLabel = UNIT_LABELS[item.fixed_unit] || item.fixed_unit || '单位';
        const modelStatus = item.status === 'ready'
          ? (fixed ? '可计算（固定单价）' : (item.zero_multiplier_requires_confirmation ? '零倍率待人工确认，定时更新保留零值' : '可计算'))
          : (item.reason || item.status || '无法计算');
        const price = item.status === 'ready'
          ? (fixed
            ? escape(item.quote_currency + ' ' + item.fixed_price + ' / ' + fixedUnitLabel + '（人民币 ' + item.fixed_price_cny + ' 元/' + fixedUnitLabel + '），汇率 ' + Number(item.exchange_rate).toFixed(6))
            : escape(item.quote_currency + ' ' + item.input_price_cny_per_million + ' / ' + item.output_price_cny_per_million + ' 元/M Token，汇率 ' + Number(item.exchange_rate).toFixed(6)))
          : escape(item.reason);
        const multiplier = item.status === 'ready'
          ? (fixed
            ? '固定单价（不参与倍率），当前倍率 ' + Number(item.current_multiplier).toFixed(4) + ' 保持不变'
            : Number(item.current_multiplier).toFixed(4) + ' → ' + Number(item.proposed_multiplier).toFixed(4) + '（目标 ' + Number(item.target_multiplier).toFixed(4) + '）')
          : '保持当前值';
        const cacheMultiplier = item.status === 'ready' && item.proposed_cache_multiplier != null && !fixed
          ? '；缓存倍率 ' + Number(item.current_cache_multiplier ?? 1).toFixed(4) + ' → ' + Number(item.proposed_cache_multiplier).toFixed(4)
          : '';
        const sourceLabel = (item.quotes || []).map(quote => {
          const prices = quote.pricing_mode === 'fixed'
            ? '固定 ' + quote.currency + ' ' + quote.fixed_price + ' / ' + (quote.fixed_unit || '单位')
            : [
              '输入 ' + quote.currency + ' ' + quote.input_price,
              '输出 ' + quote.currency + ' ' + quote.output_price,
              quote.cached_input_price == null ? '' : '缓存 ' + quote.currency + ' ' + quote.cached_input_price,
              quote.image_input_price == null ? '' : '图片 ' + quote.currency + ' ' + quote.image_input_price,
            ].filter(Boolean).join(' / ');
          const rate = Number(quote.exchange_rate);
          const converted = quote.pricing_mode === 'fixed'
            ? (Number.isFinite(rate) ? '；人民币 ' + (Number(quote.fixed_price) * rate) + ' 元/' + (UNIT_LABELS[quote.fixed_unit] || quote.fixed_unit || '单位') : '；人民币汇率不可用')
            : (Number.isFinite(rate) ? '；人民币输入/输出 ' + (Number(quote.input_price) * rate) + ' / ' + (Number(quote.output_price) * rate) + ' 元/百万 Token' : '；人民币汇率不可用');
          const fetched = quote.fetched_at ? '；抓取于 ' + new Date(quote.fetched_at).toLocaleString() : '';
          const fitStatus = quote.eligible_for_fit !== true
            ? '；当前来源状态 ' + (quote.source_status || 'unknown') + '，或缺少完整报价/有效汇率，此报价不参与拟合'
            : '';
          return escape(quote.source_label + '，上游模型 ' + quote.upstream_model_id + '（' + quote.unit + '）' + prices + converted + fetched + fitStatus);
        }).join(' · ');
        const fallback = item.image_price_fallback ? ' · 图片价按普通输入价回退' : '';
        const modelCell = window.ModelIcon?.modelDisplayHtml?.(item, item.name || '', { className: 'model-inline-icon', escape }) || escape(item.name);
        return '<tr><td>' + modelCell + '</td><td>' + escape(modelStatus) + '</td><td>' + escape(multiplier + cacheMultiplier) + '</td><td>' + escape(item.source || '—') + (sourceLabel ? '<br>' + sourceLabel : '') + escape(fallback) + '</td><td>' + price + '</td><td>' + escape(item.window_days ? item.window_days + ' 天' : (fixed ? '固定单价' : '—')) + '</td></tr>';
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
      const status = document.getElementById('automaticBillingRatesStatus');
      const button = document.getElementById('enableAutomaticBillingRates');
      if (button) { button.disabled = true; button.setAttribute('aria-busy', 'true'); }
      try {
        const response = await fetch('/api/admin/billing-rates/approve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ approved: true }) });
        const data = await response.json().catch(() => ({}));
        if (response.ok) {
          this._automaticBillingRatesPage = 1;
          await this.loadAutomaticBillingRatesSettings();
          if (this.currentPage === 'adminStats') await this.reloadAutomaticBillingData();
          if (status) status.textContent = '倍率已应用，自动更新已启用';
        } else if (status) {
          status.textContent = (data.error || '应用失败') + (/预览/.test(data.error || '') ? '：请点击“重新生成预览”后再确认' : '');
        }
      } finally {
        if (button) { button.disabled = false; button.removeAttribute('aria-busy'); }
      }
    },

    async disableAutomaticBillingRates() {
      const response = await fetch('/api/admin/billing-rates/disable', { method: 'POST' });
      const data = await response.json().catch(() => ({}));
      const status = document.getElementById('automaticBillingRatesStatus');
      if (status) status.textContent = response.ok ? '自动倍率已关闭，价格采集继续运行' : (data.error || '停用失败');
      if (response.ok) {
        await this.loadAutomaticBillingRatesSettings();
        if (this.currentPage === 'adminStats') await this.reloadAutomaticBillingData();
      }
    },
  });
})(window.__CR_ADMIN_PARTS = window.__CR_ADMIN_PARTS || {});
