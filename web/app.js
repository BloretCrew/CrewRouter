const state = {
  sessionId: null,
  view: "session",
  source: null,
  query: "",
  showChildSessions: false,
  running: false,
  streaming: null,
  stick: true,
  slashIndex: 0,
  session: null,
  history: [],
  historyIndex: -1,
  draft: "",
  transcriptQuery: "",
  selectionVersion: 0,
  agents: new Map(),
  agentsSessionId: null,
  agentsEpoch: 0,
  agentAnnouncement: "",
  agentActions: new Map(),
  eventCursor: 0,
  reconnecting: false,
  reconnectTimer: null,
  reconnectAttempt: 0,
  agentParent: null,
};

const SLASH = [
  ["help", "列出命令"],
  ["new", "新建会话"],
  ["compact", "压缩当前会话"],
  ["fork", "派生当前会话"],
  ["cancel", "停止当前运行"],
  ["archive", "归档当前会话"],
  ["resume", "恢复当前会话"],
  ["export", "导出事件日志"],
  ["auto", "权限设为自动判断"],
  ["yes", "跳过权限确认（需确认）"],
  ["no", "权限设为询问"],
  ["plan", "权限设为计划"],
  ["model", "设置模型，例如 /model gpt-4o-mini"],
  ["provider", "设置供应商，例如 /provider openai"],
  ["tasks", "打开任务"],
  ["approvals", "打开审批"],
  ["settings", "打开设置"],
  ["login", "连接 PassPort 账号"],
  ["onboarding", "重新打开首次使用引导"],
  ["timeline", "打开时间线"],
  ["artifacts", "打开产物"],
  ["git", "打开工作区 Git"],
  ["usage", "显示用量"],
  ["mode", "新建 code、work、agent 或 imagine 会话"],
  ["imagine", "新建 Imagine 生图会话"],
  ["install", "安装市场插件"],
  ["read", "读取工作区文件"],
  ["queue", "管理待发送消息"],
  ["steer", "向运行中的回合插话"],
  ["steer-agent", "向运行中的子代理插话"],
  ["cancel-agent", "取消单个子代理"],
  ["theme", "打开主题设置"],
];

const sessionEmpty = document.querySelector("#session-empty");
const thread = document.querySelector("#thread");
const threadEmpty = document.querySelector("#thread-empty");
const title = document.querySelector("#session-title");
const pathEl = document.querySelector("#session-path");
const prompt = document.querySelector("#prompt");
const autoApprove = document.querySelector("#auto-approve");
const taskList = document.querySelector("#task-list");
const taskEmpty = document.querySelector("#task-empty");
const subagents = document.querySelector("#subagents");
const agentsList = document.querySelector("#agents-list");
const agentsLive = document.querySelector("#agents-live");
const approvalList = document.querySelector("#approval-list");
const approvalEmpty = document.querySelector("#approval-empty");
const pageAlert = document.querySelector("#page-alert");
const passportLogin = document.querySelector("#passport-login");
const passportUser = document.querySelector("#passport-user");
const passportLogout = document.querySelector("#passport-logout");
function enhance() {
  if (typeof Blora !== "undefined" && typeof Blora.enhanceButtons === "function") {
    Blora.enhanceButtons(document);
  }
}

function showAlert(message) {
  showNotice(message, "danger", "出错了");
}

function showNotice(message, variant, titleText) {
  if (!pageAlert) {
    return;
  }
  pageAlert.hidden = false;
  pageAlert.setAttribute("variant", variant);
  pageAlert.setAttribute("title", titleText);
  pageAlert.setAttribute("description", message);
}

function hideAlert() {
  if (pageAlert) {
    pageAlert.hidden = true;
  }
}

function isChecked(el) {
  if (!el) {
    return false;
  }
  if (typeof el.checked === "boolean") {
    return el.checked;
  }
  return el.hasAttribute("checked");
}

