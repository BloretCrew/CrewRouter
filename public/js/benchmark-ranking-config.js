(function () {
  'use strict';

  const tr = key => window.I18N?.t(key) || key;

  function el(id) {
    return document.getElementById(id);
  }

  function status(text, isError) {
    const node = el('benchmarkRankingsStatus');
    if (!node) return;
    node.textContent = text || '';
    node.style.color = isError ? 'var(--destructive)' : 'var(--muted-foreground)';
  }

  function setKeyHint(hasKey) {
    const input = el('benchmarkRankingsApiKey');
    const hint = el('benchmarkRankingsKeyHint');
    const clearRow = el('benchmarkRankingsClearKeyRow');
    const clearInput = el('benchmarkRankingsClearApiKey');
    if (input) {
      input.value = '';
      input.placeholder = hasKey ? tr('已配置（留空保留）') : tr('未配置，留空时读取公开榜单');
    }
    if (hint) hint.style.display = hasKey ? 'block' : 'none';
    if (clearRow) clearRow.style.display = hasKey ? 'flex' : 'none';
    if (clearInput) {
      clearInput.checked = false;
      clearInput.disabled = !hasKey;
    }
  }

  function setAdvanced(visible) {
    const group = el('benchmarkRankingsAdvancedOptions');
    const button = el('benchmarkRankingsAdvancedToggle');
    if (group) group.hidden = !visible;
    if (button) {
      if (visible) button.textContent = tr('隐藏高级设置');
      else button.textContent = tr('显示高级设置');
    }
  }

  async function csrfHeaders(extra = {}) {
    try {
      const response = await fetch('/api/csrf-token', { credentials: 'same-origin' });
      const data = response.ok ? await response.json() : {};
      if (data.token) return { ...extra, 'X-CSRF-Token': data.token };
    } catch (_) { /* 交给同源 Origin 校验 */ }
    return extra;
  }

  function applyConfig(config = {}) {
    const baseUrl = el('benchmarkRankingsBaseUrl');
    const configs = el('benchmarkRankingsArenaConfigs');
    const dataset = el('benchmarkRankingsDataset');
    if (baseUrl) baseUrl.value = config.baseUrl || 'https://artificialanalysis.ai';
    if (configs) configs.value = Array.isArray(config.arenaConfigs) ? config.arenaConfigs.join(', ') : 'webdev';
    if (dataset) dataset.value = config.dataset || 'lmarena-ai/leaderboard-dataset';
    setKeyHint(config.hasApiKey === true);
  }

  async function load() {
    if (!el('benchmarkRankingsForm')) return;
    const baseUrl = el('benchmarkRankingsBaseUrl');
    if (baseUrl && !baseUrl.value) baseUrl.value = 'https://artificialanalysis.ai';
    const configs = el('benchmarkRankingsArenaConfigs');
    if (configs && !configs.value) configs.value = 'webdev';
    const dataset = el('benchmarkRankingsDataset');
    if (dataset && !dataset.value) dataset.value = 'lmarena-ai/leaderboard-dataset';
    try {
      const response = await fetch('/api/admin/benchmark-rankings', { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || tr('榜单配置加载失败'));
      applyConfig(data);
      setAdvanced(false);
      status('');
    } catch (error) {
      status(error.message || tr('榜单配置加载失败'), true);
    }
  }

  function bindEvents() {
    const form = el('benchmarkRankingsForm');
    if (!form || form.dataset.crBound === '1') return;
    form.dataset.crBound = '1';
    form.addEventListener('submit', save);
    el('benchmarkRankingsAdvancedToggle')?.addEventListener('click', () => {
      const options = el('benchmarkRankingsAdvancedOptions');
      setAdvanced(options?.hidden === true);
    });
  }

  async function save(event) {
    event.preventDefault();
    const button = el('benchmarkRankingsSaveBtn');
    if (button) button.disabled = true;
    status(tr('正在保存…'));
    const apiKeyInput = el('benchmarkRankingsApiKey');
    const apiKey = (apiKeyInput?.value || '').trim();
    const clearApiKey = el('benchmarkRankingsClearApiKey')?.checked === true;
    const payload = {
      baseUrl: (el('benchmarkRankingsBaseUrl')?.value || '').trim(),
      arenaConfigs: (el('benchmarkRankingsArenaConfigs')?.value || '').split(',').map(item => item.trim()).filter(Boolean),
      dataset: (el('benchmarkRankingsDataset')?.value || '').trim()
    };
    if (clearApiKey) payload.clearApiKey = true;
    if (apiKey) payload.apiKey = apiKey;
    try {
      const response = await fetch('/api/admin/benchmark-rankings', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: await csrfHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || tr('榜单配置保存失败'));
      applyConfig(result);
      status(tr('榜单配置已保存'));
    } catch (error) {
      status(error.message || tr('榜单配置保存失败'), true);
    } finally {
      if (button) button.disabled = false;
    }
  }

  function init() {
    const form = el('benchmarkRankingsForm');
    if (!form) return;
    bindEvents();
    if (el('benchmarkRankingsBaseUrl')) load();
  }

  window.CrewRouterBenchmarkRankingConfig = { load, save, bindEvents, rebind: init };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
}());
