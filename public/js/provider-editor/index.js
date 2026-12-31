/* Shared system-provider editor used by the user console (and testable in isolation). */
(function (root) {
  'use strict';

  const Logic = root.ProviderEditorLogic || (typeof require === 'function' ? require('./logic.js') : null);
  const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const tr = text => (typeof root.t === 'function' ? root.t(text) : text);
  const DEFAULT_FORMATS = ['openai', 'responses', 'anthropic', 'gemini'];
  const PAGE_LABELS = [
    ['基本信息', '名称与连接'],
    ['密钥', 'Key 与刷新方式'],
    ['模型与额度', '列表与余额查询'],
    ['代理', '单代理或代理池'],
    ['测试配置', '模型测试 UA'],
    ['请求头转发', 'Content-Type / UA'],
    ['标签', '分类与筛选'],
    ['端点', '多格式与回退'],
  ];

  let active = null;
  let cssLoaded = false;

  function ensureCss() {
    if (cssLoaded || typeof document === 'undefined') return;
    cssLoaded = true;
    if (document.querySelector('link[data-provider-editor-css]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/css/provider-editor.css?v=provider-editor-1';
    link.dataset.providerEditorCss = 'true';
    document.head.appendChild(link);
  }

  async function csrfHeaders(extra = {}, getHeaders) {
    if (typeof getHeaders === 'function') {
      try { return await getHeaders(extra); } catch (_) { /* fall through */ }
    }
    if (typeof root.app?._csrfHeaders === 'function') {
      try { return await root.app._csrfHeaders(extra); } catch (_) { /* fall through */ }
    }
    const headers = { ...extra };
    try {
      const res = await fetch('/api/csrf-token', { credentials: 'same-origin' });
      if (res.ok) {
        const data = await res.json();
        if (data?.token) headers['X-CSRF-Token'] = data.token;
      }
    } catch (_) { /* server rejects unsafe request without token */ }
    return headers;
  }

  async function apiRequest(url, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    let headers = options.headers || {};
    if (method !== 'GET' && method !== 'HEAD') {
      headers = await csrfHeaders(headers, options.getHeaders);
    }
    const response = await fetch(url, {
      credentials: 'same-origin',
      ...options,
      method,
      headers,
      cache: options.cache || (method === 'GET' ? 'no-store' : 'default'),
      signal: options.signal,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) options.onAuthError?.(response.status, data);
      const error = new Error(data.error || tr('请求失败'));
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  }

  function formatOptions(selected, extraFormats = []) {
    const values = [...DEFAULT_FORMATS];
    for (const item of extraFormats) {
      const value = String(item?.value || item || '').trim();
      if (value && !values.includes(value)) values.push(value);
    }
    if (selected && !values.includes(selected)) values.push(selected);
    return values.map(value => `<option value="${esc(value)}"${value === selected ? ' selected' : ''}>${esc(value)}</option>`).join('');
  }

  function selectOptions(items, selected) {
    return items.map(item => {
      const value = typeof item === 'object' ? item.value : item;
      const label = typeof item === 'object' ? item.label : item;
      return `<option value="${esc(String(value))}"${String(value) === String(selected) ? ' selected' : ''}>${esc(String(label))}</option>`;
    }).join('');
  }

  function buildTemplate(values, options) {
    const gatewayLocked = options.gatewayLocked === true;
    const locked = gatewayLocked ? ' disabled' : '';
    const formats = options.extensions?.formats || [];
    const keyModes = [{ value: 'fixed', label: tr('固定密钥（传统模式）') }, { value: 'script', label: tr('脚本刷新（动态密钥）') }, ...(options.extensions?.keyModes || []).map(item => ({ value: item.value, label: item.label || item.value }))];
    const quotaModes = [
      ['script', tr('脚本')], ['cpa', 'CPA'], ['magpie', 'Magpie'], ['codex_wham', 'Codex WHAM'], ['grok_billing', 'SuperGrok'],
      ['ark_inference', 'Ark Inference'], ['ark_afp', 'Ark AFP'], ['commandcode', 'Command Code'], ['newapi', 'New API'], ['deepseek', 'DeepSeek'],
      ['openrouter', 'OpenRouter'], ['moonshot', 'Moonshot'], ['siliconflow', 'SiliconFlow'], ['cursor', 'Cursor'],
      ...(options.quotaModes || []).map(mode => [mode.value, mode.label || mode.value]),
    ];
    const uniqueQuotaModes = [];
    const seenQuota = new Set();
    for (const item of quotaModes) {
      if (seenQuota.has(item[0])) continue;
      seenQuota.add(item[0]);
      uniqueQuotaModes.push(item);
    }
    const modelSourceOptions = [{ value: '', label: tr('默认') }, ...(options.extensions?.modelSources || []).map(item => ({ value: item.value, label: item.label || item.value }))];
    const parserOptions = [{ value: '', label: tr('默认') }, ...(options.extensions?.billingRateParsers || []).map(item => ({ value: item.value, label: item.label || item.value }))];
    const resolverOptions = [{ value: '', label: tr('默认（按上方代理方式）') }, ...(options.extensions?.proxyResolvers || []).map(item => ({ value: item.value, label: item.label || item.value }))];

    return `
      <div class="pe-shell" data-pe-root>
        <div class="pe-head">
          <div class="pe-head-main">
            <strong data-pe-title>${esc(options.providerId ? tr('编辑供应商') : tr('添加供应商'))}</strong>
            <span class="pe-subtitle">${esc(tr('配置连接、密钥、额度与转发选项'))}</span>
          </div>
          <div class="pe-summary" data-pe-summary aria-live="polite"></div>
        </div>
        ${gatewayLocked ? `<div class="pe-alert pe-alert-info" data-pe-gateway-notice>${esc(tr('该供应商来自网关系统，连接、密钥与额度字段由网关统一管理，仅可修改名称、启用状态、备注和计费方式。'))}</div>` : ''}
        <nav class="pe-pages" aria-label="${esc(tr('供应商配置分区'))}">
          ${PAGE_LABELS.map(([title, sub], index) => `<button type="button" class="blora-button pe-page-btn" data-pe-page="${index}" data-variant="${index === 0 ? 'primary' : 'ghost'}" aria-current="${index === 0 ? 'page' : 'false'}"><span class="pe-page-index">${index + 1}</span><span class="pe-page-copy"><strong>${esc(tr(title))}</strong><small>${esc(tr(sub))}</small></span></button>`).join('')}
        </nav>
        <div class="pe-body">
          <div class="pe-alert" data-pe-alert role="alert" hidden></div>
          <input type="hidden" data-pe-field="id" value="${esc(values.id)}">

          <section class="pe-panel" data-pe-panel="0">
            <div class="pe-grid">
              <label class="pe-field pe-span-2"><span>${esc(tr('供应商名称'))}</span><input type="text" class="input" data-pe-field="name" value="${esc(values.name)}" placeholder="${esc(tr('例如：OpenAI'))}"></label>
              <label class="pe-field pe-span-2"><span>Base URL</span><input type="text" class="input" data-pe-field="base_url" value="${esc(values.base_url)}" placeholder="https://api.openai.com/v1"${locked}></label>
              <label class="pe-field"><span>${esc(tr('API 格式'))}</span><select class="input" data-pe-field="format"${locked}>${formatOptions(values.format, formats)}</select></label>
              <label class="pe-field"><span>${esc(tr('计费方式'))}</span><select class="input" data-pe-field="billing_kind"><option value=""${values.billing_kind === '' ? ' selected' : ''}>${esc(tr('自动'))}</option><option value="plan"${values.billing_kind === 'plan' ? ' selected' : ''}>${esc(tr('订阅或 Token 套餐'))}</option><option value="payg"${values.billing_kind === 'payg' ? ' selected' : ''}>${esc(tr('按量付费'))}</option></select></label>
              <label class="pe-field"><span>${esc(tr('启用状态'))}</span><select class="input" data-pe-field="enabled"><option value="true"${values.enabled ? ' selected' : ''}>${esc(tr('启用'))}</option><option value="false"${!values.enabled ? ' selected' : ''}>${esc(tr('禁用'))}</option></select></label>
              <label class="pe-field pe-span-2"><span>${esc(tr('备注'))}</span><textarea class="input" rows="3" data-pe-field="notes">${esc(values.notes)}</textarea></label>
            </div>
            <div class="pe-subsection" data-pe-field-wrap="multiplier_rules">
              <div class="pe-section-head">
                <strong>${esc(tr('临时倍率调整'))}</strong>
                <button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-pe-add-rule${gatewayLocked ? ' disabled' : ''}>${esc(tr('+ 添加规则'))}</button>
              </div>
              <div data-pe-multiplier-rules></div>
              <p class="pe-hint">${esc(tr('在指定日期区间内（含首尾两天，按 Asia/Shanghai 时区），该供应商所有模型的实际扣费倍率 = 原模型倍率 × 系数（例如 0.5 即打五折）。到期自动恢复原倍率，不影响原模型倍率配置；多段同时生效时取开始日期最晚的一段。'))}</p>
            </div>
          </section>

          <section class="pe-panel" data-pe-panel="1" hidden>
            <div class="pe-grid">
              <label class="pe-field"><span>${esc(tr('密钥模式'))}</span><select class="input" data-pe-field="key_mode"${locked}>${selectOptions(keyModes, values.key_mode)}</select></label>
              <label class="pe-field"><span>${esc(tr('刷新间隔（秒）'))}</span><input type="number" min="1" class="input" data-pe-field="key_refresh_interval" value="${esc(values.key_refresh_interval)}"${locked}></label>
              <label class="pe-field pe-span-2" data-pe-key-script-wrap${values.key_mode === 'fixed' ? ' hidden' : ''}><span>${esc(tr('密钥脚本'))}</span><textarea class="input pe-mono" rows="5" data-pe-field="key_script"${locked}>${esc(values.key_script)}</textarea></label>
              <label class="pe-field"><span>${esc(tr('多 Key 选择方式'))}</span><select class="input" data-pe-field="api_key_select_mode"${locked}><option value="order"${values.api_key_select_mode !== 'weight' ? ' selected' : ''}>${esc(tr('顺序模式'))}</option><option value="weight"${values.api_key_select_mode === 'weight' ? ' selected' : ''}>${esc(tr('权重模式'))}</option></select></label>
            </div>
            <div class="pe-section-head"><strong>${esc(tr('API Key'))}</strong><button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-pe-add-key${gatewayLocked ? ' disabled' : ''}>${esc(tr('+ 添加 Key'))}</button></div>
            <div class="pe-keys" data-pe-keys></div>
            <p class="pe-hint">${esc(tr('留空保存时保留原密钥；支持多个 Key，首个为主 Key。'))}</p>
          </section>

          <section class="pe-panel" data-pe-panel="2" hidden>
            <div class="pe-grid">
              <label class="pe-field pe-span-2"><span>${esc(tr('模型列表 URL（可选）'))}</span><input type="text" class="input" data-pe-field="models_url" value="${esc(values.models_url)}" placeholder="/v1/models"${locked}></label>
              <label class="pe-field pe-span-2"><span>${esc(tr('价格目录 URL（可选）'))}</span><input type="url" class="input" data-pe-field="billing_rates_url" value="${esc(values.billing_rates_url)}" placeholder="https://api.example.com/prices.json"${locked}></label>
              <label class="pe-field"><span>${esc(tr('自动同步模型'))}</span><select class="input" data-pe-field="model_sync_enabled"${locked}><option value="false"${!values.model_sync_enabled ? ' selected' : ''}>${esc(tr('关闭'))}</option><option value="true"${values.model_sync_enabled ? ' selected' : ''}>${esc(tr('开启'))}</option></select></label>
              <label class="pe-field"><span>models.dev ID</span><input type="text" class="input" data-pe-field="models_dev_provider_id" value="${esc(values.models_dev_provider_id)}"${locked}></label>
              <label class="pe-field"><span>${esc(tr('模型列表来源'))}</span><select class="input" data-pe-field="model_source"${locked}>${selectOptions(modelSourceOptions, values.model_source)}</select></label>
              <label class="pe-field"><span>${esc(tr('价格目录解析器'))}</span><select class="input" data-pe-field="billing_rates_parser"${locked}>${selectOptions(parserOptions, values.billing_rates_parser)}</select></label>
              <label class="pe-field"><span>${esc(tr('额度查询'))}</span><select class="input" data-pe-field="quota_enabled"${locked}><option value="false"${!values.quota_enabled ? ' selected' : ''}>${esc(tr('关闭'))}</option><option value="true"${values.quota_enabled ? ' selected' : ''}>${esc(tr('开启'))}</option></select></label>
              <label class="pe-field"><span>${esc(tr('额度查询方式'))}</span><select class="input" data-pe-field="quota_mode"${locked}>${selectOptions(uniqueQuotaModes, values.quota_mode)}</select></label>
              <label class="pe-field"><span>${esc(tr('额度定时查询'))}</span><select class="input" data-pe-field="quota_schedule_enabled"${locked}><option value="false"${!values.quota_schedule_enabled ? ' selected' : ''}>${esc(tr('关闭'))}</option><option value="true"${values.quota_schedule_enabled ? ' selected' : ''}>${esc(tr('开启'))}</option></select></label>
              <label class="pe-field"><span>${esc(tr('定时间隔（秒）'))}</span><input type="number" min="60" class="input" data-pe-field="quota_schedule_interval" value="${esc(values.quota_schedule_interval)}"${locked}></label>
              <label class="pe-field pe-span-2" data-pe-quota-script-wrap><span>${esc(tr('额度脚本 / 插件配置 JSON'))}</span><textarea class="input pe-mono" rows="5" data-pe-field="quota_script"${locked}>${esc(values.quota_script)}</textarea></label>
            </div>
            <div class="pe-subsection" data-pe-cpa-wrap hidden>
              <strong>${esc(tr('CPA 配置'))}</strong>
              <div class="pe-grid">
                <label class="pe-field pe-span-2"><span>${esc(tr('CPA 管理地址'))}</span><input type="text" class="input" data-pe-field="cpa_management_url" value="${esc(values.cpa_management_url)}"${locked}></label>
                <label class="pe-field pe-span-2"><span>${esc(tr('CPA 管理密钥'))}</span><input type="password" class="input" data-pe-field="cpa_management_key" value="" autocomplete="new-password" placeholder="${esc(tr('已配置时留空保留原值'))}"${locked}></label>
                <label class="pe-field"><span>plugin_id</span><input type="text" class="input" data-pe-field="cpa_plugin_id" value="${esc(values.cpa_plugin_id)}"${locked}></label>
                <label class="pe-field"><span>auth_index</span><input type="text" class="input" data-pe-field="cpa_auth_index" value="${esc(values.cpa_auth_index)}"${locked}></label>
              </div>
            </div>
            <div class="pe-subsection" data-pe-magpie-wrap hidden>
              <strong>Magpie</strong>
              <div class="pe-grid">
                <label class="pe-field pe-span-2"><span>${esc(tr('Magpie 网关地址'))}</span><input type="text" class="input" data-pe-field="magpie_gateway_url" value="${esc(values.magpie_gateway_url)}"${locked}></label>
                <label class="pe-field pe-span-2"><span>${esc(tr('Magpie 网关 Key'))}</span><input type="password" class="input" data-pe-field="magpie_gateway_key" value="" autocomplete="new-password" placeholder="${esc(tr('已配置时留空保留原值'))}"${locked}></label>
              </div>
            </div>
            <div class="pe-subsection" data-pe-ark-wrap hidden>
              <strong>Ark</strong>
              <div class="pe-grid">
                <label class="pe-field"><span>Access Key</span><input type="text" class="input" data-pe-field="ark_access_key" value="${esc(values.ark_access_key)}"${locked}></label>
                <label class="pe-field"><span>Secret Key</span><input type="password" class="input" data-pe-field="ark_secret_key" value="" autocomplete="new-password" placeholder="${esc(tr('已配置时留空保留原值'))}"${locked}></label>
                <label class="pe-field"><span>Region</span><input type="text" class="input" data-pe-field="ark_region" value="${esc(values.ark_region)}"${locked}></label>
                <label class="pe-field"><span>Service</span><input type="text" class="input" data-pe-field="ark_service" value="${esc(values.ark_service)}"${locked}></label>
                <label class="pe-field"><span>Action</span><input type="text" class="input" data-pe-field="ark_usage_action" value="${esc(values.ark_usage_action)}"${locked}></label>
                <label class="pe-field pe-span-2"><span>Params JSON</span><textarea class="input pe-mono" rows="3" data-pe-field="ark_usage_params"${locked}>${esc(values.ark_usage_params)}</textarea></label>
              </div>
            </div>
          </section>

          <section class="pe-panel" data-pe-panel="3" hidden>
            <div class="pe-grid">
              <label class="pe-field"><span>${esc(tr('启用代理'))}</span><select class="input" data-pe-field="proxy_enabled"><option value="false"${!values.proxy_enabled ? ' selected' : ''}>${esc(tr('关闭'))}</option><option value="true"${values.proxy_enabled ? ' selected' : ''}>${esc(tr('开启'))}</option></select></label>
              <label class="pe-field"><span>${esc(tr('代理模式'))}</span><select class="input" data-pe-field="proxy_mode"><option value="pool"${values.proxy_mode !== 'single' ? ' selected' : ''}>${esc(tr('代理池'))}</option><option value="single"${values.proxy_mode === 'single' ? ' selected' : ''}>${esc(tr('单代理'))}</option></select></label>
              <label class="pe-field pe-span-2" data-pe-proxy-url-wrap${values.proxy_mode === 'single' ? '' : ' hidden'}><span>${esc(tr('代理地址'))}</span><input type="text" class="input pe-mono" data-pe-field="proxy_url" value="${esc(values.proxy_url)}" placeholder="http://127.0.0.1:7890 或 socks5://127.0.0.1:1080"></label>
              <label class="pe-field"><span>${esc(tr('使用系统代理'))}</span><select class="input" data-pe-field="proxy_use_system"><option value="false"${!values.proxy_use_system ? ' selected' : ''}>${esc(tr('否'))}</option><option value="true"${values.proxy_use_system ? ' selected' : ''}>${esc(tr('是'))}</option></select></label>
              <label class="pe-field"><span>${esc(tr('代理策略'))}</span><select class="input" data-pe-field="proxy_resolver">${selectOptions(resolverOptions, values.proxy_resolver)}</select></label>
            </div>
          </section>

          <section class="pe-panel" data-pe-panel="4" hidden>
            <div class="pe-grid">
              <label class="pe-field pe-span-2"><span>${esc(tr('测试 User-Agent'))}</span><input type="text" class="input" maxlength="500" data-pe-field="test_user_agent" value="${esc(values.test_user_agent)}" placeholder="例如：claude-cli/2.0.0 (external, cli)" autocomplete="off"></label>
            </div>
            <p class="pe-hint">${esc(tr('测试该供应商下任意模型时使用此 User-Agent，留空则不发送自定义 UA。'))}</p>
          </section>

          <section class="pe-panel" data-pe-panel="5" hidden>
            <div class="pe-grid">
              <label class="pe-field"><span>Content-Type</span><select class="input" data-pe-field="content_type_mode"><option value="hardcoded"${values.content_type_mode !== 'passthrough' ? ' selected' : ''}>application/json</option><option value="passthrough"${values.content_type_mode === 'passthrough' ? ' selected' : ''}>${esc(tr('透传客户端请求头'))}</option></select></label>
              <label class="pe-field"><span>${esc(tr('UA / Accept / 其他'))}</span><select class="input" data-pe-field="forward_headers"><option value="true"${values.forward_headers ? ' selected' : ''}>${esc(tr('透传'))}</option><option value="false"${!values.forward_headers ? ' selected' : ''}>${esc(tr('不转发'))}</option></select></label>
            </div>
            <p class="pe-hint">${esc(tr('Authorization、Cookie 等敏感头始终不转发。'))}</p>
          </section>

          <section class="pe-panel" data-pe-panel="6" hidden>
            <div class="pe-tags" data-pe-tags></div>
            <p class="pe-hint">${esc(tr('标签用于分类与筛选。'))}</p>
          </section>

          <section class="pe-panel" data-pe-panel="7" hidden>
            <div class="pe-section-head"><strong>${esc(tr('附加端点'))}</strong><button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-pe-add-endpoint${gatewayLocked ? ' disabled' : ''}>${esc(tr('+ 添加端点'))}</button></div>
            <div class="pe-endpoints" data-pe-endpoints></div>
            <p class="pe-hint">${esc(tr('主端点来自 Base URL 与 API 格式；附加端点按顺序参与回退。'))}</p>
          </section>

          <div data-cr-slot="admin-providers:form"></div>
        </div>
        <div class="pe-footer">
          <span class="pe-page-status" data-pe-page-status>1 / ${PAGE_LABELS.length}</span>
          <div class="pe-footer-actions">
            <button type="button" class="blora-button" data-variant="outline" data-pe-prev>${esc(tr('上一页'))}</button>
            <button type="button" class="blora-button" data-variant="outline" data-pe-next>${esc(tr('下一页'))}</button>
            <button type="button" class="blora-button" data-variant="secondary" data-pe-cancel>${esc(tr('取消'))}</button>
            <button type="button" class="blora-button" data-variant="primary" data-pe-save>${esc(tr('保存'))}</button>
          </div>
        </div>
      </div>`;
  }

  function renderKeys(root, state) {
    const container = root.querySelector('[data-pe-keys]');
    if (!container) return;
    const locked = state.gatewayLocked ? ' disabled' : '';
    const keys = Array.isArray(state.values.api_keys) && state.values.api_keys.length ? state.values.api_keys : [{ key: '', weight: 1 }];
    container.innerHTML = keys.map((entry, index) => `
      <div class="pe-key-row" data-pe-key-index="${index}">
        <input type="password" class="input pe-mono" data-pe-key-input="${index}" value="${esc(entry.key || '')}" autocomplete="new-password" placeholder="${esc(tr('留空则保留原密钥'))}"${locked}>
        <input type="number" min="1" class="input pe-weight" data-pe-key-weight="${index}" value="${esc(entry.weight || 1)}" aria-label="${esc(tr('权重'))}"${locked}>
        <button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-pe-key-primary="${index}"${locked}>${index === 0 ? esc(tr('主 Key')) : esc(tr('设为主 Key'))}</button>
        <button type="button" class="blora-button" data-variant="ghost" data-size="sm" data-pe-key-remove="${index}"${locked} aria-label="${esc(tr('删除'))}">×</button>
      </div>`).join('');
  }

  function renderEndpoints(root, state) {
    const container = root.querySelector('[data-pe-endpoints]');
    if (!container) return;
    const locked = state.gatewayLocked ? ' disabled' : '';
    const formats = ['openai', 'responses', 'anthropic', 'gemini', ...((state.extensions?.formats || []).map(item => item.value).filter(Boolean))];
    const uniqueFormats = [...new Set(formats)];
    const items = Array.isArray(state.values.endpoints) ? state.values.endpoints : [];
    container.innerHTML = items.length ? items.map((item, index) => `
      <div class="pe-endpoint-row" data-pe-endpoint-index="${index}">
        <input type="text" class="input pe-mono" data-pe-endpoint-url="${index}" value="${esc(item.url || '')}" placeholder="https://api.example.com/v1"${locked}>
        <select class="input" data-pe-endpoint-format="${index}"${locked}>${uniqueFormats.map(f => `<option value="${esc(f)}"${String(item.format || 'openai') === f ? ' selected' : ''}>${esc(f)}</option>`).join('')}</select>
        <input type="text" class="input pe-endpoint-label" data-pe-endpoint-label="${index}" value="${esc(item.label || '')}" placeholder="${esc(tr('名称（可选）'))}"${locked}>
        <select class="input" data-pe-endpoint-enabled="${index}"${locked}><option value="true"${item.enabled !== false ? ' selected' : ''}>${esc(tr('启用'))}</option><option value="false"${item.enabled === false ? ' selected' : ''}>${esc(tr('禁用'))}</option></select>
        <button type="button" class="blora-button" data-variant="ghost" data-size="sm" data-pe-endpoint-remove="${index}"${locked} aria-label="${esc(tr('删除'))}">×</button>
      </div>`).join('') : `<p class="pe-hint" data-pe-no-endpoints>${esc(tr('暂无附加端点'))}</p>`;
  }

  function renderMultiplierRules(root, state) {
    const container = root.querySelector('[data-pe-multiplier-rules]');
    if (!container) return;
    const locked = state.gatewayLocked ? ' disabled' : '';
    const items = Array.isArray(state.values.multiplier_rules) ? state.values.multiplier_rules : [];
    container.innerHTML = items.length ? items.map((item, index) => `
      <div class="pe-rule-row" data-pe-rule-index="${index}">
        <label class="pe-rule-field"><span>${esc(tr('系数'))}</span><input type="number" step="0.05" min="0.01" max="100" class="input pe-rule-factor" data-pe-rule-factor="${index}" value="${esc(item.factor)}" placeholder="0.5"${locked}></label>
        <label class="pe-rule-field pe-rule-time"><span>${esc(tr('开始日期'))}</span><input type="date" class="input" data-pe-rule-start="${index}" value="${esc(item.start_date)}"${locked}></label>
        <label class="pe-rule-field pe-rule-time"><span>${esc(tr('结束日期'))}</span><input type="date" class="input" data-pe-rule-end="${index}" value="${esc(item.end_date)}"${locked}></label>
        <label class="pe-rule-field pe-rule-note"><span>${esc(tr('说明（可选）'))}</span><input type="text" maxlength="120" class="input" data-pe-rule-note="${index}" value="${esc(item.note)}" placeholder="${esc(tr('如：新春限时优惠'))}"${locked}></label>
        <button type="button" class="blora-button" data-variant="ghost" data-size="sm" data-pe-rule-remove="${index}"${locked} aria-label="${esc(tr('删除'))}">×</button>
      </div>`).join('') : `<p class="pe-hint" data-pe-no-rules>${esc(tr('未设置临时倍率，全部按模型原倍率计费。'))}</p>`;
  }

  function defaultRuleDraft() {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const datePart = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    return { factor: '0.5', start_date: datePart(now), end_date: datePart(now), note: '' };
  }

  function renderTags(root, state) {
    const container = root.querySelector('[data-pe-tags]');
    if (!container) return;
    const selected = new Set((state.values.tags || []).map(String));
    const tags = Array.isArray(state.tags) ? state.tags : [];
    if (!tags.length) {
      container.innerHTML = `<p class="pe-hint">${esc(tr('暂无标签，可在管理后台创建标签。'))}</p>`;
      return;
    }
    container.innerHTML = tags.map(tag => `
      <label class="pe-tag-chip">
        <input type="checkbox" value="${esc(String(tag.id))}" data-pe-tag="${esc(String(tag.id))}"${selected.has(String(tag.id)) ? ' checked' : ''}>
        <span>${esc(tag.name || tag.id)}</span>
      </label>`).join('');
  }

  function updateConditional(root, state) {
    const v = state.values;
    root.querySelector('[data-pe-key-script-wrap]')?.toggleAttribute('hidden', String(v.key_mode || 'fixed') === 'fixed');
    root.querySelector('[data-pe-cpa-wrap]')?.toggleAttribute('hidden', String(v.quota_mode || '') !== 'cpa');
    root.querySelector('[data-pe-magpie-wrap]')?.toggleAttribute('hidden', String(v.quota_mode || '') !== 'magpie');
    root.querySelector('[data-pe-ark-wrap]')?.toggleAttribute('hidden', !['ark_inference', 'ark_afp'].includes(String(v.quota_mode || '')));
    root.querySelector('[data-pe-quota-script-wrap]')?.toggleAttribute('hidden', String(v.quota_mode || '') === 'cpa');
    root.querySelector('[data-pe-proxy-url-wrap]')?.toggleAttribute('hidden', String(v.proxy_mode || 'pool') !== 'single');
  }

  function updateSummary(root, state) {
    const host = root.querySelector('[data-pe-summary]');
    if (!host) return;
    const name = state.values.name || tr('新供应商');
    const enabled = state.values.enabled !== false;
    const format = state.values.format || 'openai';
    host.innerHTML = `<strong>${esc(name)}</strong><span class="pe-badge" data-enabled="${enabled ? 'true' : 'false'}">${esc(tr(enabled ? '启用' : '禁用'))}</span><span>${esc(format)}</span>`;
  }

  function readForm(root, state) {
    const values = state.values;
    root.querySelectorAll('[data-pe-field]').forEach(el => {
      const key = el.dataset.peField;
      if (!key || key === 'id') return;
      if (el.type === 'checkbox') values[key] = el.checked;
      else values[key] = el.value;
    });
    values.enabled = String(values.enabled) === 'true';
    values.forward_headers = String(values.forward_headers) === 'true';
    values.key_refresh_interval = parseInt(values.key_refresh_interval, 10) || 3600;
    values.quota_schedule_interval = parseInt(values.quota_schedule_interval, 10) || 3600;
    values.api_keys = [...root.querySelectorAll('[data-pe-key-index]')].map(row => {
      const index = row.dataset.peKeyIndex;
      return {
        key: String(root.querySelector(`[data-pe-key-input="${index}"]`)?.value || '').trim(),
        weight: parseInt(root.querySelector(`[data-pe-key-weight="${index}"]`)?.value, 10) || 1,
      };
    });
    values.endpoints = [...root.querySelectorAll('[data-pe-endpoint-index]')].map(row => {
      const index = row.dataset.peEndpointIndex;
      return {
        url: String(root.querySelector(`[data-pe-endpoint-url="${index}"]`)?.value || '').trim(),
        format: String(root.querySelector(`[data-pe-endpoint-format="${index}"]`)?.value || 'openai'),
        label: String(root.querySelector(`[data-pe-endpoint-label="${index}"]`)?.value || '').trim(),
        enabled: String(root.querySelector(`[data-pe-endpoint-enabled="${index}"]`)?.value || 'true') === 'true',
      };
    }).filter(item => item.url);
    values.tags = [...root.querySelectorAll('[data-pe-tag]:checked')].map(el => Number(el.value) || el.value);
    values.multiplier_rules = [...root.querySelectorAll('[data-pe-rule-index]')].map(row => {
      const index = row.dataset.peRuleIndex;
      return {
        factor: String(root.querySelector(`[data-pe-rule-factor="${index}"]`)?.value ?? '').trim(),
        start_date: String(root.querySelector(`[data-pe-rule-start="${index}"]`)?.value || '').trim(),
        end_date: String(root.querySelector(`[data-pe-rule-end="${index}"]`)?.value || '').trim(),
        note: String(root.querySelector(`[data-pe-rule-note="${index}"]`)?.value || '').trim(),
      };
    });
    return values;
  }

  function setPage(root, state, page) {
    const index = Math.max(0, Math.min(PAGE_LABELS.length - 1, Number(page) || 0));
    state.page = index;
    root.querySelectorAll('[data-pe-panel]').forEach(panel => { panel.hidden = Number(panel.dataset.pePanel) !== index; });
    root.querySelectorAll('[data-pe-page]').forEach(btn => {
      const active = Number(btn.dataset.pePage) === index;
      btn.setAttribute('aria-current', active ? 'page' : 'false');
      btn.dataset.variant = active ? 'primary' : 'ghost';
    });
    const prev = root.querySelector('[data-pe-prev]');
    const next = root.querySelector('[data-pe-next]');
    if (prev) prev.disabled = index === 0;
    if (next) next.disabled = index === PAGE_LABELS.length - 1;
    const status = root.querySelector('[data-pe-page-status]');
    if (status) status.textContent = `${index + 1} / ${PAGE_LABELS.length}`;
    root.querySelector('.pe-body')?.scrollTo?.({ top: 0 });
  }

  function showErrors(root, state, errors) {
    const alert = root.querySelector('[data-pe-alert]');
    if (!alert) return;
    if (!errors.length) {
      alert.hidden = true;
      alert.innerHTML = '';
      return;
    }
    alert.hidden = false;
    alert.innerHTML = `<strong>${esc(tr('请检查以下配置'))}</strong><ul>${errors.map(error => `<li>${esc(tr(error.message))}</li>`).join('')}</ul>`;
    const first = errors[0];
    if (first && Number.isFinite(first.page)) setPage(root, state, first.page);
    const field = first?.field ? root.querySelector(`[data-pe-field="${first.field}"]`) || root.querySelector(`#${first.field}`) : null;
    field?.focus?.();
  }

  function clearSecrets(root) {
    root.querySelectorAll('input[type="password"]').forEach(input => { input.value = ''; });
  }

  async function open(options = {}) {
    ensureCss();
    if (active) {
      if (!active.close()) return active.modal;
    }
    const DialogApi = typeof Dialog !== 'undefined' ? Dialog : root.Dialog;
    if (!DialogApi?.showModal) throw new Error(tr('对话框组件未加载'));
    const modal = DialogApi.showModal({
      title: esc(tr(options.providerId ? '编辑供应商' : '添加供应商')),
      content: `<div class="pe-loading">${esc(tr('加载中...'))}</div>`,
      footer: '',
      width: 1080,
      closeOnOutsideClick: false,
    });
    const dialog = modal.element;
    dialog.id = 'systemProviderEditorModal';
    dialog.classList.add('provider-editor-dialog', 'lg-scope');
    const bodyHost = dialog.querySelector(':scope > div:not([slot])') || dialog;
    let state = {
      values: null,
      tags: [],
      extensions: { formats: [], keyModes: [], modelSources: [], billingRateParsers: [], proxyResolvers: [] },
      quotaModes: [],
      gatewayLocked: false,
      page: 0,
      dirty: false,
      saving: false,
      closed: false,
      providerId: options.providerId || '',
      options,
    };
    active = { modal, dialog, get state() { return state; }, close: () => { if (state.saving) return false; return closeModal(true); }, forceClose: () => { state.saving = false; state.dirty = false; return closeModal(true, true); } };
    let allowClose = false;

    const closeModal = (force, ignoreSaving = false) => {
      if (state.closed) return true;
      if (state.saving && !ignoreSaving) return false;
      if (!force && state.dirty) {
        const ConfirmApi = typeof Dialog !== 'undefined' ? Dialog : root.Dialog;
        ConfirmApi?.confirm?.(tr('放弃未保存的修改？'), tr('关闭后当前未保存的修改将丢失。'), { confirmText: tr('放弃修改'), danger: true })
          .then(ok => { if (ok) closeModal(true); });
        return false;
      }
      state.closed = true;
      clearSecrets(dialog);
      state.values = null;
      state.tags = [];
      if (active?.dialog === dialog) active = null;
      if (dialog.hasAttribute('open')) dialog.close('api');
      return true;
    };
    const handleAuthError = (status, data) => {
      options.onAuthError?.(status, data);
      if (status === 401 || status === 403) {
        state.saving = false;
        state.dirty = false;
        allowClose = true;
        closeModal(true, true);
      }
    };

    dialog.addEventListener('blora-before-close', event => {
      if (event.target !== dialog) return;
      if (allowClose) return;
      event.preventDefault();
      closeModal(false);
    });

    try {
      let detail = null;
      if (options.providerId) {
        detail = await apiRequest(`/api/admin/providers/${encodeURIComponent(options.providerId)}`, {
          getHeaders: options.getHeaders,
          onAuthError: handleAuthError,
        });
      }
      const [extensions, quotaModesData, tags] = await Promise.all([
        apiRequest('/api/plugins/provider-extensions', { getHeaders: options.getHeaders, onAuthError: handleAuthError }).catch(() => ({})),
        apiRequest('/api/plugins/quota-modes', { getHeaders: options.getHeaders, onAuthError: handleAuthError }).catch(() => ({ modes: [] })),
        options.skipTags ? Promise.resolve([]) : apiRequest('/api/admin/provider-tags', { getHeaders: options.getHeaders, onAuthError: handleAuthError }).catch(() => []),
      ]);
      state.extensions = {
        formats: Array.isArray(extensions.formats) ? extensions.formats : [],
        keyModes: Array.isArray(extensions.keyModes) ? extensions.keyModes : [],
        modelSources: Array.isArray(extensions.modelSources) ? extensions.modelSources : [],
        billingRateParsers: Array.isArray(extensions.billingRateParsers) ? extensions.billingRateParsers : [],
        proxyResolvers: Array.isArray(extensions.proxyResolvers) ? extensions.proxyResolvers : [],
      };
      if (state.closed) return modal;
      state.quotaModes = Array.isArray(quotaModesData.modes) ? quotaModesData.modes : [];
      state.tags = Array.isArray(tags) ? tags : [];
      if (detail) {
        state.gatewayLocked = detail.gateway_locked === true;
        state.values = Logic.detailToFormValues(detail);
      } else {
        state.values = Logic.draftToFormValues(options.draft || {});
      }
      if (options.providerId) state.values.id = String(options.providerId);
      bodyHost.innerHTML = buildTemplate(state.values, {
        providerId: options.providerId,
        gatewayLocked: state.gatewayLocked,
        extensions: state.extensions,
        quotaModes: state.quotaModes,
      });
      const contentRoot = bodyHost;
      const rerenderDynamic = () => {
        readForm(contentRoot, state);
        renderKeys(contentRoot, state);
        renderEndpoints(contentRoot, state);
        renderTags(contentRoot, state);
        renderMultiplierRules(contentRoot, state);
        updateConditional(contentRoot, state);
        updateSummary(contentRoot, state);
      };
      renderMultiplierRules(contentRoot, state);
      renderKeys(contentRoot, state);
      renderEndpoints(contentRoot, state);
      renderTags(contentRoot, state);
      updateConditional(contentRoot, state);
      updateSummary(contentRoot, state);
      setPage(contentRoot, state, 0);
      root.CrewPluginRuntime?.renderSlotsFor?.('admin-providers');

      const markDirty = () => {
        if (state.saving) return;
        state.dirty = true;
        readForm(contentRoot, state);
        updateSummary(contentRoot, state);
      };
      dialog.addEventListener('input', event => {
        if (!event.target.closest?.('[data-pe-root]')) return;
        if (event.target.matches?.('[data-pe-field], [data-pe-key-input], [data-pe-key-weight], [data-pe-endpoint-url], [data-pe-endpoint-label], [data-pe-rule-factor], [data-pe-rule-start], [data-pe-rule-end], [data-pe-rule-note]')) markDirty();
      });
      dialog.addEventListener('change', event => {
        const target = event.target;
        if (!target.closest?.('[data-pe-root]')) return;
        markDirty();
        if (target.matches?.('[data-pe-field="key_mode"], [data-pe-field="quota_mode"], [data-pe-field="proxy_mode"]')) {
          updateConditional(contentRoot, state);
        }
      });
      dialog.addEventListener('click', event => {
        const target = event.target.closest?.('button, [data-pe-tag]');
        if (!target) return;
        if (target.dataset.pePage != null) { setPage(contentRoot, state, target.dataset.pePage); return; }
        if (target.matches('[data-pe-prev]')) { setPage(contentRoot, state, state.page - 1); return; }
        if (target.matches('[data-pe-next]')) { setPage(contentRoot, state, state.page + 1); return; }
        if (target.matches('[data-pe-cancel]')) { closeModal(false); return; }
        if (target.matches('[data-pe-add-key]')) {
          readForm(contentRoot, state);
          state.values.api_keys = [...(state.values.api_keys || []), { key: '', weight: 1 }];
          state.dirty = true;
          renderKeys(contentRoot, state);
          return;
        }
        if (target.dataset.peKeyPrimary != null) {
          readForm(contentRoot, state);
          const index = Number(target.dataset.peKeyPrimary);
          const keys = state.values.api_keys || [];
          if (index > 0 && index < keys.length) {
            const [item] = keys.splice(index, 1);
            keys.unshift(item);
            state.values.api_keys = keys;
            state.dirty = true;
            renderKeys(contentRoot, state);
          }
          return;
        }
        if (target.dataset.peKeyRemove != null) {
          readForm(contentRoot, state);
          const index = Number(target.dataset.peKeyRemove);
          const keys = state.values.api_keys || [];
          if (keys.length > 1) keys.splice(index, 1);
          else keys[0] = { key: '', weight: 1 };
          state.values.api_keys = keys;
          state.dirty = true;
          renderKeys(contentRoot, state);
          return;
        }
        if (target.matches('[data-pe-add-endpoint]')) {
          readForm(contentRoot, state);
          if ((state.values.endpoints || []).length >= 16) return;
          state.values.endpoints = [...(state.values.endpoints || []), { url: '', format: 'openai', enabled: true, label: '' }];
          state.dirty = true;
          renderEndpoints(contentRoot, state);
          return;
        }
        if (target.dataset.peEndpointRemove != null) {
          readForm(contentRoot, state);
          state.values.endpoints.splice(Number(target.dataset.peEndpointRemove), 1);
          state.dirty = true;
          renderEndpoints(contentRoot, state);
          return;
        }
        if (target.matches('[data-pe-add-rule]')) {
          if (state.gatewayLocked) return;
          readForm(contentRoot, state);
          if ((state.values.multiplier_rules || []).length >= 50) return;
          state.values.multiplier_rules = [...(state.values.multiplier_rules || []), defaultRuleDraft()];
          state.dirty = true;
          renderMultiplierRules(contentRoot, state);
          return;
        }
        if (target.dataset.peRuleRemove != null) {
          if (state.gatewayLocked) return;
          readForm(contentRoot, state);
          state.values.multiplier_rules.splice(Number(target.dataset.peRuleRemove), 1);
          state.dirty = true;
          renderMultiplierRules(contentRoot, state);
          return;
        }
        if (target.matches('[data-pe-save]')) save().catch(() => {});
      });

      async function save() {
        if (state.saving) return;
        readForm(contentRoot, state);
        const extraFormats = (state.extensions.formats || []).map(item => String(item.value || '').toLowerCase()).filter(Boolean);
        const errors = Logic.validateProviderForm(state.values, { extraFormats });
        showErrors(contentRoot, state, errors);
        if (errors.length) return;
        state.saving = true;
        const saveBtn = contentRoot.querySelector('[data-pe-save]');
        if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = tr('保存中...'); }
        try {
          const payload = Logic.buildProviderPayload(state.values, { gatewayLocked: state.gatewayLocked });
          const data = await apiRequest('/api/admin/providers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            getHeaders: options.getHeaders,
            onAuthError: handleAuthError,
          });
          const providerId = String(payload.id || data.id || data.provider?.id || state.values.id || '');
          if (providerId && !state.gatewayLocked) {
            try {
              await apiRequest(`/api/admin/providers/${encodeURIComponent(providerId)}/tags`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ tagIds: state.values.tags || [] }),
                getHeaders: options.getHeaders,
                onAuthError: handleAuthError,
              });
            } catch (_) { /* provider saved; tag assignment can be retried from admin */ }
          }
          state.dirty = false;
          state.saving = false;
          allowClose = true;
          closeModal(true);
          if (payload.id || options.providerId) options.onUpdated?.(providerId, data);
          else options.onCreated?.(providerId, data);
          options.onSaved?.(providerId, data, { created: !(payload.id || options.providerId) });
          options.showToast?.(tr('供应商已保存'), 'success');
        } catch (error) {
          state.saving = false;
          if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = tr('保存'); }
          if (state.closed) return;
          showErrors(contentRoot, state, [{ message: error.message || tr('保存失败') }]);
        }
      }
    } catch (error) {
      if (state.closed) return modal;
      bodyHost.innerHTML = `<div class="pe-alert" role="alert"><strong>${esc(tr('加载失败'))}</strong><p>${esc(error.message || tr('加载供应商信息失败'))}</p><div style="margin-top:12px;text-align:right;"><button type="button" class="blora-button" data-variant="secondary" data-pe-close>${esc(tr('关闭'))}</button></div></div>`;
      bodyHost.querySelector('[data-pe-close]')?.addEventListener('click', () => { allowClose = true; closeModal(true); });
      options.showToast?.(error.message || tr('加载供应商信息失败'), 'error');
    }
    return modal;
  }

  const ProviderEditor = {
    open,
    isOpen: () => !!active,
    getPage: () => active?.state?.page ?? -1,
    getProviderId: () => active?.state?.providerId || '',
    logic: Logic,
    _resetCssFlag() { cssLoaded = false; },
  };
  root.ProviderEditor = ProviderEditor;
})(typeof window !== 'undefined' ? window : globalThis);