function numberValue(el) {
  if (!el) {
    return 0;
  }
  const parsed = Number(el.value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function fieldInput(id) {
  const host = document.querySelector(id);
  if (!host) {
    return null;
  }
  if (host.matches("input, textarea")) {
    return host;
  }
  return host.querySelector("input, textarea");
}

function stored(key, fallback = "") {
  try {
    return localStorage.getItem(key) || fallback;
  } catch (err) {
    return fallback;
  }
}

function store(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch (err) {
    /* ignore quota */
  }
}

async function api(path, options = {}) {
  const silent = Boolean(options.silent);
  const fetchOptions = { ...options };
  delete fetchOptions.silent;
  const loading = document.querySelector("#page-loading");
  if (loading && !silent) {
    loading.hidden = false;
  }
  try {
    const headers = { "Content-Type": "application/json", ...(fetchOptions.headers || {}) };
    const token = stored("blora-token");
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const response = await fetch(path, {
      ...fetchOptions,
      headers,
    });
    if (!response.ok) {
      const error = new Error(await response.text());
      error.status = response.status;
      throw error;
    }
    if (response.status === 204) {
      return null;
    }
    return response.json();
  } finally {
    if (loading && !silent) {
      loading.hidden = true;
    }
  }
}

function parseHash() {
  const raw = (location.hash || "#/session").replace(/^#/, "");
  const parts = raw.split("/").filter(Boolean);
  if (parts[0] === "session" && parts[1]) {
    return { view: "session", sessionId: parts[1] };
  }
  if (parts[0] === "tasks") {
    return { view: "tasks" };
  }
  if (parts[0] === "approvals") {
    return { view: "approvals" };
  }
  if (parts[0] === "timeline") {
    return { view: "timeline" };
  }
  if (parts[0] === "artifacts") {
    return { view: "artifacts" };
  }
  if (parts[0] === "workspace") {
    return { view: "workspace" };
  }
  if (parts[0] === "settings") {
    return { view: "settings" };
  }
  return { view: "session", sessionId: parts[1] || state.sessionId };
}

function setView(view) {
  state.view = view;
  for (const id of ["session", "tasks", "approvals", "timeline", "artifacts", "workspace", "settings"]) {
    const el = document.querySelector(`#view-${id}`);
    if (el) {
      el.hidden = id !== view;
    }
  }
  document.querySelectorAll(".ba-rail__link").forEach((link) => {
    const current = (link.getAttribute("href") || "") === `#/${view}`;
    if (current) {
      link.setAttribute("aria-current", "page");
    } else {
      link.removeAttribute("aria-current");
    }
  });
}

function pinnedToBottom(el) {
  if (!el) {
    return true;
  }
  return el.scrollHeight - el.scrollTop - el.clientHeight < el.clientHeight;
}

function setJumpVisible(visible) {
  const jump = document.querySelector("#jump-latest");
  if (jump) {
    jump.hidden = !visible;
  }
}

function followTail(force) {
  if (!thread) {
    return;
  }
  if (force || state.stick) {
    thread.scrollTop = thread.scrollHeight;
    state.stick = true;
    setJumpVisible(false);
    return;
  }
  setJumpVisible(thread.scrollHeight > thread.clientHeight);
}

function setSessionCanvas(empty) {
  const view = document.querySelector("#view-session");
  if (view) {
    view.classList.toggle("ba-session--empty", empty);
  }
  const actions = document.querySelector("#session-actions");
  if (actions) {
    actions.hidden = !state.sessionId;
  }
}

function sessionTitle(session) {
  return (session && session.title) || "未命名会话";
}

function formatTokens(value) {
  const count = Number(value) || 0;
  if (count >= 10000) {
    return `${Math.round(count / 1000)}k`;
  }
  if (count >= 1000) {
    return `${(count / 1000).toFixed(1)}k`;
  }
  return String(count);
}

function renderUsage(session) {
  const usage = document.querySelector("#session-usage");
  const gauge = document.querySelector("#context-gauge");
  const badge = document.querySelector("#compaction-badge");
  if (!session) {
    if (usage) usage.textContent = "";
    if (badge) badge.hidden = true;
    if (gauge) {
      gauge.dataset.level = "ok";
      const pctEl = gauge.querySelector(".ba-context-gauge__pct");
      const cellsEl = gauge.querySelector(".ba-context-gauge__cells");
      if (pctEl) pctEl.textContent = "0%";
      if (cellsEl) cellsEl.innerHTML = "";
    }
    return;
  }
  const compactions = Number(session.compaction_count || 0);
  if (badge) {
    badge.hidden = compactions <= 0;
    badge.textContent = `⟲ ${compactions}`;
    badge.dataset.tone = compactions >= 3 ? "warning" : "neutral";
  }
  if (gauge) {
    const used = Number(session.input_tokens || 0) + Number(session.output_tokens || 0);
    const windowSize = Number(session.context_window || 200000);
    const pct = Math.min(100, Math.max(0, Math.round((used / Math.max(1, windowSize)) * 100)));
    const filled = Math.round((pct / 100) * 10);
    gauge.dataset.level = pct >= 85 ? "danger" : pct >= 65 ? "warn" : "ok";
    const pctEl = gauge.querySelector(".ba-context-gauge__pct");
    const cellsEl = gauge.querySelector(".ba-context-gauge__cells");
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (cellsEl) {
      cellsEl.replaceChildren();
      for (let i = 0; i < 10; i++) {
        const cell = document.createElement("span");
        cell.className = `ba-context-gauge__cell${i < filled ? " is-filled" : ""}`;
        cellsEl.append(cell);
      }
    }
  }
  if (!usage) {
    return;
  }
  usage.textContent = `${formatTokens(session.input_tokens)} 入 / ${formatTokens(session.output_tokens)} 出`;
  usage.title = "";
  delete usage.dataset.warn;
  if (compactions > 0) {
    usage.textContent += ` · 已压缩 ${compactions} 次`;
    usage.title = "较早的对话已被摘要；压缩次数越多，细节越可能丢失";
    if (compactions >= 3) {
      usage.dataset.warn = "true";
      usage.title += "。建议为无关的新任务开启新会话";
    }
  }
}

function renderPlan(session) {
  const host = document.querySelector("#session-plan");
  if (!host) {
    return;
  }
  const steps = (session && session.plan) || [];
  host.replaceChildren();
  if (!steps.length) {
    host.hidden = true;
    return;
  }
  host.hidden = false;
  const widget = document.createElement("blora-steps");
  widget.setAttribute("clickable", "false");
  for (const step of steps) {
    const item = document.createElement("blora-step");
    const state = step.status === "done" ? "done" : step.status === "in_progress" ? "active" : "pending";
    item.setAttribute("title", step.title || "");
    item.setAttribute("state", state);
    item.textContent = step.title || "";
    widget.append(item);
  }
  host.append(widget);
}

function bubbleParts(kind) {
  const root = document.createElement("article");
  root.className = "blora-chat";
  root.dataset.kind = kind;
  root.hidden = (kind === "tool" || kind === "tools") && stored("blora-hide-tools") === "on";
  if (kind === "user") {
    root.classList.add("blora-chat--end");
  }
  const avatar = document.createElement("span");
  avatar.className = "blora-avatar blora-chat__avatar";
  avatar.dataset.size = "sm";
  const content = document.createElement("div");
  content.className = "blora-chat__content";
  const meta = document.createElement("div");
  meta.className = "blora-chat__meta";
  const author = document.createElement("span");
  const body = document.createElement("div");
  body.className = "blora-chat__bubble ba-bubble";
  meta.append(author);
  content.append(meta, body);
  root.append(avatar, content);
  const hideRoles = stored("blora-message-roles", "on") === "off";
  avatar.hidden = hideRoles;
  meta.hidden = hideRoles;
  if (kind === "user") {
    author.textContent = "你";
    avatar.textContent = "You";
    avatar.dataset.variant = "primary";
  } else if (kind === "assistant") {
    author.textContent = "Blora Agent";
    avatar.innerHTML = '<img src="/brand/avatar.jpg" alt="" width="17" height="17">';
    avatar.dataset.variant = "info";
  } else if (kind === "routing") {
    author.textContent = "路由";
    avatar.textContent = "⇄";
    avatar.dataset.variant = "neutral";
  } else if (kind === "tools" || kind === "tool") {
    author.textContent = "工具";
    avatar.textContent = "⌘";
    avatar.dataset.variant = "neutral";
  } else if (kind === "reasoning") {
    author.textContent = "思考过程";
    avatar.textContent = "…";
    avatar.dataset.variant = "neutral";
  } else if (kind === "ui") {
    author.textContent = "界面";
    avatar.textContent = "◈";
    avatar.dataset.variant = "info";
  } else if (kind.startsWith("question")) {
    author.textContent = "Blora 提问";
    avatar.textContent = "?";
    avatar.dataset.variant = "warning";
  } else {
    author.textContent = kind;
    avatar.textContent = (kind || "?").slice(0, 1).toUpperCase();
    avatar.dataset.variant = "neutral";
  }
  return { root, body };
}

// A generated interface rendered from the component protocol. Everything is
// read-only display: the interactive control is the existing ask_user dialog,
// never a component button.
function renderUiDocument(body, kind, text, details) {
  const doc = details && details.type === "ui" ? details.document : null;
  if (doc) {
    body.replaceChildren(uiDocumentNode(doc));
    return body;
  }
  body.replaceChildren(document.createTextNode(text));
  return body;
}

function uiDocumentNode(doc) {
  const host = document.createElement("div");
  host.className = "ba-ui";
  for (const component of doc.components || []) {
    host.append(uiComponentNode(component) || uiFallbackNode(component));
  }
  return host;
}

function uiComponentNode(component) {
  switch (component && component.type) {
    case "card": return uiCardNode(component);
    case "comparison": return uiTableNode(component.title, component.columns, component.rows?.map((row) => [row.label, ...(row.values || [])]), 1);
    case "table": return uiTableNode(component.title, component.columns, component.rows?.map((row) => row.cells || []), 0);
    case "checklist": return uiChecklistNode(component);
    case "choice": return uiChoiceNode(component);
    case "form": return uiFormNode(component);
    default: return null;
  }
}

function uiFallbackNode(component) {
  const note = document.createElement("p");
  note.className = "ba-ui__fallback";
  note.textContent = `此版本不支持「${(component && component.type) || "未知"}」组件。`;
  return note;
}

function uiCardNode(component) {
  const card = document.createElement("div");
  card.className = "blora-card ba-ui__card";
  const title = document.createElement("h4");
  title.className = "ba-ui__title";
  title.textContent = component.title || "";
  card.append(title);
  if (component.body) {
    const markdown = document.createElement("blora-markdown");
    markdown.setAttribute("source", component.body);
    card.append(markdown);
  }
  if (component.items?.length) {
    const list = document.createElement("ul");
    list.className = "ba-ui__items";
    for (const item of component.items) {
      const entry = document.createElement("li");
      entry.textContent = item;
      list.append(entry);
    }
    card.append(list);
  }
  return card;
}

function uiTableNode(title, columns, rows, leading) {
  const card = document.createElement("div");
  card.className = "blora-card ba-ui__card";
  const header = document.createElement("h4");
  header.className = "ba-ui__title";
  header.textContent = title || "";
  card.append(header);
  const table = document.createElement("table");
  table.className = "blora-table ba-ui__table";
  const head = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const name of columns || []) {
    const cell = document.createElement("th");
    cell.scope = "col";
    cell.textContent = name;
    headRow.append(cell);
  }
  head.append(headRow);
  const body = document.createElement("tbody");
  for (const row of rows || []) {
    const tr = document.createElement("tr");
    for (const value of row) {
      const cell = document.createElement("td");
      cell.textContent = value;
      if (leading > 0 && tr.children.length === 0) cell.classList.add("ba-ui__cell-label");
      tr.append(cell);
    }
    body.append(tr);
  }
  table.append(head, body);
  card.append(table);
  return card;
}

function uiChecklistNode(component) {
  const card = document.createElement("div");
  card.className = "blora-card ba-ui__card";
  const title = document.createElement("h4");
  title.className = "ba-ui__title";
  title.textContent = component.title || "";
  card.append(title);
  const list = document.createElement("ul");
  list.className = "ba-ui__list";
  for (const item of component.items || []) {
    const entry = document.createElement("li");
    entry.className = "ba-ui__item";
    const mark = document.createElement("span");
    mark.className = "ba-ui__mark";
    mark.textContent = item.checked ? "✓" : "○";
    if (item.checked) mark.classList.add("is-done");
    const text = document.createElement("span");
    text.textContent = item.label || "";
    if (item.checked) text.classList.add("is-done");
    entry.append(mark, text);
    if (item.description) {
      const note = document.createElement("span");
      note.className = "ba-ui__note";
      note.textContent = item.description;
      entry.append(note);
    }
    list.append(entry);
  }
  card.append(list);
  return card;
}

function uiChoiceNode(component) {
  const card = document.createElement("div");
  card.className = "blora-card ba-ui__card";
  const title = document.createElement("h4");
  title.className = "ba-ui__title";
  title.textContent = component.title || "";
  card.append(title);
  if (component.description) {
    const note = document.createElement("p");
    note.className = "ba-ui__note";
    note.textContent = component.description;
    card.append(note);
  }
  const list = document.createElement("ul");
  list.className = "ba-ui__list";
  for (const option of component.options || []) {
    const entry = document.createElement("li");
    entry.className = "ba-ui__item";
    const label = document.createElement("span");
    label.textContent = option.label || "";
    entry.append(label);
    if (option.recommended) {
      const badge = document.createElement("span");
      badge.className = "blora-badge ba-ui__badge";
      badge.textContent = "推荐";
      entry.append(badge);
    }
    if (option.description) {
      const note = document.createElement("span");
      note.className = "ba-ui__note";
      note.textContent = option.description;
      entry.append(note);
    }
    list.append(entry);
  }
  card.append(list);
  return card;
}

function uiFormNode(component) {
  const card = document.createElement("div");
  card.className = "blora-card ba-ui__card";
  const title = document.createElement("h4");
  title.className = "ba-ui__title";
  title.textContent = component.title || "";
  card.append(title);
  if (component.description) {
    const note = document.createElement("p");
    note.className = "ba-ui__note";
    note.textContent = component.description;
    card.append(note);
  }
  const list = document.createElement("ul");
  list.className = "ba-ui__list";
  for (const field of component.fields || []) {
    const entry = document.createElement("li");
    entry.className = "ba-ui__item";
    const kind = field.kind === "select" ? "单选" : field.kind === "boolean" ? "是/否" : "文本";
    const label = document.createElement("span");
    label.textContent = `${field.label || ""}${field.required ? " *" : ""}（${kind}）`;
    entry.append(label);
    if (field.options?.length) {
      const note = document.createElement("span");
      note.className = "ba-ui__note";
      note.textContent = field.options.join(" / ");
      entry.append(note);
    }
    list.append(entry);
  }
  card.append(list);
  return card;
}

function setBubbleText(body, kind, text, details) {
  if (kind === "ui") {
    return renderUiDocument(body, kind, text, details);
  }
  if (kind === "reasoning") {
    // Folded by default; the model's reasoning is for inspection only.
    const details = document.createElement("details");
    details.className = "ba-reasoning";
    details.open = stored("blora-show-reasoning") === "on";
    const summary = document.createElement("summary");
    summary.textContent = `思考过程 · ${text.replace(/\s/g, "").length} 字`;
    body.title = "双击查看完整思考过程";
    body.ondblclick = () => window.BloraWorkbench?.open("reasoning-detail", { text });
    const pre = document.createElement("div");
    pre.className = "ba-reasoning__body";
    pre.textContent = text;
    details.append(summary, pre);
    body.replaceChildren(details);
    return details;
  }
  if (kind.startsWith("question")) {
    const [question, answer] = String(text).split("\n→ ");
    const ask = document.createElement("p");
    ask.className = "ba-question__text";
    ask.textContent = question;
    body.replaceChildren(ask);
    if (answer !== undefined) {
      const reply = document.createElement("p");
      reply.className = "ba-question__answer";
      reply.textContent = `→ ${answer}`;
      body.append(reply);
    } else if (kind === "question.dismissed") {
      const reply = document.createElement("p");
      reply.className = "ba-question__answer";
      reply.textContent = "已跳过";
      body.append(reply);
    }
    return body;
  }
  if (kind === "user" || kind === "assistant") {
    let node = body.querySelector("blora-markdown");
    if (!node) {
      body.replaceChildren();
      node = document.createElement("blora-markdown");
      body.append(node);
    }
    node.setAttribute("source", text);
    return node;
  }
  body.replaceChildren(document.createTextNode(text));
  if (kind === "tool" || kind === "tools") {
    body.title = "双击查看工具详情";
    body.ondblclick = () => window.BloraWorkbench?.open("tool-detail", { text, sessionId: state.sessionId });
  }
  appendGeneratedImages(body, text);
  return body;
}

function appendGeneratedImages(body, text) {
  const pattern = /\.blora\/images\/([A-Za-z0-9_-]+)\/([a-fA-F0-9]{64}\.(?:png|jpe?g|webp))/g;
  const gallery = document.createElement("div");
  gallery.className = "ba-generated";
  let match = pattern.exec(text);
  while (match) {
    if (state.sessionId && match[1] === state.sessionId) {
      const image = document.createElement("img");
      image.alt = "生成的图片";
      image.src = `/api/sessions/${encodeURIComponent(state.sessionId)}/images/${encodeURIComponent(match[2])}`;
      gallery.append(image);
    }
    match = pattern.exec(text);
  }
  if (gallery.childElementCount) {
    body.append(gallery);
  }
}

function appendAttachmentImages(body, attachments) {
  if (!Array.isArray(attachments) || !attachments.length || !state.sessionId) return;
  const wrap = document.createElement("div");
  wrap.className = "bubble-attachments";
  for (const attachment of attachments) {
    if (!attachment || !attachment.path) continue;
    const name = String(attachment.path).split("/").pop();
    if (!name) continue;
    const href = `/api/sessions/${encodeURIComponent(state.sessionId)}/attachments/${encodeURIComponent(name)}`;
    if (attachment.kind === "image") {
      const image = document.createElement("img");
      image.alt = attachment.name || "attachment";
      image.loading = "lazy";
      image.src = href;
      image.onclick = () => window.open(href, "_blank");
      wrap.append(image);
    } else {
      const link = document.createElement("a");
      link.href = href;
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = attachment.name || name;
      wrap.append(link);
    }
  }
  if (wrap.childElementCount) body.append(wrap);
}

function workPanel(title, rows) {
  const section = document.createElement("section");
  section.className = "ba-work-panel";
  const heading = document.createElement("h3");
  heading.textContent = title;
  const list = document.createElement("ul");
  for (const row of rows.slice(0, 12)) {
    const item = document.createElement("li");
    item.textContent = row;
    list.append(item);
  }
  section.append(heading, list);
  return section;
}

function progressBar(value) {
  const bar = document.createElement("progress");
  bar.className = "ba-progress";
  bar.max = 100;
  bar.value = Math.max(0, Math.min(100, Number(value) || 0));
  return bar;
}

function goalPanel(goals) {
  const section = document.createElement("section");
  section.className = "ba-work-panel";
  const heading = document.createElement("h3");
  heading.textContent = "目标";
  const list = document.createElement("ul");
  for (const goal of goals.slice(0, 12)) {
    const item = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = `${goal.status} · ${goal.title}`;
    const bump = document.createElement("button");
    bump.type = "button";
    bump.className = "ba-work-action";
    bump.textContent = "+10%";
    bump.disabled = goal.progress >= 100;
    bump.addEventListener("click", async () => {
      bump.disabled = true;
      try {
        await api(`/api/goals/${encodeURIComponent(goal.id)}`, {
          method: "POST",
          body: JSON.stringify({ progress: Math.min(100, Number(goal.progress || 0) + 10) }),
        });
        await refreshWorkPanels();
      } catch (error) {
        bump.textContent = "失败";
        bump.title = String(error);
      }
    });
    item.append(label, progressBar(goal.progress), bump);
    list.append(item);
  }
  section.append(heading, list);
  return section;
}

function workflowPanel(workflows) {
  const section = document.createElement("section");
  section.className = "ba-work-panel";
  const heading = document.createElement("h3");
  heading.textContent = "工作流";
  const list = document.createElement("ul");
  for (const workflow of workflows.slice(0, 12)) {
    const steps = workflow.steps || [];
    const total = steps.length;
    const current = Number(workflow.current_step || 0);
    const item = document.createElement("li");
    const label = document.createElement("span");
    const status = workflow.run_status || workflow.status;
    const step = steps[Math.min(current, Math.max(total - 1, 0))];
    const stepLabel =
      typeof step === "string" ? step : step && (step.title || step.name || step.action);
    label.textContent = `${status} · ${workflow.name}${total ? ` · ${Math.min(current, total)}/${total}` : ""}${stepLabel ? ` · ${stepLabel}` : ""}`;
    item.append(label, progressBar(total ? Math.round((current / total) * 100) : 0));
    list.append(item);
  }
  section.append(heading, list);
  return section;
}

function processPanel(processes) {
  const section = document.createElement("section");
  section.className = "ba-work-panel";
  const heading = document.createElement("h3");
  heading.textContent = "后台进程";
  const list = document.createElement("ul");
  list.className = "ba-process-list";
  for (const process of processes.slice(0, 12)) {
    const item = document.createElement("li");
    const row = document.createElement("div");
    row.className = "ba-work-row";
    const label = document.createElement("span");
    label.textContent = `${process.status} ${process.command}`;
    const actions = document.createElement("span");
    actions.className = "ba-work-actions";
    const output = document.createElement("pre");
    output.className = "ba-process-output";
    output.hidden = true;
    const show = document.createElement("button");
    show.type = "button";
    show.className = "ba-work-action";
    show.textContent = "输出";
    show.addEventListener("click", async () => {
      if (!output.hidden) {
        output.hidden = true;
        return;
      }
      show.disabled = true;
      try {
        const result = await api(
          `/api/processes/${encodeURIComponent(process.id)}/output`,
        );
        output.textContent = result.output || "(no output)";
        output.hidden = false;
      } catch (error) {
        output.textContent = String(error);
        output.hidden = false;
      } finally {
        show.disabled = false;
      }
    });
    const kill = document.createElement("button");
    kill.type = "button";
    kill.className = "ba-work-action";
    kill.textContent = "终止";
    kill.addEventListener("click", async () => {
      kill.disabled = true;
      try {
        await api(`/api/processes/${encodeURIComponent(process.id)}/kill`, {
          method: "POST",
          body: "{}",
        });
        await refreshWorkPanels();
      } catch (error) {
        kill.textContent = "失败";
        kill.title = String(error);
      }
    });
    actions.append(show, kill);
    row.append(label, actions);
    item.append(row, output);
    list.append(item);
  }
  section.append(heading, list);
  return section;
}

async function teamBoardPanel(team) {
  const board = await api(`/api/teams/${encodeURIComponent(team.id)}/board`);
  const section = document.createElement("section");
  section.className = "ba-work-panel ba-team-board";
  const heading = document.createElement("h3");
  heading.textContent = `团队 · ${team.name}`;
  const kanban = document.createElement("div");
  kanban.className = "ba-kanban";
  const byColumn = new Map((board.columns || []).map((column) => [column.id, []]));
  const unassigned = [];
  for (const task of board.tasks || []) {
    const bucket = task.column_id ? byColumn.get(task.column_id) : null;
    if (bucket) {
      bucket.push(task);
    } else {
      unassigned.push(task);
    }
  }
  const lanes = (board.columns || []).map((column) => ({
    id: column.id,
    name: column.name,
    tasks: byColumn.get(column.id) || [],
  }));
  if (unassigned.length) {
    lanes.push({ id: "", name: "未分配", tasks: unassigned });
  }
  for (const laneInfo of lanes) {
    const lane = document.createElement("div");
    lane.className = "ba-kanban-column";
    lane.dataset.columnId = laneInfo.id;
    const title = document.createElement("header");
    title.textContent = `${laneInfo.name} · ${laneInfo.tasks.length}`;
    lane.append(title);
    for (const task of laneInfo.tasks) {
      const card = document.createElement("article");
      card.className = "ba-kanban-card";
      card.draggable = true;
      card.dataset.taskId = task.id;
      card.dataset.status = task.status || "";
      const name = document.createElement("strong");
      name.textContent = task.title;
      const meta = document.createElement("small");
      meta.textContent = [task.status, task.assignee].filter(Boolean).join(" · ");
      const actions = document.createElement("div");
      actions.className = "ba-kanban-card__actions";
      const addTaskAction = (label, action, confirmText) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "blora-button";
        button.dataset.variant = "ghost";
        button.dataset.size = "sm";
        button.textContent = label;
        button.addEventListener("click", async event => {
          event.stopPropagation();
          if (confirmText && !window.confirm(confirmText)) return;
          button.disabled = true;
          try {
            await api(`/api/teams/${encodeURIComponent(team.id)}/tasks/${encodeURIComponent(task.id)}/${action}`, {
              method: "POST",
              body: "{}",
            });
          } catch (_) {
            // Refresh below to show the authoritative task state.
          }
          await refreshWorkPanels();
        });
        actions.append(button);
      };
      if (["backlog", "ready", "in_progress", "review", "blocked", "interrupted"].includes(task.status)) {
        addTaskAction("取消", "cancel", `确认取消任务“${task.title}”？`);
      }
      if (["failed", "interrupted", "cancelled"].includes(task.status)
          && Number(task.attempt || 0) < Number(task.max_attempts ?? 3)) {
        addTaskAction("重试", "retry");
      }
      card.append(name, meta, actions);
      card.addEventListener("dragstart", (event) => {
        event.dataTransfer.setData("text/plain", task.id);
        event.dataTransfer.effectAllowed = "move";
      });
      lane.append(card);
    }
    lane.addEventListener("dragover", (event) => {
      if (!laneInfo.id) return;
      event.preventDefault();
      lane.classList.add("ba-kanban-drop");
    });
    lane.addEventListener("dragleave", () => lane.classList.remove("ba-kanban-drop"));
    lane.addEventListener("drop", async (event) => {
      if (!laneInfo.id) return;
      event.preventDefault();
      lane.classList.remove("ba-kanban-drop");
      const taskId = event.dataTransfer.getData("text/plain");
      if (!taskId) return;
      try {
        await api(
          `/api/teams/${encodeURIComponent(team.id)}/tasks/${encodeURIComponent(taskId)}/move`,
          {
            method: "POST",
            body: JSON.stringify({ column_id: laneInfo.id }),
          },
        );
        await refreshWorkPanels();
      } catch (_) {
        await refreshWorkPanels();
      }
    });
    kanban.append(lane);
  }
  section.append(heading, kanban);
  return section;
}

function agentActivityPanel(activity) {
  const section = document.createElement("section");
  section.className = "ba-work-panel";
  const heading = document.createElement("h3");
  heading.textContent = "Agent 活动";
  const list = document.createElement("ul");
  for (const item of activity.items || []) {
    const row = document.createElement("li");
    row.textContent = `${item.summary} · ${item.actor}`;
    list.append(row);
  }
  if (!(activity.items || []).length) {
    const empty = document.createElement("li");
    empty.textContent = "暂无近期活动";
    list.append(empty);
  }
  section.append(heading, list);
  return section;
}

async function refreshWorkPanels() {
  const host = document.querySelector("#work-panels");
  if (!host) return;
  if (!state.sessionId) {
    host.hidden = true;
    return;
  }
  const sessionId = state.sessionId;
  try {
    const [goals, workflows, teams, processes, mcp] = await Promise.all([
      api(`/api/sessions/${encodeURIComponent(sessionId)}/goals`),
      api(`/api/sessions/${encodeURIComponent(sessionId)}/workflows`),
      api(`/api/sessions/${encodeURIComponent(sessionId)}/teams`),
      api("/api/processes"),
      api(`/api/mcp/servers?session=${encodeURIComponent(sessionId)}`),
    ]);
    if (state.sessionId !== sessionId) return;
    const agentActivity = await api(
      `/api/sessions/${encodeURIComponent(sessionId)}/agent-activity?limit=20`,
    ).catch(() => ({ items: [] }));
    const sections = [];
    if (goals.goals && goals.goals.length) {
      sections.push(goalPanel(goals.goals));
    }
    if (workflows.workflows && workflows.workflows.length) {
      sections.push(workflowPanel(workflows.workflows));
    }
    if (teams.teams && teams.teams.length) {
      try {
        sections.push(await teamBoardPanel(teams.teams[0]));
      } catch (_) {
        sections.push(workPanel("团队", teams.teams.map((team) => team.name)));
      }
    }
    if (agentActivity.items && agentActivity.items.length) {
      sections.push(agentActivityPanel(agentActivity));
    }
    if (processes.processes && processes.processes.length) {
      sections.push(processPanel(processes.processes));
    }
    if (mcp.servers && mcp.servers.length) {
      sections.push(workPanel("MCP", mcp.servers.map((server) => `${server} · ${mcp.tools} tools`)));
    }
    host.replaceChildren(...sections);
    host.hidden = sections.length === 0;
  } catch (_) {
    host.hidden = true;
  }
}

function renderTranscript(items) {
  if (currentRunMode() === "imagine") {
    renderGallery(items);
    return;
  }
  const stick = state.stick || pinnedToBottom(thread);
  const empty = !items || items.length === 0;
  setSessionCanvas(empty);
  if (empty) {
    thread.replaceChildren(threadEmpty);
    threadEmpty.hidden = true;
    followTail(true);
    return;
  }
  threadEmpty.hidden = true;
  const query = state.transcriptQuery ? state.transcriptQuery.toLowerCase() : "";
  const frag = document.createDocumentFragment();
  for (const item of items) {
    if (query && !String(item.text || "").toLowerCase().includes(query)) continue;
    const kind = item.kind || "system";
    const bubble = bubbleParts(kind);
    setBubbleText(bubble.body, kind, item.text || "", item.details);
    appendAttachmentImages(bubble.body, item.attachments);
    frag.append(bubble.root);
  }
  thread.replaceChildren(frag);
  state.stick = stick;
  followTail(stick);
}

// Open ask_user questionnaire. The card host stays hidden; the dialog is the UI.
let questionWindow = null;
let questionRequest = null;
let questionNotified = null;

function questionsOf(pending) {
  if (pending.questions && pending.questions.length) return pending.questions;
  const options = pending.options || [];
  if (options.length) {
    return [{
      id: "q1",
      kind: "single",
      question: pending.question,
      header: null,
      options: options.map((label) => ({ label, description: null, other: false })),
    }];
  }
  return [{ id: "q1", kind: "text", question: pending.question, header: null, options: [] }];
}

function answerTitle(question) {
  const raw = (question.header && question.header.trim()) || question.question || "";
  const line = String(raw).split(/\r?\n/)[0] || "";
  const title = [...line].filter((ch) => ch !== "：" && ch !== ":").slice(0, 80).join("").trim();
  return title || "问题";
}

function formatQuestionAnswers(questions, values) {
  return questions.map((question, index) => {
    const value = String(values[index] || "").replace(/\r?\n/g, " ").trim();
    return `${index + 1}. ${answerTitle(question)}：${value}`;
  }).join("\n");
}

function notifyQuestion(pending) {
  if (questionNotified === pending.request_id || typeof Notification === "undefined") return;
  questionNotified = pending.request_id;
  const title = "Blora 提问";
  const body = pending.question || "";
  const show = () => {
    try { new Notification(title, { body }); } catch (_) { /* dialog still works */ }
  };
  if (Notification.permission === "granted") show();
  else if (Notification.permission === "default" && Notification.requestPermission) {
    Notification.requestPermission().then((result) => {
      if (result === "granted") show();
    }).catch(() => {});
  }
}

function renderQuestion(session) {
  const host = document.querySelector("#session-question");
  if (host) {
    host.hidden = true;
    host.replaceChildren();
  }
  const pending = session && session.pending_input;
  if (!pending || !window.BloraDialogs) {
    if (questionWindow && !questionWindow.closed) questionWindow.close(true);
    questionWindow = null;
    questionRequest = null;
    return;
  }
  if (questionWindow && questionRequest === pending.request_id) return;
  if (questionWindow && !questionWindow.closed) questionWindow.close(true);
  const questions = questionsOf(pending);
  const sessionId = state.sessionId;
  const requestId = pending.request_id;
  const model = questions.map(() => ({ choice: null, checks: [], other: "", text: "", picked: "", browse: "" }));
  questions.forEach((question, index) => {
    model[index].checks = (question.options || []).map(() => false);
  });
  notifyQuestion(pending);
  const win = window.BloraDialogs.open("ask-user", {
    title: "Blora 提问",
    onClose(result) {
      if (questionWindow === win) {
        questionWindow = null;
        questionRequest = null;
      }
      if (result || state.sessionId !== sessionId) return;
      api(`/api/sessions/${encodeURIComponent(sessionId)}/input`, {
        method: "POST",
        body: JSON.stringify({ request_id: requestId, answer: null }),
      }).catch((error) => showAlert(error.message));
    },
  });
  questionWindow = win;
  questionRequest = requestId;
  const root = document.createElement("div");
  root.className = "ba-ask";
  const submit = document.createElement("button");
  submit.type = "button";
  submit.className = "blora-button";
  submit.dataset.variant = "primary";
  submit.dataset.size = "sm";
  submit.textContent = "提交";
  const valueOf = (index) => {
    const question = questions[index];
    const row = model[index];
    const kind = question.kind;
    if (kind === "single" || kind === "boolean") {
      if (row.choice == null) return "";
      const option = (question.options || [])[row.choice];
      if (!option) return "";
      return option.other ? row.other.trim() : option.label;
    }
    if (kind === "multi") {
      const parts = [];
      (question.options || []).forEach((option, optionIndex) => {
        if (!row.checks[optionIndex]) return;
        parts.push(option.other ? row.other.trim() : option.label);
      });
      if (parts.some((part) => !part)) return "";
      return parts.join(", ");
    }
    if (kind === "text") return row.text.trim();
    return row.picked || "";
  };
  const refresh = () => {
    submit.disabled = questions.some((_, index) => !valueOf(index));
  };
  const paintChoices = (block, index) => {
    const question = questions[index];
    const options = document.createElement("div");
    options.className = "ba-ask__options";
    (question.options || []).forEach((option, optionIndex) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "blora-button";
      button.dataset.size = "sm";
      const selected = question.kind === "multi"
        ? model[index].checks[optionIndex]
        : model[index].choice === optionIndex;
      button.dataset.variant = selected ? "primary" : "ghost";
      button.setAttribute("aria-pressed", String(selected));
      button.textContent = option.other ? "其他" : option.label;
      button.addEventListener("click", () => {
        if (question.kind === "multi") model[index].checks[optionIndex] = !model[index].checks[optionIndex];
        else model[index].choice = optionIndex;
        paintQuestion(block, index);
        refresh();
      });
      options.append(button);
    });
    block.append(options);
    const otherOn = (question.options || []).some((option, optionIndex) => option.other && (
      question.kind === "multi" ? model[index].checks[optionIndex] : model[index].choice === optionIndex
    ));
    if (otherOn) {
      const field = document.createElement("input");
      field.className = "blora-input";
      field.maxLength = 2000;
      field.placeholder = "其他";
      field.setAttribute("aria-label", "其他");
      field.value = model[index].other;
      field.addEventListener("input", () => {
        model[index].other = field.value;
        refresh();
      });
      block.append(field);
      field.focus();
    }
  };
  const loadPicker = async (block, index) => {
    const question = questions[index];
    const picker = document.createElement("div");
    picker.className = "ba-ask__picker";
    const crumb = document.createElement("p");
    crumb.className = "ba-ask__prompt";
    crumb.textContent = model[index].browse || ".";
    picker.append(crumb);
    if (question.kind === "folder") {
      const pick = document.createElement("button");
      pick.type = "button";
      pick.className = "blora-button";
      pick.dataset.variant = "secondary";
      pick.dataset.size = "sm";
      pick.textContent = "选择此文件夹";
      pick.addEventListener("click", () => {
        model[index].picked = model[index].browse || ".";
        paintQuestion(block, index);
        refresh();
      });
      picker.append(pick);
    }
    if (model[index].browse) {
      const parent = document.createElement("button");
      parent.type = "button";
      parent.className = "blora-button";
      parent.dataset.variant = "ghost";
      parent.dataset.size = "sm";
      parent.textContent = "..";
      parent.addEventListener("click", () => {
        const path = model[index].browse;
        const slash = path.lastIndexOf("/");
        model[index].browse = slash < 0 ? "" : path.slice(0, slash);
        paintQuestion(block, index);
      });
      picker.append(parent);
    }
    const list = document.createElement("div");
    list.className = "ba-ask__options";
    picker.append(list);
    block.append(picker);
    const requested = model[index].browse || ".";
    try {
      const query = new URLSearchParams({ path: requested });
      if (sessionId) query.set("session", sessionId);
      const data = await api(`/api/workspace/list?${query}`);
      if (questionWindow !== win || model[index].browse !== (requested === "." ? "" : requested)) return;
      const names = (data.entries || []).filter((name) => ![".", "..", "./", "../"].includes(name));
      names.forEach((name) => {
        const directory = name.endsWith("/");
        if (!directory && question.kind === "folder") return;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "blora-button";
        button.dataset.variant = "ghost";
        button.dataset.size = "sm";
        button.textContent = name;
        button.addEventListener("click", () => {
          const bare = directory ? name.slice(0, -1) : name;
          const next = model[index].browse ? `${model[index].browse}/${bare}` : bare;
          if (directory) {
            model[index].browse = next;
            paintQuestion(block, index);
          } else if (question.kind === "file") {
            model[index].picked = next;
            paintQuestion(block, index);
            refresh();
          }
        });
        list.append(button);
      });
    } catch (error) {
      const note = document.createElement("p");
      note.className = "ba-ask__prompt";
      note.textContent = error.message;
      picker.append(note);
    }
  };
  const paintQuestion = (block, index) => {
    const question = questions[index];
    block.replaceChildren();
    const title = document.createElement("h3");
    title.textContent = answerTitle(question);
    const prompt = document.createElement("p");
    prompt.className = "ba-ask__prompt";
    prompt.textContent = question.question;
    block.append(title, prompt);
    if (question.kind === "text") {
      const field = document.createElement("input");
      field.className = "blora-input";
      field.maxLength = 2000;
      field.setAttribute("aria-label", answerTitle(question));
      field.value = model[index].text;
      field.addEventListener("input", () => {
        model[index].text = field.value;
        refresh();
      });
      block.append(field);
    } else if (question.kind === "folder" || question.kind === "file") {
      if (model[index].picked) {
        const picked = document.createElement("p");
        picked.className = "ba-ask__prompt";
        picked.textContent = `已选 ${model[index].picked}`;
        block.append(picked);
      }
      loadPicker(block, index);
    } else {
      paintChoices(block, index);
    }
  };
  questions.forEach((question, index) => {
    const block = document.createElement("section");
    block.className = "ba-ask__question";
    root.append(block);
    paintQuestion(block, index);
  });
  const actions = document.createElement("div");
  actions.className = "ba-ask__actions";
  const skip = document.createElement("button");
  skip.type = "button";
  skip.className = "blora-button";
  skip.dataset.variant = "ghost";
  skip.dataset.size = "sm";
  skip.textContent = "跳过";
  skip.addEventListener("click", () => win.close());
  submit.addEventListener("click", async () => {
    const values = questions.map((_, index) => valueOf(index));
    if (values.some((value) => !value)) return;
    submit.disabled = true;
    try {
      await api(`/api/sessions/${encodeURIComponent(sessionId)}/input`, {
        method: "POST",
        body: JSON.stringify({
          request_id: requestId,
          answer: formatQuestionAnswers(questions, values),
        }),
      });
      win.close(true);
    } catch (error) {
      showAlert(error.message);
      refresh();
    }
  });
  actions.append(skip, submit);
  root.append(actions);
  win.body.replaceChildren(root);
  refresh();
}

