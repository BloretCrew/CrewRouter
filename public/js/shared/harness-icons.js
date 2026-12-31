(() => {
  const icons = new Map([
    ['claude_code', 'claude'], ['claude_desktop', 'claude'],
    ['codex', 'codex'], ['grok', 'grok'], ['opencode', 'opencode'],
    ['qwen_code', 'qwen-code'], ['openclaw', 'openclaw'],
    ['deepseek_harness', 'deepseek'], ['gemini_cli', 'gemini'],
    ['antigravity', 'antigravity'], ['cursor', 'cursor'], ['pi', 'pi'],
    ['hermes', 'hermes'], ['blora_agent', 'blora-agent']
  ]);

  window.harnessIconHtml = (source, size = 14) => {
    const key = String(source || '').toLowerCase().replace(/-/g, '_');
    const s = Number(size) || 14;
    const name = icons.get(key);
    if (!name) return '';
    return `<img class="harness-tool-icon" src="/icons/harness/${name}.png" alt="" width="${s}" height="${s}" loading="lazy" decoding="async">`;
  };
})();
