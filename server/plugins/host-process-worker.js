'use strict';

// 独立宿主进程 worker：只加载 JSON-safe hook-entry.js 工厂，不接触数据库、文件系统或宿主 ctx。
// 父进程通过 IPC 发送 invoke，worker 返回 JSON 帧；崩溃/超时由父进程隔离与重启。

const fs = require('node:fs');
const vm = require('node:vm');

const pluginId = process.env.CR_PLUGIN_ID || 'unknown';
const entryPath = process.env.CR_PLUGIN_ENTRY || '';
const MAX_RESULT_BYTES = 65536;

let handlersPromise = null;

function loadHandlers() {
  if (!handlersPromise) {
    handlersPromise = Promise.resolve().then(() => {
      const source = fs.readFileSync(entryPath, 'utf8');
      const context = vm.createContext(Object.create(null), {
        name: `plugin-host:${pluginId}`,
        codeGeneration: { strings: false, wasm: false },
      });
      const script = new vm.Script(`(${source})`, { filename: `plugin:${pluginId}/hook-entry.js` });
      const factory = script.runInContext(context, { timeout: 1000 });
      if (typeof factory !== 'function') throw new Error('hook-entry.js 必须求值为工厂函数');
      const handlers = factory();
      if (!handlers || typeof handlers !== 'object' || Array.isArray(handlers)) throw new Error('hook-entry.js 工厂必须返回处理器映射');
      return handlers;
    });
  }
  return handlersPromise;
}

process.on('uncaughtException', (error) => {
  try { process.send?.({ type: 'fatal', error: String(error?.message || error).slice(0, 2000) }); } catch (_) {}
  process.exit(1);
});
process.on('unhandledRejection', (error) => {
  try { process.send?.({ type: 'fatal', error: String(error?.message || error).slice(0, 2000) }); } catch (_) {}
  process.exit(1);
});

process.on('message', async (message) => {
  if (!message || typeof message !== 'object' || message.type !== 'invoke' || typeof message.id !== 'string') return;
  try {
    const handlers = await loadHandlers();
    const handler = handlers[message.handlerName];
    if (typeof handler !== 'function') throw new Error(`未知处理器: ${message.handlerName}`);
    const result = await handler(message.payload || {}, Object.freeze({ ...(message.meta || {}) }));
    if (result !== null && result !== undefined && typeof result !== 'object') throw new Error('处理器结果必须是 JSON 对象');
    const text = JSON.stringify({ type: 'result', id: message.id, ok: true, result: result == null ? null : result });
    if (Buffer.byteLength(text, 'utf8') > MAX_RESULT_BYTES) throw new Error('处理器结果超过 64 KiB');
    process.send?.(JSON.parse(text));
  } catch (error) {
    try { process.send?.({ type: 'result', id: message.id, ok: false, error: String(error?.message || error).slice(0, 2000) }); } catch (_) {}
  }
});

process.send?.({ type: 'ready' });