function renderGallery(items) {
  const board = imagineBoard(items);
  const empty = board.cards.length === 0 && board.errors.length === 0;
  setSessionCanvas(empty);
  thread.replaceChildren();
  if (empty) {
    followTail(true);
    return;
  }
  const gallery = document.createElement("div");
  gallery.className = "ba-gallery";
  for (const message of board.errors) {
    const alert = document.createElement("blora-alert");
    alert.setAttribute("variant", "danger");
    alert.textContent = message;
    gallery.append(alert);
  }
  for (const card of board.cards) {
    const figure = document.createElement("figure");
    figure.className = "ba-card";
    if (state.sessionId && card.session === state.sessionId) {
      const image = document.createElement("img");
      image.alt = card.prompt || "生成的图片";
      image.src = `/api/sessions/${encodeURIComponent(state.sessionId)}/images/${encodeURIComponent(card.name)}`;
      figure.append(image);
    }
    const caption = document.createElement("figcaption");
    caption.textContent = card.prompt || card.path;
    figure.append(caption);
    gallery.append(figure);
  }
  thread.append(gallery);
}

function renderSessions(sessions) {
  const group = document.querySelector("#session-list");
  if (!group) return;
  const visibleSessions = sessions || [];
  state.sessionsList = visibleSessions;
  const activeKey = state.view === "session" ? state.sessionId : null;
  const sig = JSON.stringify(visibleSessions.map(s => [s.id, s.title, s.id === activeKey, s.updated_at, s.run_status, s.workspace_path, s.preview]));
  if (group.dataset.renderSig !== sig) {
    group.dataset.renderSig = sig;
    const frag = document.createDocumentFragment();
    for (const session of visibleSessions) {
      const link = document.createElement("a");
      link.href = `#/session/${encodeURIComponent(session.id)}`;
      link.className = "chat-row";
      if (session.id === activeKey) link.setAttribute("aria-current", "page");
      link.dataset.status = session.run_status || "";
      const name = document.createElement("strong");
      name.textContent = session.title || "未命名会话";
      link.dataset.initial = Array.from(name.textContent.trim())[0] || "B";
      const preview = document.createElement("small");
      preview.textContent = session.preview || session.workspace_path || session.mode;
      const time = document.createElement("time");
      const date = new Date(session.updated_at);
      if (Number.isFinite(date.getTime())) {
        time.dateTime = date.toISOString();
        time.textContent = date.toDateString() === new Date().toDateString()
          ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })
          : date.toLocaleDateString([], { month: "numeric", day: "numeric" });
      }
      link.append(name, time, preview);
      frag.append(link);
    }
    group.replaceChildren(frag);
  }
  sessionEmpty.hidden = visibleSessions.length > 0;
  if (typeof updateSessionPager === "function") updateSessionPager();
  loadSessionPreviews(visibleSessions);
}

// The list shows the last message of each session, the way a messenger does.
// Previews arrive separately, so the rows paint first and fill in after.
async function loadSessionPreviews(sessions) {
  const ids = (sessions || []).map((session) => session.id).filter(Boolean);
  if (!ids.length) return;
  try {
    const response = await api("/api/sessions/previews", {
      method: "POST",
      body: JSON.stringify({ ids: ids.slice(0, 50) }),
      silent: true,
    });
    const previews = new Map(
      (response?.previews || []).map((item) => [item.id, item.preview])
    );
    if (!previews.size) return;
    for (const row of document.querySelectorAll("#session-list .chat-row")) {
      const id = decodeURIComponent((row.getAttribute("href") || "").split("/").pop() || "");
      const preview = previews.get(id);
      if (!preview) continue;
      const target = row.querySelector("small");
      if (target) target.textContent = preview.replace(/\s+/g, " ").trim().slice(0, 80);
    }
  } catch (_) {
    /* previews are optional */
  }
}

function updateSessionPager() {
  const list = state.sessionsList || [];
  const counter = document.querySelector("#session-counter");
  const prev = document.querySelector("#session-prev");
  const next = document.querySelector("#session-next");
  const idx = state.sessionId ? list.findIndex((s) => s.id === state.sessionId) : -1;
  if (counter) {
    counter.textContent = list.length ? `${idx >= 0 ? idx + 1 : 0}/${list.length}` : "0/0";
  }
  if (prev) prev.disabled = idx <= 0;
  if (next) next.disabled = idx < 0 || idx >= list.length - 1;
}

function stepSession(delta) {
  const list = state.sessionsList || [];
  if (!list.length) return;
  const idx = state.sessionId ? list.findIndex((s) => s.id === state.sessionId) : -1;
  const nextIdx = idx < 0 ? 0 : idx + delta;
  if (nextIdx >= 0 && nextIdx < list.length) {
    location.hash = `#/session/${list[nextIdx].id}`;
  }
}

async function refreshSessions() {
  const params = new URLSearchParams();
  if (state.query) params.set("q", state.query);
  if (state.showChildSessions) params.set("include_children", "true");
  const query = params.toString() ? `?${params}` : "";
  const sessions = await api(`/api/sessions${query}`);
  renderSessions(sessions);
  if (!state.sessionId && state.view === "session") {
    title.textContent = "Blora";
    pathEl.textContent = "";
    setSessionCanvas(true);
  }
}

async function selectSession(id) {
  const previousId = state.sessionId;
  const version = ++state.selectionVersion;
  if (state.source) { state.source.close(); state.source = null; }
  if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
  state.reconnecting = false;
  state.reconnectAttempt = 0;
  if (previousId !== id) state.inputQueue?.select(previousId, id);
  state.sessionId = id;
  state.stick = true;
  hideAlert();
  const session = await api(`/api/sessions/${id}`);
  if (version !== state.selectionVersion || state.sessionId !== id) return;
  state.session = session;
  state.eventCursor = Number(session.last_sequence || 0);
  if (state.agentParent && state.agentParent.childSessionId !== id) state.agentParent = null;
  const running = ["running", "waiting_approval", "waiting_input"].includes(session.run_status);
  if (state.running === running) state.inputQueue?.refresh(id);
  setRunning(running);
  window.dispatchEvent(new CustomEvent("blora-session", { detail: session }));
  title.textContent = sessionTitle(session);
  renderSessionBreadcrumb(session);
  pathEl.textContent = `${session.workspace_path} · ${session.mode} · ${session.status}`;
  if (typeof updateSessionPager === "function") updateSessionPager();
  if (typeof document !== "undefined") {
    const metaModel = document.querySelector("#composer-meta-model");
    const metaProvider = document.querySelector("#composer-meta-provider");
    const metaPerm = document.querySelector("#composer-meta-perm");
    if (metaModel) metaModel.textContent = `◈ ${session.model || stored("blora-model") || "默认模型"}`;
    if (metaProvider) metaProvider.textContent = session.provider || stored("blora-provider") || "Blora";
    if (metaPerm) metaPerm.textContent = `◎ ${session.permission_mode || currentPermission()}`;
  }
  window.BloraRightPanel?.refresh?.();
  if (previousId !== id && state.permission === "yolo") applyPermission("ask", false);
  if (session.permission_mode) {
    applyPermission(["bypassPermissions", "yolo"].includes(session.permission_mode)
      ? previousId === id && state.permission === "yolo" ? "bypassPermissions" : "default"
      : session.permission_mode, false);
  }
  if (session.mode) {
    applyRunMode(session.mode, false);
  }
  syncSettingsControls();
  renderUsage(session);
  renderPlan(session);
  renderQuestion(session);
  renderTranscript(session.transcript);
  renderSubagents(session);
  await Promise.all([
    refreshWorkPanels(),
    refreshApprovals(),
    refreshTasks(),
    refreshSessions(),
  ]);
  if (version !== state.selectionVersion || state.sessionId !== id) return;
  if (state.source) state.source.close();
  state.streamingPending = "";
  state.streaming = null;
  connectSessionEvents(id, version);
}

