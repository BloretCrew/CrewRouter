(() => {
  const icons = new Map([
    ['claude_code', 'claude'], ['claude_desktop', 'claude'],
    ['codex', 'codex'], ['grok', 'grok'], ['opencode', 'opencode'],
    ['qwen_code', 'qwen-code'], ['openclaw', 'openclaw'],
    ['deepseek_harness', 'deepseek'], ['gemini_cli', 'gemini'],
    ['antigravity', 'antigravity'], ['cursor', 'cursor'], ['pi', 'pi']
  ]);

  window.harnessIconHtml = (source, size = 14) => {
    const key = String(source || '').toLowerCase().replace(/-/g, '_');
    const s = Number(size) || 14;
    if (key === 'hermes') {
      return `<span class="harness-tool-icon" data-fluent-icon="code-20-regular" data-fluent-size="${s}" aria-hidden="true"></span>`;
    }
    const name = icons.get(key);
    if (!name) return '';
    return `<img class="harness-tool-icon" src="/icons/harness/${name}.png" alt="" width="${s}" height="${s}" loading="lazy" decoding="async">`;
  };
})();
