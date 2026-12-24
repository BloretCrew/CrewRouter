(function (parts) {
  'use strict';
  Object.assign(parts, {
    _usageRequestSourceMeta(source) {
      const s = String(source || 'unknown').toLowerCase();
      const map = {
        grok: {
          label: 'Grok',
          color: 'var(--chart-2)'
        },
        codex: {
          label: 'Codex',
          color: 'var(--success)'
        },
        claude_code: {
          label: 'Claude Code',
          color: 'var(--warning)'
        },
        opencode: {
          label: 'OpenCode',
          color: 'var(--info)'
        },
        qwen_code: {
          label: 'Qwen Code',
          color: 'var(--chart-2)'
        },
        hermes: {
          label: 'Hermes',
          color: 'var(--pink)'
        },
        openclaw: {
          label: 'OpenClaw',
          color: 'var(--chart-1)'
        },
        deepseek_harness: {
          label: 'DeepSeek Harness',
          color: 'var(--brand-blue)'
        },
        blora_agent: { label: 'Blora Agent', color: '#7c5cff' },
        unknown: { label: t('未知/其他'), color: 'var(--muted-foreground)' }
      };
      return map[s] || map.unknown;
    },

    _libraryHarnessList() {
      return [
        { id: 'claude_code', label: 'Claude Code' },
        { id: 'codex', label: 'Codex' },
        { id: 'grok', label: 'Grok' },
        { id: 'opencode', label: 'OpenCode' },
        { id: 'qwen_code', label: 'Qwen Code' },
        { id: 'hermes', label: 'Hermes' },
        { id: 'openclaw', label: 'OpenClaw' },
        { id: 'deepseek_harness', label: 'DeepSeek Harness' },
        { id: 'blora_agent', label: 'Blora Agent' },
      ];
    },

    _harnessLabel(harnessId) {
      if (!harnessId || harnessId === 'default') return t('全部工具（默认）');
      return this._usageRequestSourceMeta(harnessId).label;
    },

    _harnessIconHtml(source, size = 14) {
      const icon = typeof window.harnessIconHtml === 'function' ? window.harnessIconHtml(source, size) : '';
      if (icon) return icon;
      const meta = this._usageRequestSourceMeta(source);
      const diameter = Math.max(6, size / 2);
      return `<span class="library-key-bubble-dot" style="background:${meta.color};width:${diameter}px;height:${diameter}px;"></span>`;
    },

    _getKeyHarnessBinding(key, harnessId) {
      if (!key || !harnessId) return null;
      const list = Array.isArray(key.harness_models) ? key.harness_models : [];
      return list.find(h => String(h.harness) === String(harnessId)) || null;
    },

    _usageRequestSourceBadge(source) {
      const meta = this._usageRequestSourceMeta(source);
      const icon = typeof window.harnessIconHtml === 'function' ? window.harnessIconHtml(source) : '';
      return `<span style="display:inline-block;padding:2px 8px;border-radius:6px;font-size:11px;font-weight:600;white-space:nowrap;background:color-mix(in srgb, ${meta.color} 15%, transparent);color:${meta.color};">${icon ? icon + ' ' : ''}${escapeHtml(meta.label)}</span>`;
    },

    formatRuleDuration(hours) {
      if (!hours) return t('永久');
      if (hours < 24) return `${hours}${t('小时')}`;
      if (hours === 24) return t('1 天');
      if (hours % 24 === 0) {
        const days = hours / 24;
        if (days === 7) return t('1 周');
        if (days === 30) return t('1 月');
        return `${days}${t('天')}`;
      }
      return `${hours}${t('小时')}`;
    }
  });
})(window.__CR_CONSOLE_PARTS = window.__CR_CONSOLE_PARTS || {});