function connectSessionEvents(id, version) {
  if (id !== state.sessionId || version !== state.selectionVersion) return;
  if (state.source) { state.source.close(); state.source = null; }
  const query = state.eventCursor > 0 ? `?after=${encodeURIComponent(state.eventCursor)}` : "";
  const source = new EventSource(`/api/sessions/${encodeURIComponent(id)}/events${query}`);
  state.source = source;
  source.onopen = () => {
    if (state.source !== source || id !== state.sessionId) return;
    state.reconnecting = false;
    state.reconnectAttempt = 0;
  };
  source.onmessage = (message) => {
    let data = null;
    try {
      data = JSON.parse(message.data);
    } catch (_) {
      data = null;
    }
    handleSessionEvent(id, data)
      .catch((error) => showAlert(error.message))
      .finally(() => {
        if (state.source === source && Number(data?.sequence || 0) > state.eventCursor) {
          state.eventCursor = Number(data.sequence);
        }
      });
  };
  source.onerror = () => {
    if (state.source !== source || id !== state.sessionId || version !== state.selectionVersion) return;
    source.close();
    if (state.source === source) state.source = null;
    scheduleSessionReconnect(id, version);
  };
}

function scheduleSessionReconnect(id, version) {
  if (id !== state.sessionId || version !== state.selectionVersion || state.reconnectTimer) return;
  state.reconnecting = true;
  const delay = Math.min(30_000, 500 * (2 ** Math.min(state.reconnectAttempt, 6)));
  state.reconnectAttempt += 1;
  state.reconnectTimer = setTimeout(async () => {
    state.reconnectTimer = null;
    if (id !== state.sessionId || version !== state.selectionVersion) return;
    try {
      const latest = await api(`/api/sessions/${encodeURIComponent(id)}`, { silent: true });
      if (id !== state.sessionId || version !== state.selectionVersion) return;
      const latestSequence = Number(latest.last_sequence || 0);
      const currentSequence = Number(state.eventCursor || 0);
      if (latestSequence < currentSequence) {
        connectSessionEvents(id, version);
        return;
      }
      state.session = latest;
      state.eventCursor = latestSequence;
      renderSessionSnapshot(latest);
      state.inputQueue.refresh(id);
      connectSessionEvents(id, version);
    } catch (_) {
      scheduleSessionReconnect(id, version);
    }
  }, delay);
}

// Apply one live event without refetching the whole session where possible.
// Assistant deltas append to an in-progress bubble; structural events refetch
// only the panel they affect.
async function handleSessionEvent(id, data) {
  if (!data || id !== state.sessionId) {
    return;
  }
  const kind = data.type || "";
  const payload = data.payload || {};
  const sequence = Number(data.sequence || 0);
  if (kind === "snapshot") {
    if (payload && payload.cursor_reset && sequence !== state.eventCursor) {
      state.eventCursor = sequence;
      const latest = await api(`/api/sessions/${encodeURIComponent(id)}`, { silent: true });
      if (id !== state.sessionId) return;
      state.agents.clear();
      state.session = latest;
      state.eventCursor = Number(latest.last_sequence || sequence || 0);
      renderSessionSnapshot(latest);
    }
    return;
  }
  if (sequence > 0 && sequence <= Number(state.eventCursor || 0)) return;
  if (applySubagentEvent(data, id)) return;
  if (sequence > 0) state.eventCursor = sequence;
  if (data.status) {
    setRunning(["running", "waiting_approval", "waiting_input"].includes(data.status));
  }
  if (kind === "assistant.delta") {
    appendStreamingText(payload.text || "");
    return;
  }
  if (kind === "user.input") {
    state.inputQueue.refresh(id);
    resetStreamingState();
    appendBubble("user", payload.text || "", payload.attachments);
    return;
  }
  if (kind === "tool.requested") {
    appendBubble("tool", `${payload.tool || "tool"} …`);
    return;
  }
  if (kind.startsWith("approval.")) {
    await refreshApprovals();
    return;
  }
  if (kind.startsWith("task.")) {
    await refreshTasks();
    return;
  }
  if (
    kind === "assistant.message.completed" ||
    kind === "assistant.reasoning" ||
    kind.startsWith("input.") ||
    kind === "skill.changed" ||
    kind === "tool.completed" ||
    kind === "tool.failed" ||
    kind === "routing.changed" ||
    kind.startsWith("run.") ||
    kind.startsWith("subagent.") ||
    kind.startsWith("goal.") ||
    kind.startsWith("team.") ||
    kind.startsWith("workflow.") ||
    kind.startsWith("context.") ||
    kind === "snapshot"
  ) {
    resetStreamingState();
    const latest = await api(`/api/sessions/${id}`);
    if (id !== state.sessionId || (state.session && latest.last_sequence < state.session.last_sequence)) return;
    state.session = latest;
    setRunning(["running", "waiting_approval", "waiting_input"].includes(latest.run_status));
    window.dispatchEvent(new CustomEvent("blora-session", { detail: latest }));
    renderSessionSnapshot(latest);
    await refreshWorkPanels();
  }
}

function renderSessionSnapshot(session) {
  setRunning(["running", "waiting_approval", "waiting_input"].includes(session.run_status));
  window.dispatchEvent(new CustomEvent("blora-session", { detail: session }));
  title.textContent = sessionTitle(session);
  pathEl.textContent = `${session.workspace_path} · ${session.mode} · ${session.status}`;
  renderSessionBreadcrumb(session);
  renderUsage(session);
  renderPlan(session);
  renderQuestion(session);
  renderTranscript(session.transcript);
  renderSubagents(session);
}

function renderSessionBreadcrumb(session) {
  const host = document.querySelector("#session-breadcrumb");
  if (!host) return;
  const parentId = session?.parent_session_id || state.agentParent?.parentSessionId;
  const role = session?.role_context?.role || state.agentParent?.role;
  const isOwnChild = state.agentParent?.childSessionId === state.sessionId;
  if (!parentId || (state.agentParent && !isOwnChild)) {
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  const parent = document.createElement("a");
  parent.href = `#/session/${encodeURIComponent(parentId)}`;
  parent.textContent = state.agentParent?.parentTitle || "父会话";
  const separator = document.createTextNode(role ? ` / ${role}` : " / 子会话");
  host.replaceChildren(parent, separator);
  host.hidden = false;
}

function appendBubble(kind, text, attachments) {
  if (currentRunMode() === "imagine") {
    return;
  }
  setSessionCanvas(false);
  threadEmpty.hidden = true;
  if (threadEmpty.parentElement === thread) {
    threadEmpty.remove();
  }
  const bubble = bubbleParts(kind);
  const node = setBubbleText(bubble.body, kind, text);
  appendAttachmentImages(bubble.body, attachments);
  thread.append(bubble.root);
  followTail(false);
  return node;
}

function flushStreamingText() {
  if (state.streamingRaf && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(state.streamingRaf);
  }
  state.streamingRaf = 0;
  const pending = state.streamingPending || "";
  state.streamingPending = "";
  if (!pending || !state.streaming) return;
  const current = state.streaming.getAttribute("source") || "";
  state.streaming.setAttribute("source", current + pending);
  followTail(false);
}

function resetStreamingState() {
  flushStreamingText();
  state.streaming = null;
}

function appendStreamingText(text) {
  if (!text || currentRunMode() === "imagine") {
    return;
  }
  if (!state.streaming) {
    state.streaming = appendBubble("assistant", "");
  }
  state.streamingPending = (state.streamingPending || "") + text;
  if (typeof requestAnimationFrame !== "function") {
    flushStreamingText();
    return;
  }
  if (!state.streamingRaf) {
    state.streamingRaf = requestAnimationFrame(flushStreamingText);
  }
}

async function applyRoute() {
  if (location.hash === "#/onboarding") {
    if (!onboarding.active) enterOnboarding();
    return;
  }
  if (onboarding.active) leaveOnboarding();
  document.querySelector("blora-sidebar-layout").hidden = false;
  onboarding.lastHash = location.hash || "#/session";
  const parsed = parseHash();
  setView(parsed.view);
  if (parsed.sessionId && parsed.sessionId !== state.sessionId) {
    await selectSession(parsed.sessionId);
  }
  if (parsed.view === "tasks") {
    await refreshTaskPage();
  }
  if (parsed.view === "approvals") {
    await refreshApprovalPage();
  }
  if (parsed.view === "timeline") {
    await refreshTimeline();
  }
  if (parsed.view === "artifacts") {
    await refreshArtifacts();
  }
  if (parsed.view === "workspace") {
    await refreshWorkspace();
  }
  if (parsed.view === "settings") {
    await refreshSettings();
  }
  await refreshSessions();
}

const syncChatName = () => { document.querySelector("#chat-name").textContent = title.textContent || "Blora"; };
new MutationObserver(syncChatName).observe(title, { childList: true, characterData: true, subtree: true });
syncChatName();
document.querySelector("#chat-panel").onclick = () => document.querySelector("#toggle-right-panel").click();
document.querySelector("#chat-stop").onclick = () => document.querySelector("#cancel-run").click();
document.querySelector("#session-details").addEventListener("click", event => {
  if (event.target.closest("button[data-workbench], #export-session, #archive")) event.currentTarget.hidePopover();
});
{
  const tools = document.getElementById("chat-tools");
  tools.addEventListener("beforetoggle", event => {
    if (event.newState !== "open") return;
    const rect = document.querySelector(".chat-plus").getBoundingClientRect();
    tools.style.left = `${Math.max(8, rect.left - 6)}px`;
    tools.style.bottom = `${innerHeight - rect.top + 8}px`;
    tools.style.maxHeight = `${Math.max(100, rect.top - 20)}px`;
  });
  tools.addEventListener("click", event => {
    const button = event.target.closest("button");
    if (!button) return;
    tools.hidePopover();
    if (button.dataset.insert) {
      const box = fieldInput("#prompt") || prompt;
      if (button.dataset.insert === "mention") {
        box.value += (box.value && !box.value.endsWith(" ") ? " " : "") + "@";
        renderMentions("");
      } else {
        if (!box.value.startsWith("/")) box.value = "/" + box.value;
        renderSlash(box.value);
      }
      box.focus();
    }
    if (button.dataset.pick) {
      const picker = document.createElement("input");
      picker.type = "file";
      picker.accept = "image/png,image/jpeg,image/webp,image/gif";
      if (button.dataset.pick === "camera") picker.setAttribute("capture", "environment");
      else picker.multiple = true;
      picker.onchange = () => queueAttachments(Array.from(picker.files || []));
      picker.click();
    }
  });
}

window.addEventListener("hashchange", () => {
  applyRoute().catch((error) => showAlert(error.message));
});

document.querySelector("#new-session").addEventListener("click", async () => {
  hideAlert();
  const session = await api("/api/sessions", {
    method: "POST",
    body: JSON.stringify({ mode: currentRunMode() }),
  });
  location.hash = `#/session/${session.id}`;
});

// Session inputs are durable on the server. Ignore stale reads, including a
// poll that finishes after a mutation or after switching away and back.
const inputQueueHost = document.querySelector("#input-queue");
const composerDrafts = new Map();
const inputAttempts = new Map();
const inputsPath = id => `/api/sessions/${encodeURIComponent(id)}/inputs`;
const inputQueue = state.inputQueue = {
  revision: 0,
  select(previous, id) {
    this.revision++;
    this.snapshot = null;
    this.busy = null;
    this.reading = null;
    inputQueueHost.hidden = true;
    inputQueueHost.replaceChildren();
    if (!previous) return;
    if (prompt.value || state.pendingAttachments?.length) {
      composerDrafts.set(previous, { text: prompt.value, files: state.pendingAttachments || [] });
    }
    const draft = composerDrafts.get(id);
    composerDrafts.delete(id);
    prompt.value = draft?.text || "";
    prompt.style.height = "";
    state.pendingAttachments = draft?.files || [];
    renderPendingAttachments();
    hideSlash();
    hideMentions();
  },
  async refresh(id = state.sessionId, poll = false) {
    if (!id || id !== state.sessionId || (poll && this.reading)) return;
    const revision = ++this.revision;
    this.reading = revision;
    try {
      const snapshot = await api(inputsPath(id), { silent: true });
      if (revision !== this.revision || id !== state.sessionId) return;
      if (JSON.stringify(this.snapshot) === JSON.stringify(snapshot)) return;
      this.snapshot = snapshot;
      renderInputQueue(id);
    } catch (error) {
      if (revision === this.revision && !poll) showAlert(`消息队列同步失败：${error.message}`);
    } finally {
      if (this.reading === revision) this.reading = null;
    }
  },
};

// Queue changes from other clients have no dedicated SSE event.
setInterval(() => {
  if (!document.hidden && state.view === "session") inputQueue.refresh(state.sessionId, true);
}, 4000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) inputQueue.refresh();
});

function confirmInputPermission() {
  if (currentPermission() !== "bypassPermissions") return undefined;
  return window.confirm("当前会话将跳过权限确认。允许这次队列操作在该权限下执行吗？");
}

async function changeInput(id, suffix, method = "POST", body = {}) {
  if (id !== state.sessionId || inputQueue.busy) return false;
  if (suffix !== "clear" && method !== "DELETE") {
    body.confirmed = confirmInputPermission();
    if (body.confirmed === false) return false;
  }
  const action = inputQueue.busy = { id };
  renderInputQueue(id);
  try {
    await api(`${inputsPath(id)}/${suffix}`, {
      method, body: method === "DELETE" ? undefined : JSON.stringify(body),
    });
    return true;
  } catch (error) {
    if (id === state.sessionId) showAlert(error.message);
    return false;
  } finally {
    await inputQueue.refresh(id);
    if (inputQueue.busy === action) {
      inputQueue.busy = null;
      renderInputQueue(id);
    }
  }
}

async function queueCommand(id, args) {
  if (!id) return showAlert("先打开一个会话");
  if (!args) {
    await inputQueue.refresh(id);
    if (id === state.sessionId && inputQueue.snapshot && inputQueueHost.hidden) {
      showNotice("没有待发送的消息", "info", "消息队列");
    }
    return;
  }
  if (args === "clear") {
    if (window.confirm("清空所有待发送消息？")) return changeInput(id, "clear");
    return;
  }
  if (args === "resume") return changeInput(id, "resume");
  const match = args.match(/^(edit|cancel|promote)\s+([1-9]\d*)(?:\s+([\s\S]+))?$/);
  if (!match || (match[1] === "edit") !== Boolean(match[3])) {
    return showAlert("用法：/queue [edit ID 内容 | cancel ID | promote ID | clear | resume]");
  }
  const [, action, item, text] = match;
  if (action === "edit") return changeInput(id, item, "PATCH", { text });
  if (action === "cancel") return changeInput(id, item, "DELETE");
  return changeInput(id, `${item}/promote`);
}

function editInput(id, item) {
  const win = window.BloraDialogs.open(`input-${id}-${item.id}`, { title: "编辑排队消息" });
  const box = document.createElement("textarea");
  box.className = "blora-textarea";
  box.value = item.text;
  box.rows = 4;
  box.setAttribute("aria-label", "排队消息");
  const save = agentButton("保存", "primary", async () => {
    if (!box.value.trim() || id !== state.sessionId) return;
    save.disabled = true;
    if (await changeInput(id, item.id, "PATCH", { text: box.value.trim() })) win.close();
    save.disabled = false;
  });
  win.body.replaceChildren(box, save, agentButton("取消", "ghost", () => win.close()));
  box.focus();
}

function renderInputQueue(id) {
  const { inputs = [], paused } = inputQueue.snapshot || {};
  inputQueueHost.hidden = !inputs.length && !paused;
  inputQueueHost.replaceChildren();
  if (inputQueueHost.hidden) return;
  function row(text) {
    const line = document.createElement("div");
    const label = document.createElement("span");
    label.textContent = text;
    line.append(label);
    inputQueueHost.append(line);
    return (title, action) => line.append(agentButton(title, "ghost", action, inputQueue.busy));
  }
  const header = row(`${paused ? "队列已暂停" : "消息队列"} · ${inputs.length}`);
  if (paused) header("恢复发送", () => changeInput(id, "resume"));
  if (inputs.some(item => item.status === "pending")) header("清空", () => queueCommand(id, "clear"));
  for (const item of inputs) {
    const names = (item.attachments || []).map(file => file.name || file.path).join("、");
    const mode = item.mode === "steer" ? "引导" : "后续";
    const action = row(`#${item.id} ${mode}${item.status === "claimed" ? " · 送达中" : ""}：${item.text}${names ? `\n附件：${names}` : ""}`);
    if (item.status !== "pending") continue;
    action("编辑", () => editInput(id, item));
    action("撤回", () => changeInput(id, item.id, "DELETE"));
    if (item.mode === "follow_up") action("提升为引导", () => changeInput(id, `${item.id}/promote`));
  }
}

