/* CrewFeatureUI — 统一 Feature 使用的共享 UI 原语（无构建）
 * 视觉遵循 Blora / Liquid Glass 既有 class 与 CSS 变量，不做新的主题皮肤。
 */
(function (global) {
  'use strict';

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function loadingHtml(text) {
    const label = text || (typeof global.t === 'function' ? global.t('加载中...') : '加载中...');
    return `<div class="page-loading page-loading-compact" style="min-height:100px;padding:20px 12px;"><div class="loading-spinner md" role="status"></div><div class="page-loading-text">${esc(label)}</div></div>`;
  }

  function relativeTime(dateStr) {
    if (!dateStr) return '';
    const date = new Date(dateStr);
    if (Number.isNaN(date.getTime())) return '';
    const t = global.t || (k => k);
    const diff = Math.max(0, Date.now() - date.getTime());
    const minutes = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);
    if (diff < 60000) return t('刚刚');
    if (minutes < 60) return `${minutes}${t('分钟前')}`;
    if (hours < 24) return `${hours}${t('小时前')}`;
    if (days < 30) return `${days}${t('天前')}`;
    return global.CRTime ? global.CRTime.formatDate(date) : date.toLocaleDateString();
  }

  const SOURCE_META = {
    grok: { label: 'Grok', color: 'var(--chart-2)' },
    codex: { label: 'Codex', color: 'var(--success)' },
    claude_code: { label: 'Claude Code', color: 'var(--warning)' },
    opencode: { label: 'OpenCode', color: 'var(--info)' },
    qwen_code: { label: 'Qwen Code', color: 'var(--chart-2)' },
    hermes: { label: 'Hermes', color: 'var(--pink)' },
    openclaw: { label: 'OpenClaw', color: 'var(--chart-1)' },
    deepseek_harness: { label: 'DeepSeek', color: 'var(--brand-blue)' },
    blora_agent: { label: 'Blora Agent', color: '#7c5cff' },
    unknown: { labelKey: '未知/其他', color: 'var(--muted-foreground)' }
  };

  function sourceBadge(source) {
    const key = String(source || 'unknown').toLowerCase();
    const meta = SOURCE_META[key] || SOURCE_META.unknown;
    const label = meta.label || (typeof global.t === 'function' ? global.t(meta.labelKey) : meta.labelKey);
    const icon = typeof global.harnessIconHtml === 'function' ? global.harnessIconHtml(source) : '';
    return `<span style="display:inline-block;padding:2px 8px;border-radius:6px;font-size:11px;font-weight:600;white-space:nowrap;background:color-mix(in srgb, ${meta.color} 15%, transparent);color:${meta.color};">${icon ? icon + ' ' : ''}${esc(label)}</span>`;
  }

  function modelHtml(item) {
    const label = item?.model_name || item?.model_id || '-';
    if (global.ModelIcon?.modelDisplayHtml) {
      return global.ModelIcon.modelDisplayHtml(item, label, { className: 'model-inline-icon', escape: esc }) || esc(label);
    }
    return esc(label);
  }

  function setHtml(el, html) {
    if (!el) return;
    el.innerHTML = html;
    // 延迟到下一帧并合并同批渲染产生的多个根节点，避免每次渲染都同步强制布局。
    if (global.CrewRouterLiquid?.requestScan) {
      try { global.CrewRouterLiquid.requestScan(el); } catch (_) { /* ignore */ }
    } else if (global.CrewRouterLiquid?.scan) {
      try { global.CrewRouterLiquid.scan(el); } catch (_) { /* ignore */ }
    }
  }

  function pagerHtml(page, totalPages) {
    const t = global.t || (k => k);
    if (totalPages <= 1) return '';
    return `<button type="button" class="blora-button cr-pager-prev" data-variant="outline" data-size="sm" ${page <= 1 ? 'disabled' : ''}>${t('上一页')}</button>` +
      `<span class="cr-pager-info" style="padding:0 8px;font-size:13px;">${page} / ${totalPages}</span>` +
      `<button type="button" class="blora-button cr-pager-next" data-variant="outline" data-size="sm" ${page >= totalPages ? 'disabled' : ''}>${t('下一页')}</button>`;
  }

  function openDialog(modal) {
    if (!modal) return;
    if (typeof modal.show === 'function') modal.show();
    else modal.setAttribute('open', '');
    modal.classList.add('active');
  }

  function closeDialog(modal) {
    if (!modal) return;
    if (typeof modal.close === 'function') modal.close();
    else modal.removeAttribute('open');
    modal.classList.remove('active');
  }

  global.CrewFeatureUI = {
    esc, loadingHtml, relativeTime, sourceBadge, modelHtml, setHtml, pagerHtml, openDialog, closeDialog
  };
})(typeof window !== 'undefined' ? window : globalThis);
