'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOOK_EVENTS = Object.freeze([
  'SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse',
  'PostToolUseFailure', 'PermissionDenied', 'Stop', 'StopFailure', 'Notification',
  'SubagentStart', 'SubagentStop', 'PreCompact', 'PostCompact',
]);
const TIMEOUT_SECONDS = 5;
const OPENCODE_MARKER = '// crewrouter-managed-hook: opencode';

function shellQuote(value) {
  const text = String(value);
  if (process.platform === 'win32') return `"${text.replace(/(["\\])/g, '\\$1')}"`;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function defaultCliEntry() {
  return path.resolve(__dirname, '../../index.js');
}

function statePath(harnessId, home) {
  return path.join(baseDir(harnessId, home), 'crewrouter-hook-state.json');
}

function buildCommand(harnessId, cliEntry, home) {
  const entry = path.resolve(cliEntry || defaultCliEntry());
  const state = harnessId === 'codex'
    ? ` --state-file ${shellQuote(statePath(harnessId, home))}`
    : '';
  return `${shellQuote(process.execPath)} ${shellQuote(entry)} hook --harness ${harnessId}${state}`;
}

function managedCommandRe(harnessId) {
  return new RegExp(`(?:^|[\\s'"])hook\\s+--harness\\s+${harnessId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$|['"])`);
}

function isManagedCommand(command, harnessId) {
  return typeof command === 'string' && managedCommandRe(harnessId).test(command);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function resolveHome(home) {
  return path.resolve(home || process.env.CR_HOOK_HOME || os.homedir());
}

function baseDir(id, home) {
  const explicit = home || process.env.CR_HOOK_HOME;
  const resolve = (envName, fallback) => {
    if (explicit) return fallback;
    return process.env[envName] || fallback;
  };
  const root = resolveHome(home);
  if (id === 'claude-code') return resolve('CLAUDE_CONFIG_DIR', path.join(root, '.claude'));
  if (id === 'codex') return resolve('CODEX_HOME', path.join(root, '.codex'));
  if (id === 'qwen-code') return resolve('QWEN_HOME', path.join(root, '.qwen'));
  if (id === 'grok') return resolve('GROK_HOME', path.join(root, '.grok'));
  if (id === 'opencode') {
    if (!explicit && process.env.OPENCODE_CONFIG_DIR) return process.env.OPENCODE_CONFIG_DIR;
    const configRoot = explicit ? path.join(root, '.config') : (process.env.XDG_CONFIG_HOME || path.join(root, '.config'));
    return path.join(configRoot, 'opencode');
  }
  throw new Error(`未知 Harness：${id}`);
}

const ADAPTERS = Object.freeze({
  'claude-code': { id: 'claude-code', name: 'Claude Code', serverHarness: 'claude_code', format: 'json', configPath: home => path.join(baseDir('claude-code', home), 'settings.json') },
  codex: { id: 'codex', name: 'Codex', serverHarness: 'codex', format: 'json', configPath: home => path.join(baseDir('codex', home), 'hooks.json') },
  'qwen-code': { id: 'qwen-code', name: 'Qwen Code', serverHarness: 'qwen_code', format: 'json', configPath: home => path.join(baseDir('qwen-code', home), 'settings.json') },
  grok: { id: 'grok', name: 'Grok', serverHarness: 'grok', format: 'json', configPath: home => path.join(baseDir('grok', home), 'hooks', 'crewrouter-helper.json'), dedicated: true },
  opencode: { id: 'opencode', name: 'OpenCode', serverHarness: 'opencode', format: 'plugin', configPath: home => path.join(baseDir('opencode', home), 'plugins', 'crewrouter.js') },
});

const HOOK_ADAPTER_IDS = Object.freeze(Object.keys(ADAPTERS));

function adapterFor(id) {
  const adapter = ADAPTERS[id];
  if (!adapter) throw Object.assign(new Error(`不支持的 Harness：${id}（支持 ${HOOK_ADAPTER_IDS.join(' / ')}）`), { code: 'PARSE_ERROR' });
  return adapter;
}

function managedHook(harnessId, cliEntry, home) {
  return { type: 'command', command: buildCommand(harnessId, cliEntry, home), timeout: TIMEOUT_SECONDS };
}

function readState(harnessId, home) {
  try {
    const value = JSON.parse(fs.readFileSync(statePath(harnessId, home), 'utf8'));
    return isPlainObject(value) ? value : {};
  } catch (_) {
    return {};
  }
}

function writeState(harnessId, home, state) {
  try {
    atomicWrite(statePath(harnessId, home), `${JSON.stringify(state, null, 2)}\n`);
    return true;
  } catch (_) {
    return false;
  }
}

function readJsonFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, text: '', value: {} };
    throw error;
  }
  let value;
  try { value = JSON.parse(text); } catch { throw new Error(`配置文件不是有效 JSON，拒绝修改：${file}`); }
  if (!isPlainObject(value)) throw new Error(`配置文件顶层必须是对象：${file}`);
  return { exists: true, text, value };
}

