// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

import { spawn } from "node:child_process";
import { chmodSync, closeSync, openSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DaemonAgent } from "../local.js";
import { createConnectorHost } from "../connector-host.js";
import {
  deriveWsUrl,
  ensurePrivateDir,
  isProcessAlive,
  readConfig,
  readPidFile,
  redactToken,
  removeConfig,
  removePidFile,
  resolveConfigPath,
  resolveDaemonHome,
  resolveLogPath,
  resolvePidPath,
  validateServerUrl,
  writeConfig,
  writePidFile,
} from "./config.js";
import { connectWebSocket, WebSocketConnectError } from "./ws-client.js";

const PKG_VERSION = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

export function computeBackoffMs(attempt, { baseMs = 1000, maxMs = 30_000, random = Math.random } = {}) {
  const exp = Math.min(maxMs, baseMs * (2 ** Math.min(attempt, 10)));
  const jitter = 0.5 + random() * 0.5;
  return Math.round(exp * jitter);
}

function parseFlags(args) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      flags.help = true;
    } else if (arg === "--version" || arg === "-v") {
      flags.version = true;
    } else if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

function daemonSupports(daemon, capability) {
  return Array.isArray(daemon?.capabilities) && daemon.capabilities.includes(capability);
}

function daemonConnectOptions(config, env) {
  const endpoint = env.BLORA_DAEMON_ENDPOINT || config?.daemon?.endpoint;
  const token = env.BLORA_DAEMON_TOKEN || config?.daemon?.token;
  if (endpoint && token) {
    return { mode: "local", endpoint, token };
  }
  return { mode: "local", home: resolveDaemonHome(env, config) };
}

function formatDaemonUnavailableHint(error) {
  const msg = error?.message || String(error);
  return [
    `无法连接到本机 Blora Daemon (${msg})。`,
    "请先在本地启动 Daemon：",
    "  blora daemon start --background",
    "（连接器不会自动拉起 Daemon；Windows 无 discovery 时请通过环境变量 BLORA_DAEMON_ENDPOINT / BLORA_DAEMON_TOKEN 或配置文件 daemon.{endpoint,token} 指定。）",
  ].join("\n");
}

function helpText(cmdName = "blora-connector") {
  return [
    `${cmdName} (Blora CrewRouter Connector v${PKG_VERSION})`,
    "",
    "用法:",
    `  ${cmdName} pair --server <https://...> --code <code> [--name <name>]`,
    `  ${cmdName} start [--background]`,
    `  ${cmdName} stop`,
    `  ${cmdName} status`,
    `  ${cmdName} doctor`,
    `  ${cmdName} logout`,
    "",
    "单包安装与快速开始:",
    "  npm install -g @bloret-crew/blora-agent",
    "  blora daemon start --background",
    "  blora connect pair --server https://crew.example.com --code <CODE>",
    "  blora connect start --background",
    "",
    "环境变量:",
    "  BLORA_CONNECTOR_CONFIG    覆盖配置文件路径 (默认 ~/.config/blora/connector.json)",
    "  BLORA_CONNECTOR_PID_FILE  覆盖后台 PID 文件路径 (默认 ~/.config/blora/connector.pid)",
    "  BLORA_CONNECTOR_LOG_FILE  覆盖后台日志文件路径 (默认 ~/.config/blora/connector.log)",
    "  BLORA_CONNECTOR_TOKEN     覆盖连接器 Bearer token",
    "  BLORA_CONNECTOR_WS_URL    覆盖 CrewRouter WebSocket 地址",
    "  BLORA_HOME                覆盖本机 Daemon home 目录",
    "  BLORA_DAEMON_ENDPOINT     显式指定本机 Daemon loopback 地址 (Windows/无 discovery)",
    "  BLORA_DAEMON_TOKEN        显式指定本机 Daemon 控制 token",
  ].join("\n");
}

function readLogTail(logPath, maxLines = 10) {
  try {
    const content = readFileSync(logPath, "utf8").trim();
    if (!content) return "";
    return content.split(/\r?\n/).slice(-maxLines).join("\n");
  } catch {
    return "";
  }
}

