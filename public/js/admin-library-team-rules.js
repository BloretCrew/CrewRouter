/* Team quota rules & temporary quota bonuses for Team detail. */
(() => {
  'use strict';

  const mounts = new WeakMap();
  const text = value => typeof window.t === 'function' ? window.t(value) : value;
  const element = (tag, content, className) => {
    const node = document.createElement(tag);
    if (content !== undefined) node.textContent = content;
    if (className) node.className = className;
    return node;
  };
  const button = (label, action, variant = 'ghost') => {
    const node = element('button', text(label), 'blora-button tlr-btn');
    node.type = 'button';
    node.dataset.variant = variant;
    node.dataset.size = 'sm';
    node.addEventListener('click', action);
    return node;
  };
  const shanghaiToday = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

  class AdminLibraryTeamRules {
    constructor(host) {
      this.teamId = null;
      this.version = 0;
      this.rules = [];
      this.bonuses = [];
      if (host) this.mount(host);
    }

    static mount(host, teamId) {
      const instance = mounts.get(host) || new AdminLibraryTeamRules(host);
      if (teamId !== undefined) instance.ready = instance.load(teamId);
      return instance;
    }

    mount(host, teamId) {
      if (!host || typeof host.replaceChildren !== 'function') throw new TypeError(t('需要有效的 TEAM 规则容器'));
      if (this.host) this.destroy();
      const previous = mounts.get(host);
      if (previous && previous !== this) previous.destroy();
      this.host = host;
      this.host.classList.add('tlr-section');
      mounts.set(host, this);
      this.build();
      if (teamId !== undefined) this.ready = this.load(teamId);
      return this;
    }

    build() {
      const wrap = element('div', undefined, 'tlr-wrap');

      const ruleHead = element('div', undefined, 'tlr-head');
      ruleHead.append(element('h3', text(t('限额规则')), 'tlr-title'));

      this.status = element('p', undefined, 'tlr-status');
      this.status.setAttribute('role', 'status');
      this.status.setAttribute('aria-live', 'polite');
      this.statusLine = element('div', undefined, 'tlr-status-line');
      this.retry = button(t('重试'), () => this.load(this.teamId), 'secondary');
      this.retry.hidden = true;
      this.statusLine.append(this.status, this.retry);

      this.list = element('div', undefined, 'tlr-list');
      this.form = element('form', undefined, 'tlr-form');
      this.type = element('select', undefined, 'blora-select tlr-input');
      this.type.name = 'rule_type';
      this.type.setAttribute('aria-label', text(t('规则类型')));
      [['requests', t('请求次数')], ['equivalent_requests', t('等效请求数')], ['tokens', t('Token 数量')]].forEach(([value, label]) => {
        const option = element('option', text(label));
        option.value = value;
        this.type.append(option);
      });
      this.type.value = 'requests';
      this.value = element('input', undefined, 'blora-input tlr-input');
      this.value.name = 'rule_value';
      this.value.placeholder = text(t('限额'));
      this.value.setAttribute('aria-label', text(t('限额')));
      this.duration = element('input', undefined, 'blora-input tlr-input');
      this.duration.name = 'duration_hours';
      this.duration.placeholder = text(t('小时数'));
      this.duration.setAttribute('aria-label', text(t('时间窗口（小时）')));
      [this.value, this.duration].forEach(input => {
        input.type = 'number';
        input.step = 'any';
        input.min = '0';
        input.required = true;
      });
      this.addButton = button(t('添加'), () => {}, 'primary');
      this.addButton.type = 'submit';
      this.form.append(this.type, this.value, this.duration, this.addButton);
      this.form.addEventListener('submit', event => {
        event.preventDefault();
        this.add();
      });
      wrap.append(ruleHead, this.statusLine, this.list, this.form);

      wrap.append(element('div', undefined, 'tlr-divider'));

      const bonusHead = element('div', undefined, 'tlr-head');
      bonusHead.append(element('h3', text(t('临时额度福利')), 'tlr-title'));
      this.bonusStateBadge = element('span', undefined, 'tlr-badge');
      bonusHead.append(this.bonusStateBadge);
      const bonusDesc = element('p', text(t('设定日期内限额按倍率放大（含首尾两天），积分页在原进度条下叠加福利进度条。')), 'tlr-desc');

      this.bonusStatus = element('p', undefined, 'tlr-status');
      this.bonusStatus.setAttribute('role', 'status');
      this.bonusStatus.setAttribute('aria-live', 'polite');

      this.bonusList = element('div', undefined, 'tlr-list');
      this.bonusForm = element('form', undefined, 'tlr-bonus-form');
      this.bonusStart = element('input', undefined, 'blora-input tlr-input');
      this.bonusEnd = element('input', undefined, 'blora-input tlr-input');
      this.bonusStart.type = 'date';
      this.bonusEnd.type = 'date';
      this.bonusStart.setAttribute('aria-label', text(t('开始日期')));
      this.bonusEnd.setAttribute('aria-label', text(t('结束日期')));
      this.bonusMultiplier = element('input', undefined, 'blora-input tlr-input');
      this.bonusMultiplier.type = 'number';
      this.bonusMultiplier.min = '0.1';
      this.bonusMultiplier.max = '100';
      this.bonusMultiplier.step = '0.1';
      this.bonusMultiplier.placeholder = text(t('倍率，如 2.5'));
      this.bonusMultiplier.setAttribute('aria-label', text(t('福利倍率')));
      this.bonusAddBtn = button(t('添加福利'), () => {}, 'primary');
      this.bonusAddBtn.type = 'submit';
      this.bonusForm.append(this.bonusStart, this.bonusEnd, this.bonusMultiplier, this.bonusAddBtn);
      this.bonusForm.addEventListener('submit', event => {
        event.preventDefault();
        this.addBonus();
      });

      wrap.append(bonusHead, bonusDesc, this.bonusStatus, this.bonusList, this.bonusForm);
      this.host.replaceChildren(wrap);
      this.setBusy(false);
    }

    isCurrent(version) {
      return this.host && this.version === version && mounts.get(this.host) === this;
    }

    setBusy(busy) {
      this.busy = busy;
      const disabled = busy || !this.teamId || !this.loaded;
      [this.type, this.value, this.duration, this.addButton,
        this.bonusStart, this.bonusEnd, this.bonusMultiplier, this.bonusAddBtn].forEach(node => { node.disabled = disabled; });
      this.retry.disabled = busy;
      this.list.querySelectorAll('button').forEach(node => { node.disabled = disabled; });
      this.bonusList.querySelectorAll('button').forEach(node => { node.disabled = disabled; });
      this.host.setAttribute('aria-busy', String(busy));
    }

    async request(url, options = {}) {
      const response = await fetch(url, { credentials: 'same-origin', ...options });
      const data = await response.json();
      if (!response.ok) throw new Error(data?.error || text(t('请求失败，请重试')));
      return data;
    }

    endpoint() {
      return `/api/admin/teams/${encodeURIComponent(this.teamId)}/rules`;
    }

    bonusEndpoint() {
      return `/api/admin/teams/${encodeURIComponent(this.teamId)}/bonuses`;
    }

    async load(teamId) {
      if (!this.host) throw new Error(t('请先 mount TEAM 规则容器'));
      const nextId = teamId == null ? null : String(teamId);
      const switched = this.teamId !== nextId;
      this.teamId = nextId;
      const version = ++this.version;
      this.controller?.abort();
      this.controller = new AbortController();
      this.loaded = false;
      this.rules = [];
      this.bonuses = [];
      this.list.replaceChildren();
      this.bonusList.replaceChildren();
      if (switched) {
        this.type.value = 'requests';
        this.value.value = '';
        this.duration.value = '';
        this.bonusStart.value = '';
        this.bonusEnd.value = '';
        this.bonusMultiplier.value = '';
      }
      this.retry.hidden = true;
      if (!nextId) {
        this.status.textContent = text(t('请选择 TEAM'));
        this.bonusStatus.textContent = '';
        this.setBusy(false);
        return false;
      }
      this.status.textContent = text(t('正在加载…'));
      this.bonusStatus.textContent = '';
      this.setBusy(true);
      try {
        const [rules, bonuses] = await Promise.all([
          this.request(this.endpoint(), { signal: this.controller.signal }),
          this.request(this.bonusEndpoint(), { signal: this.controller.signal }),
        ]);
        if (!this.isCurrent(version)) return false;
        if (!Array.isArray(rules)) throw new Error(text(t('规则响应无效，请重试')));
        this.rules = rules;
        this.bonuses = Array.isArray(bonuses) ? bonuses : [];
        this.loaded = true;
        this.renderRules();
        this.renderBonuses();
        this.status.textContent = '';
        return true;
      } catch (error) {
        if (!this.isCurrent(version) || error?.name === 'AbortError') return false;
        this.status.textContent = error.message || text(t('加载失败，请重试'));
        this.retry.hidden = false;
        return false;
      } finally {
        if (this.isCurrent(version)) this.setBusy(false);
      }
    }

    renderRules() {
      this.list.replaceChildren();
      if (!this.rules.length) {
        this.list.append(element('p', text(t('暂无限额规则')), 'tlr-empty'));
        return;
      }
      this.rules.forEach(rule => {
        const row = element('div', undefined, 'tlr-row');
        const label = rule.rule_type === 'requests' ? text(t('请求次数'))
          : rule.rule_type === 'equivalent_requests' ? text(t('等效请求数'))
            : text(t('Token 数量'));
        const main = element('div', undefined, 'tlr-row-main');
        main.append(element('span', `${label} · ${rule.rule_value} / ${rule.duration_hours} ${text(t('小时'))}`, 'tlr-row-title'));
        if (rule.description) main.append(element('span', String(rule.description), 'tlr-row-sub'));
        row.append(main, button(t('删除'), () => this.remove(rule), 'ghost'));
        this.list.append(row);
      });
    }

    renderBonuses() {
      this.bonusList.replaceChildren();
      const today = shanghaiToday();
      const active = this.bonuses.filter(b => b.multiplier > 1 && b.start_date <= today && today <= b.end_date);
      if (active.length) {
        const maxM = Math.max(...active.map(b => Number(b.multiplier) || 1));
        this.bonusStateBadge.textContent = `${text(t('生效中'))} ×${maxM}`;
        this.bonusStateBadge.dataset.active = 'true';
        this.bonusStateBadge.hidden = false;
      } else {
        this.bonusStateBadge.hidden = true;
      }
      if (!this.bonuses.length) {
        this.bonusList.append(element('p', text(t('暂无临时福利')), 'tlr-empty'));
        return;
      }
      this.bonuses.forEach(item => {
        const row = element('div', undefined, 'tlr-row');
        const main = element('div', undefined, 'tlr-row-main');
        main.append(element('span', `${item.start_date} ~ ${item.end_date}  ×${item.multiplier}`, 'tlr-row-title'));
        row.append(main);
        const stateLabel = item.end_date < today ? text(t('已结束'))
          : item.start_date > today ? text(t('未开始')) : '';
        if (stateLabel) {
          const tag = element('span', stateLabel, 'tlr-state');
          row.append(tag);
        }
        row.append(button(t('移除'), () => this.removeBonus(item), 'ghost'));
        this.bonusList.append(row);
      });
    }

    async add() {
      if (this.busy || !this.loaded || !this.teamId) return false;
      const payload = {
        rule_type: this.type.value,
        rule_value: Number(this.value.value),
        duration_hours: Number(this.duration.value)
      };
      if (!['requests', 'equivalent_requests', 'tokens'].includes(payload.rule_type) ||
          !Number.isFinite(payload.rule_value) || payload.rule_value <= 0 ||
          !Number.isFinite(payload.duration_hours) || payload.duration_hours <= 0) {
        this.status.textContent = text(t('请输入有效的规则类型、限额和时间窗口'));
        return false;
      }
      const version = this.version;
      this.setBusy(true);
      try {
        const rule = await this.request(this.endpoint(), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
        });
        if (!this.isCurrent(version)) return false;
        if (!rule?.id) throw new Error(text(t('规则响应无效，请重试加载')));
        this.rules.push(rule);
        this.renderRules();
        this.value.value = '';
        this.duration.value = '';
        this.status.textContent = '';
        return true;
      } catch (error) {
        if (this.isCurrent(version)) this.status.textContent = error.message || text(t('添加失败，请重试'));
        return false;
      } finally {
        if (this.isCurrent(version)) this.setBusy(false);
      }
    }

    async remove(rule) {
      if (this.busy || !this.loaded || !this.teamId) return false;
      const version = this.version;
      this.setBusy(true);
      try {
        const confirmed = await Dialog.confirm(text(t('删除限额规则')), text(t('确定删除此限额规则吗？')), { confirmText: text(t('删除')), danger: true });
        if (!this.isCurrent(version) || !confirmed) return false;
        const result = await this.request(`${this.endpoint()}/${encodeURIComponent(rule.id)}`, { method: 'DELETE' });
        if (!this.isCurrent(version)) return false;
        if (result?.success !== true) throw new Error(text(t('删除失败，请重试')));
        this.rules = this.rules.filter(item => item.id !== rule.id);
        this.renderRules();
        this.status.textContent = '';
        return true;
      } catch (error) {
        if (this.isCurrent(version)) this.status.textContent = error.message || text(t('删除失败，请重试'));
        return false;
      } finally {
        if (this.isCurrent(version)) this.setBusy(false);
      }
    }

    async saveBonuses(next) {
      const version = this.version;
      this.bonusStatus.textContent = '';
      this.setBusy(true);
      try {
        const saved = await this.request(this.bonusEndpoint(), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ quota_bonuses: next }),
        });
        if (!this.isCurrent(version)) return false;
        this.bonuses = Array.isArray(saved) ? saved : next;
        this.renderBonuses();
        return true;
      } catch (error) {
        if (this.isCurrent(version)) this.bonusStatus.textContent = error.message || text(t('保存失败，请重试'));
        return false;
      } finally {
        if (this.isCurrent(version)) this.setBusy(false);
      }
    }

    async addBonus() {
      if (this.busy || !this.loaded || !this.teamId) return false;
      const start_date = this.bonusStart.value;
      const end_date = this.bonusEnd.value;
      const multiplier = Number(this.bonusMultiplier.value);
      if (!start_date || !end_date || start_date > end_date) {
        this.bonusStatus.textContent = text(t('请选择有效的开始与结束日期'));
        return false;
      }
      if (!Number.isFinite(multiplier) || multiplier <= 0 || multiplier > 100) {
        this.bonusStatus.textContent = text(t('福利倍率需大于 0 且不超过 100'));
        return false;
      }
      const next = [...this.bonuses, { start_date, end_date, multiplier: Math.round(multiplier * 10000) / 10000 }]
        .sort((a, b) => a.start_date.localeCompare(b.start_date));
      const ok = await this.saveBonuses(next);
      if (ok) {
        this.bonusMultiplier.value = '';
      }
      return ok;
    }

    async removeBonus(item) {
      if (this.busy || !this.loaded || !this.teamId) return false;
      const next = this.bonuses.filter(b => b.id !== item.id);
      return this.saveBonuses(next);
    }

    destroy() {
      ++this.version;
      this.controller?.abort();
      if (this.host && mounts.get(this.host) === this) {
        mounts.delete(this.host);
        this.host.replaceChildren();
      }
      this.host = null;
      this.teamId = null;
      this.loaded = false;
    }
  }

  window.AdminLibraryTeamRules = AdminLibraryTeamRules;
})();
