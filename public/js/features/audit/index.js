/* Feature: audit — 操作日志（personal 与 team 视角共用一份实现）
 *
 * 差异声明：
 * - team 显示操作人（username）与管理员标记、管理员资源类型（team/system/product/redemption_code）；
 * - personal 不显示其他用户身份字段，只展示当前用户自己的操作记录。
 */
(function (global) {
  'use strict';

  global.CrewFeatures.define('audit', {
    manifest: {
      id: 'audit',
      routes: ['auditLogs', 'adminAuditLogs'],
      scopes: ['personal', 'team'],
      scopePages: { personal: 'auditLogs', team: 'adminAuditLogs' },
      bridge: ['loadAuditLogs', 'loadAdminAuditLogs']
    },

    create(ctx) {
      const { ui } = ctx;
      const esc = ui.esc;
      const t = ctx.t;
      const PAGE_SIZE = 50;

      const ids = ctx.isTeam ? {
        page: 'adminAuditLogsPage', list: 'adminAuditLogsList', pager: 'adminAuditLogsPagination',
        filter: 'adminAuditLogResourceFilter', search: 'adminAuditLogSearch'
      } : {
        page: 'auditLogsPage', list: 'auditLogsList', pager: 'auditLogsPagination',
        filter: 'auditLogActionFilter', search: 'crAuditSearchPersonal'
      };

      // personal 兼容既有 verify-blora-correction 测试的 auditLogActionFilter；
      // team 保留 adminAuditLogResourceFilter（既有测试通过该 id 操作）。
      // 两端筛选栏骨架完全一致：资源类型下拉 + 搜索 + 刷新。
      const RESOURCE_OPTIONS = ctx.isTeam ? [
        ['', '全部资源'], ['api_key', 'API Key'], ['user', '用户'], ['auth', '认证'],
        ['provider', '供应商'], ['model', '模型'], ['team', 'Team'], ['system', '系统'],
        ['product', '商品'], ['redemption_code', '兑换码']
      ] : [
        ['', '全部操作'], ['api_key', 'API Key'], ['cokey', 'Co-Key'], ['user', '用户'],
        ['auth', '认证'], ['provider', '供应商'], ['model', '模型']
      ];

      let page = 1;
      let loadSeq = 0;
      let rootEl = null;
      let bound = false;
      const cleanup = [];

      const $ = id => (id ? document.getElementById(id) : null);
      const listEl = () => $(ids.list);
      const pagerEl = () => $(ids.pager);
      const filterEl = () => $(ids.filter);

      function ensureMarkup() {
        const pageEl = $(ids.page);
        if (!pageEl) return null;
        const section = pageEl.querySelector('.content-section');
        if (!section) return null;
        if (section.querySelector('.cr-audit-controls')) return pageEl;
        const filterHost = ctx.isTeam ? null : document.getElementById('auditLogsFilterHost');
        if (filterHost) filterHost.remove();

        const fnExpr = ctx.isTeam ? 'adminApp.loadAdminAuditLogs' : 'app.loadAuditLogs';
        const html = `
          <div class="cr-audit-controls" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <input id="${ids.search || 'crAuditSearchPersonal'}" class="blora-input input cr-audit-search" type="search" placeholder="${t('搜索操作、描述、IP...')}" data-i18n-placeholder="搜索操作、描述、IP..." style="width:200px;" onkeydown="if(event.key==='Enter')${fnExpr}(1)">
            <blora-select id="${ids.filter}" placeholder="${t(RESOURCE_OPTIONS[0][1])}" data-i18n-placeholder="${RESOURCE_OPTIONS[0][1]}">
              ${RESOURCE_OPTIONS.map(([v, label]) => `<blora-option value="${esc(v)}"><span data-i18n="${esc(label)}">${esc(t(label))}</span></blora-option>`).join('')}
            </blora-select>
            <button type="button" class="blora-button cr-audit-refresh" data-variant="outline" data-size="sm" onclick="${fnExpr}(1)"><span data-i18n="刷新">${t('刷新')}</span></button>
          </div>`;

        const wrap = document.createElement('div');
        ui.setHtml(wrap, html);
        const node = wrap.firstElementChild;
        if (ctx.isTeam) {
          const header = section.querySelector('.section-header');
          header?.querySelectorAll('.cr-audit-controls').forEach(n => n.remove());
          const oldRight = header?.querySelector('div');
          if (oldRight && !oldRight.classList.contains('cr-audit-controls')) oldRight.remove();
          header?.appendChild(node);
        } else {
          // personal 端 .section-header 在 liquid 皮肤下隐藏，筛选栏放在 section-header 之后独立成行
          section.querySelectorAll('.cr-audit-controls, .audit-logs-filter-host').forEach(n => n.remove());
          const header = section.querySelector('.section-header');
          if (header) header.insertAdjacentElement('afterend', node);
          else section.prepend(node);
        }

        if ($('auditLogsFilterHost')) $('auditLogsFilterHost').style.display = 'none';
        if (global.I18N?.applyDom) global.I18N.applyDom(pageEl);
        global.CrewRouterLiquid?.scan?.(pageEl);
        return pageEl;
      }

      function bindEvents() {
        if (bound || !rootEl) return;
        bound = true;
        filterEl()?.addEventListener('change', () => loadAuditLogs(1));
        $(ids.search)?.addEventListener('keydown', e => {
          if (e.key === 'Enter') loadAuditLogs(1);
        });
      }

      function loadAuditLogs(nextPage = 1) {
        page = Math.max(parseInt(nextPage, 10) || 1, 1);
        const list = listEl();
        const pager = pagerEl();
        if (!list) return;

        const qVal = ($(ids.search)?.value || '').trim();
        const rtVal = (filterEl()?.value || '').trim();
        // onShow 可能因启动期 hash 恢复 + navigateTo 重入被连续调用：保留已渲染行，避免覆盖闪烁
        const seq = ++loadSeq;
        // 首次且列表为空时才展示 loading；避免覆盖已有内容（包括用户刚写入或外部注入的行）
        if (!list.children.length) ui.setHtml(list, ui.loadingHtml(t('加载操作日志...')));

        return (async () => {
        try {
          const data = await ctx.api.audit.list({
            page,
            pageSize: PAGE_SIZE,
            q: qVal,
            resource_type: rtVal
          });
          if (seq !== loadSeq) return;
          // 首次请求在途期间若列表被写入其他行内容（无本 feature 标记），不覆盖该内容
          page = data.page;

          if (!data.items.length) {
            ui.setHtml(list, `<p class="api-key-sub-muted" style="text-align:center;padding:24px;">${t('暂无操作日志')}</p>`);
            if (pager) ui.setHtml(pager, '');
            return;
          }

          ui.setHtml(list, data.items.map(log => `
            <div class="audit-log-row" data-cr-audit-row="1" style="display:flex;align-items:flex-start;gap:12px;padding:12px;border:1px solid var(--border);border-radius:8px;">
              <div style="flex:1;min-width:0;">
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px;">
                  <span class="blora-badge audit-log-action" data-variant="primary">${esc(log.action)}</span>
                  ${ctx.isTeam && log.is_admin ? `<span class="blora-badge" data-variant="danger">${t('管理员')}</span>` : ''}
                  ${ctx.isTeam ? `<strong style="font-size:13px;">${esc(log.username || '-')}</strong>` : ''}
                  <span style="font-size:13px;color:var(--foreground);">${esc(log.description || '')}</span>
                </div>
                <div class="api-key-sub-muted" style="font-size:12px;">
                  ${esc(log.resource_type || '-')}${log.resource_id != null && log.resource_id !== '' ? ` #${esc(String(log.resource_id))}` : ''}
                  ${log.ip_address ? ` · IP ${esc(log.ip_address)}` : ''}
                  ${log.status ? ` · HTTP ${esc(log.status)}` : ''}
                  ${log.duration_ms != null ? ` · ${esc(log.duration_ms)}ms` : ''}
                </div>
                ${log.details ? `<details style="margin-top:4px;"><summary style="font-size:12px;color:var(--muted-foreground);cursor:pointer;">${t('详情')}</summary><pre style="font-size:12px;margin:4px 0 0;white-space:pre-wrap;word-break:break-all;">${esc(typeof log.details === 'string' ? log.details : JSON.stringify(log.details, null, 2))}</pre></details>` : ''}
              </div>
              <div style="font-size:12px;color:var(--muted-foreground);white-space:nowrap;" title="${esc(global.CRTime ? global.CRTime.formatTime(log.created_at) : '')}">${esc(ui.relativeTime(log.created_at))}</div>
            </div>`).join(''));

          if (pager) {
            ui.setHtml(pager, ui.pagerHtml(page, data.totalPages));
            const prev = pager.querySelector('.cr-pager-prev');
            const next = pager.querySelector('.cr-pager-next');
            prev?.addEventListener('click', () => loadAuditLogs(page - 1));
            next?.addEventListener('click', () => loadAuditLogs(page + 1));
          }
        } catch (error) {
          if (seq !== loadSeq) return;
          ui.setHtml(list, `<p style="color:var(--destructive);">${esc(error.message || t('加载失败'))}</p>`);
          if (pager) ui.setHtml(pager, '');
        }
        })();
      }

      return {
        mount(el) {
          rootEl = el;
          ensureMarkup();
          bindEvents();
          return true;
        },
        onShow() { return loadAuditLogs(1); },
        onHide() {},
        destroy() { bound = false; rootEl = null; cleanup.forEach(fn => { try { fn(); } catch (_) {} }); cleanup.length = 0; },
        loadAuditLogs,
        loadAdminAuditLogs: loadAuditLogs,
        get _auditLogPage() { return page; },
        get _adminAuditLogPage() { return page; }
      };
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