function stripManagedHooks(groups, harnessId) {
  if (!Array.isArray(groups)) return { groups: [], removed: 0 };
  let removed = 0;
  const next = [];
  for (const group of groups) {
    if (!isPlainObject(group)) { next.push(group); continue; }
    if (!Array.isArray(group.hooks)) { next.push(group); continue; }
    const kept = group.hooks.filter(hook => {
      const managed = isPlainObject(hook) && isManagedCommand(hook.command, harnessId);
      if (managed) removed += 1;
      return !managed;
    });
    if (kept.length > 0) next.push({ ...group, hooks: kept });
  }
  return { groups: next, removed };
}

function countManaged(value, harnessId) {
  const hooks = isPlainObject(value?.hooks) ? value.hooks : {};
  let count = 0;
  let command = null;
  const events = [];
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    let hit = false;
    for (const group of groups) {
      if (!Array.isArray(group?.hooks)) continue;
      for (const hook of group.hooks) {
        if (isPlainObject(hook) && isManagedCommand(hook.command, harnessId)) {
          count += 1;
          hit = true;
          if (!command) command = hook.command;
        }
      }
    }
    if (hit) events.push(event);
  }
  return { count, command, events: events.sort() };
}

function planJsonInstall(adapter, { home, cliEntry, dryRun }) {
  const file = adapter.configPath(home);
  const current = readJsonFile(file);
  const value = JSON.parse(JSON.stringify(current.value));
  if (!isPlainObject(value.hooks)) value.hooks = {};
  const harnessId = adapter.id;
  const desired = managedHook(harnessId, cliEntry, home);
  let preserved = 0;
  for (const event of HOOK_EVENTS) {
    if (!Array.isArray(value.hooks[event])) value.hooks[event] = [];
    const stripped = stripManagedHooks(value.hooks[event], harnessId);
    preserved += stripped.removed;
    value.hooks[event] = [...stripped.groups, { hooks: [{ ...desired }] }];
  }
  const text = `${JSON.stringify(value, null, 2)}\n`;
  const changed = !current.exists || text !== current.text;
  return {
    adapter,
    file,
    exists: current.exists,
    changed,
    preserved,
    text,
    backup: false,
    dry_run: dryRun === true,
  };
}

function ensureParentDir(file) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`配置目录不是普通目录：${dir}`);
  return dir;
}

