'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

function resolveHome(homeDir) {
  return path.resolve(homeDir || os.homedir());
}

function normalizeServerUrl(serverUrl) {
  const raw = String(serverUrl || '').trim().replace(/\/+$/, '');
  if (!raw) throw new Error('请提供 CrewRouter 服务地址');
  return raw;
}

function mcpEndpointUrl(serverUrl) {
  const base = normalizeServerUrl(serverUrl);
  return base.endsWith('/mcp') ? base : `${base}/mcp`;
}

function gatewayBaseUrl(serverUrl) {
  const base = normalizeServerUrl(serverUrl).replace(/\/mcp$/, '');
  return `${base}/v1`;
}

function commandExists(names, envPath = process.env.PATH || '') {
  const dirs = String(envPath).split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch { /* ignore */ }
    }
  }
  return null;
}

function readJsonSafe(filePath, fallback = {}) {
  try {
    if (!fs.existsSync(filePath)) return { exists: false, data: fallback };
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return { exists: true, data: fallback };
    return { exists: true, data: JSON.parse(raw) };
  } catch (error) {
    throw new Error(`配置文件解析失败 (${filePath}): ${error.message}`);
  }
}

function backupIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${filePath}.bak.${stamp}`;
  fs.copyFileSync(filePath, backupPath);
  return backupPath;
}

function atomicWriteText(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, text, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function atomicWriteJson(filePath, data) {
  atomicWriteText(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function buildMcpEntry({ serverUrl, apiKey, style = 'standard' }) {
  const url = mcpEndpointUrl(serverUrl);
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined;
  if (style === 'opencode') {
    return {
      type: 'remote',
      url,
      enabled: true,
      ...(headers ? { headers } : {}),
    };
  }
  return {
    type: 'http',
    url,
    ...(headers ? { headers } : {}),
  };
}

function upsertTomlMcpSection(rawText, sectionName, { url, apiKey }) {
  const header = `[mcp_servers.${sectionName}]`;
  const lines = [
    header,
    `url = ${JSON.stringify(url)}`,
  ];
  if (apiKey) {
    lines.push(`http_headers = { Authorization = ${JSON.stringify(`Bearer ${apiKey}`)} }`);
  }
  const block = `${lines.join('\n')}\n`;

  const escaped = sectionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sectionRe = new RegExp(`(^|\\n)\\[mcp_servers\\.${escaped}\\][\\s\\S]*?(?=\\n\\[|$)`, 'm');
  if (sectionRe.test(rawText)) {
    return rawText.replace(sectionRe, (_, prefix) => `${prefix}${block.trimEnd()}`);
  }
  const trimmed = rawText.trimEnd();
  return trimmed ? `${trimmed}\n\n${block}` : block;
}

function removeTomlMcpSection(rawText, sectionName) {
  const escaped = sectionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sectionRe = new RegExp(`(^|\\n{1,2})\\[mcp_servers\\.${escaped}\\][\\s\\S]*?(?=\\n\\[|$)`, 'm');
  const next = rawText.replace(sectionRe, '').replace(/\n{3,}/g, '\n\n').trim();
  return next ? `${next}\n` : '';
}

const HARNESS_ADAPTERS = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    description: '写入 ~/.claude.json 的 mcpServers.crewrouter（可选同步 ANTHROPIC_BASE_URL）',
    binaries: ['claude'],
    mcpPath: (home) => path.join(home, '.claude.json'),
    gatewayPath: (home) => path.join(home, '.claude', 'settings.json'),
    detect(home, env) {
      const mcpFile = this.mcpPath(home);
      const gwFile = this.gatewayPath(home);
      const bin = commandExists(this.binaries, env?.PATH);
      const dirExists = fs.existsSync(path.join(home, '.claude')) || fs.existsSync(mcpFile);
      let mcpConfigured = false;
      let mcpUrl = null;
      try {
        const { data } = readJsonSafe(mcpFile, {});
        if (data?.mcpServers?.crewrouter?.url) {
          mcpConfigured = true;
          mcpUrl = data.mcpServers.crewrouter.url;
        }
      } catch { /* ignore */ }
      return { installed: Boolean(bin || dirExists), binaryPath: bin, mcpConfigured, mcpUrl, configPath: mcpFile, gatewayConfigPath: gwFile };
    },
    install(home, opts) {
      const mcpFile = this.mcpPath(home);
      const { data } = readJsonSafe(mcpFile, {});
      const next = { ...data, mcpServers: { ...(data.mcpServers || {}), crewrouter: buildMcpEntry(opts) } };
      const backups = [];
      if (!opts.dryRun) {
        const b1 = backupIfExists(mcpFile);
        if (b1) backups.push(b1);
        atomicWriteJson(mcpFile, next);
      }
      if (opts.mode === 'mcp-and-gateway' && opts.apiKey) {
        const gwFile = this.gatewayPath(home);
        const { data: gwData } = readJsonSafe(gwFile, {});
        const base = normalizeServerUrl(opts.serverUrl).replace(/\/mcp$/, '');
        const nextGw = {
          ...gwData,
          env: {
            ...(gwData.env || {}),
            ANTHROPIC_BASE_URL: base,
            ANTHROPIC_AUTH_TOKEN: opts.apiKey,
          },
        };
        if (!opts.dryRun) {
          const b2 = backupIfExists(gwFile);
          if (b2) backups.push(b2);
          atomicWriteJson(gwFile, nextGw);
        }
      }
      return { files: [mcpFile, ...(opts.mode === 'mcp-and-gateway' && opts.apiKey ? [this.gatewayPath(home)] : [])], backups };
    },
    uninstall(home) {
      const mcpFile = this.mcpPath(home);
      if (!fs.existsSync(mcpFile)) return { changed: false };
      const { data } = readJsonSafe(mcpFile, {});
      if (!data?.mcpServers?.crewrouter) return { changed: false };
      const backup = backupIfExists(mcpFile);
      const nextServers = { ...data.mcpServers };
      delete nextServers.crewrouter;
      atomicWriteJson(mcpFile, { ...data, mcpServers: nextServers });
      return { changed: true, files: [mcpFile], backups: backup ? [backup] : [] };
    },
  },
  {
    id: 'cursor',
    name: 'Cursor',
    description: '写入 ~/.cursor/mcp.json 的 mcpServers.crewrouter',
    binaries: ['cursor'],
    mcpPath: (home) => path.join(home, '.cursor', 'mcp.json'),
    detect(home, env) {
      const mcpFile = this.mcpPath(home);
      const bin = commandExists(this.binaries, env?.PATH);
      const dirExists = fs.existsSync(path.join(home, '.cursor'));
      let mcpConfigured = false;
      let mcpUrl = null;
      try {
        const { data } = readJsonSafe(mcpFile, {});
        if (data?.mcpServers?.crewrouter?.url) {
          mcpConfigured = true;
          mcpUrl = data.mcpServers.crewrouter.url;
        }
      } catch { /* ignore */ }
      return { installed: Boolean(bin || dirExists), binaryPath: bin, mcpConfigured, mcpUrl, configPath: mcpFile };
    },
    install(home, opts) {
      const mcpFile = this.mcpPath(home);
      const { data } = readJsonSafe(mcpFile, {});
      const next = { ...data, mcpServers: { ...(data.mcpServers || {}), crewrouter: buildMcpEntry(opts) } };
      const backups = [];
      if (!opts.dryRun) {
        const b = backupIfExists(mcpFile);
        if (b) backups.push(b);
        atomicWriteJson(mcpFile, next);
      }
      return { files: [mcpFile], backups };
    },
    uninstall(home) {
      const mcpFile = this.mcpPath(home);
      if (!fs.existsSync(mcpFile)) return { changed: false };
      const { data } = readJsonSafe(mcpFile, {});
      if (!data?.mcpServers?.crewrouter) return { changed: false };
      const backup = backupIfExists(mcpFile);
      const nextServers = { ...data.mcpServers };
      delete nextServers.crewrouter;
      atomicWriteJson(mcpFile, { ...data, mcpServers: nextServers });
      return { changed: true, files: [mcpFile], backups: backup ? [backup] : [] };
    },
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    description: '写入 ~/.codex/config.toml 的 [mcp_servers.crewrouter]',
    binaries: ['codex'],
    mcpPath: (home) => path.join(home, '.codex', 'config.toml'),
    detect(home, env) {
      const mcpFile = this.mcpPath(home);
      const bin = commandExists(this.binaries, env?.PATH);
      const dirExists = fs.existsSync(path.join(home, '.codex'));
      let mcpConfigured = false;
      let mcpUrl = null;
      if (fs.existsSync(mcpFile)) {
        const raw = fs.readFileSync(mcpFile, 'utf8');
        const match = raw.match(/\[mcp_servers\.crewrouter\][\s\S]*?url\s*=\s*"([^"]+)"/);
        if (match) {
          mcpConfigured = true;
          mcpUrl = match[1];
        }
      }
      return { installed: Boolean(bin || dirExists), binaryPath: bin, mcpConfigured, mcpUrl, configPath: mcpFile };
    },
    install(home, opts) {
      const mcpFile = this.mcpPath(home);
      const raw = fs.existsSync(mcpFile) ? fs.readFileSync(mcpFile, 'utf8') : '';
      const next = upsertTomlMcpSection(raw, 'crewrouter', {
        url: mcpEndpointUrl(opts.serverUrl),
        apiKey: opts.apiKey,
      });
      const backups = [];
      if (!opts.dryRun) {
        const b = backupIfExists(mcpFile);
        if (b) backups.push(b);
        atomicWriteText(mcpFile, next);
      }
      return { files: [mcpFile], backups };
    },
    uninstall(home) {
      const mcpFile = this.mcpPath(home);
      if (!fs.existsSync(mcpFile)) return { changed: false };
      const raw = fs.readFileSync(mcpFile, 'utf8');
      if (!/\[mcp_servers\.crewrouter\]/.test(raw)) return { changed: false };
      const backup = backupIfExists(mcpFile);
      atomicWriteText(mcpFile, removeTomlMcpSection(raw, 'crewrouter'));
      return { changed: true, files: [mcpFile], backups: backup ? [backup] : [] };
    },
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    description: '写入 ~/.config/opencode/opencode.json 的 mcp.crewrouter',
    binaries: ['opencode'],
    mcpPath: (home) => path.join(home, '.config', 'opencode', 'opencode.json'),
    detect(home, env) {
      const mcpFile = this.mcpPath(home);
      const bin = commandExists(this.binaries, env?.PATH);
      const dirExists = fs.existsSync(path.dirname(mcpFile));
      let mcpConfigured = false;
      let mcpUrl = null;
      try {
        const { data } = readJsonSafe(mcpFile, {});
        if (data?.mcp?.crewrouter?.url) {
          mcpConfigured = true;
          mcpUrl = data.mcp.crewrouter.url;
        }
      } catch { /* ignore */ }
      return { installed: Boolean(bin || dirExists), binaryPath: bin, mcpConfigured, mcpUrl, configPath: mcpFile };
    },
    install(home, opts) {
      const mcpFile = this.mcpPath(home);
      const { data } = readJsonSafe(mcpFile, {});
      const next = {
        ...data,
        mcp: { ...(data.mcp || {}), crewrouter: buildMcpEntry({ ...opts, style: 'opencode' }) },
      };
      const backups = [];
      if (!opts.dryRun) {
        const b = backupIfExists(mcpFile);
        if (b) backups.push(b);
        atomicWriteJson(mcpFile, next);
      }
      return { files: [mcpFile], backups };
    },
    uninstall(home) {
      const mcpFile = this.mcpPath(home);
      if (!fs.existsSync(mcpFile)) return { changed: false };
      const { data } = readJsonSafe(mcpFile, {});
      if (!data?.mcp?.crewrouter) return { changed: false };
      const backup = backupIfExists(mcpFile);
      const nextMcp = { ...data.mcp };
      delete nextMcp.crewrouter;
      atomicWriteJson(mcpFile, { ...data, mcp: nextMcp });
      return { changed: true, files: [mcpFile], backups: backup ? [backup] : [] };
    },
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    description: '写入 ~/.gemini/settings.json 的 mcpServers.crewrouter',
    binaries: ['gemini'],
    mcpPath: (home) => path.join(home, '.gemini', 'settings.json'),
    detect(home, env) {
      const mcpFile = this.mcpPath(home);
      const bin = commandExists(this.binaries, env?.PATH);
      const dirExists = fs.existsSync(path.join(home, '.gemini'));
      let mcpConfigured = false;
      let mcpUrl = null;
      try {
        const { data } = readJsonSafe(mcpFile, {});
        if (data?.mcpServers?.crewrouter?.url) {
          mcpConfigured = true;
          mcpUrl = data.mcpServers.crewrouter.url;
        }
      } catch { /* ignore */ }
      return { installed: Boolean(bin || dirExists), binaryPath: bin, mcpConfigured, mcpUrl, configPath: mcpFile };
    },
    install(home, opts) {
      const mcpFile = this.mcpPath(home);
      const { data } = readJsonSafe(mcpFile, {});
      const next = { ...data, mcpServers: { ...(data.mcpServers || {}), crewrouter: buildMcpEntry(opts) } };
      const backups = [];
      if (!opts.dryRun) {
        const b = backupIfExists(mcpFile);
        if (b) backups.push(b);
        atomicWriteJson(mcpFile, next);
      }
      return { files: [mcpFile], backups };
    },
    uninstall(home) {
      const mcpFile = this.mcpPath(home);
      if (!fs.existsSync(mcpFile)) return { changed: false };
      const { data } = readJsonSafe(mcpFile, {});
      if (!data?.mcpServers?.crewrouter) return { changed: false };
      const backup = backupIfExists(mcpFile);
      const nextServers = { ...data.mcpServers };
      delete nextServers.crewrouter;
      atomicWriteJson(mcpFile, { ...data, mcpServers: nextServers });
      return { changed: true, files: [mcpFile], backups: backup ? [backup] : [] };
    },
  },
];

function detectHarnesses({ homeDir, env = process.env } = {}) {
  const home = resolveHome(homeDir);
  return HARNESS_ADAPTERS.map((adapter) => ({
    id: adapter.id,
    name: adapter.name,
    description: adapter.description,
    ...adapter.detect(home, env),
  }));
}

function getAdapter(id) {
  const adapter = HARNESS_ADAPTERS.find((item) => item.id === id);
  if (!adapter) throw new Error(`未知 Harness: ${id}。支持: ${HARNESS_ADAPTERS.map((a) => a.id).join(', ')}`);
  return adapter;
}

function installHarness(id, { serverUrl, apiKey, mode = 'mcp-only', homeDir, dryRun = false } = {}) {
  const adapter = getAdapter(id);
  const home = resolveHome(homeDir);
  const result = adapter.install(home, { serverUrl, apiKey, mode, dryRun });
  return {
    id: adapter.id,
    name: adapter.name,
    mcpUrl: mcpEndpointUrl(serverUrl),
    gatewayUrl: mode === 'mcp-and-gateway' ? gatewayBaseUrl(serverUrl) : null,
    mode,
    dryRun,
    ...result,
  };
}

function uninstallHarness(id, { homeDir } = {}) {
  const adapter = getAdapter(id);
  const home = resolveHome(homeDir);
  return { id: adapter.id, name: adapter.name, ...adapter.uninstall(home) };
}

module.exports = {
  HARNESS_ADAPTERS,
  mcpEndpointUrl,
  gatewayBaseUrl,
  detectHarnesses,
  installHarness,
  uninstallHarness,
};
