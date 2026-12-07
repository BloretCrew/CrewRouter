'use strict';

/**
 * 团队版策略管理页面控制器。
 * 由 AdminApp 在进入 adminPolicies 页面时惰性实例化。
 */
class AdminPoliciesApp {
  constructor(host) {
    this.host = host;
    this.mounted = false;
    this.root = null;
    this.tab = 'overview';
    this._teams = [];
    this._users = [];
    this._members = [];
    this._settings = null;
    this._filters = { q: '', scope_type: '', effect: '', enabled: '', category: '', group_id: '', tag: '' };
    this._policyPage = 1;
    this._policyPageSize = 50;
    this._selectedPolicies = new Set();
    this._groups = [];
    this._tags = [];
    this._hitFilters = { request_source: '', decision: '', range: '24h', q: '' };
    this._memberFilters = { q: '', status: '' };
    this._selectedMembers = new Set();
  }

  t(key) {
    return this.host?.t ? this.host.t(key) : (window.I18N?.t ? window.I18N.t(key) : key);
  }

  esc(text) {
    return String(text == null ? '' : text).replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  fmt(value) {
    if (!value) return '-';
    return window.CRTime ? window.CRTime.formatTimeHtml(value) : this.esc(new Date(value).toLocaleString());
  }

  toast(message, type = 'success') {
    if (this.host?.showToast) this.host.showToast(message, type);
    else if (window.CrewRouterLiquid?.toast) window.CrewRouterLiquid.toast(message, type);
    else console.log(`[policy] ${type}: ${message}`);
  }

  async _request(url, options = {}) {
    const csrf = await fetch('/api/csrf-token', { credentials: 'same-origin' })
      .then(r => (r.ok ? r.json() : {}))
      .catch(() => ({}));
    const headers = { ...(options.headers || {}) };
    if (csrf.token) headers['X-CSRF-Token'] = csrf.token;
    const response = await fetch(url, { credentials: 'same-origin', ...options, headers });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `${t('请求失败（')}${response.status}）`);
    return data;
  }

  isReadOnly() {
    return this.host?._policyReadOnly === true;
  }

  _applyReadOnly() {
    if (!this.isReadOnly() || !this.root) return;
    this.root.querySelectorAll('button').forEach(button => {
      const text = (button.textContent || '').trim();
      if (!text) return;
      if (/查看|导出|测试|刷新|关闭|取消|登录事件|下载审计报告/.test(text)) return;
      if (/新建|创建|编辑|删除|发布|停用|启用|复制|撤销|通过|驳回|暂停|恢复|豁免|导入|扫描|保存|紧急|回滚|设置/.test(text)) {
        button.style.display = 'none';
      }
    });
  }

  async mount(root) {
    if (!root) return;
    this.root = root;
    if (!this.mounted) {
      this.mounted = true;
      this._bindTabs();
      if (this.isReadOnly() && typeof MutationObserver !== 'undefined') {
        this._readOnlyObserver = new MutationObserver(() => this._applyReadOnly());
        this._readOnlyObserver.observe(root, { childList: true, subtree: true });
      }
      await Promise.all([this.loadTeams(), this.loadUsers()]).catch(() => {});
      await this.loadOverview();
      this._applyReadOnly();
    }
  }

  onHide() {
    // 当前无轮询；保留钩子。
  }

  _bindTabs() {
    const tabs = this.root?.querySelector('#policyTabs');
    if (!tabs || tabs.dataset.bound) return;
    tabs.dataset.bound = '1';
    tabs.addEventListener('blora-change', event => {
      const value = event.detail?.value || tabs.getAttribute('value') || 'overview';
      this.switchTab(value);
    });
    const initial = tabs.getAttribute('value') || 'overview';
    this.switchTab(initial);
  }

  async switchTab(tab) {
    this.tab = tab;
    const tabs = this.root?.querySelector('#policyTabs');
    if (tabs && tabs.getAttribute('value') !== tab) tabs.setAttribute('value', tab);
    if (tab === 'overview') await this.loadOverview();
    if (tab === 'policies') await this.loadPolicies();
    if (tab === 'members') await this.loadMembers();
    if (tab === 'clients') await this.loadClients();
    if (tab === 'hits') await this.loadHits();
    if (tab === 'exemptions') await this.loadExemptions();
    if (tab === 'approvals') await this.loadApprovals();
    if (tab === 'analytics') await this.loadAnalytics();
    if (tab === 'settings') await this.loadSettings();
  }

  pane(id) {
    return this.root?.querySelector(`#policy${id}Pane`);
  }

  loading(el, text = t('加载中...')) {
    if (el) el.innerHTML = `<p class="policy-loading">${this.esc(this.t(text))}</p>`;
  }

  error(el, error) {
    if (el) el.innerHTML = `<p class="policy-error">${this.esc(error.message || String(error))}</p>`;
  }
}

window.AdminPoliciesApp = AdminPoliciesApp;