async function promptYesNo(question, stdin, stdout) {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = await rl.question(question);
    const normalized = answer.trim().toLowerCase();
    return normalized === "y" || normalized === "yes";
  } finally {
    rl.close();
  }
}

async function startBackgroundConnector({
  cmdName,
  configPath,
  env,
  out,
  err,
  workerScript,
  spawnImpl = spawn,
}) {
  const pidPath = resolvePidPath(configPath, env);
  const logPath = resolveLogPath(configPath, env);

  const existing = await readPidFile(pidPath);
  if (existing && isProcessAlive(existing.pid)) {
    err(`连接器已在后台运行 (pid=${existing.pid})。如需重启请先运行 ${cmdName} stop`);
    return 1;
  }
  if (existing) {
    await removePidFile(pidPath, existing.pid);
  }

  await ensurePrivateDir(dirname(logPath));
  const logFd = openSync(logPath, "a", 0o600);
  if (process.platform !== "win32") {
    try { chmodSync(logPath, 0o600); } catch {}
  }

  let child;
  let earlyExitCode = null;
  let earlyExitSignal = null;
  let exited = false;
  let spawnError = null;

  try {
    child = spawnImpl(process.execPath, [workerScript, "start", "--background-worker"], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      windowsHide: true,
      env: {
        ...env,
        BLORA_CONNECT_COMMAND: cmdName,
        BLORA_CONNECTOR_CONFIG: configPath,
        BLORA_CONNECTOR_PID_FILE: pidPath,
        BLORA_CONNECTOR_LOG_FILE: logPath,
      },
    });
    child.once("error", (error) => {
      spawnError = error;
      exited = true;
    });
    child.once("exit", (code, signal) => {
      earlyExitCode = code;
      earlyExitSignal = signal;
      exited = true;
    });

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (spawnError) {
        err(`后台启动连接器失败: ${spawnError.message}`);
        return 1;
      }
      const pidInfo = await readPidFile(pidPath).catch(() => null);
      if (pidInfo && pidInfo.pid === child.pid && isProcessAlive(child.pid)) {
        child.unref?.();
        out(`连接器已在后台启动 (pid=${child.pid}, log=${logPath})`);
        return 0;
      }
      if (exited) {
        const tail = readLogTail(logPath);
        if (tail) {
          err(tail);
        } else {
          err(`后台连接器启动失败并提前退出 (code=${earlyExitCode ?? "null"}, signal=${earlyExitSignal ?? "none"})`);
        }
        return earlyExitCode || 1;
      }
      await delay(50);
    }

    err(`后台连接器启动超时，请检查日志: ${logPath}`);
    try { process.kill(child.pid, "SIGTERM"); } catch {}
    return 1;
  } finally {
    try { closeSync(logFd); } catch {}
  }
}

