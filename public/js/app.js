const TOOL_SUMMARY_RULES = [
  [/^(bash|run_terminal_command|run_command|terminal|shell)$/i, (a) => String(a.command || a.CommandLine || a.cmd || '').split('\n')[0].slice(0, 100)],
  [/^(read|read_file|view_file)$/i, (a) => String(a.file_path || a.path || a.Path || a.AbsolutePath || '')],
  [/^(write|write_file|edit|edit_file|replace_file_content|multi_replace_file_content|multiedit|notebookedit)$/i, (a) => {
    const p = String(a.file_path || a.path || a.Path || a.TargetFile || '');
    const content = a.content ?? a.Content ?? a.ReplacementContent;
    const lines = typeof content === 'string' ? content.split('\n').length : '';
    return lines ? `${p} (+${lines})` : p;
  }],
  [/^(grep|grep_search)$/i, (a) => `"${String(a.pattern || a.Query || '').slice(0, 60)}"${(a.path || a.SearchPath) ? ' in ' + (a.path || a.SearchPath) : ''}`],
  [/^(websearch|web_search|search_web|web_fetch|fetch)$/i, (a) => `"${String(a.query || a.url || '').slice(0, 80)}"`],
  [/^(todowrite|todo_write)$/i, (a) => `${Array.isArray(a.todos) ? a.todos.length + ' items' : ''}`.trim()],
  [/^(glob|ls|list_dir|find_by_name)$/i, (a) => String(a.pattern || a.Pattern || a.path || a.DirectoryPath || a.SearchDirectory || '')],
];

function summarizeToolCall(name, argsObj, argsPreview) {
  let args = argsObj && typeof argsObj === 'object' ? argsObj : null;
  if (!args && argsPreview) { try { args = JSON.parse(argsPreview); } catch (_) {} }
  if (!args || typeof args !== 'object') {
    const raw = String(argsPreview || '').trim();
    return raw ? raw.slice(0, 90) : '';
  }
  for (const [re, fn] of TOOL_SUMMARY_RULES) {
    if (re.test(name)) {
      try { return String(fn(args) || ''); } catch (_) { break; }
    }
  }
  for (const k of Object.keys(args)) {
    const v = args[k];
    if (typeof v === 'string' || typeof v === 'number') return `${k}: ${String(v).slice(0, 90)}`;
  }
  return '';
}