async function uploadAttachments(id, files, refs = []) {
  for (const file of files.slice(refs.length)) {
    const data = await readFileBase64(file);
    refs.push(await api(`/api/sessions/${encodeURIComponent(id)}/attachments`, {
      method: "POST",
      body: JSON.stringify({ kind: file.type.startsWith("image/") ? "image" : "file",
        mime: file.type || "application/octet-stream", name: file.name, data }),
    }));
  }
  return refs;
}

function matchesInput(attempt, text, files) {
  return attempt && attempt.text === text && attempt.files.length === files.length
    && files.every((file, index) => file === attempt.files[index]);
}

async function sendInput(id, text, mode, files) {
  let attempt = inputAttempts.get(id);
  if (attempt?.busy) return false;
  const confirmed = confirmInputPermission();
  if (confirmed === false) return false;
  // Keep the same key and uploaded refs on ambiguous network failures.
  if (!matchesInput(attempt, text, files) || attempt.mode !== mode) {
    const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
    attempt = { text, mode, files, key, refs: [] };
    inputAttempts.set(id, attempt);
  }
  attempt.busy = true;
  try {
    await uploadAttachments(id, files, attempt.refs);
    await api(inputsPath(id), { method: "POST", body: JSON.stringify({
      text: text || "请查看附件", mode, client_message_id: attempt.key, confirmed,
      attachments: attempt.refs.length ? attempt.refs : undefined,
    }) });
    inputAttempts.delete(id);
    return true;
  } finally {
    attempt.busy = false;
    inputQueue.refresh(id);
  }
}

function clearSubmittedDraft(id, box, value, files) {
  const active = state.sessionId === id;
  const draft = active ? { text: box.value, files: state.pendingAttachments || [] } : composerDrafts.get(id);
  if (!draft) return;
  if (draft.text === value) draft.text = "";
  draft.files = draft.files.filter(file => !files.includes(file));
  if (!active) return;
  if (!draft.text) {
    box.value = "";
    box.style.height = "";
    hideSlash();
    hideMentions();
  }
  state.pendingAttachments = draft.files;
  renderPendingAttachments();
}

document.querySelector("#composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  hideAlert();
  const box = fieldInput("#prompt") || prompt;
  const value = box.value;
  const text = value.trim();
  const pendingFiles = [...(state.pendingAttachments || [])];
  if (!text && !pendingFiles.length) return;
  const id = state.sessionId;
  const slash = text.startsWith("/") && !pendingFiles.length;
  const steer = slash && text.match(/^\/(?:steer|interject)\s+([\s\S]+)$/i);
  // A retry after the run finished must not create a second, unrelated /run.
  const previous = inputAttempts.get(id);
  const retry = !state.running && matchesInput(previous, text, pendingFiles);
  if (id && (steer || ((state.running || retry) && !slash))) {
    const mode = retry ? previous.mode : !steer && event.submitter?.id === "follow-up" ? "follow_up" : "steer";
    try {
      if (!await sendInput(id, steer ? steer[1] : text, mode, pendingFiles)) return;
      clearSubmittedDraft(id, box, value, pendingFiles);
      if (id === state.sessionId) {
        state.history.push(text);
        state.historyIndex = -1;
        state.draft = "";
        state.stick = true;
      }
    } catch (error) {
      if (id === state.sessionId) showAlert(error.message);
    }
    return;
  }
  if (previous?.busy && !slash) return;
  if (!slash) inputAttempts.delete(id);
  state.history.push(text);
  state.historyIndex = -1;
  state.draft = "";
  box.value = "";
  box.style.height = "";
  hideSlash();
  hideMentions();
  state.stick = true;
  if (text.startsWith("/") && pendingFiles.length === 0) {
    try { await runSlash(text); } catch (error) { showAlert(error.message); }
    return;
  }
  let runSessionId = id;
  try {
    if (!runSessionId) {
      const session = await api("/api/sessions", {
        method: "POST", body: JSON.stringify({ mode: currentRunMode() }),
      });
      runSessionId = session.id;
      await selectSession(runSessionId);
      if (state.sessionId !== runSessionId) return;
      location.hash = `#/session/${runSessionId}`;
    }
    setRunning(true);
    clearSubmittedDraft(runSessionId, box, "", pendingFiles);
    // Freeze the session's options before the asynchronous attachment upload.
    const options = {
      prompt: imaginePrompt(text || "请查看附件"),
      permission_mode: currentPermission(),
      auto_approve: currentPermission() === "bypassPermissions",
      confirmed: currentPermission() === "bypassPermissions",
      provider: state.session?.provider || stored("blora-provider"),
      model: state.session?.model || stored("blora-model"),
      worktree: stored("blora-worktree") === "on" || isChecked(document.querySelector("#pref-worktree")),
    };
    const uploadedAttachments = await uploadAttachments(runSessionId, pendingFiles);
    if (uploadedAttachments.length) options.attachments = uploadedAttachments;
    await api(`/api/sessions/${runSessionId}/run`, { method: "POST", body: JSON.stringify(options) });
  } catch (error) {
    if (state.sessionId === runSessionId) {
      if (!box.value) box.value = value;
      state.pendingAttachments = [...new Set([...pendingFiles, ...(state.pendingAttachments || [])])];
      renderPendingAttachments();
      setRunning(false);
      showAlert(error.message);
    } else {
      const draft = composerDrafts.get(runSessionId);
      composerDrafts.set(runSessionId, { text: draft?.text || value, files: [...pendingFiles, ...(draft?.files || [])] });
    }
    return;
  }
  if (state.sessionId === runSessionId) await selectSession(runSessionId);
});

let workOrbHandle = null;

function ensureWorkOrb() {
  const canvas = document.querySelector("#work-orb");
  const api = window.BloraThinkingOrb;
  if (!canvas || !api) {
    return null;
  }
  if (!workOrbHandle) {
    workOrbHandle = api.attachThinkingOrb(canvas, { state: "working", size: 20 });
  }
  return { canvas, handle: workOrbHandle };
}

window.addEventListener("blora-orb-ready", () => setWorkOrb(state.running));

function setWorkOrb(running) {
  const orb = ensureWorkOrb();
  if (!orb) {
    return;
  }
  orb.canvas.hidden = !running;
  orb.canvas.setAttribute("aria-hidden", running ? "false" : "true");
  orb.handle.setPaused(!running);
}

function setRunning(running) {
  if (state.running !== running) inputQueue.refresh();
  state.running = running;
  document.querySelector("#chat-stop").hidden = !running;
  document.querySelector("#follow-up").hidden = !running;
  paintComposer(currentRunMode());
  setWorkOrb(running);
}

function renderSubagents(session) {
  reconcileAgentSnapshot(state.sessionId, session.subagents || [], { sequence: session.last_sequence });
}

const TERMINAL_AGENT_STATES = new Set(["completed", "failed", "cancelled", "interrupted"]);
const RUNNING_AGENT_STATES = new Set(["queued", "running"]);
const AGENT_CAPACITY = 3;
const HISTORY_TO_AGENT_KIND = Object.freeze({
  "subagent.spawned": "spawned",
  "subagent.resumed": "resumed",
  "subagent.message": "progress",
  "subagent.completed": "completed",
  "subagent.failed": "failed",
});

function agentStatusText(item) {
  if (item.cancel_requested && item.status === "running") return "取消请求已发出";
  return ({
    queued: "等待启动",
    running: "运行中",
    completed: "已完成",
    failed: "失败",
    cancelled: "已取消",
    interrupted: "已中断",
  })[item.status] || item.status || "未知";
}

function agentStatusVariant(item) {
  if (item.status === "completed") return "success";
  if (item.status === "failed" || item.status === "cancelled" || item.status === "interrupted") return "danger";
  return item.cancel_requested ? "warning" : "primary";
}

function agentDurationText(item) {
  if (Number.isFinite(item.duration_ms)) return agentMillisecondsText(Number(item.duration_ms));
  const start = Date.parse(item.created_at || item.spawned_at || "");
  if (!Number.isFinite(start)) return "";
  const end = TERMINAL_AGENT_STATES.has(item.status)
    ? Date.parse(item.updated_at || item.completed_at || "")
    : Date.now();
  return agentMillisecondsText((Number.isFinite(end) ? end : Date.now()) - start);
}

function agentMillisecondsText(value) {
  const seconds = Math.max(0, Math.floor(Number(value || 0) / 1000));
  if (seconds < 60) return `${seconds}秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}分${seconds % 60}秒`;
  return `${Math.floor(seconds / 3600)}时${Math.floor((seconds % 3600) / 60)}分`;
}

function normalizeAgentItem(item) {
  if (!item || typeof item !== "object" || !item.id) return null;
  const status = String(item.status || "queued");
  return {
    ...item,
    id: String(item.id),
    role: String(item.role || "agent"),
    status,
    child_session_id: item.child_session_id ? String(item.child_session_id) : null,
    summary: item.summary == null ? null : String(item.summary),
    progress: item.progress == null ? "" : String(item.progress),
    cancel_requested: Boolean(item.cancel_requested),
    duration_ms: Number.isFinite(item.duration_ms) ? Number(item.duration_ms) : null,
    input_tokens: Number(item.input_tokens || 0),
    output_tokens: Number(item.output_tokens || 0),
    turns: Number(item.turns || 0),
    event_sequence: Number(item.event_sequence || item.sequence || 0),
    created_at: item.created_at || item.spawned_at || null,
    updated_at: item.updated_at || null,
  };
}

function mergeAgentRecord(previous, incoming) {
  if (!previous) return incoming;
  const previousSequence = Number(previous.event_sequence || 0);
  const incomingSequence = Number(incoming.event_sequence || 0);
  if (previousSequence > incomingSequence) return previous;
  const merged = { ...previous, ...incoming };
  merged.child_session_id = incoming.child_session_id || previous.child_session_id || null;
  merged.cancel_requested = incoming.status === "running"
    && Boolean(incoming.cancel_requested || (previous.status === "running" && previous.cancel_requested));
  return merged;
}

function applyHistoryAgentEvent(kind, payload, sequence) {
  const agentId = payload && (payload.agent_id || payload.id);
  if (!agentId) return null;
  const id = String(agentId);
  const previous = state.agents.get(id) || null;
  const current = normalizeAgentItem(previous || {
    id,
    role: payload.role || "agent",
    status: "queued",
    child_session_id: payload.child_session_id || null,
  });
  const incoming = { ...current, event_sequence: Number(sequence || current.event_sequence || 0) };
  if (kind === "spawned") {
    incoming.status = current.status === "queued" || !current.status ? "running" : current.status;
    incoming.role = String(payload.role || current.role);
    incoming.child_session_id = payload.child_session_id ? String(payload.child_session_id) : current.child_session_id;
  } else if (kind === "resumed") {
    return normalizeAgentItem({ id, role: current.role, child_session_id: current.child_session_id,
      status: "running", event_sequence: incoming.event_sequence, created_at: payload.timestamp });
  } else if (kind === "progress") {
    if (RUNNING_AGENT_STATES.has(current.status)) incoming.progress = String(payload.text || payload.progress || "");
  } else if (kind === "completed") {
    incoming.status = "completed";
    incoming.summary = payload.summary == null ? current.summary : String(payload.summary);
    incoming.input_tokens = Number(payload.input_tokens || 0);
    incoming.output_tokens = Number(payload.output_tokens || 0);
    incoming.turns = Number(payload.turns || 0);
    incoming.progress = "";
  } else if (kind === "failed") {
    const terminal = ["failed", "cancelled", "interrupted"].includes(payload.status)
      ? payload.status
      : terminalStatusFromError(payload.error);
    incoming.status = terminal;
    incoming.summary = String(payload.error || payload.summary || "子代理失败");
    incoming.progress = "";
  }
  return mergeAgentRecord(previous, incoming);
}

function terminalStatusFromError(error) {
  const text = String(error || "").toLowerCase();
  if (text === "cancelled" || text.includes("cancel")) return "cancelled";
  if (text === "interrupted" || text.includes("interrupt")) return "interrupted";
  return "failed";
}

function reconcileAgentSnapshot(sessionId, items, options = {}) {
  if (!sessionId) {
    state.agents = new Map();
    state.agentsSessionId = null;
    state.agentActions = new Map();
    state.agentAnnouncement = "";
    renderAgentPanel();
    return;
  }
  if (state.agentsSessionId !== sessionId) {
    state.agents = new Map();
    state.agentsSessionId = sessionId;
    state.agentsEpoch += 1;
    state.agentActions = new Map();
    state.agentAnnouncement = "";
  }
  const seen = new Set();
  const announcements = [];
  const sequence = Number(options.sequence || 0);
  for (const raw of items || []) {
    const normalized = normalizeAgentItem({ ...raw, event_sequence: sequence || raw?.event_sequence });
    if (!normalized) continue;
    seen.add(normalized.id);
    const previous = state.agents.get(normalized.id) || null;
    const next = mergeAgentRecord(previous, normalized);
    if (!previous && RUNNING_AGENT_STATES.has(next.status)) announcements.push(`${next.role} 已开始`);
    if (previous && !TERMINAL_AGENT_STATES.has(previous.status) && TERMINAL_AGENT_STATES.has(next.status)) {
      announcements.push(`${next.role} ${agentStatusText(next)}`);
    }
    state.agents.set(next.id, next);
  }
  if (options.authoritative !== false) {
    for (const id of [...state.agents.keys()]) {
      if (!seen.has(id) && state.agents.get(id).event_sequence <= sequence) state.agents.delete(id);
    }
  }
  if (announcements.length) state.agentAnnouncement = announcements.at(-1);
  renderAgentPanel();
}

function applySubagentEvent(data, id = state.sessionId) {
  if (!data || !id || id !== state.sessionId) return false;
  const kind = HISTORY_TO_AGENT_KIND[data.type];
  if (!kind) return false;
  const sequence = Number(data.sequence || 0);
  if (sequence > 0 && sequence <= Number(state.eventCursor || 0)) return true;
  if (sequence > 0) state.eventCursor = sequence;
  const next = applyHistoryAgentEvent(kind, { ...data.payload, timestamp: data.timestamp }, sequence);
  if (!next) return true;
  const previous = state.agents.get(next.id) || null;
  const changedTerminal = previous && !TERMINAL_AGENT_STATES.has(previous.status) && TERMINAL_AGENT_STATES.has(next.status);
  state.agents.set(next.id, next);
  if (!previous && RUNNING_AGENT_STATES.has(next.status)) state.agentAnnouncement = `${next.role} 已开始`;
  if (kind === "resumed") state.agentAnnouncement = `${next.role} 已恢复`;
  if (changedTerminal) state.agentAnnouncement = `${next.role} ${agentStatusText(next)}`;
  renderAgentPanel();
  return true;
}

function shortAgentId(id) {
  const text = String(id || "");
  return text.length > 14 ? `${text.slice(0, 9)}…${text.slice(-4)}` : text;
}

function agentSummaryNode(item) {
  if (!item.summary) return null;
  const text = String(item.summary);
  if (text.length <= 280) {
    const summary = document.createElement("p");
    summary.className = "ba-subagent__summary";
    summary.textContent = text;
    return summary;
  }
  const details = document.createElement("details");
  details.className = "ba-subagent__summary";
  const summary = document.createElement("summary");
  summary.textContent = "展开摘要";
  const full = document.createElement("p");
  full.textContent = text;
  details.append(summary, full);
  return details;
}

function agentButton(label, variant, action, disabled = false) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "blora-button";
  button.dataset.variant = variant;
  button.dataset.size = "sm";
  button.textContent = label;
  button.disabled = Boolean(disabled);
  button.setAttribute("aria-label", label);
  button.addEventListener("click", action);
  return button;
}

