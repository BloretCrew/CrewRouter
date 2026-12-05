'use strict';

function text(value, fallback = '未知') {
  if (value === null || value === undefined || value === '') return fallback;
  return String(value);
}

function enabledLabel(value) {
  return value === true ? '启用' : value === false ? '停用' : '未知';
}

async function loadParts(api, specs) {
  const settled = await Promise.allSettled(specs.map(spec => api(spec.path, spec.options || {})));
  const values = {};
  const errors = {};
  settled.forEach((result, index) => {
    const spec = specs[index];
    if (result.status === 'fulfilled') values[spec.key] = result.value;
    else {
      if (result.reason && result.reason.statusCode === 401) throw result.reason;
      errors[spec.key] = result.reason && result.reason.message ? result.reason.message : '读取失败';
    }
  });
  return { values, errors };
}

function errorRows(errors, names) {
  return Object.entries(errors).map(([key, message]) => ({
    label: `${names[key] || key}：${message}`,
  }));
}

function bar(value, max, width = 20) {
  const ratio = max > 0 ? Math.max(0, Math.min(1, Number(value) / max)) : 0;
  const filled = Math.round(ratio * width);
  return '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled));
}

function modelIdentityLines(log) {
  const requested = String(log?.requested_model || '').trim() || '未采集（历史记录或客户端未提供）';
  const resolved = String(log?.resolved_model || '').trim() || '未采集（历史记录或调用未记录）';
  const response = String(log?.response_model || '').trim() || '上游未提供（或历史记录未采集）';
  const status = !String(log?.response_model || '').trim()
    ? '上游未提供'
    : !String(log?.resolved_model || '').trim()
      ? '路由模型未采集，无法比对'
      : String(log.resolved_model).trim() === String(log.response_model).trim() ? '模型名称一致' : '模型名称不一致';
  return [
    `客户端请求模型：${requested}`,
    `路由模型：${resolved}`,
    `上游响应模型：${response}`,
    `模型身份核验：${status}（上游响应声明的模型，供应商可能改写；名称差异可能来自别名或版本映射）`,
  ];
}

function customInstructionsText(log) {
  const value = log?.plugin_meta?.customInstructions;
  if (!value) return '';
  if (!Array.isArray(value)) return value.skipped === 'size' ? '请求过大，已跳过提取' : '';
  if (!value.length) return '';
  const sourceLabels = { claude_md: 'CLAUDE.md', agents_md: 'AGENTS.md', cursorrules: '.cursorrules', qwen_md: 'QWEN.md', soul_md: 'SOUL.md', other: '其他' };
  return value.map(item => {
    const content = String(item?.content || '');
    const shown = content.slice(0, 1200);
    return `${item?.file || '未知'}（${sourceLabels[item?.source] || '其他'}，${Number(item?.chars || 0).toLocaleString()} 字符${item?.truncated ? '，已截断' : ''}）\n${shown}${content.length > shown.length ? '\n…内容已截断' : ''}`;
  }).join('\n\n');
}

module.exports = {
  text,
  enabledLabel,
  loadParts,
  errorRows,
  bar,
  modelIdentityLines,
  customInstructionsText,
};