function escapeHtml(str) {
  if (!str) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function safeColor(value, fallback = 'var(--muted-foreground)') {
  const raw = String(value ?? '').trim();
  if (/^var\(--[a-z0-9-]+\)$/.test(raw) || /^#[0-9a-f]{3,8}$/i.test(raw) || /^(?:rgb|hsl)a?\([0-9.,%\s-]+\)$/.test(raw)) return raw;
  return fallback;
}

function setBloraState(id, state) {
  const el = document.getElementById(id);
  if (el) el.setAttribute('data-blora-state', state);
  return el;
}

function safeHttpUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) return '';
  if (raw.startsWith('/')) {
    if (raw.startsWith('//')) return '';
    if (!/^\/icons\/[a-z0-9_./-]+$/i.test(raw)) return '';
    if (/[?#]/.test(raw)) return '';
    if (raw.split('/').some(segment => segment === '.' || segment === '..')) return '';
    return raw;
  }
  if (!/^https?:\/\//i.test(raw)) return '';
  try {
    const url = new URL(raw);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname ? url.href : '';
  } catch (_) { return ''; }
}

function formatDisplayName(format) {
  switch (format) {
    case 'openai': return 'Chat Completions';
    case 'responses': return 'Responses';
    case 'anthropic': return 'Anthropic Messages';
    case 'gemini': return 'Gemini (generateContent)';
    default: return format || '-';
  }
}

// 用户控制台应用
// 控制台模型库里改为 ml- 前缀的类名
const _ML_CLASS_NAMES = new Set('loading-spinner model-provider-tag collapse-icon key-tag-dot library-more-menu library-reorder-toolbar library-reorder-toolbar-actions library-reorder-toolbar-hint library-reorder-toolbar-main model-filter-advanced model-filter-bar model-filter-selects model-item-badges model-price-item model-price-label model-price-value model-provider-tag model-quota-card model-quota-grid model-quota-header model-quota-name model-quota-numbers model-quota-period-header model-quota-plan model-quota-refresh model-quota-remaining model-quota-section model-quota-section-header model-quota-total model-quota-updated model-search-list model-star-btn model-star-heading-icon model-test-badge model-uptime model-uptime-bar model-uptime-check model-uptime-pct model-uptime-spark provider-model-count provider-test-summary team-badge trace-latest trace-reports-banner'.split(' '));

class ConsoleApp {
constructor() {
    this.user = null;
    this.instance = null;
    this.currentPage = 'modelLibrary';
    this._libraryData = null;
    this._libraryCurrentModel = null;
    this._libraryLoadingProviders = new Set(); // 正在加载模型明细的供应商 key
    this._libraryLoadingProviderPromises = new Map();
    this.librarySearch = '';
    this.libraryProviderFilter = 'all';
    this.librarySeriesFilter = 'all';
    this.libraryTestFilter = 'all';
    this.libraryProviderTagFilter = 'all';
    this.librarySort = 'default';
    this._libraryProviderPageSize = 50;
    this.libraryReorderMode = false;
    this._librarySavingOrder = false;
    this._libraryApplyingTestOrder = false;
    this.libraryShowHidden = false;
    this._librarySavingHidden = false;
    this._librarySavingStar = false;
    this._librarySelectedKeyId = null;
    this._libraryKeys = [];
    /** 用户的 Key 全部被关闭（禁用）时为 true，用于顶部空态文案 */
    this._libraryAllKeysClosed = false;
    this._libraryNoAiKeys = false;
    /** 模型库绑定目标：'default' | harness id（如 claude_code） */
    this._libraryBindTarget = 'default';
    this._libraryKeyBubbleCloser = null;
    this._libraryKeyBubbleCloseTimer = null;
    this._keyModelPicker = null;
    this._libraryGlobalSearchSeq = 0;
    this._libraryGlobalSearchTimer = null;
    this._libraryGlobalSearchMode = false;
    this._libraryGlobalSearchResults = null;
    this._libraryStickyObserver = null;
    this._libraryStickyEventsBound = false;
    this._libraryStickyKeyMenuCloser = null;
    this._apiKeysStickyObserver = null;
    this._apiKeysSearch = '';
    this._apiKeysStickySearchActive = false;
    this._apiKeysStickyEventsBound = false;
    this._apiKeysSearchBound = false;
    this._myUpstreamTab = 'providers';
    this._pendingUpstreamTab = null;
    this._ccsStyle = 'compact';
    this._providersIndex = [];
    this._selectedProvider = null;
    this._currentManageProviderId = null;
    this._currentManageModels = [];
    this._keyTags = [];
    this._pendingProviderRenderRaf = null;
    this._hashRouteBound = false;
    this._ignoreHashChange = false;
    // 会话总结状态（后台生成任务与切换会话隔离）
    this._summaryPending = false;
    this._summaryPendingKeys = new Set();
    this._sessionSummaryText = '';
    this._summaryDoneFor = null;
    this._summaryError = null;
    this._summarySeq = 0;
    // per-session 总结缓存命中状态：cachedKeys 记录「已有缓存」的会话，checkedKeys 记录「已查过」的会话，避免重复查询
    this._summaryCachedKeys = new Set();
    this._summaryCheckedKeys = new Set();
    this._summaryCacheTextMap = {};   // sessionKey -> 已确认的缓存文案，供顶部内联展示复用
    this._summaryCacheTimeMap = {};   // sessionKey -> 缓存生成时间
    this._summaryTaskSessionKey = null;
    this._summaryTaskText = '';
    this._summaryPhaseMap = Object.create(null);
    this._detailCursor = null;
    this._detailRequestSeq = 0;
    this.init();
  }

_currentSignatureKeyId = null;

_statsData = null;

_glassChartTokens = {
    '--info': '--lg-accent', '--status-info': '--lg-accent', '--primary': '--lg-accent',
    '--success': '--lg-green', '--status-success': '--lg-green',
    '--warning': '--lg-orange', '--status-warn': '--lg-orange',
    '--danger': '--lg-red', '--destructive': '--lg-red', '--status-danger': '--lg-red',
    '--purple': '--lg-purple', '--pink': '--lg-pink', '--cyan': '--lg-teal', '--muted-foreground': '--lg-gray',
    '--chart-1': '--lg-cyan', '--chart-2': '--lg-purple', '--chart-3': '--lg-green', '--chart-4': '--lg-orange',
    '--chart-5': '--lg-red', '--chart-6': '--lg-teal', '--chart-7': '--lg-pink', '--chart-8': '--lg-mint',
    '--brand-blue': '--lg-indigo'
  };

usageLogPage = 1;

usageLogTotal = 0;

usageLogLimit = 50;

_usageLogsCache = [];

_auditLogPage = 1;

_myTeamModels = [];

_myTeamModelsFiltered = [];

_uptimeDays = 1;

_uptimeSlotCount = 96;

_uptimeCacheTtlMs = 15 * 60 * 1000;
}

// Domain methods live in public/js/app/ (loaded by the page before this file).
Object.assign(ConsoleApp.prototype, window.__CR_CONSOLE_PARTS || {});
if (window.CrewFeatures) {
    CrewFeatures.installBridge(ConsoleApp.prototype, 'prompts', 'personal', 'app');
    CrewFeatures.installBridge(ConsoleApp.prototype, 'auditLogs', 'personal', 'app');
    CrewFeatures.installBridge(ConsoleApp.prototype, 'statsTabLogs', 'personal', 'app');
  CrewFeatures.installBridge(ConsoleApp.prototype, 'statsTabLatency', 'personal', 'app');
}

// 单壳模式下由 shell/app.js 按需实例化，避免控制台与管理端控制器同时初始化。
// 使用 var 而非 const，使全局变量与 window.app 保持同一绑定（内联 onclick 依赖这一点）。
var app = (window.__CR_UNIFIED_SHELL__ && !window.__CR_ALLOW_APP_AUTOINIT__) ? undefined : new ConsoleApp();
window.app = app;
window.__CR_createConsoleApp = function () {
  if (!app) {
    app = new ConsoleApp();
    window.app = app;
  }
  return app;
};