function renderAgentPanel() {
  if (!subagents || !agentsList) return;
  const items = [...state.agents.values()];
  subagents.hidden = items.length === 0;
  agentsList.replaceChildren();
  const running = items.filter(item => RUNNING_AGENT_STATES.has(item.status)).length;
  const count = document.querySelector("#agents-count");
  if (count) count.textContent = `${running}/${AGENT_CAPACITY} 运行 · 共 ${items.length} 个`;
  if (agentsLive) agentsLive.textContent = state.agentAnnouncement || "";
  const cap = document.querySelector("#agents-capacity");
  if (cap) cap.textContent = running >= AGENT_CAPACITY ? `已达到 ${AGENT_CAPACITY} 个直接子代理额度` : "";
  for (const item of items) {
    const card = document.createElement("article");
    card.className = "ba-subagent";
    card.dataset.agentId = item.id;
    card.setAttribute("role", "listitem");
    const main = document.createElement("div");
    main.className = "ba-subagent__main";
    const topline = document.createElement("div");
    topline.className = "ba-subagent__topline";
    const role = document.createElement("span");
    role.className = "ba-subagent__role";
    role.textContent = item.role;
    const tag = document.createElement("span");
    tag.className = "blora-tag";
    tag.dataset.variant = agentStatusVariant(item);
    tag.textContent = agentStatusText(item);
    topline.append(role, tag);
    const meta = document.createElement("div");
    meta.className = "ba-subagent__meta";
    const agentId = document.createElement("span");
    agentId.className = "ba-subagent__id";
    agentId.title = item.id;
    agentId.textContent = shortAgentId(item.id);
    meta.append(agentId);
    const duration = agentDurationText(item);
    if (duration) meta.append(`${duration}`);
    main.append(topline, meta);
    if (item.progress) {
      const progress = document.createElement("p");
      progress.className = "ba-subagent__progress";
      progress.textContent = item.progress;
      main.append(progress);
    }
    const summary = agentSummaryNode(item);
    if (summary) main.append(summary);
    const actionHost = document.createElement("div");
    actionHost.className = "ba-subagent__actions";
    const busy = state.agentActions.get(`${item.id}:cancel`) || state.agentActions.get(`${item.id}:steer`) || state.agentActions.get(`${item.id}:resume`);
    if (item.child_session_id) {
      actionHost.append(agentButton("打开子会话", "ghost", () => {
        state.agentParent = {
          parentSessionId: state.sessionId,
          parentTitle: sessionTitle(state.session || {}),
          childSessionId: item.child_session_id,
          agentId: item.id,
          role: item.role,
        };
        location.hash = `#/session/${encodeURIComponent(item.child_session_id)}`;
      }));
    }
    if (RUNNING_AGENT_STATES.has(item.status)) {
      actionHost.append(agentButton("插话", "ghost", () => openAgentSteer(item), Boolean(busy)));
      actionHost.append(agentButton(item.cancel_requested ? "取消请求已发出" : "取消", "ghost", () => requestAgentCancel(item), Boolean(busy || item.cancel_requested)));
    } else if (TERMINAL_AGENT_STATES.has(item.status)) {
      actionHost.append(agentButton("恢复", "ghost", () => openAgentResume(item), Boolean(busy)));
    }
    card.append(main, actionHost);
    const noticeKey = `${item.id}:notice`;
    const notice = state.agentActions.get(noticeKey);
    if (notice) {
      const message = document.createElement("p");
      message.className = "ba-subagent__notice";
      message.dataset.variant = notice.variant || "";
      message.textContent = notice.text;
      card.append(message);
      if (notice.retry) {
        card.append(agentButton("重试", "secondary", notice.retry));
      }
    }
    agentsList.append(card);
  }
  enhance();
}

function openAgentDialog(title, form, actions) {
  if (!window.BloraDialogs) return null;
  const win = window.BloraDialogs.open(`agent-${title}`, { title });
  form.append(actions);
  win.body.replaceChildren(form);
  return win;
}

function openAgentSteer(item) {
  const key = `${item.id}:steer`;
  if (state.agentActions.has(key)) return;
  const form = document.createElement("form");
  form.className = "ba-agent-dialog__field";
  form.method = "dialog";
  const label = document.createElement("label");
  label.textContent = `向 ${item.role} 插话`;
  const input = document.createElement("textarea");
  input.className = "blora-textarea";
  input.required = true;
  label.append(input);
  form.append(label);
  const actions = document.createElement("div");
  actions.className = "ba-agent-dialog__actions";
  const cancel = agentButton("取消", "ghost", () => win?.close());
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = "blora-button";
  submit.dataset.variant = "primary";
  submit.textContent = "发送";
  actions.append(cancel, submit);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const message = input.value.trim();
    if (!message) return;
    submit.disabled = true;
    try {
      await runAgentAction(item.id, "steer", () => api(`/api/agents/${encodeURIComponent(item.id)}/steer`, { method: "POST", body: JSON.stringify({ message }) }));
      state.agentActions.set(`${item.id}:notice`, { text: "消息已排队，将在下一轮送达", variant: "" });
      win?.close(true);
      renderAgentPanel();
    } catch (error) {
      input.disabled = false;
      submit.disabled = false;
    }
  });
  const win = openAgentDialog(`向 ${item.role} 插话`, form, actions);
  if (win) input.focus();
}

function openAgentResume(item) {
  const key = `${item.id}:resume`;
  if (state.agentActions.has(key)) return;
  if (!TERMINAL_AGENT_STATES.has(item.status)) return;
  const form = document.createElement("form");
  form.className = "ba-agent-dialog__field";
  form.method = "dialog";
  const label = document.createElement("label");
  label.textContent = `继续 ${item.role} 的任务`;
  const input = document.createElement("textarea");
  input.className = "blora-textarea";
  input.required = true;
  label.append(input);
  form.append(label);
  const actions = document.createElement("div");
  actions.className = "ba-agent-dialog__actions";
  const cancel = agentButton("取消", "ghost", () => win?.close());
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = "blora-button";
  submit.dataset.variant = "primary";
  submit.textContent = "继续";
  actions.append(cancel, submit);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const prompt = input.value.trim();
    if (!prompt) return;
    submit.disabled = true;
    try {
      await runAgentAction(item.id, "resume", () => api(`/api/agents/${encodeURIComponent(item.id)}/resume`, { method: "POST", body: JSON.stringify({ prompt }) }));
      state.agentActions.set(`${item.id}:notice`, { text: "恢复请求已提交", variant: "" });
      win?.close(true);
      renderAgentPanel();
    } catch (error) {
      submit.disabled = false;
    }
  });
  const win = openAgentDialog(`继续 ${item.role}`, form, actions);
  if (win) input.focus();
}

async function runAgentAction(agentId, action, request) {
  const key = `${agentId}:${action}`;
  if (state.agentActions.has(key)) return null;
  state.agentActions.set(key, { pending: true });
  renderAgentPanel();
  try {
    const result = await request();
    state.agentActions.delete(`${agentId}:notice`);
    return result;
  } catch (error) {
    const message = error?.message || String(error);
    state.agentActions.set(`${agentId}:notice`, {
      text: `操作失败：${message}`,
      variant: "danger",
      retry: () => runAgentAction(agentId, action, request).catch(() => {}),
    });
    throw error;
  } finally {
    state.agentActions.delete(key);
    renderAgentPanel();
  }
}

async function requestAgentCancel(item) {
  if (item.cancel_requested) return;
  const confirmed = window.BloraWorkbench?.confirm
    ? await window.BloraWorkbench.confirm("取消子代理", `确认请求取消 ${item.role}？终态以执行进程确认为准。`)
    : window.confirm(`确认请求取消 ${item.role}？`);
  if (!confirmed) return;
  try {
    const response = await runAgentAction(item.id, "cancel", () => api(`/api/agents/${encodeURIComponent(item.id)}/cancel`, { method: "POST", body: "{}" }));
    const outcome = response?.outcome || {};
    const current = state.agents.get(item.id);
    if (current && outcome.status === "already_terminal") {
      state.agents.set(item.id, { ...current, cancel_requested: false });
      state.agentActions.set(`${item.id}:notice`, { text: "子代理已经结束", variant: "" });
    } else if (current) {
      state.agents.set(item.id, mergeAgentRecord(current, { ...current, cancel_requested: true }));
      state.agentActions.set(`${item.id}:notice`, { text: "取消请求已发出，等待终态", variant: "" });
    }
    renderAgentPanel();
  } catch (_) {}
}

function listOrEmpty(list, empty, count) {
  empty.hidden = count > 0;
  list.hidden = count === 0;
}

function taskItem(task, actions) {
  const item = document.createElement("div");
  item.className = "blora-list__item";
  const meta = document.createElement("div");
  meta.className = "blora-list__meta";
  const name = document.createElement("div");
  name.className = "blora-list__title";
  name.textContent = task.title;
  const desc = document.createElement("div");
  desc.className = "blora-list__desc";
  desc.textContent = `${task.status} · ${task.attempt}${task.cron ? ` · ${task.cron}` : ""}`;
  meta.append(name, desc);
  const badge = document.createElement("span");
  badge.className = "blora-badge";
  badge.dataset.shape = "pill";
  badge.dataset.variant = task.status === "completed" ? "success" : "neutral";
  badge.textContent = task.status;
  item.append(meta, badge);
  if (actions) {
    item.append(actions);
  }
  return item;
}

async function refreshTasks() {
  const query = state.sessionId ? `?session=${state.sessionId}` : "";
  const tasks = await api(`/api/tasks${query}`);
  taskList.replaceChildren();
  listOrEmpty(taskList, taskEmpty, tasks.length);
  for (const task of tasks) {
    taskList.append(taskItem(task));
  }
}

async function refreshTaskPage() {
  const list = document.querySelector("#task-page-list");
  const empty = document.querySelector("#task-page-empty");
  const tasks = await api("/api/tasks");
  list.replaceChildren();
  listOrEmpty(list, empty, tasks.length);
  for (const task of tasks) {
    const actions = document.createElement("div");
    actions.className = "ba-toolbar__actions";
    const pause = document.createElement("button");
    pause.type = "button";
    pause.className = "blora-button";
    pause.dataset.variant = "ghost";
    pause.dataset.size = "sm";
    pause.textContent = "暂停";
    pause.addEventListener("click", async () => {
      await api(`/api/tasks/${task.id}/pause`, { method: "POST", body: "{}" });
      await refreshTaskPage();
    });
    const resume = document.createElement("button");
    resume.type = "button";
    resume.className = "blora-button";
    resume.dataset.variant = "ghost";
    resume.dataset.size = "sm";
    resume.textContent = "恢复";
    resume.addEventListener("click", async () => {
      await api(`/api/tasks/${task.id}/resume`, { method: "POST", body: "{}" });
      await refreshTaskPage();
    });
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "blora-button";
    cancel.dataset.variant = "ghost";
    cancel.dataset.size = "sm";
    cancel.textContent = "取消";
    cancel.addEventListener("click", async () => {
      await api(`/api/tasks/${task.id}/cancel`, { method: "POST", body: "{}" });
      await refreshTaskPage();
    });
    actions.append(pause, resume, cancel);
    list.append(taskItem(task, actions));
  }
  enhance();
}

function approvalItem(row, onDone) {
  const item = document.createElement("div");
  item.className = "blora-list__item";
  const meta = document.createElement("div");
  meta.className = "blora-list__meta";
  const name = document.createElement("div");
  name.className = "blora-list__title";
  name.textContent = row.summary;
  meta.append(name);
  const allow = document.createElement("button");
  allow.type = "button";
  allow.className = "blora-button";
  allow.dataset.variant = "primary";
  allow.dataset.size = "sm";
  allow.textContent = "允许";
  allow.addEventListener("click", async () => {
    await api(`/api/approvals/${row.id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ allow: true }),
    });
    await onDone();
    if (state.view === "approvals") await refreshApprovalPage();
    await refreshApprovals();
  });
  const deny = document.createElement("button");
  deny.type = "button";
  deny.className = "blora-button";
  deny.dataset.variant = "ghost";
  deny.dataset.size = "sm";
  deny.textContent = "拒绝";
  deny.addEventListener("click", async () => {
    await api(`/api/approvals/${row.id}/resolve`, {
      method: "POST",
      body: JSON.stringify({ allow: false }),
    });
    await onDone();
    if (state.view === "approvals") await refreshApprovalPage();
    await refreshApprovals();
  });
  item.append(meta, allow, deny);
  return item;
}

async function refreshApprovals() {
  const strip = document.querySelector("#session-approvals");
  if (!state.sessionId) {
    approvalList.replaceChildren();
    listOrEmpty(approvalList, approvalEmpty, 0);
    if (strip) {
      strip.replaceChildren();
      strip.hidden = true;
    }
    return;
  }
  const id = state.sessionId;
  const version = state.selectionVersion;
  const rows = await api(`/api/approvals?session=${id}`);
  if (id !== state.sessionId || version !== state.selectionVersion) return;
  approvalList.replaceChildren();
  listOrEmpty(approvalList, approvalEmpty, rows.length);
  if (strip) {
    strip.replaceChildren();
    strip.hidden = rows.length === 0;
  }
  for (const row of rows) {
    const item = approvalItem(row, refreshApprovals);
    approvalList.append(item);
    if (strip) {
      strip.append(approvalItem(row, refreshApprovals));
    }
  }
  enhance();
}

async function refreshApprovalPage() {
  const list = document.querySelector("#approval-page-list");
  const empty = document.querySelector("#approval-page-empty");
  const rows = await api("/api/approvals");
  list.replaceChildren();
  listOrEmpty(list, empty, rows.length);
  for (const row of rows) {
    list.append(approvalItem(row, refreshApprovalPage));
  }
  enhance();
}

async function refreshTimeline() {
  const list = document.querySelector("#timeline-list");
  const empty = document.querySelector("#timeline-empty");
  list.replaceChildren();
  if (!state.sessionId) {
    listOrEmpty(list, empty, 0);
    return;
  }
  const events = await api(`/api/sessions/${state.sessionId}/export`);
  const rows = Array.isArray(events) ? events : [];
  listOrEmpty(list, empty, rows.length);
  for (const event of rows) {
    const item = document.createElement("div");
    item.className = "blora-list__item";
    const meta = document.createElement("div");
    meta.className = "blora-list__meta";
    const name = document.createElement("div");
    name.className = "blora-list__title";
    name.textContent = event.type || "event";
    const desc = document.createElement("div");
    desc.className = "blora-list__desc";
    desc.textContent = `${event.sequence || ""} · ${event.timestamp || ""}`;
    meta.append(name, desc);
    item.append(meta);
    list.append(item);
  }
}

async function refreshArtifacts() {
  const list = document.querySelector("#artifact-list");
  const empty = document.querySelector("#artifact-empty");
  const query = state.sessionId ? `?session=${state.sessionId}` : "";
  const payload = await api(`/api/artifacts${query}`);
  const rows = payload.artifacts || [];
  list.replaceChildren();
  listOrEmpty(list, empty, rows.length);
  for (const row of rows) {
    const item = document.createElement("div");
    item.className = "blora-list__item";
    const meta = document.createElement("div");
    meta.className = "blora-list__meta";
    const name = document.createElement("div");
    name.className = "blora-list__title";
    name.textContent = `${row.kind} · ${row.id}`;
    const desc = document.createElement("div");
    desc.className = "blora-list__desc";
    desc.textContent = row.content || row.path || "";
    meta.append(name, desc);
    item.append(meta);
    list.append(item);
  }
}

async function refreshWorkspace() {
  const context = state.sessionId ? `?session=${encodeURIComponent(state.sessionId)}` : "";
  const id = state.sessionId;
  const info = await api(`/api/workspace${context}`);
  if (id !== state.sessionId) return;
  document.querySelector("#workspace-path").textContent = info.path;
  document.querySelector("#workspace-git").textContent =
    [info.git_branch, info.git_status, info.git_log, info.git_diff].join("\n\n");
  const list = document.querySelector("#workspace-file-list");
  list.replaceChildren();
  for (const name of info.entries || []) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "blora-button";
    item.dataset.variant = "ghost";
    item.dataset.size = "sm";
    item.textContent = name;
    if (!name.endsWith("/")) {
      item.addEventListener("click", async () => {
        const file = await api(`/api/workspace/file?path=${encodeURIComponent(name)}${state.sessionId ? `&session=${encodeURIComponent(state.sessionId)}` : ""}`);
        document.querySelector("#workspace-file").textContent = file.contents || "";
      });
    }
    list.append(item);
  }
  enhance();
}

function syncSettingsControls() {
  const setSwitch = (el, on) => {
    if (!el) {
      return;
    }
    el.setAttribute("value", on ? "on" : "off");
    el.checked = on;
  };
  setSwitch(document.querySelector("#pref-message-roles"), stored("blora-message-roles", "on") !== "off");
  setSwitch(document.querySelector("#pref-hide-tools"), stored("blora-hide-tools") === "on");
  let reduced = false;
  try {
    reduced = localStorage.getItem("blora-reduce-motion") === "true";
  } catch (_) {
    reduced = false;
  }
  setSwitch(document.querySelector("#pref-reduce-motion"), reduced);
  setSwitch(document.querySelector("#pref-worktree"), stored("blora-worktree") === "on");
  const current = state.session?.harness || "blora";
  const harness = document.querySelector("#settings-harness");
  if (harness) {
    if ([...harness.options].some((option) => option.value === current)) {
      harness.value = current;
    }
    harness.disabled = !state.sessionId || state.running;
  }
  const meta = document.querySelector("#settings-workbench-meta");
  if (meta) {
    meta.textContent = state.sessionId
      ? `当前会话：${state.session?.mode || currentRunMode()} · 内核 ${current} · 权限 ${currentPermission()}`
      : "未打开会话；模式与权限会作为新会话的默认值。";
  }
}

async function refreshHarnessSelect() {
  const select = document.querySelector("#settings-harness");
  if (!select) {
    return;
  }
  try {
    const data = await api("/api/harnesses", { silent: true });
    const items = Array.isArray(data.harnesses) ? data.harnesses : [];
    select.replaceChildren();
    for (const item of items) {
      const option = document.createElement("option");
      option.value = item.id;
      option.textContent = `${item.name || item.id}${item.installed === false ? " · 未安装" : ""}`;
      option.disabled = item.installed === false;
      select.append(option);
    }
    const current = state.session?.harness || "blora";
    if (![...select.options].some((option) => option.value === current)) {
      const option = document.createElement("option");
      option.value = current;
      option.textContent = current;
      select.append(option);
    }
    select.value = current;
    select.disabled = !state.sessionId || state.running;
  } catch (_) {
    select.replaceChildren();
    const option = document.createElement("option");
    option.value = state.session?.harness || "blora";
    option.textContent = "无法读取内核列表";
    select.append(option);
    select.disabled = true;
  }
}

const webAccessForm = document.querySelector("#settings-web-access");
const refreshWebAccess = webAccessForm && typeof createWebAccessPanel === "function"
  ? createWebAccessPanel(webAccessForm, api, () => state.sessionId)
  : null;

async function refreshSettings() {
  refreshWebAccess?.();
  await refreshPassport();
  syncSettingsControls();
  await refreshHarnessSelect();
  const info = await api("/api/settings");
  if (refreshWebAccess) await refreshWebAccess(info.gateway);
  const provider = fieldInput("#pref-provider") || document.querySelector("#pref-provider");
  const model = fieldInput("#pref-model") || document.querySelector("#pref-model");
  if (provider) provider.value = state.session?.provider || stored("blora-provider", info.provider);
  if (model) model.value = state.session?.model || stored("blora-model", info.model);
  document.querySelector("#settings-meta").textContent =
    `供应商 ${info.provider_display || info.provider} · 模型 ${info.model} · exec=${info.exec} gateway=${info.gateway} key=${info.has_api_key} mcp=${info.mcp} plugins=${(info.plugins || []).join(",") || "-"}`;
  const tokenInput = fieldInput("#pref-token") || document.querySelector("#pref-token");
  if (tokenInput && !tokenInput.value) {
    tokenInput.value = stored("blora-token");
  }
  const market = await api("/api/marketplace");
  const list = document.querySelector("#market-list");
  if (list) {
    list.replaceChildren();
    for (const plugin of market.plugins || []) {
      const item = document.createElement("div");
      item.className = "blora-list__item";
      const meta = document.createElement("div");
      meta.className = "blora-list__meta";
      const name = document.createElement("div");
      name.className = "blora-list__title";
      name.textContent = plugin.name;
      const desc = document.createElement("div");
      desc.className = "blora-list__desc";
      desc.textContent = plugin.description || "";
      meta.append(name, desc);
      const install = document.createElement("button");
      install.type = "button";
      install.className = "blora-button";
      install.dataset.variant = "secondary";
      install.dataset.size = "sm";
      install.textContent = "安装";
      install.addEventListener("click", async () => {
        await api("/api/marketplace", {
          method: "POST",
          body: JSON.stringify({ name: plugin.name }),
        });
        await refreshSettings();
      });
      item.append(meta, install);
      list.append(item);
    }
    enhance();
  }
}

document.querySelector("#compact").addEventListener("click", async () => {
  if (!state.sessionId) {
    return;
  }
  hideAlert();
  await api(`/api/sessions/${state.sessionId}/compact`, { method: "POST", body: "{}" });
  await selectSession(state.sessionId);
});

document.querySelector("#cancel-run").addEventListener("click", async () => {
  if (!state.sessionId) {
    return;
  }
  hideAlert();
  try {
    const id = state.sessionId;
    await api(`/api/sessions/${id}/cancel`, { method: "POST", body: "{}" });
    inputQueue.refresh(id);
  } catch (error) {
    showAlert(error.message);
  }
});

document.querySelector("#fork").addEventListener("click", async () => {
  if (!state.sessionId) {
    return;
  }
  hideAlert();
  const child = await api(`/api/sessions/${state.sessionId}/fork`, { method: "POST", body: "{}" });
  location.hash = `#/session/${child.id}`;
});

document.querySelector("#task-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!state.sessionId) {
    return;
  }
  const titleInput = fieldInput("#task-title") || document.querySelector("#task-title");
  const delayInput = document.querySelector("#task-delay");
  const cronInput = fieldInput("#task-cron") || document.querySelector("#task-cron");
  await api("/api/tasks", {
    method: "POST",
    body: JSON.stringify({
      session_id: state.sessionId,
      title: (titleInput?.value || "").trim(),
      prompt: ((fieldInput("#task-prompt") || document.querySelector("#task-prompt"))?.value || titleInput?.value || "").trim(),
      delay_seconds: numberValue(delayInput),
      cron: (cronInput?.value || "").trim() || null,
      auto_approve: false,
    }),
  });
  if (titleInput) {
    titleInput.value = "";
  }
  const taskPrompt = fieldInput("#task-prompt") || document.querySelector("#task-prompt");
  if (taskPrompt) {
    taskPrompt.value = "";
  }
  await refreshTasks();
});

