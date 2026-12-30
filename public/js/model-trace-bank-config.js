(function () {
  'use strict';

  const tr = key => window.I18N?.t?.(key) || key;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const el = id => document.getElementById(id);

  function status(text, isError) {
    const node = el('modelTraceBankStatus');
    if (!node) return;
    node.textContent = text || '';
    node.style.color = isError ? 'var(--destructive)' : 'var(--muted-foreground)';
  }

  async function csrfHeaders(extra = {}) {
    try {
      const response = await fetch('/api/csrf-token', { credentials: 'same-origin' });
      const data = response.ok ? await response.json() : {};
      if (data.token) return { ...extra, 'X-CSRF-Token': data.token };
    } catch (_) { /* 交给同源 Origin 校验 */ }
    return extra;
  }

  function formatTime(value) {
    if (!value) return '—';
    try { return window.formatTime ? window.formatTime(value) : new Date(value).toLocaleString(); }
    catch (_) { return String(value); }
  }

  function render(data = {}) {
    const config = data.config || {};
    const sync = data.status || {};
    const active = data.active || {};
    const toggle = el('modelTraceBankAutoEnabled');
    const interval = el('modelTraceBankIntervalInput');
    if (toggle) toggle.checked = config.enabled !== false;
    if (interval) interval.value = config.intervalMinutes || 5;
    const set = (id, value) => { const node = el(id); if (node) node.textContent = value == null || value === '' ? '—' : String(value); };
    set('modelTraceBankActiveVersion', active.version || sync.activeVersion || 'bundled');
    set('modelTraceBankCandidateCount', active.candidate_count ?? '—');
    set('modelTraceBankBuiltAt', formatTime(active.built_at));
    set('modelTraceBankSource', active.source || '—');
    set('modelTraceBankUpstreamVersion', sync.lastNpmVersion || '—');
    set('modelTraceBankLastChecked', formatTime(sync.lastCheckedAt));
    set('modelTraceBankLastSuccess', formatTime(sync.lastSuccessAt));
    const errorNode = el('modelTraceBankLastError');
    if (errorNode) {
      errorNode.textContent = sync.lastError || '—';
      errorNode.style.color = sync.lastError ? 'var(--destructive)' : '';
    }
    const versionsNode = el('modelTraceBankVersions');
    if (versionsNode) {
      const rows = Array.isArray(data.versions) ? data.versions : [];
      const bundled = data.bundled;
      const items = [];
      if (bundled) {
        items.push({ ...bundled, version: 'bundled', source: 'bundled', is_active: active.version === 'bundled' });
      }
      items.push(...rows);
      if (!items.length) {
        versionsNode.innerHTML = `<p style="color:var(--muted-foreground);font-size:13px;">${esc(tr('暂无已下载版本'))}</p>`;
      } else {
        versionsNode.innerHTML = `<table class="blora-table" style="width:100%;font-size:13px;"><thead><tr><th>${esc(tr('版本'))}</th><th>${esc(tr('来源'))}</th><th>${esc(tr('候选数量'))}</th><th>${esc(tr('数据更新时间'))}</th><th>${esc(tr('状态'))}</th><th></th></tr></thead><tbody>${items.map(item => `<tr>
          <td><code>${esc(item.version)}</code></td>
          <td>${esc(item.source || '—')}</td>
          <td>${esc(item.candidate_count ?? '—')}</td>
          <td>${esc(formatTime(item.built_at))}</td>
          <td>${item.is_active || item.version === active.version ? esc(tr('当前使用')) : esc(item.status || tr('可用'))}</td>
          <td>${item.is_active || item.version === active.version ? '' : `<button type="button" class="blora-button" data-variant="secondary" data-size="sm" data-model-trace-bank-activate="${esc(item.version)}">${esc(tr('激活此版本'))}</button>`}</td>
        </tr>`).join('')}</tbody></table>`;
      }
    }
  }

  async function load() {
    if (!el('modelTraceBankSettingsSection')) return;
    try {
      const response = await fetch('/api/admin/model-trace/bank/status', { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || tr('模型指纹库状态加载失败'));
      render(data);
      status('');
      return data;
    } catch (error) {
      status(error.message || tr('模型指纹库状态加载失败'), true);
      return null;
    }
  }

  async function save() {
    const button = el('modelTraceBankSaveBtn');
    const enabled = el('modelTraceBankAutoEnabled')?.checked === true;
    const intervalMinutes = Number(el('modelTraceBankIntervalInput')?.value || 5);
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 1440) {
      status(tr('更新间隔必须是 1–1440 的整数分钟'), true);
      return false;
    }
    if (button) button.disabled = true;
    status(tr('正在保存…'));
    try {
      const response = await fetch('/api/admin/model-trace/bank/config', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: await csrfHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ enabled, intervalMinutes }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || tr('模型指纹库配置保存失败'));
      render(data.bank || data);
      status(tr('模型指纹库配置已保存'));
      return true;
    } catch (error) {
      status(error.message || tr('模型指纹库配置保存失败'), true);
      return false;
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function checkNow() {
    const button = el('modelTraceBankCheckBtn');
    if (button) button.disabled = true;
    status(tr('正在检查上游指纹库…'));
    try {
      const response = await fetch('/api/admin/model-trace/bank/check', {
        method: 'POST',
        credentials: 'same-origin',
        headers: await csrfHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({}),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || tr('模型指纹库检查失败'));
      if (data.bank) render(data.bank);
      if (data.ok === false) status(data.error || tr('模型指纹库检查失败'), true);
      else status(data.updated ? tr('已更新模型指纹库') : tr('模型指纹库已是最新版本'));
      return data;
    } catch (error) {
      status(error.message || tr('模型指纹库检查失败'), true);
      return null;
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function activate(version) {
    if (!version) return false;
    status(tr('正在切换指纹库版本…'));
    try {
      const response = await fetch('/api/admin/model-trace/bank/activate', {
        method: 'POST',
        credentials: 'same-origin',
        headers: await csrfHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ version }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || tr('模型指纹库版本激活失败'));
      if (data.bank) render(data.bank);
      status(tr('已切换模型指纹库版本'));
      return true;
    } catch (error) {
      status(error.message || tr('模型指纹库版本激活失败'), true);
      return false;
    }
  }

  function bind() {
    const root = el('modelTraceBankSettingsSection');
    if (!root || root.dataset.crBound === '1') return;
    root.dataset.crBound = '1';
    el('modelTraceBankSaveBtn')?.addEventListener('click', () => { void save(); });
    el('modelTraceBankCheckBtn')?.addEventListener('click', () => { void checkNow(); });
    root.addEventListener('click', event => {
      const button = event.target.closest?.('[data-model-trace-bank-activate]');
      if (!button) return;
      event.preventDefault();
      void activate(button.dataset.modelTraceBankActivate);
    });
  }

  function init() {
    if (!el('modelTraceBankSettingsSection')) return;
    bind();
    void load();
  }

  window.ModelTraceBankConfig = { load, save, checkNow, activate, render, bind };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
}());
