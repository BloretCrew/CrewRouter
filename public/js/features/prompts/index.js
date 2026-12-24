/* Feature: prompts — 自定义提示词收集记录（personal 与 team 视角共用一份实现）
 *
 * 范围说明：本 feature 只负责「历史自定义提示词列表 + 详情」。
 * 用户控制台的「注入提示词」编辑管理保留在个人端 prompts.js 中（属个人 Key 配置，非团队视角）。
 */
(function (global) {
  'use strict';

  const uid = (ctx, key) => `crFeat-${ctx.scope}-${ctx.featureId}-${key}`;
  const SOURCES = [
    ['', '全部客户端'], ['grok', 'Grok'], ['codex', 'Codex'], ['claude_code', 'Claude Code'],
    ['opencode', 'OpenCode'], ['qwen_code', 'Qwen Code'], ['hermes', 'Hermes'],
    ['openclaw', 'OpenClaw'], ['deepseek_harness', 'DeepSeek'], ['unknown', '未知/其他']
  ];

  global.CrewFeatures.define('prompts', {
    manifest: {
      id: 'prompts',
      routes: ['prompts', 'adminPrompts'],
      scopes: ['personal', 'team'],
      scopePages: { personal: 'prompts', team: 'adminPrompts' },
      bridge: [
        'loadCustomPrompts', 'loadAdminCustomPrompts', 'clearPromptFilters', 'clearAdminPromptFilters',
        'showCustomPromptDetail', 'showAdminPromptDetail', 'setAdminPromptDetailPage',
        'setPromptDetailPage', 'copyPromptContent', 'copyAdminPromptContent'
      ],
      bridgeProps: ['promptPage']
    },

    create(ctx) {
      const { ui } = ctx;
      const esc = ui.esc;
      const t = ctx.t;
      const PAGE_SIZE = 20;
      // 作用域内 id 前缀：personal 沿用历史 id，team 沿用 admin 前缀
      const idMap = ctx.isTeam ? {
        page: 'adminPromptsPage', search: 'adminPromptSearchInput', source: 'adminPromptSourceFilter',
        sort: 'adminPromptSortSelect', count: 'adminPromptCount', list: 'adminPromptsList',
        prev: 'adminPromptPrevBtn', pageInfo: 'adminPromptPageInfo', next: 'adminPromptNextBtn',
        modal: 'adminPromptDetailModal', body: 'adminPromptDetailBody', title: 'adminPromptDetailTitle'
      } : {
        page: 'promptsPage', search: 'promptSearchInput', source: 'promptSourceFilter',
        sort: 'promptSortSelect', count: 'promptCount', list: 'promptsList',
        prev: 'promptPrevBtn', pageInfo: 'promptPageInfo', next: 'promptNextBtn',
        modal: 'promptDetailModal', body: 'promptDetailContent', title: 'promptDetailTitle'
      };

      let rootEl = null;
      let page = 1;
      let totalPages = 1;
      let cache = [];
      let loadSeq = 0;
      let detailPage = 0;
      let bound = false;

      const $ = key => document.getElementById(idMap[key]);

      // 把两端各自 HTML 中的自定义提示词区块替换为同一份骨架（保留 scope 的 id 与样式钩子）
      function ensureMarkup() {
        const pageEl = $( 'page' );
        if (!pageEl) return null;
        const target = ctx.isTeam
          ? pageEl.querySelector('.content-section')
          : pageEl.querySelectorAll('.content-section')[1];
        if (!target) return null;
        // 幂等：骨架只构建一次，避免重复进入页面时重置用户已选筛选条件
        if (target.dataset.crPromptsBuilt === ctx.scope) return target;

        const selectOptions = (items, currentValue) => items.map(([v, label]) =>
          `<blora-option value="${esc(v)}"${v === currentValue ? ' selected' : ''}><span data-i18n="${esc(label)}">${esc(t(label))}</span></blora-option>`
        ).join('');
        const prevLabel = '上一页', nextLabel = '下一页';

        // personal 端缺少「查询」按钮（历史如此），统一补齐查询按钮
        const markup = `
          <div class="section-header">
            ${ctx.isTeam
              ? `<h2><span data-i18n="提示词">${t('提示词')}</span></h2><p style="font-size:13px;color:var(--muted-foreground);margin:8px 0 0;"><span data-i18n="历史收集到的自定义提示词文件，相同内容自动合并显示">${t('历史收集到的自定义提示词文件，相同内容自动合并显示')}</span></p>`
              : `<div><h2><span data-i18n="提示词">${t('提示词')}</span></h2><p style="font-size:13px;color:var(--muted-foreground);margin:0;"><span data-i18n="历史收集到的自定义提示词文件，相同内容自动合并显示">${t('历史收集到的自定义提示词文件，相同内容自动合并显示')}</span></p></div>`}
          </div>
          <div class="admin-filter-bar cr-prompt-filters" style="margin-bottom:16px;">
            <input type="search" id="${idMap.search}" class="blora-input input" placeholder="${t('搜索文件名或内容...')}" data-i18n-placeholder="搜索文件名或内容...">
            <blora-select id="${idMap.source}" placeholder="${t('全部客户端')}" data-i18n-placeholder="全部客户端" title="${t('客户端来源')}" data-i18n-title="客户端来源">${selectOptions(SOURCES, '')}</blora-select>
            <blora-select id="${idMap.sort}" value="count" placeholder="${t('按出现次数排序')}" data-i18n-placeholder="按出现次数排序">
              <blora-option value="count" selected><span data-i18n="按出现次数排序">${t('按出现次数排序')}</span></blora-option>
              <blora-option value="last_seen"><span data-i18n="按最近出现排序">${t('按最近出现排序')}</span></blora-option>
              <blora-option value="first_seen"><span data-i18n="按首次出现排序">${t('按首次出现排序')}</span></blora-option>
            </blora-select>
            <button type="button" class="blora-button cr-prompt-query" data-variant="primary" data-size="sm" onclick="${ctx.isTeam ? 'adminApp.loadAdminCustomPrompts' : 'app.loadCustomPrompts'}(1)"><span data-i18n="查询">${t('查询')}</span></button>
            <button type="button" class="blora-button cr-prompt-clear" data-variant="outline" data-size="sm" onclick="${ctx.isTeam ? 'adminApp.clearAdminPromptFilters' : 'app.clearPromptFilters'}()"><span data-i18n="清除">${t('清除')}</span></button>
            <span id="${idMap.count}" class="filter-info"></span>
          </div>
          <div id="${idMap.list}" class="models-table"></div>
          <div class="prompt-pager" style="display:flex;justify-content:center;align-items:center;gap:8px;margin-top:16px;">
            <button type="button" id="${idMap.prev}" class="blora-button" data-variant="outline" data-size="sm" disabled><span data-i18n="${prevLabel}">${t(prevLabel)}</span></button>
            <span id="${idMap.pageInfo}" style="padding:8px 12px;color:var(--muted-foreground);"></span>
            <button type="button" id="${idMap.next}" class="blora-button" data-variant="outline" data-size="sm" disabled><span data-i18n="${nextLabel}">${t(nextLabel)}</span></button>
          </div>`;
        ui.setHtml(target, markup);
        target.dataset.crPromptsBuilt = ctx.scope;
        if (global.I18N?.applyDom) global.I18N.applyDom(target);
        global.CrewRouterLiquid?.scan?.(target);
        return target;
      }

      function bindEvents() {
        if (bound || !rootEl) return;
        bound = true;
        const on = (key, event, fn) => $(key)?.addEventListener(event, fn);
        on('search', 'keydown', e => { if (e.key === 'Enter') loadCustomPrompts(1); });
        on('source', 'change', () => loadCustomPrompts(1));
        on('sort', 'change', () => loadCustomPrompts(1));
        on('prev', 'click', () => loadCustomPrompts(page - 1));
        on('next', 'click', () => loadCustomPrompts(page + 1));
        // 详情弹窗关闭按钮清理 active class（与宿主 closeModals 并行兼容）
        $( 'modal' )?.addEventListener('close', () => {
          detailPage = 0;
        });
      }

      async function loadCustomPrompts(nextPage = 1) {
        page = Math.max(parseInt(nextPage, 10) || 1, 1);
        const seq = ++loadSeq;
        const listEl = $('list');
        if (!listEl) return;
        ui.setHtml(listEl, ui.loadingHtml(t('加载提示词...')));

        try {
          const data = await ctx.api.prompts.list({
            page,
            pageSize: PAGE_SIZE,
            search: ($('search')?.value || '').trim(),
            source: ($('source')?.value || '').trim(),
            sort: ($('sort')?.value || 'count').trim()
          });
          if (seq !== loadSeq) return;
          totalPages = data.totalPages;
          page = data.page;
          cache = data.items;

          const countEl = $('count');
          if (countEl) countEl.textContent = `${t('共')}${data.total}${t('条去重结果')}`;
          const infoEl = $('pageInfo');
          if (infoEl) infoEl.textContent = `${t('第')}${data.page} / ${data.totalPages}${t('页')}`;
          if ($('prev')) $('prev').disabled = data.page <= 1;
          if ($('next')) $('next').disabled = data.page >= data.totalPages;

          if (!data.items.length) {
            ui.setHtml(listEl, `<p style="text-align:center;color:var(--muted-foreground);padding:40px;">${t('暂无提示词记录')}</p>`);
            return;
          }

          const showUserCount = ctx.isTeam;
          const time = v => (global.CRTime ? global.CRTime.formatTime(v) : String(v || '-'));
          ui.setHtml(listEl, `
            <table>
              <thead>
                <tr>
                  <th>${t('文件名')}</th>
                  <th>${t('来源')}</th>
                  <th>${t('字符数')}</th>
                  <th>${t('出现次数')}</th>
                  ${showUserCount ? `<th>${t('关联用户')}</th>` : ''}
                  <th>${t('首次出现')}</th>
                  <th>${t('最近出现')}</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                ${data.items.map((item, idx) => `
                  <tr style="cursor:pointer;" data-prompt-idx="${idx}" title="${t('点击查看详情')}">
                    <td class="cell-clip" style="max-width:280px;">
                      <div style="font-weight:500;display:flex;align-items:center;gap:6px;"><span data-fluent-icon="document-16-regular" data-fluent-size="16" aria-hidden="true"></span> ${esc(item.file || t('(未知文件)'))}${item.truncated ? `<span style="font-size:11px;color:var(--muted-foreground);">(${t('截断存储')})</span>` : ''}</div>
                      <div style="font-size:11px;color:var(--muted-foreground);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(item.preview || '')}</div>
                    </td>
                    <td>${ui.sourceBadge(item.source)}</td>
                    <td style="white-space:nowrap;font-variant-numeric:tabular-nums;">${(parseInt(item.chars, 10) || 0).toLocaleString()}</td>
                    <td style="white-space:nowrap;font-variant-numeric:tabular-nums;">${(parseInt(item.occurrence_count, 10) || 0).toLocaleString()}</td>
                    ${showUserCount ? `<td style="white-space:nowrap;font-variant-numeric:tabular-nums;">${(parseInt(item.user_count, 10) || 0).toLocaleString()}</td>` : ''}
                    <td style="white-space:nowrap;font-size:12px;">${esc(time(item.first_seen))}</td>
                    <td style="white-space:nowrap;font-size:12px;">${esc(time(item.last_seen))}</td>
                    <td class="cell-actions"><button type="button" class="blora-button" data-prompt-view-idx="${idx}" data-variant="secondary" data-size="sm">${t('查看内容')}</button></td>
                  </tr>`).join('')}
              </tbody>
            </table>`);

          listEl.querySelectorAll('tr[data-prompt-idx]').forEach(tr => {
            tr.addEventListener('click', e => {
              if (e.target.closest('button')) return;
              const item = cache[parseInt(tr.getAttribute('data-prompt-idx'), 10)];
              if (item) showPromptDetail(item.fingerprint);
            });
          });
          listEl.querySelectorAll('button[data-prompt-view-idx]').forEach(btn => {
            btn.addEventListener('click', e => {
              e.stopPropagation();
              const item = cache[parseInt(btn.getAttribute('data-prompt-view-idx'), 10)];
              if (item) showPromptDetail(item.fingerprint);
            });
          });
        } catch (error) {
          if (seq !== loadSeq) return;
          ui.setHtml(listEl, `<p style="text-align:center;color:var(--destructive);padding:40px;">${esc(error.message || t('加载失败'))}</p>`);
        }
      }

      function clearPromptFilters() {
        if ($('search')) $('search').value = '';
        if ($('source')) $('source').value = '';
        if ($('sort')) $('sort').value = 'count';
        return loadCustomPrompts(1);
      }

      async function showPromptDetail(fingerprint) {
        const modal = $('modal');
        const body = $('body');
        if (!modal || !body) return;
        ui.setHtml(body, ui.loadingHtml(t('加载详情...')));
        ui.openDialog(modal);
        const pagePrefix = `crPrompt${ctx.isTeam ? 'Admin' : ''}Page`;

        try {
          const data = await ctx.api.prompts.detail(fingerprint);
          if (modal._crPromptFp && modal._crPromptFp !== fingerprint) return;
          modal._crPromptFp = fingerprint;

          if ($('title')) $('title').textContent = `${t('提示词详情')} · ${data.file || t('(未知文件)')}`;

          const fmtTime = v => (v ? (global.CRTime ? global.CRTime.formatTime(v) : String(v)) : '-');
          const rows = [
            [t('文件名'), esc(data.file || t('(未知文件)'))],
            [t('客户端'), ui.sourceBadge(data.source)],
            [t('字符数'), (parseInt(data.chars, 10) || 0).toLocaleString()],
            [t('出现次数'), `${(parseInt(data.occurrence_count, 10) || 0).toLocaleString()}${data.truncated ? ` <span style="font-size:11px;color:var(--muted-foreground);">(${t('截断存储')})</span>` : ''}`],
            ...(ctx.isTeam ? [[t('关联用户'), (parseInt(data.user_count, 10) || 0).toLocaleString()]] : []),
            [t('注入位置'), (data.positions || []).length ? esc(data.positions.join(', ')) : '-'],
            [t('首次出现'), esc(fmtTime(data.first_seen))],
            [t('最近出现'), esc(fmtTime(data.last_seen))]
          ];

          const refs = Array.isArray(data.recent_refs) ? data.recent_refs : [];
          const overviewHtml = rows.map(([label, value]) => `
            <div class="prompt-detail-row"><span class="prompt-detail-label">${label}</span><span class="prompt-detail-value">${value}</span></div>
          `).join('');
          const refCols = [
            { cls: 'prompt-ref-id', label: t('记录 ID'), render: r => `<code>${esc(String(r.record_id))}</code>` },
            { cls: 'prompt-ref-time', label: t('时间'), render: r => esc(fmtTime(r.created_at)) },
            ...(ctx.isTeam ? [{ cls: 'prompt-ref-user', label: t('用户'), render: r => esc(r.username || String(r.user_id ?? '-')) }] : []),
            { cls: 'prompt-ref-model', label: t('模型'), render: r => ui.modelHtml(r) },
            { cls: 'prompt-ref-source', label: t('客户端'), render: r => ui.sourceBadge(r.request_source) }
          ];
          const refsHtml = refs.length ? `
            <h4 class="prompt-refs-heading">${t('最近引用记录')}（${t('最近')} ${refs.length} ${t('条')}）</h4>
            <div class="prompt-refs-scroll"><table class="prompt-refs-table">
              <colgroup>${refCols.map(c => `<col class="${c.cls}">`).join('')}</colgroup>
              <thead><tr>${refCols.map(c => `<th>${c.label}</th>`).join('')}</tr></thead>
              <tbody>${refs.map(r => `<tr>${refCols.map(c => `<td>${c.render(r)}</td>`).join('')}</tr>`).join('')}</tbody>
            </table></div>` : `<p class="prompt-detail-empty">${t('暂无引用记录')}</p>`;

          const fullContentId = `crFullContent-${ctx.scope}`;
          ui.setHtml(body, `
            <nav class="prompt-detail-tabs" role="tablist" aria-label="${t('提示词详情分页')}">
              <button type="button" class="blora-button" data-variant="primary" role="tab" aria-selected="true" aria-controls="${pagePrefix}-overview">${t('概要')}</button>
              <button type="button" class="blora-button" data-variant="ghost" role="tab" aria-selected="false" aria-controls="${pagePrefix}-content">${t('完整内容')}</button>
              <button type="button" class="blora-button" data-variant="ghost" role="tab" aria-selected="false" aria-controls="${pagePrefix}-refs">${t('最近引用')}</button>
            </nav>
            <div class="prompt-detail-page-status" aria-live="polite"><span class="cr-prompt-page-counter">1 / 3</span></div>
            <section class="prompt-detail-page" id="${pagePrefix}-overview" role="tabpanel">${overviewHtml}</section>
            <section class="prompt-detail-page" id="${pagePrefix}-content" role="tabpanel" hidden>
              <pre class="prompt-detail-full-content" id="${fullContentId}">${esc(data.content || '')}</pre>
            </section>
            <section class="prompt-detail-page" id="${pagePrefix}-refs" role="tabpanel" hidden>${refsHtml}</section>
            <nav class="prompt-detail-pagination" aria-label="${t('提示词详情分页操作')}" data-page="1">
              <button type="button" class="blora-button cr-prompt-prev" data-variant="outline" disabled>${t('上一页')}</button>
              <span class="cr-prompt-page-index">1 / 3</span>
              <button type="button" class="blora-button cr-prompt-next" data-variant="outline">${t('下一页')}</button>
            </nav>
            <div class="prompt-detail-copy"><button type="button" class="blora-button cr-prompt-copy" data-variant="outline" data-size="sm" onclick="${ctx.isTeam ? 'adminApp.copyAdminPromptContent' : 'app.copyPromptContent'}(this)">⧉ ${t('复制内容')}</button></div>
          `);

          // 兼容既有测试与样式钩子：personal 端保留 promptFullContent，admin 端保留 adminPromptFullContent 等 id
          const legacyIds = ctx.isTeam
            ? { contentPrefix: 'adminPromptPage', full: 'adminPromptFullContent', prev: 'adminPromptDetailPrev', next: 'adminPromptDetailNext', counter: 'adminPromptDetailPageCounter', index: 'adminPromptDetailPageIndex' }
            : { contentPrefix: null, full: 'promptFullContent', prev: null, next: null, counter: null, index: null };
          if (legacyIds.contentPrefix) {
            ['overview', 'content', 'refs'].forEach(k => {
              const el = body.querySelector(`#${pagePrefix}-${k}`);
              if (el) el.id = `${legacyIds.contentPrefix}-${k}`;
            });
            body.querySelectorAll('[aria-controls]').forEach(tab => {
              tab.setAttribute('aria-controls', tab.getAttribute('aria-controls').replace(pagePrefix, legacyIds.contentPrefix));
            });
          }
          const fullPre = body.querySelector(`#${CSS.escape(fullContentId)}`);
          if (fullPre) fullPre.id = legacyIds.full;
          const prevBtn = body.querySelector('.cr-prompt-prev');
          const nextBtn = body.querySelector('.cr-prompt-next');
          if (prevBtn && legacyIds.prev) prevBtn.id = legacyIds.prev;
          if (nextBtn && legacyIds.next) nextBtn.id = legacyIds.next;
          if (body.querySelector('.cr-prompt-page-counter') && legacyIds.counter) body.querySelector('.cr-prompt-page-counter').id = legacyIds.counter;
          if (body.querySelector('.cr-prompt-page-index') && legacyIds.index) body.querySelector('.cr-prompt-page-index').id = legacyIds.index;

          // 同步一个文本钩子，方便测试或脚本读取全文
          body._crPromptContent = data.content || '';
          modal._crPromptData = data;

          body.querySelectorAll('.prompt-detail-tabs [role="tab"]').forEach((tab, idx) => {
            tab.addEventListener('click', () => setPromptDetailPage(idx));
          });
          prevBtn?.addEventListener('click', () => setPromptDetailPage(detailPage - 1));
          nextBtn?.addEventListener('click', () => setPromptDetailPage(detailPage + 1));
          setPromptDetailPage(0);
        } catch (error) {
          ui.setHtml(body, `<p style="text-align:center;color:var(--destructive);padding:20px;">${esc(error.message || t('加载失败'))}</p>`);
        }
      }

      function setPromptDetailPage(next) {
        detailPage = Math.max(0, Math.min(2, Number(next) || 0));
        const body = $('body');
        if (!body) return;
        const ids = ['overview', 'content', 'refs'];
        ids.forEach((id, index) => {
          const panel = body.querySelector(`[id$="Page-${id}"]`) || document.getElementById(`adminPromptPage-${id}`) || document.getElementById(`crPromptPage-${id}`);
          if (panel && body.contains(panel)) panel.hidden = index !== detailPage;
          const tab = Array.from(body.querySelectorAll('.prompt-detail-tabs [role="tab"]'))[index];
          if (tab) {
            tab.setAttribute('aria-selected', String(index === detailPage));
            tab.dataset.variant = index === detailPage ? 'primary' : 'ghost';
          }
        });
        const label = `${detailPage + 1} / ${ids.length}`;
        body.querySelectorAll('.cr-prompt-page-counter, .cr-prompt-page-index, #adminPromptDetailPageCounter, #adminPromptDetailPageIndex').forEach(el => {
          el.textContent = label;
        });
        const prev = body.querySelector('.cr-prompt-prev') || document.getElementById('adminPromptDetailPrev');
        const nextBtn = body.querySelector('.cr-prompt-next') || document.getElementById('adminPromptDetailNext');
        if (prev && body.contains(prev)) prev.disabled = detailPage === 0;
        if (nextBtn && body.contains(nextBtn)) nextBtn.disabled = detailPage === ids.length - 1;
      }

      async function copyPromptContent(btn) {
        const body = $('body');
        const pre = body?.querySelector('pre.prompt-detail-full-content');
        const text = pre?.textContent || '';
        const done = () => {
          if (!btn) return;
          const original = btn.innerHTML;
          btn.textContent = `✓ ${t('已复制')}`;
          setTimeout(() => { btn.innerHTML = original; }, 1500);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text).then(done).catch(() => {});
        }
      }

      return {
        mount(el) {
          rootEl = el;
          ensureMarkup();
          bindEvents();
          return true;
        },
        onShow() {
          return loadCustomPrompts(1);
        },
        onHide() {},
        destroy() {
          bound = false;
          rootEl = null;
        },
        // 宿主兼容接口（保留原有方法名供 HTML onclick / 既有测试调用）
        loadCustomPrompts,
        loadAdminCustomPrompts: loadCustomPrompts,
        clearPromptFilters,
        clearAdminPromptFilters: clearPromptFilters,
        showCustomPromptDetail: showPromptDetail,
        showAdminPromptDetail: showPromptDetail,
        setAdminPromptDetailPage: setPromptDetailPage,
        setPromptDetailPage,
        copyPromptContent,
        copyAdminPromptContent: copyPromptContent,
        get promptPage() { return page; }
      };
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