function assertWritableTarget(file) {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw new Error(`拒绝写入符号链接：${file}`);
    if (!stat.isFile()) throw new Error(`配置路径不是普通文件：${file}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function atomicWrite(file, text) {
  const dir = ensureParentDir(file);
  assertWritableTarget(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, text, 'utf8');
    try { fs.fchmodSync(fd, 0o600); } catch { /* best effort */ }
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function backupFile(file, stamp = Date.now()) {
  const backup = `${file}.bak.${stamp}`;
  fs.copyFileSync(file, backup);
  try { fs.chmodSync(backup, 0o600); } catch { /* best effort */ }
  return backup;
}

function installHooks(id, options = {}) {
  const home = options.home || options.homeDir;
  const { cliEntry, dryRun = true } = options;
  const adapter = adapterFor(id);
  if (adapter.format === 'plugin') return installPlugin(adapter, { home, cliEntry, dryRun });
  const plan = planJsonInstall(adapter, { home, cliEntry, dryRun });
  const command = buildCommand(adapter.id, cliEntry, home);
  const result = {
    id: adapter.id,
    name: adapter.name,
    server_harness: adapter.serverHarness,
    config_path: plan.file,
    command,
    events: HOOK_EVENTS.slice(),
    exists: plan.exists,
    changed: plan.changed,
    replaced_entries: plan.preserved,
    wrote: false,
    backup: null,
    dry_run: dryRun === true,
  };
  if (dryRun || !plan.changed) return result;
  assertWritableTarget(plan.file);
  if (plan.exists) result.backup = backupFile(plan.file);
  let stateWritten = false;
  if (adapter.id === 'codex') {
    let previous = {};
    try { previous = readState(adapter.id, home); } catch (_) { /* corrupt state is replaced */ }
    stateWritten = writeState(adapter.id, home, {
      ...previous,
      command,
      installed_at: new Date().toISOString(),
      event_count: HOOK_EVENTS.length,
    });
  }
  atomicWrite(plan.file, plan.text);
  result.wrote = true;
  if (adapter.id === 'codex') result.state_written = stateWritten;
  return result;
}

function uninstallHooks(id, options = {}) {
  const home = options.home || options.homeDir;
  const { dryRun = true } = options;
  const adapter = adapterFor(id);
  if (adapter.format === 'plugin') return uninstallPlugin(adapter, { home, dryRun });
  if (adapter.id === 'codex' && options.resetState === true) writeState(adapter.id, home, {});
  const file = adapter.configPath(home);
  const current = readJsonFile(file);
  if (!current.exists) {
    return { id: adapter.id, name: adapter.name, config_path: file, changed: false, removed_entries: 0, wrote: false, dry_run: dryRun === true };
  }
  const value = JSON.parse(JSON.stringify(current.value));
  if (!isPlainObject(value.hooks)) value.hooks = {};
  let removed = 0;
  for (const event of Object.keys(value.hooks)) {
    const stripped = stripManagedHooks(value.hooks[event], adapter.id);
    removed += stripped.removed;
    if (stripped.groups.length > 0) value.hooks[event] = stripped.groups;
    else delete value.hooks[event];
  }
  if (Object.keys(value.hooks).length === 0) delete value.hooks;
  let text = `${JSON.stringify(value, null, 2)}\n`;
  const empty = Object.keys(value).length === 0;
  const deleteFile = adapter.dedicated === true && removed > 0 && empty;
  const changed = removed > 0 || (deleteFile && current.exists);
  const result = {
    id: adapter.id,
    name: adapter.name,
    config_path: file,
    changed,
    removed_entries: removed,
    wrote: false,
    deleted: false,
    dry_run: dryRun === true,
  };
  if (dryRun || !changed) return result;
  if (deleteFile) {
    fs.unlinkSync(file);
    result.deleted = true;
    result.wrote = true;
    return result;
  }
  assertWritableTarget(file);
  if (text !== current.text) atomicWrite(file, text);
  result.wrote = true;
  return result;
}

function opencodePluginSource(cliEntry) {
  const entry = path.resolve(cliEntry || defaultCliEntry());
  return `${OPENCODE_MARKER}
import { spawn } from "node:child_process";

const COMMAND = ${JSON.stringify([process.execPath, entry, 'hook', '--harness', 'opencode'])};

function payload(event) {
  const properties = event && event.properties && typeof event.properties === 'object' ? event.properties : {};
  return {
    ...event,
    session_id: properties.sessionID || properties.sessionId || properties.session_id,
    tool_name: properties.tool || properties.toolName || properties.tool_name,
    tool_use_id: properties.toolUseID || properties.callID || properties.callId,
    cwd: properties.cwd,
  };
}

function report(event) {
  try {
    const child = spawn(COMMAND[0], COMMAND.slice(1), { stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", () => {});
    child.stdin.end(JSON.stringify(payload(event)));
  } catch (_) {
    // A reporting failure must never break the harness.
  }
}

export const crewrouterHooks = async () => ({
  event: async ({ event }) => report(event),
});
`;
}

function installPlugin(adapter, { home, cliEntry, dryRun }) {
  // home is resolved by installHooks from home/homeDir
  const file = adapter.configPath(home);
  const text = opencodePluginSource(cliEntry);
  let currentText = null;
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw new Error(`拒绝写入符号链接：${file}`);
    currentText = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const managed = typeof currentText === 'string' && currentText.includes(OPENCODE_MARKER);
  const changed = currentText === null || currentText !== text;
  if (currentText !== null && !managed && changed) throw new Error(`OpenCode 插件已存在且不是 CrewRouter 托管文件，拒绝覆盖：${file}`);
  const result = {
    id: adapter.id,
    name: adapter.name,
    server_harness: adapter.serverHarness,
    config_path: file,
    command: buildCommand(adapter.id, cliEntry),
    events: ['*'],
    exists: currentText !== null,
    changed,
    replaced_entries: 0,
    wrote: false,
    backup: null,
    dry_run: dryRun === true,
  };
  if (dryRun || !changed) return result;
  if (currentText !== null) result.backup = backupFile(file);
  atomicWrite(file, text);
  result.wrote = true;
  return result;
}

function uninstallPlugin(adapter, { home, dryRun }) {
  const file = adapter.configPath(home);
  let currentText = null;
  try { currentText = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const managed = typeof currentText === 'string' && currentText.includes(OPENCODE_MARKER);
  const result = {
    id: adapter.id,
    name: adapter.name,
    config_path: file,
    changed: managed,
    removed_entries: managed ? 1 : 0,
    wrote: false,
    deleted: false,
    dry_run: dryRun === true,
  };
  if (dryRun || !managed) return result;
  fs.unlinkSync(file);
  result.wrote = true;
  result.deleted = true;
  return result;
}

function detectHooks(options = {}) {
  const home = options.home || options.homeDir;
  const { cliEntry } = options;
  return HOOK_ADAPTER_IDS.map(id => {
    const adapter = ADAPTERS[id];
    const file = adapter.configPath(home);
    const entry = {
      id: adapter.id,
      name: adapter.name,
      server_harness: adapter.serverHarness,
      config_path: file,
      format: adapter.format,
      detected: fs.existsSync(path.dirname(file)),
      exists: fs.existsSync(file),
      managed: false,
      command_matches: false,
      changed: false,
      events: [],
      command: null,
      command_expected: buildCommand(adapter.id, cliEntry, home),
      last_event_at: null,
      last_event: null,
    };
    if (!entry.exists) return entry;
    if (adapter.format === 'plugin') {
      try {
        const text = fs.readFileSync(file, 'utf8');
        entry.managed = text.includes(OPENCODE_MARKER);
        entry.events = entry.managed ? ['*'] : [];
      } catch { /* leave unmanaged */ }
      return entry;
    }
    try {
      if (!fs.existsSync(file)) return entry;
      const parsed = readJsonFile(file);
      const managed = countManaged(parsed.value, adapter.id);
      entry.managed = managed.count > 0;
      entry.command_matches = managed.command ? managed.command === entry.command_expected : false;
      entry.events = managed.events;
      entry.command = managed.command;
      if (adapter.id === 'codex') {
        const state = readState(adapter.id, home);
        entry.last_event_at = state.last_event_at || null;
        entry.last_event = state.last_event || null;
      }
    } catch { /* invalid config is reported through exists/managed */ }
    return entry;
  });
}

module.exports = {
  HOOK_EVENTS,
  HOOK_ADAPTER_IDS,
  OPENCODE_MARKER,
  ADAPTERS,
  adapterFor,
  buildCommand,
  isManagedCommand,
  installHooks,
  uninstallHooks,
  detectHooks,
  managedHook,
  stripManagedHooks,
};