const prefProvider = fieldInput("#pref-provider") || document.querySelector("#pref-provider");
const prefModel = fieldInput("#pref-model") || document.querySelector("#pref-model");
if (prefProvider) {
  prefProvider.addEventListener("change", () => runSlash(`/provider ${prefProvider.value}`).catch(error => showAlert(error.message)));
}
if (prefModel) {
  prefModel.addEventListener("change", () => runSlash(`/model ${prefModel.value}`).catch(error => showAlert(error.message)));
}
const prefToken = fieldInput("#pref-token") || document.querySelector("#pref-token");
if (prefToken) {
  prefToken.addEventListener("change", () => store("blora-token", prefToken.value));
}

const settingsPermission = document.querySelector("#settings-permission");
if (settingsPermission) {
  settingsPermission.addEventListener("change", async () => {
    const next = settingsPermission.value;
    settingsPermission.value = currentPermission();
    if (next === "bypassPermissions") {
      if (window.BloraWorkbench && await window.BloraWorkbench.requestPermission("bypassPermissions")) {
        applyPermission("bypassPermissions");
      }
      return;
    }
    applyPermission(next);
  });
}

const settingsMode = document.querySelector("#settings-mode");
if (settingsMode) {
  settingsMode.addEventListener("change", async () => {
    const next = settingsMode.value;
    if (!RUN_MODES.includes(next)) {
      settingsMode.value = currentRunMode();
      return;
    }
    if (state.running) {
      settingsMode.value = currentRunMode();
      showAlert("运行中不能切换工作模式");
      return;
    }
    applyRunMode(next);
    if (!state.sessionId) {
      return;
    }
    try {
      await api(`/api/sessions/${state.sessionId}/mode`, {
        method: "POST",
        body: JSON.stringify({ mode: next }),
      });
      await selectSession(state.sessionId);
    } catch (error) {
      applyRunMode(state.session?.mode || "code", false);
      showAlert(error.message);
    }
  });
}

const settingsHarness = document.querySelector("#settings-harness");
if (settingsHarness) {
  settingsHarness.addEventListener("change", async () => {
    const next = settingsHarness.value;
    const current = state.session?.harness || "blora";
    if (!state.sessionId || state.running) {
      settingsHarness.value = current;
      if (state.running) {
        showAlert("运行中不能切换执行内核");
      }
      return;
    }
    try {
      await api(`/api/sessions/${state.sessionId}/harness`, {
        method: "POST",
        body: JSON.stringify({ harness: next }),
      });
      await selectSession(state.sessionId);
      await refreshSettings();
    } catch (error) {
      settingsHarness.value = current;
      showAlert(error.message);
    }
  });
}

const prefMessageRoles = document.querySelector("#pref-message-roles");
if (prefMessageRoles) {
  prefMessageRoles.addEventListener("change", () => {
    store("blora-message-roles", isChecked(prefMessageRoles) ? "on" : "off");
    renderTranscript(state.session?.transcript || []);
  });
}

const prefHideTools = document.querySelector("#pref-hide-tools");
if (prefHideTools) {
  prefHideTools.addEventListener("change", () => {
    store("blora-hide-tools", isChecked(prefHideTools) ? "on" : "off");
    renderTranscript(state.session?.transcript || []);
  });
}

const prefReduceMotion = document.querySelector("#pref-reduce-motion");
if (prefReduceMotion) {
  prefReduceMotion.addEventListener("change", () => {
    const on = isChecked(prefReduceMotion);
    try {
      localStorage.setItem("blora-reduce-motion", on ? "true" : "false");
    } catch (_) {
      /* ignore quota */
    }
    document.documentElement.dataset.reduceMotion = on ? "true" : "false";
  });
}

const prefWorktree = document.querySelector("#pref-worktree");
if (prefWorktree) {
  prefWorktree.addEventListener("change", () => {
    const on = isChecked(prefWorktree);
    store("blora-worktree", on ? "on" : "off");
    prefWorktree.setAttribute("value", on ? "on" : "off");
  });
}

const searchBox = fieldInput("#session-search") || document.querySelector("#session-search");
const showChildrenBox = document.querySelector("#show-child-sessions");
if (showChildrenBox) {
  showChildrenBox.addEventListener("change", async () => {
    state.showChildSessions = Boolean(showChildrenBox.checked);
    try {
      await refreshSessions();
    } catch (error) {
      showAlert(error.message);
    }
  });
}
let searchTimer = 0;
if (searchBox) {
  searchBox.addEventListener("input", () => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(async () => {
      state.query = (searchBox.value || "").trim();
      try {
        await refreshSessions();
      } catch (error) {
        showAlert(error.message);
      }
    }, 200);
  });
}

const promptBox = fieldInput("#prompt") || prompt;
if (promptBox) {
  const growPrompt = () => {
    promptBox.style.height = "auto";
    const limit = 12 * 16;
    promptBox.style.height = `${Math.min(promptBox.scrollHeight, limit)}px`;
  };
  promptBox.addEventListener("input", () => {
    growPrompt();
    state.historyIndex = -1;
    state.slashIndex = 0;
    renderSlash(promptBox.value);
  });
  promptBox.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    const menu = document.querySelector("#slash-menu");
    const open = menu && !menu.hidden;
    if (open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const count = menu.querySelectorAll(".ba-slash__item").length;
      if (!count) {
        return;
      }
      state.slashIndex = (state.slashIndex + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
      renderSlash(promptBox.value);
      return;
    }
    if (!open && (event.key === "ArrowUp" || event.key === "ArrowDown") && !event.shiftKey && !event.isComposing && (state.historyIndex >= 0 || !promptBox.value.includes("\n"))) {
      if (state.history.length) {
        event.preventDefault();
        if (state.historyIndex < 0) { state.draft = promptBox.value; state.historyIndex = state.history.length; }
        state.historyIndex = Math.max(0, Math.min(state.history.length, state.historyIndex + (event.key === "ArrowUp" ? -1 : 1)));
        promptBox.value = state.historyIndex === state.history.length ? state.draft : state.history[state.historyIndex];
        growPrompt();
      }
      return;
    }
    if (open && (event.key === "Tab" || event.key === "Enter")) {
      event.preventDefault();
      const picked = slashMatches(promptBox.value)[state.slashIndex];
      if (picked) {
        promptBox.value = `/${picked[0]} `;
        hideSlash();
        if (event.key === "Enter" && !picked[2]?.startsWith("<")) document.querySelector("#composer").requestSubmit();
      }
      return;
    }
    if (open && event.key === "Escape") {
      event.preventDefault();
      hideSlash();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      const submitter = state.running && event.altKey ? "#follow-up" : "#send";
      document.querySelector("#composer").requestSubmit(document.querySelector(submitter));
    }
  });
}

function imaginePrompt(text) {
  if (currentRunMode() !== "imagine" || text.startsWith("/")) {
    return text;
  }
  const aspect = document.querySelector("#imagine-aspect")?.value || "1:1";
  const count = document.querySelector("#imagine-count")?.value || "1";
  return `${text}\n画幅 ${aspect}，张数 ${count}`;
}

function currentPermission() {
  return canonicalPermission(state.permission);
}

let syncingPermission = false;

const RUN_MODES = ["code", "work", "agent", "imagine"];

function currentRunMode() {
  const select = document.querySelector("#run-mode");
  return RUN_MODES.includes(select?.value) ? select.value : stored("blora-run-mode", "code");
}

const CODE_CHIPS = [
  ["列出当前工作区的文件结构", "列出工作区"],
  ["总结 git 状态和最近提交", "查看 git 状态"],
  ["阅读 README 并说明这个项目做什么", "阅读 README"],
  ["找出可以安全改进的测试缺口", "检查测试"],
];

const IMAGINE_CHIPS = [
  ["一张珊瑚配色的桌面壁纸，留出中间的空白", "珊瑚壁纸"],
  ["一张安静的书桌照片，暖光，没有文字", "书桌"],
  ["一张几何海报，只有色块和细线", "几何海报"],
];

function paintComposer(mode) {
  const send = document.querySelector("#send");
  const label = document.querySelector("#send-label");
  if (label) label.textContent = state.running ? "引导" : mode === "imagine" ? "生成" : "发送";
  if (send) send.title = state.running ? "引导当前运行 (Enter)" : "发送 (Enter)";
  const box = fieldInput("#prompt") || prompt;
  box.placeholder = state.running ? "Enter 引导，Alt+Enter 排队" : mode === "imagine"
    ? "描述要生成的画面" : "发送消息";
}

function paintStudio(mode) {
  const imagine = mode === "imagine";
  const view = document.querySelector("#view-session");
  if (view) {
    view.classList.toggle("ba-session--imagine", imagine);
  }
  document.querySelectorAll(".ba-imagine-only").forEach((node) => {
    node.hidden = !imagine;
  });
  paintComposer(mode);
  const kicker = document.querySelector(".ba-hero__kicker");
  const hero = document.querySelector("#hero-title");
  const lede = document.querySelector(".ba-hero__lede");
  const chips = document.querySelector("#hero-chips");
  if (!kicker || !hero || !lede || !chips) {
    return;
  }
  if (imagine) {
    kicker.textContent = "Imagine";
    if (!state.sessionId || hero.dataset.studio !== "code-named") {
      hero.textContent = "描述一张图";
    }
    lede.textContent = "图片保存在工作区 .blora/images/。画幅和张数写在下面。";
  } else {
    kicker.textContent = "Code · Work · Agent";
    if (hero.dataset.studio !== "code-named") {
      hero.textContent = "工作区已就绪";
    }
    lede.textContent = "在仓库里读、改、跑。会话、工具和审批都留在本地。";
  }
  chips.replaceChildren();
  for (const [promptText, label] of imagine ? IMAGINE_CHIPS : CODE_CHIPS) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ba-chip";
    button.dataset.prompt = promptText;
    button.textContent = label;
    chips.append(button);
  }
}

function applyRunMode(mode, persist = true) {
  const next = RUN_MODES.includes(mode) ? mode : "code";
  const select = document.querySelector("#run-mode");
  if (select) {
    select.value = next;
  }
  const settingsSelect = document.querySelector("#settings-mode");
  if (settingsSelect) {
    settingsSelect.value = next;
  }
  paintStudio(next);
  if (persist) {
    store("blora-run-mode", next);
  }
}

function canonicalPermission(mode) {
  const aliases = { ask: "default", "auto-edit": "acceptEdits", yolo: "bypassPermissions" };
  mode = aliases[mode] || mode;
  const allowed = ["default", "acceptEdits", "auto", "plan", "bypassPermissions"];
  return allowed.includes(mode) ? mode : "default";
}

function applyPermission(mode, persist = true) {
  const next = canonicalPermission(mode);
  // Keep the legacy bridge state for embedded clients; persist and send canonical names.
  state.permission = ({ default: "ask", acceptEdits: "auto-edit", bypassPermissions: "yolo" })[next] || next;
  const select = document.querySelector("#permission-mode");
  if (select) {
    select.value = next;
  }
  const settingsSelect = document.querySelector("#settings-permission");
  if (settingsSelect) {
    settingsSelect.value = next;
  }
  if (autoApprove) {
    const value = next === "bypassPermissions" ? "on" : "off";
    if (autoApprove.getAttribute("value") !== value) {
      syncingPermission = true;
      autoApprove.setAttribute("value", value);
      syncingPermission = false;
    }
  }
  if (persist) {
    store("blora-permission", next === "bypassPermissions" ? "default" : next);
  }
}

function slashToken(text) {
  const match = String(text || "").match(/^\/([^\s]*)$/);
  return match ? match[1] : null;
}

function hideSlash() {
  const menu = document.querySelector("#slash-menu");
  if (menu) {
    menu.hidden = true;
    menu.replaceChildren();
  }
}

function slashMatches(text) {
  const token = slashToken(text) || "";
  if (window.BloraCommands) return window.BloraCommands.matches(`/${token}`).map(c => [c.name, c.about, c.hint]);
  return SLASH.filter(row => row[0].startsWith(token));
}