export async function runCli(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const cmdName = deps.commandName ?? (env.BLORA_CONNECT_COMMAND || "blora-connector");
  const stdin = deps.stdin ?? process.stdin;
  const stdoutStream = deps.stdout ?? process.stdout;
  const out = line => stdoutStream.write(`${line}\n`);
  const err = line => (deps.stderr ?? process.stderr).write(`${line}\n`);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const connectDaemon = deps.connectDaemon ?? (opts => DaemonAgent.connect(opts));
  const connectWs = deps.connectWs ?? ((url, opts) => connectWebSocket(url, opts));
  const sleep = deps.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  const signalSource = deps.signalSource ?? process;
  const workerScript = deps.workerScript ?? fileURLToPath(new URL("../bin/blora-connector.js", import.meta.url));

  const { flags, positionals } = parseFlags(argv);
  const command = positionals[0];

  if (flags.version && !command) {
    out(PKG_VERSION);
    return 0;
  }
  if (!command || flags.help) {
    out(helpText(cmdName));
    return 0;
  }

  const configPath = resolveConfigPath(env);
  const pidPath = resolvePidPath(configPath, env);
  const logPath = resolveLogPath(configPath, env);

  if (command === "pair") {
    const serverRaw = flags.server;
    const code = flags.code;
    const name = typeof flags.name === "string" && flags.name.trim()
      ? flags.name.trim()
      : hostname();

    if (typeof serverRaw !== "string" || !serverRaw) {
      err("缺少必填参数 --server <https://...>");
      return 2;
    }
    if (typeof code !== "string" || !code.trim()) {
      err("缺少必填参数 --code <code>");
      return 2;
    }

    let serverOrigin;
    try {
      serverOrigin = validateServerUrl(serverRaw);
    } catch (error) {
      err(`服务器地址无效: ${error.message}`);
      return 2;
    }

    // Prefer the daemon's built-in connector so two hosts never fight over the
    // same connectorId. Fall back to the standalone Node connector.
    let managed = null;
    try {
      managed = await connectDaemon(daemonConnectOptions(null, env));
    } catch {}
    if (managed) {
      try {
        if (daemonSupports(managed, "connector.pair")) {
          const snap = await managed.connectorPair(serverOrigin, code.trim(), name);
          out(`配对成功（由本机 Daemon 托管）: state=${snap.state}, connectorId=${snap.connectorId ?? "<unset>"}, name=${snap.name ?? name}`);
          out("远程连接由 Daemon 内置连接器保持，无需再单独启动 Node 连接器。");
          return 0;
        }
      } catch (error) {
        err(`Daemon 配对失败，回退到独立连接器模式: ${error?.message || String(error)}`);
      } finally {
        managed.close();
      }
    }

    const pairUrl = new URL("/api/connectors/pair", serverOrigin).toString();
    let response;
    try {
      response = await fetchImpl(pairUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          code: code.trim(),
          name,
          platform: process.platform,
          version: PKG_VERSION,
        }),
      });
    } catch (error) {
      err(`配对请求失败: ${error?.message || String(error)}`);
      return 1;
    }

    if (!response.ok) {
      let detail = "";
      try { detail = await response.text(); } catch {}
      err(`配对失败 (HTTP ${response.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`);
      return 1;
    }

    const body = await response.json();
    if (!body || typeof body.connectorId !== "string" || typeof body.token !== "string" || !body.token) {
      err("配对响应缺少 connectorId 或 token");
      return 1;
    }

    const wsUrl = deriveWsUrl(serverOrigin, body.wsUrl);
    await writeConfig(configPath, {
      server: serverOrigin,
      wsUrl,
      connectorId: body.connectorId,
      name,
      token: body.token,
      pairedAt: new Date().toISOString(),
    });

    out(`配对成功: connectorId=${body.connectorId}, name=${name}, token=${redactToken(body.token)}`);
    out(`配置已保存至 ${configPath} (权限 0600)`);
    out(`注意：连接启动后，您的会话内容将发送到 CrewRouter 服务端进行中继；您可随时在 CrewRouter 网页端撤销此连接器，或运行 ${cmdName} logout。`);

    const isInteractive = Boolean(deps.promptConfirm || (!flags["no-prompt"] && stdin.isTTY && stdoutStream.isTTY));
    if (isInteractive) {
      const shouldStart = deps.promptConfirm
        ? await deps.promptConfirm(`是否立即在后台启动连接器？[y/N] `)
        : await promptYesNo(`是否立即在后台启动连接器？[y/N] `, stdin, stdoutStream);
      if (shouldStart) {
        return startBackgroundConnector({
          cmdName,
          configPath,
          env,
          out,
          err,
          workerScript,
          spawnImpl: deps.spawnImpl,
        });
      }
      out(`默认不自动外连。稍后可运行: ${cmdName} start --background`);
    } else {
      out(`默认不自动外连。如需启动，请运行: ${cmdName} start --background`);
    }
    return 0;
  }

  if (command === "logout") {
    let managed = null;
    try {
      managed = await connectDaemon(daemonConnectOptions(null, env));
    } catch {}
    if (managed) {
      try {
        if (daemonSupports(managed, "connector.unpair")) {
          await managed.connectorUnpair();
          out("已通过本机 Daemon 注销连接器并清除凭据。");
          return 0;
        }
      } catch (error) {
        err(`Daemon 注销失败，改为清除本地配置: ${error?.message || String(error)}`);
      } finally {
        managed.close();
      }
    }
    await removeConfig(configPath);
    out(`已清除本机连接器配置 (${configPath})。如需彻底失效，请在 CrewRouter 网页端撤销该连接器 token。`);
    return 0;
  }

  if (command === "stop") {
    let managed = null;
    try {
      managed = await connectDaemon(daemonConnectOptions(null, env));
    } catch {}
    if (managed) {
      try {
        if (daemonSupports(managed, "connector.pause")) {
          const snap = await managed.connectorPause();
          out(`远程连接已离线（Daemon 托管，凭据保留）: ${snap.state}`);
          return 0;
        }
      } catch (error) {
        err(`Daemon 离线请求失败，改为停止本地进程: ${error?.message || String(error)}`);
      } finally {
        managed.close();
      }
    }
    let info;
    try {
      info = await readPidFile(pidPath);
    } catch (error) {
      err(`读取 PID 文件失败: ${error.message}`);
      return 1;
    }
    if (!info) {
      out("连接器未在后台运行。");
      return 0;
    }
    if (!isProcessAlive(info.pid)) {
      await removePidFile(pidPath, info.pid);
      out("连接器未在运行（已清理过期 PID 文件）。");
      return 0;
    }

    try {
      process.kill(info.pid, "SIGTERM");
    } catch (error) {
      if (error?.code === "ESRCH") {
        await removePidFile(pidPath, info.pid);
        out("连接器未在运行（已清理过期 PID 文件）。");
        return 0;
      }
      err(`停止连接器失败 (pid=${info.pid}): ${error.message}`);
      return 1;
    }

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && isProcessAlive(info.pid)) {
      await delay(50);
    }

    let forced = false;
    if (isProcessAlive(info.pid)) {
      forced = true;
      try {
        process.kill(info.pid, "SIGKILL");
      } catch {}
      const killDeadline = Date.now() + 1000;
      while (Date.now() < killDeadline && isProcessAlive(info.pid)) {
        await delay(50);
      }
    }

    await removePidFile(pidPath, info.pid);
    out(forced ? `已强制停止后台连接器 (pid=${info.pid})。` : `已停止后台连接器 (pid=${info.pid})。`);
    return 0;
  }

  if (command === "status") {
    let loaded;
    try {
      loaded = await readConfig(configPath, env);
    } catch (error) {
      err(`读取配置失败: ${error.message}`);
      return 1;
    }
    const { exists, config } = loaded;
    out(`配置文件: ${configPath} (${exists ? "已配对" : "未配对"})`);
    if (config.connectorId || config.token) {
      out(`连接器 ID: ${config.connectorId ?? "<unset>"}`);
      out(`连接器名称: ${config.name ?? "<unset>"}`);
      out(`服务端地址: ${config.server ?? config.wsUrl ?? "<unset>"}`);
      out(`Token 前缀: ${redactToken(config.token)}`);
    }

    const pidInfo = await readPidFile(pidPath).catch(() => null);
    if (pidInfo && isProcessAlive(pidInfo.pid)) {
      out(`后台进程: 运行中 (pid=${pidInfo.pid}, log=${pidInfo.logPath || logPath})`);
    } else if (pidInfo) {
      out(`后台进程: 未运行 (发现过期 PID=${pidInfo.pid})`);
    } else {
      out("后台进程: 未运行");
    }

    const daemonOpts = daemonConnectOptions(config, env);
    let daemon = null;
    try {
      daemon = await connectDaemon(daemonOpts);
      const sessions = await daemon.listSessions();
      out(`本机 Daemon: 已连接 (sessions=${sessions.length}, capabilities=${daemon.capabilities.join(",")})`);
      if (daemonSupports(daemon, "connector.status")) {
        try {
          const snap = await daemon.connectorStatus();
          out(`连接器(Daemon 托管): ${snap.paired ? snap.state : "未配对"}${snap.paired ? ` · ${snap.name ?? "<unnamed>"}` : ""}`);
        } catch (error) {
          out(`连接器状态不可用: ${error?.message || String(error)}`);
        }
      }
      return 0;
    } catch (error) {
      out(`本机 Daemon: 未连接 (${error?.message || String(error)})`);
      return exists ? 0 : 1;
    } finally {
      daemon?.close();
    }
  }

  if (command === "doctor") {
    let ok = true;
    const nodeMajor = Number.parseInt(process.versions.node.split(".")[0], 10);
    const nodeMinor = Number.parseInt(process.versions.node.split(".")[1], 10);
    const nodeOk = nodeMajor > 18 || (nodeMajor === 18 && nodeMinor >= 17);
    out(`[${nodeOk ? "PASS" : "FAIL"}] Node.js 版本: ${process.versions.node} (要求 >=18.17)`);
    if (!nodeOk) ok = false;

    let loaded = { exists: false, config: {} };
    try {
      loaded = await readConfig(configPath, env);
      out(`[${loaded.exists ? "PASS" : "WARN"}] 配置文件: ${configPath} (${loaded.exists ? "权限与格式正常" : "未找到，请先运行 pair"})`);
      if (!loaded.exists && !loaded.config.token) ok = false;
    } catch (error) {
      out(`[FAIL] 配置文件检查失败: ${error.message}`);
      ok = false;
    }

    const cfg = loaded.config;
    if (cfg.token) {
      out(`[PASS] Connector Token: ${redactToken(cfg.token)}`);
    } else {
      out("[FAIL] 缺少 Connector Token");
      ok = false;
    }

    try {
      const wsUrl = deriveWsUrl(cfg.server || "https://localhost", cfg.wsUrl);
      out(`[PASS] WebSocket 端点: ${wsUrl}`);
    } catch (error) {
      out(`[FAIL] WebSocket 端点无效: ${error.message}`);
      ok = false;
    }

    const daemonOpts = daemonConnectOptions(cfg, env);
    let daemon = null;
    try {
      daemon = await connectDaemon(daemonOpts);
      const caps = daemon.capabilities ?? [];
      out(`[PASS] 本机 Daemon 可达 (capabilities=${caps.join(",")})`);
      if (!caps.includes("runs.cancel_by_request")) {
        out("[WARN] Daemon 未声明 runs.cancel_by_request，按 request_id 取消不可用");
      }
    } catch (error) {
      out(`[FAIL] 本机 Daemon 不可达: ${error?.message || String(error)}`);
      out("       请运行: blora daemon start --background");
      ok = false;
    } finally {
      daemon?.close();
    }

    return ok ? 0 : 1;
  }

  if (command === "start") {
    let loaded;
    try {
      loaded = await readConfig(configPath, env);
    } catch (error) {
      err(`读取配置失败: ${error.message}`);
      return 1;
    }
    const cfg = loaded.config;
    if (!cfg.token || (!cfg.wsUrl && !cfg.server) || !cfg.connectorId) {
      err(`连接器尚未配对或配置不完整，请先运行: ${cmdName} pair --server <https://...> --code <code>`);
      return 1;
    }

    let wsUrl;
    try {
      wsUrl = deriveWsUrl(cfg.server || "https://localhost", cfg.wsUrl);
    } catch (error) {
      err(`WebSocket 地址无效: ${error.message}`);
      return 1;
    }

    const isBackground = Boolean(flags.background);
    const isBackgroundWorker = Boolean(flags["background-worker"]);

    if (isBackground && !isBackgroundWorker) {
      return startBackgroundConnector({
        cmdName,
        configPath,
        env,
        out,
        err,
        workerScript,
        spawnImpl: deps.spawnImpl,
      });
    }

    const daemonOpts = daemonConnectOptions(cfg, env);
    let daemon;
    try {
      daemon = await connectDaemon(daemonOpts);
    } catch (error) {
      err(formatDaemonUnavailableHint(error));
      return 1;
    }


    if (!isBackgroundWorker && daemonSupports(daemon, "connector.reconnect")) {
      try {
        const snap = await daemon.connectorReconnect();
        out(`远程连接由本机 Daemon 托管: ${snap.state} (connectorId=${snap.connectorId ?? cfg.connectorId})`);
        out("无需单独启动 Node 连接器。");
        return 0;
      } catch (error) {
        err(`Daemon 重连失败，回退到独立连接器模式: ${error?.message || String(error)}`);
      } finally {
        daemon.close();
      }
      try {
        daemon = await connectDaemon(daemonOpts);
      } catch (error) {
        err(formatDaemonUnavailableHint(error));
        return 1;
      }
    }

    if (isBackgroundWorker) {
      await writePidFile(pidPath, {
        pid: process.pid,
        startedAt: new Date().toISOString(),
        connectorId: cfg.connectorId,
        logPath,
      });
    }

    const stopController = new AbortController();
    let activeHost = null;

    const onSignal = () => {
      if (stopController.signal.aborted) return;
      stopController.abort();
      out("正在优雅关闭连接器（拒绝未决审批并断开连接）...");
    };
    signalSource.on("SIGINT", onSignal);
    signalSource.on("SIGTERM", onSignal);

    let exitCode = 0;
    let attempt = 0;

    try {
      out(`已附着本机 Daemon，正在连接 CrewRouter (${wsUrl}, connectorId=${cfg.connectorId}, token=${redactToken(cfg.token)})...`);
      while (!stopController.signal.aborted) {
        let transport;
        try {
          transport = await connectWs(wsUrl, { token: cfg.token });
        } catch (error) {
          if (error instanceof WebSocketConnectError && (error.statusCode === 401 || error.statusCode === 403)) {
            err(`连接器认证被拒绝 (HTTP ${error.statusCode})，token 可能已撤销，请重新配对。`);
            exitCode = 1;
            break;
          }
          const waitMs = computeBackoffMs(attempt++);
          err(`连接 CrewRouter 失败 (${error?.message || String(error)})，${waitMs}ms 后重试...`);
          try {
            await sleep(waitMs, stopController.signal);
          } catch {
            break;
          }
          continue;
        }

        if (stopController.signal.aborted) {
          transport.close();
          break;
        }

        attempt = 0;
        const host = createConnectorHost({
          daemon,
          transport,
          connector: {
            id: cfg.connectorId,
            name: cfg.name || hostname(),
            version: PKG_VERSION,
          },
        });
        activeHost = host;

        const closedPromise = new Promise(resolve => {
          if (stopController.signal.aborted) {
            resolve({ aborted: true });
            return;
          }
          transport.onClose(reason => resolve(reason));
          stopController.signal.addEventListener("abort", () => resolve({ aborted: true }), { once: true });
        });

        await host.start();
        out("已连接到 CrewRouter 中继服务。");

        const reason = await closedPromise;
        await host.close().catch(() => {});
        activeHost = null;

        if (stopController.signal.aborted) break;

        if (reason?.code === 1008) {
          err("CrewRouter 策略拒绝连接 (1008)，token 可能已撤销，停止重连。");
          exitCode = 1;
          break;
        }

        const waitMs = computeBackoffMs(attempt++);
        err(`与 CrewRouter 连接断开，${waitMs}ms 后重连...`);
        try {
          await sleep(waitMs, stopController.signal);
        } catch {
          break;
        }
      }
    } finally {
      signalSource.off?.("SIGINT", onSignal);
      signalSource.off?.("SIGTERM", onSignal);
      if (activeHost) {
        await activeHost.close().catch(() => {});
      }
      daemon.close();
      if (isBackgroundWorker) {
        await removePidFile(pidPath, process.pid);
      }
    }

    return exitCode;
  }

  err(`未知命令: ${command}`);
  out(helpText(cmdName));
  return 2;
}
