// 会话时间线连续工具折叠 —— 把连续的 tool_call/tool_result 事件分组为客户端风格摘要行
// 例：「搜索了5次文件，写入了两个文件，提交了 35af87f」
// 规则表按优先级匹配；摘要行可点击展开该组全部工具明细。

const TOOL_CATEGORY_RULES = [
  // [分类名, 匹配函数(name, argsObj, resultPreview)]
  ['commit', (name, a) => /^(bash|run_terminal_command|run_command|terminal|shell)$/i.test(name) && /git\s+commit/.test(String(a && (a.command || a.CommandLine) || ''))],
  ['search', (name) => /^(grep|grep_search|web_search|websearch|search_web|glob|find_by_name)$/i.test(name)],
  ['read', (name) => /^(read|read_file|view_file|ls|list_dir)$/i.test(name)],
  ['write', (name) => /^(write|write_file|edit|edit_file|replace_file_content|multi_replace_file_content|multiedit|notebookedit)$/i.test(name)],
  ['todo', (name) => /^(todowrite|todo_write)$/i.test(name)],
  ['bash', (name) => /^(bash|run_terminal_command|run_command|terminal|shell)$/i.test(name)],
];

function classifyToolEvent(evt) {
  let args = evt.argsObj || null;
  if (!args && evt.argsPreview) { try { args = JSON.parse(evt.argsPreview); } catch (_) {} }
  const res = evt.resultPreview || '';
  for (const [cat, match] of TOOL_CATEGORY_RULES) {
    if (match(evt.name || '', args, res)) return cat;
  }
  return 'other';
}

// 从 git commit 输出里提取短 hash（仅匹配 [branch hash] 或 commit hash 格式，避免误判普通十六进制串）
function extractCommitHash(evt) {
  const text = String(evt.resultPreview || '');
  const m = text.match(/\[[^\s\]]+\s+([0-9a-f]{7,40})\]|\bcommit\s+([0-9a-f]{7,40})\b/i);
  if (!m) return null;
  const h = m[1] || m[2];
  return h.length > 8 ? h.slice(0, 8) : h;
}

// 主入口：把事件流中的连续工具段 / 连续 thinking 段折叠为摘要组
// 返回 [{type:'summary', groups:{cat:count, ...}, hashes:[...], events:[原始事件]},
//        {type:'thinking_summary', events:[原始事件]}, ..., {type:'single', event}]
// 规则：连续纯 thinking 段（≥2 个）折叠为「已深度思考」摘要行；
//       thinking 与 tool_call/tool_result 交错时各自成段，不互相合并（工具段已按现有逻辑折叠）。
function groupToolRuns(events) {
  const out = [];
  let run = [];          // 当前工作段：连续的 thinking + tool_call + tool_result
  let thinkingCount = 0; // 段内 thinking 计数
  const flushRun = () => {
    if (!run.length) return;
    const toolCalls = run.filter(e => e.type === 'tool_call');
    if (run.length < 3 || toolCalls.length === 0) {
      // 少于3个事件或没有工具调用：逐个渲染
      for (const e of run) out.push({ type: 'single', event: e });
    } else {
      const counts = {};
      const hashes = [];
      for (const e of toolCalls) {
        const cat = classifyToolEvent(e);
        counts[cat] = (counts[cat] || 0) + 1;
        if (cat === 'commit') {
          const h = extractCommitHash(e);
          if (h) hashes.push(h);
        }
      }
      out.push({ type: 'summary', groups: counts, hashes, thinkingCount, events: run.slice() });
    }
    run = [];
    thinkingCount = 0;
  };
  for (const e of events) {
    if (e.type === 'tool_call' || e.type === 'tool_result') {
      run.push(e);
    } else if (e.type === 'thinking') {
      // thinking 归入当前工作段（不打断）；若段为空则先记下（可能后面跟工具）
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

// 摘要文案（中文序数化：5→"搜索了5次文件"，2→"写入了两个文件"）
// 其他语言用阿拉伯数字与半角标点，保证英文句式通顺
function summarySentence(groups, hashes, t, thinkingCount) {
  const zh = typeof window.I18N !== 'undefined' && window.I18N.lang === 'zh';
  const numCn = ['零','一','两','三','四','五','六','七','八','九'];
  const nStr = (n) => (zh && n >= 0 && n <= 9) ? numCn[n] : String(n);
  const sep = zh ? '，' : ', ';
  const end = zh ? '。' : '.';
  const parts = [];
  if (groups.search) parts.push(t('搜索了') + nStr(groups.search) + t('次文件'));
  if (groups.read) parts.push(t('读取了') + nStr(groups.read) + t('个文件'));
  if (groups.write) parts.push(t('写入了') + nStr(groups.write) + t('个文件'));
  if (hashes.length) parts.push(t('提交了') + ' ' + hashes.map(escapeHtml).join(', '));
  else if (groups.commit) parts.push(t('提交了') + nStr(groups.commit) + t('次'));
  if (groups.todo) parts.push(t('更新了任务清单'));
  if (groups.bash) parts.push(t('执行了') + nStr(groups.bash) + t('条命令'));
  if (groups.other) parts.push(t('调用了') + nStr(groups.other) + t('个其他工具'));
  if (thinkingCount) parts.push(t('深度思考了') + nStr(thinkingCount) + t('次'));
  return parts.join(sep) + end;
}