function renderSlash(text) {
  const menu = document.querySelector("#slash-menu");
  const token = slashToken(text);
  if (!menu || token === null) {
    hideSlash();
    return;
  }
  const hits = slashMatches(text);
  if (!hits.length) {
    hideSlash();
    return;
  }
  state.slashIndex = Math.min(state.slashIndex, hits.length - 1);
  menu.hidden = false;
  menu.replaceChildren();
  hits.forEach((row, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ba-slash__item";
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", index === state.slashIndex ? "true" : "false");
    const name = document.createElement("div");
    name.className = "ba-slash__name";
    name.textContent = `/${row[0]}`;
    const about = document.createElement("div");
    about.className = "ba-slash__about";
    about.textContent = row[1];
    button.append(name, about);
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
      const box = fieldInput("#prompt") || prompt;
      if (box) {
        box.value = `/${row[0]} `;
      }
      hideSlash();
      box?.focus();
    });
    menu.append(button);
  });
}

async function runSlash(raw) {
  if (window.BloraCommands && await window.BloraCommands.execute(raw, window.BloraWeb)) return;
  const parts = raw.trim().slice(1).split(/\s+/);
  const token = (parts.shift() || "").toLowerCase();
  const name = window.BloraCommands?.resolve(token)?.name || token;
  if (name === "queue") return queueCommand(state.sessionId, raw.trim().slice(6).trim());
  const rest = parts.join(" ");
  const go = (view) => {
    location.hash = `#/${view}`;
  };
  if (name === "help" || name === "?") {
    showNotice(SLASH.map((row) => `/${row[0]} ${row[1]}`).join(" · "), "info", "命令");
    return;
  }
  if (name === "login" || name === "onboarding") {
    enterOnboarding(name === "login" ? "account" : "welcome");
    return;
  }
  if (name === "new") {
    const session = await api("/api/sessions", { method: "POST", body: "{}" });
    location.hash = `#/session/${session.id}`;
    return;
  }
  if (name === "imagine") {
    const session = await api("/api/sessions", {
      method: "POST",
      body: JSON.stringify({ mode: "imagine", title: "imagine" }),
    });
    location.hash = `#/session/${session.id}`;
    return;
  }
  if (name === "mode" && rest) {
    const session = await api("/api/sessions", {
      method: "POST",
      body: JSON.stringify({ mode: rest, title: rest }),
    });
    location.hash = `#/session/${session.id}`;
    return;
  }
  if (name === "yes" || name === "yolo") {
    if (await window.BloraWorkbench?.requestPermission("yolo")) applyPermission("yolo");
    return;
  }
  if (name === "no") {
    applyPermission("default");
    return;
  }
  if (name === "plan" || name === "auto") {
    applyPermission(name);
    return;
  }
  if (name === "model") {
    if (rest) {
      store("blora-model", rest);
      const model = fieldInput("#pref-model");
      if (model) model.value = rest;
    }
    showNotice(`模型 ${stored("blora-model") || "默认"}`, "info", "模型");
    return;
  }
  if (name === "provider") {
    if (rest) {
      store("blora-provider", rest);
      const provider = fieldInput("#pref-provider");
      if (provider) provider.value = rest;
    }
    showNotice(`供应商 ${stored("blora-provider") || "默认"}`, "info", "供应商");
    return;
  }
  if (name === "theme" || name === "settings") {
    go("settings");
    return;
  }
  if (["tasks", "approvals", "timeline", "artifacts"].includes(name)) {
    go(name);
    return;
  }
  if (name === "git" || name === "files") {
    go("workspace");
    return;
  }
  if (name === "usage") {
    const query = state.sessionId ? `?session=${state.sessionId}` : "";
    const usage = await api(`/api/usage${query}`);
    showNotice(`输入 ${usage.input_tokens || 0} · 输出 ${usage.output_tokens || 0}`, "info", "用量");
    return;
  }
  if (name === "read" && rest) {
    go("workspace");
    const file = await api(`/api/workspace/file?path=${encodeURIComponent(rest)}${state.sessionId ? `&session=${encodeURIComponent(state.sessionId)}` : ""}`);
    document.querySelector("#workspace-file").textContent = file.contents || "";
    return;
  }
  if (name === "install" && rest) {
    await api("/api/marketplace", { method: "POST", body: JSON.stringify({ name: rest }) });
    showNotice(`已安装 ${rest}`, "info", "插件");
    return;
  }
  if (name === "steer-agent") {
    const [agentId, ...parts] = rest.trim().split(/\s+/);
    const message = parts.join(" ").trim();
    if (!agentId || !message) { showAlert("用法：/steer-agent <id> <message>"); return; }
    await api(`/api/agents/${encodeURIComponent(agentId)}/steer`, { method: "POST", body: JSON.stringify({ message }) });
    return;
  }
  if (name === "cancel-agent") {
    const agentId = rest.trim().split(/\s+/)[0];
    if (!agentId) { showAlert("用法：/cancel-agent <id>"); return; }
    await api(`/api/agents/${encodeURIComponent(agentId)}/cancel`, { method: "POST", body: "{}" });
    return;
  }
  if (!state.sessionId && ["compact", "fork", "cancel", "archive", "resume", "export", "steer"].includes(name)) {
    showAlert("先打开一个会话");
    return;
  }
  if (name === "compact") {
    await api(`/api/sessions/${state.sessionId}/compact`, { method: "POST", body: "{}" });
    await selectSession(state.sessionId);
    return;
  }
  if (name === "fork") {
    const child = await api(`/api/sessions/${state.sessionId}/fork`, { method: "POST", body: "{}" });
    location.hash = `#/session/${child.id}`;
    return;
  }
  if (name === "cancel" || name === "stop") {
    const id = state.sessionId;
    await api(`/api/sessions/${id}/cancel`, { method: "POST", body: "{}" });
    inputQueue.refresh(id);
    return;
  }
  if (name === "archive") {
    await api(`/api/sessions/${state.sessionId}/archive`, { method: "POST", body: "{}" });
    await selectSession(state.sessionId);
    return;
  }
  if (name === "resume") {
    await api(`/api/sessions/${state.sessionId}/resume`, { method: "POST", body: "{}" });
    await selectSession(state.sessionId);
    return;
  }
  if (name === "export") {
    await downloadExport(state.sessionId);
    return;
  }
  if (name === "steer") {
    if (!rest) {
      showAlert("用法：/steer 要补充的话");
      return;
    }
    await sendInput(state.sessionId, rest, "steer", []);
    return;
  }
  showAlert(`未知命令 /${name}。输入 /help 查看。`);
}

async function downloadExport(id) {
  const response = await fetch(`/api/sessions/${id}/export`, {
    headers: stored("blora-token") ? { authorization: `Bearer ${stored("blora-token")}` } : {},
  });
  if (!response.ok) {
    throw new Error(await response.text());
  }
  const blob = await response.blob();
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `${id}.jsonl`;
  link.click();
  URL.revokeObjectURL(link.href);
}

if (thread) {
  thread.addEventListener("scroll", () => {
    state.stick = pinnedToBottom(thread);
    setJumpVisible(!state.stick && thread.scrollHeight > thread.clientHeight + 8);
  });
}

const jumpLatest = document.querySelector("#jump-latest");
if (jumpLatest) {
  jumpLatest.addEventListener("click", () => {
    state.stick = true;
    followTail(true);
  });
}

document.querySelector("#hero-chips")?.addEventListener("click", (event) => {
  const chip = event.target.closest(".ba-chip");
  const box = fieldInput("#prompt") || prompt;
  if (!chip || !box) {
    return;
  }
  box.value = chip.getAttribute("data-prompt") || "";
  box.focus();
});

const savedPermission = stored("blora-permission", "default");
applyPermission(["yolo", "bypassPermissions"].includes(savedPermission) ? "default" : savedPermission, false);
const runModeSelect = document.querySelector("#run-mode");
if (runModeSelect) {
  applyRunMode(stored("blora-run-mode", "code"), false);
  runModeSelect.addEventListener("change", async () => {
    applyRunMode(runModeSelect.value);
    if (!state.sessionId) {
      return;
    }
    if (state.running) {
      applyRunMode(state.session?.mode || "code", false);
      showAlert("运行中不能切换工作模式");
      return;
    }
    try {
      await api(`/api/sessions/${state.sessionId}/mode`, {
        method: "POST",
        body: JSON.stringify({ mode: currentRunMode() }),
      });
      await selectSession(state.sessionId);
    } catch (error) {
      applyRunMode(state.session?.mode || "code", false);
      showAlert(error.message);
    }
  });
}

const permissionSelect = document.querySelector("#permission-mode");
if (permissionSelect) {
  permissionSelect.addEventListener("change", async () => {
    const next = permissionSelect.value;
    applyPermission(state.permission || "default", false);
    if (window.BloraWorkbench && await window.BloraWorkbench.requestPermission(next)) applyPermission(next);
    else if (!["yolo", "bypassPermissions"].includes(next)) applyPermission(next);
  });
}
if (autoApprove) {
  autoApprove.addEventListener("blora-change", () => {
    if (syncingPermission) {
      return;
    }
    const next = isChecked(autoApprove) ? "bypassPermissions" : "default";
    applyPermission(state.permission || "default", false);
    window.BloraWorkbench?.requestPermission(next).then(allowed => { if (allowed) applyPermission(next); });
  });
}
for (const [id, action] of [
  ["#archive", "archive"],
  ["#resume", "resume"],
]) {
  document.querySelector(id)?.addEventListener("click", async () => {
    if (!state.sessionId) {
      return;
    }
    hideAlert();
    await api(`/api/sessions/${state.sessionId}/${action}`, { method: "POST", body: "{}" });
    await selectSession(state.sessionId);
  });
}
document.querySelector("#export-session")?.addEventListener("click", async () => {
  if (!state.sessionId) {
    return;
  }
  hideAlert();
  await downloadExport(state.sessionId);
});


enhance();

window.BloraWeb = {
  api, getState: () => state, stored, store, applyPermission, applyRunMode,
  currentSessionId: () => state.sessionId,
  refreshSessions, selectSession, runSlash, showNotice, showAlert, refreshSettings,
  enterOnboarding: (...args) => enterOnboarding(...args),
  refreshPassport: (...args) => refreshPassport(...args),
  setRunning, renderUsage,
  renderTranscript: () => renderTranscript(state.session?.transcript || []),
  setSearch: query => { state.transcriptQuery = query; renderTranscript(state.session?.transcript || []); },
};

/* ---------- Attachments, @Mentions, Pager & TUI Keyboard Shortcuts ---------- */
function readFileBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || "");
      const idx = res.indexOf(",");
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(reader.error || new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

function renderPendingAttachments() {
  const host = document.querySelector("#composer-attachments");
  if (!host) return;
  const list = state.pendingAttachments || [];
  host.replaceChildren();
  host.hidden = list.length === 0;
  list.forEach((file, index) => {
    const chip = document.createElement("span");
    chip.className = "ba-attachment-chip";
    chip.textContent = `${file.type?.startsWith("image/") ? "🖼 " : "📎 "}${file.name}`;
    const rm = document.createElement("button");
    rm.type = "button";
    rm.textContent = "×";
    rm.setAttribute("aria-label", `移除 ${file.name}`);
    rm.addEventListener("click", () => {
      state.pendingAttachments.splice(index, 1);
      renderPendingAttachments();
    });
    chip.append(rm);
    host.append(chip);
  });
}

function queueAttachments(files) {
  if (!files || !files.length) return;
  if (!state.pendingAttachments) state.pendingAttachments = [];
  for (const f of files) state.pendingAttachments.push(f);
  renderPendingAttachments();
}

document.querySelector("#attach-file-btn")?.addEventListener("click", () => {
  document.querySelector("#attach-file-input")?.click();
});
document.querySelector("#attach-file-input")?.addEventListener("change", (e) => {
  queueAttachments(Array.from(e.target.files || []));
  e.target.value = "";
});

const composerForm = document.querySelector("#composer");
composerForm?.addEventListener("dragover", (e) => {
  e.preventDefault();
  composerForm.classList.add("is-dragover");
});
composerForm?.addEventListener("dragleave", () => composerForm.classList.remove("is-dragover"));
composerForm?.addEventListener("drop", (e) => {
  e.preventDefault();
  composerForm.classList.remove("is-dragover");
  queueAttachments(Array.from(e.dataTransfer?.files || []));
});

promptBox?.addEventListener("paste", (e) => {
  const items = Array.from(e.clipboardData?.items || []);
  const files = items.filter((it) => it.kind === "file").map((it) => it.getAsFile()).filter(Boolean);
  if (files.length) queueAttachments(files);
});

let cachedWorkspaceFiles = null;
async function ensureWorkspaceFiles() {
  if (cachedWorkspaceFiles) return cachedWorkspaceFiles;
  try {
    const q = state.sessionId ? `?session_id=${encodeURIComponent(state.sessionId)}` : "";
    const data = await api(`/api/workspace/list${q}`);
    cachedWorkspaceFiles = Array.isArray(data?.files) ? data.files : Array.isArray(data) ? data : [];
  } catch {
    cachedWorkspaceFiles = [];
  }
  return cachedWorkspaceFiles;
}

function hideMentions() {
  const menu = document.querySelector("#mentions-menu");
  if (menu) menu.hidden = true;
}

async function renderMentions(query) {
  const menu = document.querySelector("#mentions-menu");
  if (!menu) return;
  const q = query.toLowerCase();
  const files = (await ensureWorkspaceFiles())
    .filter((f) => String(f).toLowerCase().includes(q))
    .slice(0, 8)
    .map((f) => ({ label: `@${f}`, kind: "文件", insert: `@${f} ` }));
  const sessions = (state.sessionsList || [])
    .filter((s) => (s.title || s.id).toLowerCase().includes(q))
    .slice(0, 4)
    .map((s) => ({ label: `@session:${s.title || s.id.slice(0, 8)}`, kind: "会话", insert: `@session:${s.id} ` }));
  const items = [...files, ...sessions];
  if (!items.length) {
    hideMentions();
    return;
  }
  menu.replaceChildren();
  menu.hidden = false;
  items.forEach((item, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ba-mention-item";
    btn.setAttribute("role", "option");
    btn.setAttribute("aria-selected", idx === 0 ? "true" : "false");
    const l = document.createElement("span");
    l.textContent = item.label;
    const r = document.createElement("span");
    r.style.opacity = "0.65";
    r.textContent = item.kind;
    btn.append(l, r);
    btn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const box = fieldInput("#prompt") || prompt;
      if (box) {
        box.value = box.value.replace(/@[^\s]*$/, item.insert);
        box.focus();
      }
      hideMentions();
    });
    menu.append(btn);
  });
}

promptBox?.addEventListener("input", () => {
  const box = fieldInput("#prompt") || prompt;
  const val = box?.value || "";
  const match = val.match(/(?:^|\s)@([^\s]*)$/);
  if (match && !val.startsWith("/")) {
    renderMentions(match[1]);
  } else {
    hideMentions();
  }
});

document.querySelector("#session-prev")?.addEventListener("click", () => stepSession(-1));
document.querySelector("#session-next")?.addEventListener("click", () => stepSession(1));
document.querySelector("#hints-bar")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-hint]");
  if (!btn) return;
  const hint = btn.dataset.hint;
  const box = fieldInput("#prompt") || prompt;
  if (hint === "send") document.querySelector("#composer")?.requestSubmit();
  else if (hint === "slash" && box) { box.value = "/"; box.focus(); renderSlash("/"); }
  else if (hint === "mention" && box) { box.value += (box.value && !box.value.endsWith(" ") ? " " : "") + "@"; box.focus(); renderMentions(""); }
  else if (hint === "prev-session") stepSession(-1);
  else if (hint === "next-session") stepSession(1);
  else if (hint === "new-session") document.querySelector("#new-session")?.click();
});

document.addEventListener("keydown", event => {
  if (window.BloraDialogs?.top?.()) return;
  const box = fieldInput("#prompt") || prompt;
  const active = document.activeElement;
  const inInput = active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable);
  if (event.ctrlKey && event.key.toLowerCase() === "p" && !box?.value) {
    event.preventDefault(); if (box) { box.value = "/"; box.focus(); } renderSlash("/");
    return;
  }
  if (event.ctrlKey && event.key.toLowerCase() === "n") {
    event.preventDefault();
    document.querySelector("#new-session")?.click();
    return;
  }
  if (event.shiftKey && event.key === "Tab") {
    event.preventDefault();
    const order = ["default", "acceptEdits", "auto"];
    const next = order[(order.indexOf(currentPermission()) + 1) % order.length];
    applyPermission(next);
    window.BloraToast?.show(`权限模式: ${next}`, "neutral", 1800);
    return;
  }
  if (event.key === "Escape") {
    hideSlash();
    hideMentions();
    return;
  }
  if (!inInput && (!box || !box.value)) {
    if (event.key === "[") { event.preventDefault(); stepSession(-1); }
    else if (event.key === "]") { event.preventDefault(); stepSession(1); }
  }
});
