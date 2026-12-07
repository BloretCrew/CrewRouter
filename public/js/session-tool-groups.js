// 会话时间线连续工具折叠 —— 把连续的 tool_call/tool_result 事件分组为客户端风格摘要行
// 例：「搜索了 5 次文件，写入了 2 个文件，提交了 35af87f」
// 规则表按优先级匹配；摘要行可点击展开该组全部工具明细。

const SHELL_TOOL_RE = /^(bash|run_terminal_command|run_command|terminal|shell)$/i;

function extractCommandText(evt, args) {
  if (args && typeof args === 'object') {
    const raw = args.command || args.CommandLine || args.cmd || '';
    if (raw) return String(raw).trim();
  }
  const preview = String(evt.argsPreview || '');
  const m = preview.match(/"(?:command|CommandLine|cmd)"\s*:\s*"((?:[^"\\]|\\.)*)/);
  if (!m) return '';
  return m[1].replace(/\\"/g, '"').replace(/\\n/g, ' ').trim();
}

const TOOL_CATEGORY_RULES = [
  // [分类名, 匹配函数(name, argsObj, evt)]
  ['commit', (name, a, evt) => SHELL_TOOL_RE.test(name) && /\bgit\s+commit\b/.test(extractCommandText(evt, a))],
  ['search', (name, a, evt) => /^(grep|grep_search|web_search|websearch|search_web|glob|find_by_name)$/i.test(name) ||
    (SHELL_TOOL_RE.test(name) && /^(rg|grep|ag|find|fd)\b/.test(extractCommandText(evt, a)) && !/[>|]/.test(extractCommandText(evt, a)))],
  ['read', (name, a, evt) => /^(read|read_file|view_file|ls|list_dir)$/i.test(name) ||
    (SHELL_TOOL_RE.test(name) && /^(cat|head|tail|ls|tree|sed\s+-n)\b/.test(extractCommandText(evt, a)) && !/[>|]/.test(extractCommandText(evt, a)))],
  ['write', (name) => /^(write|write_file|edit|edit_file|replace_file_content|multi_replace_file_content|multiedit|notebookedit)$/i.test(name)],
  ['todo', (name) => /^(todowrite|todo_write)$/i.test(name)],
  ['bash', (name) => SHELL_TOOL_RE.test(name)],
];

function classifyToolEvent(evt) {
  let args = evt.argsObj || null;
  if (!args && evt.argsPreview) { try { args = JSON.parse(evt.argsPreview); } catch (_) {} }
  for (const [cat, match] of TOOL_CATEGORY_RULES) {
    if (match(evt.name || '', args, evt)) return cat;
  }
  return 'other';
}

// 从 git commit 的工具结果文本里提取短 hash（仅匹配 [branch hash] 或 commit hash 格式）
function extractCommitHashFromText(text) {
  const m = String(text || '').match(/\[[^\s\]]+\s+([0-9a-f]{7,40})\]|\bcommit\s+([0-9a-f]{7,40})\b/i);
  if (!m) return null;
  const h = m[1] || m[2];
  return h.length > 8 ? h.slice(0, 8) : h;
}

// 查找组内与第 i 个事件对应的 tool_result 预览文本
function findMatchingResultText(run, callIndex) {
  const call = run[callIndex];
  for (let j = callIndex + 1; j < run.length; j++) {
    const item = run[j];
    if (item.type === 'tool_call') break;
    if (item.type === 'tool_result' && (!item.name || !call.name || item.name === call.name)) {
      return item.resultPreview || '';
    }
  }
  return '';
}

// 主入口：把事件流中的连续工具段 / 连续 thinking 段折叠为摘要组
// 返回 [{type:'summary', groups:{cat:count, ...}, hashes:[...], toolCallCount, errorCount, events:[原始事件]},
//        {type:'thinking_summary', events:[原始事件]}, ..., {type:'single', event}]
// 规则：连续纯 thinking 段（≥2 个）折叠为「已深度思考」摘要行；
//       连续工具调用 ≥3 次时折叠为操作摘要行（1-2 次直接展开显示，避免过度折叠）。
function groupToolRuns(events) {
  const out = [];
  let run = [];          // 当前工作段：连续的 thinking + tool_call + tool_result
  let thinkingCount = 0; // 段内 thinking 计数
  const flushRun = () => {
    if (!run.length) return;
    const toolCalls = run.filter(e => e.type === 'tool_call');
    if (toolCalls.length === 0 && thinkingCount >= 2) {
      out.push({ type: 'thinking_summary', events: run.slice() });
    } else if (toolCalls.length < 3) {
      for (const e of run) out.push({ type: 'single', event: e });
    } else {
      const counts = {};
      const hashes = [];
      for (let i = 0; i < run.length; i++) {
        const e = run[i];
        if (e.type !== 'tool_call') continue;
        const cat = classifyToolEvent(e);
        counts[cat] = (counts[cat] || 0) + 1;
        if (cat === 'commit') {
          const resultText = e.resultPreview || findMatchingResultText(run, i);
          const h = extractCommitHashFromText(resultText);
          if (h) hashes.push(h);
        }
      }
      const errorCount = run.filter(e => e.type === 'tool_result' && e.is_error).length;
      out.push({
        type: 'summary',
        groups: counts,
        hashes,
        thinkingCount,
        toolCallCount: toolCalls.length,
        errorCount,
        events: run.slice(),
      });
    }
    run = [];
    thinkingCount = 0;
  };
  for (const e of events) {
    if (e.type === 'tool_call' || e.type === 'tool_result') {
      run.push(e);
    } else if (e.type === 'thinking') {
      run.push(e);
      thinkingCount++;
    } else {
      // text/system 事件是分段边界
      flushRun();
      out.push({ type: 'single', event: e });
    }
  }
  flushRun();
  return out;
}

// 摘要文案：统一使用阿拉伯数字
function summarySentence(groups, hashes, t, thinkingCount) {
  const zh = typeof window.I18N !== 'undefined' && window.I18N.lang === 'zh';
  const sep = zh ? '，' : ', ';
  const end = zh ? '。' : '.';
  const nStr = (n) => (zh ? ` ${Number(n)} ` : ` ${Number(n)} `);
  const parts = [];
  if (groups.search) parts.push(`${t('搜索了')}${nStr(groups.search)}${t('次文件')}`);
  if (groups.read) parts.push(`${t('读取了')}${nStr(groups.read)}${t('个文件')}`);
  if (groups.write) parts.push(`${t('写入了')}${nStr(groups.write)}${t('个文件')}`);
  if (hashes.length) {
    const extra = Math.max((groups.commit || 0) - hashes.length, 0);
    const suffix = extra > 0 ? ` (${t('共')}${nStr(groups.commit)}${t('次')})` : '';
    parts.push(`${t('提交了')} ${hashes.map(escapeHtml).join(', ')}${suffix}`);
  } else if (groups.commit) {
    parts.push(`${t('提交了')}${nStr(groups.commit)}${t('次')}`);
  }
  if (groups.todo) {
    parts.push(groups.todo > 1 ? `${t('更新了')}${nStr(groups.todo)}${t('次任务清单')}` : t('更新了任务清单'));
  }
  if (groups.bash) parts.push(`${t('执行了')}${nStr(groups.bash)}${t('条命令')}`);
  if (groups.other) parts.push(`${t('调用了')}${nStr(groups.other)}${t('个其他工具')}`);
  if (thinkingCount) parts.push(`${t('深度思考了')}${nStr(thinkingCount)}${t('次')}`);
  return parts.join(sep) + end;
}
