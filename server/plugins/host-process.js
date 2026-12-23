'use strict';

// 独立宿主进程管理器：为 executionMode: host-process 的插件提供进程级隔离。
// 提供加载/调用超时、崩溃隔离、stderr 诊断、自动重启、卸载清理；仅承载 JSON-safe hook-entry.js。

const path = require('node:path');
const { fork } = require('node:child_process');
const Logger = require('../logger');

const WORKER_PATH = path.join(__dirname, 'host-process-worker.js');
const DEFAULT_TIMEOUT_MS = 2000;
const MAX_RESTARTS = 3;
const MAX_STDERR_LINES = 50;

class HostPluginProcess {
  constructor({ pluginId, pluginDir, entryName = 'hook-entry.js', callTimeoutMs = DEFAULT_TIMEOUT_MS, maxRestarts = MAX_RESTARTS, env = process.env } = {}) {
    this.pluginId = pluginId;
    this.pluginDir = pluginDir;
    this.entryName = entryName;
    this.callTimeoutMs = callTimeoutMs;
    this.maxRestarts = maxRestarts;
    this.env = env;
    this.child = null;
    this.ready = null;
    this.pending = new Map();
    this.nextId = 1;
    this.restarts = 0;
    this.disposed = false;
    this.stderrLines = [];
  }

  _start() {
    if (this.child && !this.child.killed && this.child.connected && this.ready) return this.ready;
    if (this.disposed) throw new Error(`插件宿主进程已释放: ${this.pluginId}`);
    if (this.restarts > this.maxRestarts) throw new Error(`插件宿主进程重启次数超限: ${this.pluginId}`);
    const child = fork(WORKER_PATH, [], {
      env: {
        ...this.env,
        CR_PLUGIN_ID: this.pluginId,
        CR_PLUGIN_ENTRY: path.join(this.pluginDir, this.entryName),
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    this.child = child;
    this.ready = new Promise((resolve, reject) => {
      this._resolveReady = resolve;
      this._rejectReady = reject;
      const timer = setTimeout(() => reject(new Error('插件宿主进程启动超时')), 2000);
      timer.unref?.();
      const finish = () => clearTimeout(timer);
      this._readyCleanup = finish;
    });
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on?.('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrLines.push(line.slice(0, 500));
        if (this.stderrLines.length > MAX_STDERR_LINES) this.stderrLines.shift();
        Logger.warn(`[plugins:${this.pluginId}] host-process stderr: ${line.slice(0, 300)}`);
      }
    });
    child.on('message', (message) => {
      if (message?.type === 'ready') {
        this._readyCleanup?.();
        this._resolveReady?.();
        return;
      }
      if (!message || message.type !== 'result' || typeof message.id !== 'string') {
        if (message?.type === 'fatal') Logger.warn(`[plugins:${this.pluginId}] host-process fatal: ${message.error}`);
        return;
      }
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.ok) entry.resolve(message.result);
      else entry.reject(new Error(message.error || '宿主进程处理器失败'));
    });
    child.on('exit', (code, signal) => {
      if (this.child === child) { this.child = null; this.ready = null; }
      this._rejectReady?.(new Error(`插件宿主进程退出 (code=${code}, signal=${signal})`));
      const error = new Error(`插件宿主进程退出 (code=${code}, signal=${signal})`);
      for (const [id, entry] of this.pending.entries()) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      if (!this.disposed && code !== 0) {
        this.restarts++;
        Logger.warn(`[plugins:${this.pluginId}] host-process 异常退出 code=${code} signal=${signal}，将在下次调用时重启`);
      }
    });
    child.on('error', (error) => {
      Logger.warn(`[plugins:${this.pluginId}] host-process 错误: ${error.message}`);
      for (const [id, entry] of this.pending.entries()) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(error);
      }
    });
  }

  async invoke(handlerName, payload = {}, meta = {}, timeoutMs = this.callTimeoutMs) {
    await this._start();
    const id = String(this.nextId++);
    const limit = Math.max(50, Math.min(120000, Number(timeoutMs) || this.callTimeoutMs));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        try { this.child?.kill('SIGKILL'); } catch (_) {}
        reject(new Error(`插件宿主进程处理超时 (${handlerName})`));
      }, limit);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.send({ type: 'invoke', id, handlerName, payload, meta });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  dispose() {
    this.disposed = true;
    const child = this.child;
    this.child = null;
    this.ready = null;
    this._rejectReady?.(new Error('插件宿主进程已释放'));
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new Error('插件宿主进程已释放'));
    }
    if (!child) return;
    try { child.disconnect?.(); } catch (_) {}
    try { child.kill('SIGTERM'); } catch (_) {}
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 1000);
    timer.unref?.();
  }
}

function createHostProcessPlugin(plugin, options = {}) {
  const runner = new HostPluginProcess({
    pluginId: plugin.id,
    pluginDir: plugin.dir,
    entryName: 'hook-entry.js',
    callTimeoutMs: options.callTimeoutMs || 2000,
  });
  plugin.hostProcessRunner = runner;
  for (const [hookName, handlerName] of Object.entries(plugin.manifest.hooks || {})) {
    const { sanitizeIsolatedHookInput, sanitizeIsolatedHookResult } = require('./isolated-hook-contract');
    const { ISOLATED_HOOK_PERMISSIONS } = require('./task-sandbox');
    if (!ISOLATED_HOOK_PERMISSIONS[hookName]) throw new Error(`host-process 不支持 hook ${hookName}`);
    const hooksBus = require('./hooks');
    hooksBus.subscribe(plugin.id, hookName, async (payload, meta) => {
      const serialized = sanitizeIsolatedHookInput(plugin.id, hookName, payload, meta);
      const result = await runner.invoke(handlerName, serialized.payload, serialized.meta);
      return sanitizeIsolatedHookResult(plugin.id, hookName, result, payload);
    });
  }
  return runner;
}

module.exports = {
  HostPluginProcess,
  createHostProcessPlugin,
  WORKER_PATH,
  DEFAULT_TIMEOUT_MS,
};
