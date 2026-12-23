// 进程时区必须在任何 Date/日志初始化之前固定为上海
require('./utils/timezone').ensureProcessTimezone();

const http = require('node:http');
const express = require('express');
const session = require('express-session');
const path = require('path');
const config = require('./config-loader');

// Demo 是独立运行形态；Desktop Local 使用完整服务端和本地认证上下文。
const runtime = config.runtime || 'server';
const isDesktopLocal = runtime === 'desktop-local';
const isDemo = config.demo === true && !isDesktopLocal;

let PgSession;
if (!isDemo) {
  PgSession = require('connect-pg-simple')(session);
}
const database = require('./models/database');
const { pool } = database;
const embedRuntime = require('./runtime');

// Embedding feature/session flags. CLI leaves these null and gets everything.
const enabledFeatures = Array.isArray(embedRuntime.features) ? new Set(embedRuntime.features) : null;
const featureEnabled = (name) => !enabledFeatures || enabledFeatures.has(name);
const consoleEnabled = featureEnabled('console') && embedRuntime.console !== false;
const sessionMode = embedRuntime.session == null ? (isDemo ? 'memory' : 'pg') : embedRuntime.session;
const sessionEnabled = sessionMode !== false && sessionMode !== 'none';
const Logger = require('./logger');
const crypto = require('crypto');
const compression = require('compression');
const { createTrafficResponseRecorder } = require('./utils/traffic-response-recorder');

const { encryptSecret, assertEncryptionKeyConfigured } = require('./utils/secret-crypto');
const { resolveEdition, initializeEdition, inspectLegacyData } = require('./utils/instance-edition');
const { preferLatestSessionCookie, applyEmbeddedSessionCookie } = require('./middleware/session-cookie');

if (!isDemo && (process.env.NODE_ENV === 'production' || process.env.CR_ENV === 'production')) {
  assertEncryptionKeyConfigured();
}

// 静态资源路径兼容：开发模式下 server/index.js 在 server/ 目录，
// __dirname 为 .../server/，public/ 在上层；
// 构建后 dist/server.js 运行在 .../dist/，public/ 在同级。
const fs = require('fs');
const PUBLIC_DIR = (() => {
  const candidates = [
    path.join(__dirname, 'public'),
    path.join(__dirname, '../public'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  // fallback：都找不到就用开发模式路径
  return path.join(__dirname, '../public');
})();

// Blora 资源根目录只能由包解析结果得到，避免 process.cwd() 影响服务资源。
const { createBloraResourceRouter } = require('./blora-resources');

// 版本号：开发时读项目根 package.json；构建后读 dist/package.json
const APP_VERSION = (() => {
  const candidates = [
    path.join(__dirname, 'package.json'),
    path.join(__dirname, '..', 'package.json'),
    path.join(process.cwd(), 'package.json'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (pkg.version) {
          Logger.info(`[version] 已加载版本 ${pkg.version}（来源: ${p}）`);
          return pkg.version;
        }
      }
    } catch (err) {
      Logger.warn(`[version] 读取 package.json 失败: ${p} — ${err.message}`);
    }
  }
  const fallback = process.env.npm_package_version || config.app?.version || '0.0.0';
  Logger.warn(`[version] 未找到 package.json，使用回退版本: ${fallback}`);
  return fallback;
})();

// 更新包目录：开发时项目根 updates/；构建后 dist/updates/
const UPDATES_DIR = (() => {
  const candidates = [
    path.join(__dirname, 'updates'),
    path.join(__dirname, '..', 'updates'),
    path.join(process.cwd(), 'updates'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      Logger.info(`[updates] 更新包目录: ${dir}`);
      return dir;
    }
  }
  // 默认使用开发路径（即使目录尚未创建，下载接口会返回 404）
  const fallback = path.join(__dirname, '..', 'updates');
  Logger.warn(`[updates] 未找到 updates 目录，默认路径: ${fallback}`);
  return fallback;
})();
const LATEST_UPDATE_ZIP = path.join(UPDATES_DIR, 'latest.zip');

// ========== API Key 定时调度引擎 ==========
async function runApiKeyScheduler() {
  const { invalidateApiKeyCacheByKeyId: invalidateKey } = require('./routes/api');
  try {
    const result = await pool.query(
      `SELECT id, user_id, enabled, schedule_on_time, schedule_off_time, schedule_days, schedule_timezone
       FROM api_keys WHERE schedule_enabled = TRUE
         AND schedule_on_time IS NOT NULL
         AND schedule_off_time IS NOT NULL`
    );

    for (const key of result.rows) {
      try {
        const tz = key.schedule_timezone || 'Asia/Shanghai';
        const now = new Date();

        const formatter = new Intl.DateTimeFormat('en-US', {
          timeZone: tz,
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
          weekday: 'short'
        });
        const parts = formatter.formatToParts(now);
        const hour = parseInt(parts.find(p => p.type === 'hour').value);
        const minute = parseInt(parts.find(p => p.type === 'minute').value);
        const weekdayStr = parts.find(p => p.type === 'weekday').value;
        const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
        const currentDay = weekdayMap[weekdayStr];
        const currentMinutes = hour * 60 + minute;

        const parseTime = (t) => {
          const [h, m] = t.split(':').map(Number);
          return h * 60 + m;
        };

        const scheduledDays = key.schedule_days || [0, 1, 2, 3, 4, 5, 6];
        if (!scheduledDays.includes(currentDay)) continue;

        const onTime = parseTime(key.schedule_on_time);
        const offTime = parseTime(key.schedule_off_time);

        let shouldBeEnabled;
        if (onTime < offTime) {
          shouldBeEnabled = currentMinutes >= onTime && currentMinutes < offTime;
        } else {
          shouldBeEnabled = currentMinutes >= onTime || currentMinutes < offTime;
        }

        if (shouldBeEnabled && !key.enabled) {
          await pool.query('UPDATE api_keys SET enabled = TRUE WHERE id = $1', [key.id]);
          const { invalidateApiKeyCacheByKeyId: invalidateKey } = require('./routes/api');
          invalidateKey(key.id);
          Logger.info(`[调度器] 自动启用密钥 ${key.id} (user ${key.user_id})`);
        } else if (!shouldBeEnabled && key.enabled) {
          await pool.query('UPDATE api_keys SET enabled = FALSE WHERE id = $1', [key.id]);
          const { invalidateApiKeyCacheByKeyId: invalidateKey } = require('./routes/api');
          invalidateKey(key.id);
          Logger.info(`[调度器] 自动禁用密钥 ${key.id} (user ${key.user_id})`);
        }
      } catch (err) {
        Logger.warn(`[调度器] 处理密钥 ${key.id} 失败: ${err.message}`);
      }
    }
  } catch (err) {
    Logger.error('[调度器] 执行失败:', err.message);
  }
}

const app = express();
app.disable('x-powered-by');
app.use(createTrafficResponseRecorder());
app.use(compression({
  threshold: 1024,
  level: 6,
  filter(req, res) {
    if (res.getHeader('Content-Encoding')) return false;
    if (/^text\/event-stream/i.test(String(res.getHeader('Content-Type') || ''))) return false;
    return /^(?:text\/|application\/(?:javascript|json|xml|manifest\+json)|image\/(?:svg\+xml|x-icon))/i
      .test(String(res.getHeader('Content-Type') || ''));
  },
}));

// 仅信任明确指定的反向代理。直接公开应用端口时，固定信任一跳会让客户端伪造
// X-Forwarded-For，进而绕过按 IP 限速并污染审计来源地址。
function getTrustedProxySetting(value) {
  const setting = String(value || '').trim();
  if (!setting) return 'loopback';
  if (setting.toLowerCase() === 'false') return false;
  if (/^\d+$/.test(setting)) return Number(setting);
  const ranges = setting.split(',').map((range) => range.trim()).filter(Boolean);
  if (!ranges.length || ranges.some((range) => range === '*' || range.toLowerCase() === 'true')) {
    throw new Error('CR_TRUST_PROXY 必须是 loopback、可信代理 IP/CIDR 列表、跳数，或 false；不允许信任所有来源');
  }
  return ranges.length === 1 ? ranges[0] : ranges;
}

app.set('trust proxy', getTrustedProxySetting(process.env.CR_TRUST_PROXY));

// Stable request id for SDK error correlation. Clients may supply their own
// X-Request-Id; otherwise generate one and echo it on every response.
app.use((req, res, next) => {
  const supplied = String(req.headers['x-request-id'] || '').trim();
  req.crewRouterRequestId = /^[A-Za-z0-9._:-]{1,128}$/.test(supplied) ? supplied : crypto.randomUUID();
  res.setHeader('X-CrewRouter-Request-Id', req.crewRouterRequestId);
  next();
});

// 网关延迟指标起点：早于请求体解析，E2E 包含上传与反序列化耗时。
app.use((req, res, next) => {
  const path = req.path || req.url || '';
  if (path === '/v1' || path.startsWith('/v1/')
    || path === '/api/playground' || path.startsWith('/api/playground/')
    || path === '/api/messages' || path === '/api/responses' || path.startsWith('/api/responses/')
    || path.startsWith('/api/chat/')) {
    req._requestStartedAt = Date.now();
  }
  next();
});

// 网关先执行请求体限制，再由全局 2 MiB parser 解析普通 API 请求。
// 编码工具（Claude Code/Codex 等）长上下文请求常达数 MB；普通 API 在认证前解析，单独限制体积降低内存 DoS 面。
const { createGatewayBodyParser, gatewayBodyError } = require('./middleware/gateway-body');
app.use(createGatewayBodyParser());
app.use(gatewayBodyError);
const jsonSmall = express.json({ limit: '2mb' });
// 多模态对话与完整会话报告需要携带图片或长会话，单独放宽解析上限。
const jsonLarge = express.json({ limit: '32mb' });
const LARGE_JSON_API = /^\/api\/(?:agent\/error-reports|playground\/chat)$/;
app.use((req, res, next) => (LARGE_JSON_API.test(req.path) ? jsonLarge : jsonSmall)(req, res, next));
app.use(express.urlencoded({ limit: '2mb', extended: true }));
app.use((err, req, res, next) => {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: { message: 'Request body exceeds the 2MB limit', type: 'invalid_request_error', code: 'request_too_large' } });
  }
  return next(err);
});

// 会话配置
if (sessionEnabled) {
  const memoryMode = isDemo || sessionMode === 'memory';
  const store = memoryMode
    ? undefined
    : (typeof sessionMode === 'object' ? sessionMode : new PgSession({
      pool: pool,
      tableName: 'user_sessions',
      createTableIfMissing: true,
    }));
  // A login response issues a fresh `connect.sid`. If the browser also keeps
  // an older cookie with a longer path, the stale value would otherwise be
  // read first and silently replace the new session.
  app.use(preferLatestSessionCookie(config.app.sessionSecret));
  app.use(session({
    name: 'connect.sid',
    ...(store ? { store } : {}),
    secret: config.app.sessionSecret,
    resave: false,
    saveUninitialized: memoryMode,
    // 反向代理通过 X-Forwarded-Proto 告知真实协议。express-session 只在
    // 这里为 true 时读取该头，否则会因内部 HTTP 链路丢弃 Secure Cookie。
    // 该选项只影响 Cookie 安全判定；客户端 IP 的信任范围仍由 trust proxy 控制。
    proxy: true,
    cookie: memoryMode
      ? {
        maxAge: 24 * 60 * 60 * 1000, // 1天
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
      }
      : {
        maxAge: 30 * 24 * 60 * 60 * 1000, // 30天
        httpOnly: true,
        secure: 'auto', // 仅在 HTTPS 下启用
        sameSite: 'lax',
        path: '/',
      },
  }));

  // 登录页在 iframe 内为所有请求带上 X-CrewRouter-Embed。登录前的 CSRF
  // 请求也会创建会话，同样需要改用 Partitioned Cookie，否则第三方上下文
  // 反复创建匿名会话，登录响应再写入同名 Cookie 时还可能产生歧义。
  app.use((req, res, next) => {
    applyEmbeddedSessionCookie(req);
    next();
  });
}

// 演示模式：自动填充 session 用户（必须在请求身份解析前）
if (isDemo && sessionEnabled) {
  const { getUser } = require('./demo/data');
  app.use((req, res, next) => {
    if (!req.session.user) {
      req.session.user = getUser();
    }
    next();
  });
}

if (isDesktopLocal && sessionEnabled) {
  app.use(require('./utils/local-passport').localSessionGuard(pool));
}

const { resolveRequestAuth } = require('./middleware/request-auth');
app.use(resolveRequestAuth);

const { csrfProtection, csrfTokenRoute } = require('./middleware/csrf');
app.locals.csrfAllowedOrigins = String(process.env.CR_CSRF_ALLOWED_ORIGINS || config.app?.publicOrigin || '')
  .split(',').map(value => value.trim()).filter(Boolean);
app.get('/api/csrf-token', csrfTokenRoute);
app.use(csrfProtection);
app.use(['/api', '/v1', '/v1beta'], require('./middleware/api-key-permissions').requireApiKeyPermission);

// Team Edition 成员暂停：网关之外的控制台 API 统一拦截（白名单见 middleware）。
app.use('/api', require('./middleware/suspension-gate').suspensionGate);

// 请求日志中间件
const apiKeyUserCache = new Map(); // key -> { username, ts }
const KEY_CACHE_TTL = 60_000; // 1 分钟缓存
let apiKeyUserCacheCleanupTimer = null;
function startApiKeyUserCacheCleanup() {
  if (apiKeyUserCacheCleanupTimer) return;
  apiKeyUserCacheCleanupTimer = setInterval(() => {
    const cutoff = Date.now() - KEY_CACHE_TTL;
    for (const [key, item] of apiKeyUserCache) {
      if (!item || item.ts < cutoff) apiKeyUserCache.delete(key);
    }
  }, KEY_CACHE_TTL);
  apiKeyUserCacheCleanupTimer.unref?.();
}
startApiKeyUserCacheCleanup();

// 解析 API Key 对应的用户名（带缓存）
async function resolveApiKeyUser(apiKey) {
  if (isDemo) return 'Demo User';
  const cached = apiKeyUserCache.get(apiKey);
  if (cached && Date.now() - cached.ts < KEY_CACHE_TTL) {
    return cached.username;
  }
  try {
    const r = await pool.query(
      'SELECT u.username FROM api_keys ak JOIN users u ON ak.user_id = u.id WHERE ak.key_value = $1 OR ak.key_hash = $2',
      [apiKey, sha256Hex(apiKey)]
    );
    const name = r.rows[0]?.username || 'Unknown';
    apiKeyUserCache.set(apiKey, { username: name, ts: Date.now() });
    return name;
  } catch {
    return null;
  }
}

app.use((req, res, next) => {
  const start = Date.now();

  // 拦截 res.json 捕获错误响应体
  const originalJson = res.json.bind(res);
  res.json = function (body) {
    res._logBody = body;
    return originalJson(body);
  };

  res.on('finish', async () => {
    const duration = Date.now() - start;
    const ip = req.ip || req.connection?.remoteAddress || '-';

    // 识别请求来源：API Key > Session > Guest
    let user = 'Guest';
    if (req.apiUser) {
      user = req.apiUser.username;
    } else if (req.session?.user?.username) {
      user = req.session.user.username;
    } else {
      let apiKey = req.headers['x-api-key'];
      if (!apiKey && req.headers.authorization?.startsWith('Bearer ')) {
        apiKey = req.headers.authorization.slice(7);
      }
      if (apiKey) {
        const resolved = await resolveApiKeyUser(apiKey);
        user = resolved || `Key:${apiKey.slice(0, 8)}…`;
      }
    }

    // 非 2xx 响应，附加错误信息
    let errorMsg = '';
    if (res.statusCode >= 400 && res._logBody?.error) {
      errorMsg = typeof res._logBody.error === 'string'
        ? ` — ${res._logBody.error}`
        : ` — ${res._logBody.error.message || JSON.stringify(res._logBody.error)}`;
    }

    Logger.request(req.method, req.path, res.statusCode, user, duration, ip, errorMsg);
  });
  next();
});

// 静态文件：HTML 不做缓存；带版本号的 CSS/JS/图片长缓存，避免每次导航重新下载。
if (consoleEnabled) {
  app.use(express.static(PUBLIC_DIR, {
    etag: true,
    lastModified: true,
    setHeaders(res, filePath, stat) {
      const url = res.req?.originalUrl || '';
      const versioned = /[?&]v=[^&]+/.test(url);
      const immutableAsset = /\.(?:js|css|svg|png|jpe?g|webp|woff2?|ttf)$/i.test(filePath) || filePath.includes(`${path.sep}vendor${path.sep}`);
      if (/\.html?$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (immutableAsset && versioned) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
      }
      res.setHeader('Last-Modified', stat.mtime.toUTCString());
    },
  }));

  // 官方 Blora 资源映射：生产路由与 smoke test 共用同一资源模块。
  app.use('/blora', createBloraResourceRouter());
}

// 版本号接口（无需认证）
app.get('/api/version', (req, res) => {
  const payload = {
    name: config.app?.name || 'CrewRouter',
    version: APP_VERSION,
  };
  Logger.info(`[version] 返回当前版本: ${payload.version}`);
  res.json(payload);
});

// 应用前端所需的基础配置（无需认证）：demo 等标志
app.get('/api/config', (req, res) => {
  res.json({
    demo: !!isDemo,
    name: config.app?.name || 'CrewRouter',
    version: APP_VERSION,
  });
});

// Public bootstrap metadata contains no secrets and is also used by OOBE.
app.get('/api/instance', async (req, res) => {
  try {
    const { metadata } = require('./utils/instance-edition');
    const edition = isDemo ? 'team' : (instanceEdition || await ensureInstanceEdition());
    const authMode = isDesktopLocal ? 'passport' : await require('./utils/auth-mode').getAuthMode();
    res.json(metadata(edition, { runtime, authMode }));
  } catch (error) {
    res.status(503).json({ error: error.message, type: error.code === 'EDITION_CONFLICT' ? 'edition_conflict' : 'edition_unavailable' });
  }
});

// 最新更新包下载（返回 updates/latest.zip；无需认证）
app.get('/api/updates/latest', (req, res) => {
  try {
    if (!fs.existsSync(LATEST_UPDATE_ZIP)) {
      Logger.warn(`[updates] 请求 latest.zip 但文件不存在: ${LATEST_UPDATE_ZIP}`);
      return res.status(404).json({
        error: {
          message: '更新包不存在：updates/latest.zip',
          type: 'not_found',
        },
      });
    }

    const stat = fs.statSync(LATEST_UPDATE_ZIP);
    if (!stat.isFile()) {
      Logger.warn(`[updates] latest.zip 不是文件: ${LATEST_UPDATE_ZIP}`);
      return res.status(404).json({
        error: {
          message: '更新包不存在：updates/latest.zip',
          type: 'not_found',
        },
      });
    }

    Logger.info(
      `[updates] 下载 latest.zip: path=${LATEST_UPDATE_ZIP}, size=${stat.size}, ip=${req.ip || '-'}`
    );
    res.download(LATEST_UPDATE_ZIP, 'CrewRouter-Server.zip', (err) => {
      if (err) {
        if (res.headersSent) {
          Logger.error(`[updates] 传输 latest.zip 中断: ${err.message}`);
          return;
        }
        Logger.error(`[updates] 发送 latest.zip 失败: ${err.message}`);
        res.status(500).json({
          error: {
            message: '发送更新包失败',
            type: 'server_error',
          },
        });
      } else {
        Logger.success(`[updates] latest.zip 发送完成: size=${stat.size}`);
      }
    });
  } catch (err) {
    Logger.error(`[updates] 处理 latest.zip 请求异常: ${err.message}`);
    res.status(500).json({
      error: {
        message: '读取更新包失败',
        type: 'server_error',
      },
    });
  }
});

if (consoleEnabled) {
// 页面路由
app.get('/showcase', (req, res) => {
  if (!isDemo) return res.status(404).json({ error: 'not_found' });
  return res.sendFile(path.join(PUBLIC_DIR, 'pages/showcase.html'));
});

function sendLoginPage(res, file) {
  // 登录页内联了表单处理逻辑；禁止缓存 HTML，并显式允许跨域 iframe 嵌入。
  res.set('Cache-Control', 'no-store');
  res.set('Content-Security-Policy', "frame-ancestors *");
  return res.sendFile(file);
}

app.get('/', (req, res) => {
  if (isDemo) {
    return res.sendFile(path.join(PUBLIC_DIR, 'pages/showcase.html'));
  }
  return sendLoginPage(res, path.join(PUBLIC_DIR, 'pages/index.html'));
});

app.get('/plain-login', (req, res) => {
  return res.redirect(302, '/');
});

app.get('/console', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'pages/console.html'));
});

app.get('/usage', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'pages/usage.html'));
});

app.get('/purchase', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'pages/purchase.html'));
});

app.get('/feishu-bind', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'pages/feishu-bind.html'));
});

app.get('/set-password', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'pages/set-password.html'));
});

app.get('/oauth-consent', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'pages/oauth-consent.html'));
});

app.get('/admin', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'pages/admin.html'));
});

app.get('/playground', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'pages/playground.html'));
});

app.get('/setup', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'pages/setup.html'));
});

app.get('/plugin-install', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'pages/plugin-install.html'));
});

// 插件商店（第三期）：独立功能页 + OAuth + API，仅 demo: true 时启用
if (isDemo) {
  app.get('/store', (req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'pages/store.html'));
  });
  app.get('/store/', (req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'pages/store.html'));
  });
  app.get('/data', (req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'pages/data.html'));
  });
}
}

// 路由
if (isDemo) {
  // 演示模式：挂载演示路由，拦截所有 API 和认证请求
  app.use('/api/client-events', require('./demo/client-events'));
  app.use('/api/user', require('./demo/extra'));
  app.use('/api/user', require('./demo/routes'));
  app.use('/api/admin', require('./demo/routes'));
  app.use('/api/playground', require('./demo/playground'));
  app.use('/api/conversations', require('./demo/conversations'));
  app.use('/auth', require('./demo/auth'));
  app.use('/oauth', require('./demo/oauth'));
  app.use('/api/setup', (req, res, next) => {
    if (req.path === '/status' || req.originalUrl === '/api/setup/status') {
      return res.json({ needsSetup: false });
    }
    next();
  });
  // 演示模式下禁用 /v1 API 代理
  app.use(['/v1', '/v1beta'], (req, res) => {
    res.status(403).json({
      error: { message: '演示模式下 API 访问已禁用', type: 'demo_mode_restricted' }
    });
  });
  // i18n 目录接口只读，演示模式下同样可用（前端语言切换依赖）
  app.use('/api/i18n', require('./routes/i18n'));
  // 登录状态上报接收端：其他自建 CrewRouter 实例上报用户登录/退出事件
  app.use('/api/login-report', require('./routes/login-report'));
  // 统计信息上报接收端：落库真实上报，/data 页读 overview（不再使用假数据）
  app.use('/api/stats-report', require('./routes/stats-report'));
} else {
  const { REAL_MOUNTS } = require('./routes/mounts');
  const { createMountRouterLoader } = require('./routes/mount-loader');
  const loadMountRouter = createMountRouterLoader();

  for (const entry of REAL_MOUNTS) {
    if (entry.runtime !== 'index') continue;
    // Public metadata/i18n stays available to hosts even with a reduced feature set.
    if (entry.feature !== 'public' && !featureEnabled(entry.feature)) continue;
    if (entry.feature === 'console' && !consoleEnabled) continue;
    app.use(entry.mount, loadMountRouter(entry));
  }

  // 插件系统：插件自有静态资源（管理/公共 API 已由挂载表处理）
  if (featureEnabled('plugins')) {
    app.use('/plugins', (req, res, next) => {
      // /plugins/<pluginId>/<entry>：仅已启用插件的目录可读
      const parts = req.path.split('/').filter(Boolean);
      const pluginId = parts[0];
      const registry = require('./plugins/registry');
      if (!pluginId || !registry.isLoaded(pluginId)) return res.status(404).end();
      req.url = '/' + parts.slice(1).join('/');
      express.static(path.join(registry.PLUGINS_DIR, pluginId))(req, res, next);
    });
  }
}

// 插件商店（第三期）：独立于网关核心，仅 demo: true 时启用
if (isDemo) {
  const { createStoreRoutes } = require('./routes/store');
  app.use('/store', createStoreRoutes());
}

// /v1 路由 404 诊断
app.use('/v1', (req, res) => {
  const hints = [];
  const url = req.originalUrl;

  // 检测双路径：/v1/v1/xxx
  if (url.startsWith('/v1/v1/')) {
    hints.push(`检测到重复路径前缀：${url} → 应为 ${url.replace('/v1/v1/', '/v1/')}`);
  }

  // 检测常见拼写
  const validPaths = ['/v1/chat/completions', '/v1/messages', '/v1/models', '/v1/responses', '/v1/interactions'];
  const cleanPath = url.split('?')[0];
  if (!validPaths.includes(cleanPath)) {
    const suggest = validPaths.find(p => {
      const seg1 = p.split('/').pop();
      const seg2 = cleanPath.split('/').pop();
      return seg1 && seg2 && seg1.startsWith(seg2.slice(0, 3));
    });
    if (suggest) hints.push(`你是否想请求：${suggest}`);
  }

  const hintMsg = hints.length ? ` | ${hints.join(' | ')}` : '';
  Logger.warn(`[404] ${req.method} ${url} — 未匹配路由${hintMsg}`);

  res.status(404).json({
    error: {
      message: `No route found: ${req.method} ${cleanPath}`,
      type: 'invalid_request_error',
      ...(hints.length ? { hint: hints } : {})
    }
  });
});

// /v1beta 路由 404 诊断（Gemini 错误包络）
app.use('/v1beta', (req, res) => {
  const { sendGoogleError } = require('./utils/google-error');
  return sendGoogleError(res, 404, `No route found: ${req.method} ${req.originalUrl.split('?')[0]}`, {
    reason: 'NOT_FOUND'
  });
});

// 全局 404 处理
app.use((req, res) => {
  res.status(404).json({ error: { message: 'Not found', type: 'not_found' } });
});

// 启动服务器
const PORT = config.app.port || 20002;
let instanceEdition = null;
let httpServer = null;
const backgroundHandles = [];
let modelTraceInitialized = false;
let modelTestTasksInitialized = false;
let modelTraceSignalHandlers = null;
let stopServerPromise = null;

async function ensureInstanceEdition() {
  if (isDemo) return null;
  const { pool: db } = require('./models/database');
  instanceEdition = await resolveEdition(db, config.edition);
  if (!instanceEdition && config.edition) {
    const legacy = await inspectLegacyData(db);
    if (legacy.hasLegacyData) {
      const error = new Error('检测到历史安装数据且未初始化 edition；不能由 config/env 自动选择。请管理员登录 /setup 并明确确认兼容迁移');
      error.code = 'EDITION_LEGACY_CONFIRMATION_REQUIRED';
      throw error;
    }
    instanceEdition = await initializeEdition(db, config.edition, { confirmLegacy: true });
  }
  return instanceEdition;
}

// 首次启动自动建表：连接新数据库时自动创建所有表和默认数据
// 已有表则跳过（init-db.js 内部用 CREATE TABLE IF NOT EXISTS）
// 所有 ensure* 迁移：必须在 initDatabase() 建表之后执行，避免空库竞态
async function runPendingMigrations() {
  Logger.info('[启动] 开始执行数据库迁移...');
  // 具体建表/改表实现按领域放在 server/db/migrations/ 下；
  // 这里只保留启动顺序，因为部分迁移依赖前面的表结构与函数。
  const migrations = require('./db/migrations').STARTUP_MIGRATIONS;

  // 顺序执行，避免并行 DDL 争用；任一迁移失败都拒绝启动
  for (const fn of migrations) {
    await fn();
  }

  // 清理历史上「供应商已删、模型残留」的孤立数据
  try {
    const adminRoutes = require('./routes/admin');
    if (typeof adminRoutes.cleanupOrphanedModels === 'function') {
      const n = await adminRoutes.cleanupOrphanedModels();
      if (n > 0) {
        Logger.info(`[启动] 已清理 ${n} 个孤立模型（所属供应商不存在）`);
      }
    }
  } catch (err) {
    Logger.warn(`[启动] 孤立模型清理跳过: ${err.message}`);
  }

  await require('./utils/model-trace-migration').ensureModelTraceTables(pool);
  await require('./utils/provider-quota-history').importLegacyQuotaHistory(pool);
  const writeGuardClient = await pool.connect();
  try {
    await writeGuardClient.query('BEGIN');
    const repairs = await require('./utils/usage-write-guards').ensureUsageWriteGuards(writeGuardClient);
    await writeGuardClient.query('COMMIT');
    const restored = repairs.reduce((total, repair) => total + repair.restored.length, 0);
    if (restored) Logger.info(`[数据库] 已恢复 ${restored} 个非空约束`);
  } catch (error) {
    await writeGuardClient.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    writeGuardClient.release();
  }
  Logger.info('[启动] 数据库迁移完成');
}

function startLoadedModule(modulePath, startMethod) {
  try {
    const resolved = require.resolve(modulePath);
    const loaded = require.cache[resolved];
    const start = loaded?.exports?.[startMethod];
    if (typeof start === 'function') start();
  } catch (error) {
    Logger.warn(`[嵌入式启动] ${modulePath}.${startMethod} 失败: ${error.message}`);
  }
}

function isRetryableStartupDbError(err) {
  const msg = String(err && err.message || err || '');
  const code = err && err.code;
  return code === '55P03' // lock_not_available
    || /lock timeout|could not obtain lock|canceling statement due to lock timeout/i.test(msg);
}

async function startServer(options = {}) {
  const embedded = process.env.CR_EMBEDDED === '1';
  const { setRetentionHealthListener } = require('./utils/retention-health');
  setRetentionHealthListener(undefined);
  stopServerPromise = null;
  const migrate = options.migrate !== false;
  const backgroundTasks = options.backgroundTasks !== false;
  const handleSignals = options.handleSignals !== undefined ? options.handleSignals !== false : !embedded;
  startApiKeyUserCacheCleanup();
  for (const [modulePath, startMethod] of [
    ['./routes/api', 'startMaintenanceTimers'],
    ['./routes/auth', 'startMaintenanceTimers'],
    ['./routes/feishu', 'startMaintenanceTimers'],
    ['./routes/passkey', 'startMaintenanceTimers'],
    ['./routes/github-actions-oidc', 'startMaintenanceTimers'],
    ['./utils/PassKey', 'startMaintenanceTimer'],
    ['./utils/quota-data', 'startQuotaDataFlush'],
  ]) startLoadedModule(modulePath, startMethod);

  if (!isDemo && migrate) {
    // 首次运行必须先完成建表 + 迁移，再对外提供服务（含 OOBE）
    const maxAttempts = 4;
    let lastErr;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        Logger.info(`[启动] 首次/启动时数据库初始化…${attempt > 1 ? `（重试 ${attempt}/${maxAttempts}）` : ''}`);
        const { initDatabase } = require('./scripts/init-db');
        await initDatabase();
        await runPendingMigrations();
        await require('./store/gemini-interactions').cleanupExpired(pool).catch(() => {});
        await ensureInstanceEdition();
        // 插件系统：表结构就绪后扫描并加载已启用插件
        if (options.plugins !== false) {
          try {
            await require('./plugins/registry').init();
          } catch (err) {
            Logger.error(`[plugins] 初始化失败: ${err.message}`);
          }
        }
        // 插件商店（第三期）：初始化 plugin_store_* 表 + 演示数据（不影响系统表）
        if (options.store !== false) {
          try {
            await require('./store/store').init({ seedDemo: config.store && config.store.seedDemo !== false });
          } catch (err) {
            Logger.error(`[store] 插件商店初始化失败: ${err.message}`);
          }
        }
        Logger.success('[启动] 数据库已就绪，可以接受请求');
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts && isRetryableStartupDbError(err)) {
          const waitMs = attempt * 2000;
          Logger.warn(`[启动] 数据库初始化遇到锁等待（${err.message}），${waitMs}ms 后重试…`);
          // 清理主机重启/进程被杀遗留的持锁僵尸会话，否则后续重试必然继续超时
          try {
            const { recoverStartupLockBlockers } = require('./utils/startup-lock-recovery');
            const { terminated } = await recoverStartupLockBlockers();
            if (terminated > 0) {
              Logger.warn(`[启动] 已清理 ${terminated} 个持锁僵尸会话，继续重试`);
            }
          } catch (recoverErr) {
            Logger.warn(`[启动] 锁阻塞自愈跳过: ${recoverErr.message}`);
          }
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        Logger.error(`[启动] 数据库初始化/迁移失败: ${err.message}`);
        Logger.error('[启动] 拒绝启动 HTTP 服务，请检查数据库配置后重试');
        if (embedded) throw err;
        process.exit(1);
      }
    }
    if (lastErr) {
      Logger.error(`[启动] 数据库初始化/迁移失败: ${lastErr.message}`);
      Logger.error('[启动] 拒绝启动 HTTP 服务，请检查数据库配置后重试');
      if (embedded) throw lastErr;
      process.exit(1);
    }

    if (backgroundTasks) {
      await require('./routes/model-trace').getRouter().initialize();
      modelTraceInitialized = true;
      await require('./utils/model-test-tasks').getRouter().initialize();
      modelTestTasksInitialized = true;
      if (handleSignals) {
        const stopEmbeddedServer = () => {
          stopServer().catch((error) => Logger.error(`[嵌入式关闭] 信号停机失败: ${error.message}`));
        };
        modelTraceSignalHandlers = { SIGTERM: stopEmbeddedServer, SIGINT: stopEmbeddedServer };
        process.once('SIGTERM', stopEmbeddedServer);
        process.once('SIGINT', stopEmbeddedServer);
      }

      // schema 就绪后再启动依赖表结构的后台任务
      try {
        const keyRefresher = require('./key-refresher');
        await keyRefresher.initAll();
      } catch (err) {
        Logger.error(`[KeyRefresher] 启动失败: ${err.message}`);
      }
      backgroundHandles.push(setInterval(runApiKeyScheduler, 60000));
      backgroundHandles.push(setTimeout(runApiKeyScheduler, 5000));
      // 从商店安装的插件：每日检查是否有更新（仅实例侧；由配置控制是否开启）
      try {
        require('./utils/plugin-store-updater').start();
      } catch (err) {
        Logger.warn(`[插件商店更新检测] 启动失败: ${err.message}`);
      }
      try {
        const { startQuotaScheduler } = require('./utils/provider-quota');
        startQuotaScheduler();
        require('./utils/request-quota-capture').startWorker();
      } catch (err) {
        Logger.warn(`[额度定时查询] 调度器启动失败: ${err.message}`);
      }
      try {
        const { startModelSyncScheduler } = require('./utils/provider-model-sync');
        startModelSyncScheduler();
      } catch (err) {
        Logger.warn(`[模型自动同步] 调度器启动失败: ${err.message}`);
      }
      try {
        const { startGatewaySyncScheduler } = require('./utils/gateway-sync');
        startGatewaySyncScheduler();
      } catch (err) {
        Logger.warn(`[网关同步] 调度器启动失败: ${err.message}`);
      }
      try {
        const { startShortcutScheduler } = require('./utils/shortcut-scheduler');
        startShortcutScheduler();
      } catch (err) {
        Logger.warn(`[快捷指令] 调度器启动失败: ${err.message}`);
      }
      try {
        const { startCloudWorkerReconciler } = require('./utils/cloud-agent-workers');
        startCloudWorkerReconciler();
      } catch (err) {
        Logger.warn(`[云端 Worker] 自动恢复巡检器启动失败: ${err.message}`);
      }
      try {
        require('./utils/automatic-billing-rates').startAutomaticBillingRatesScheduler();
      } catch (err) {
        Logger.warn(`[自动倍率] 调度器启动失败: ${err.message}`);
      }
      try {
        require('./plugins/registry').startTaskWorker();
      } catch (err) {
        Logger.warn(`[插件任务] worker 启动失败: ${err.message}`);
      }
      try {
        const { startMessageAnalysisWorker } = require('./utils/message-analysis-store');
        startMessageAnalysisWorker({ intervalMs: 5000, batchSize: 50 });
      } catch (err) {
        Logger.warn(`[消息分析] 后台扫描器启动失败: ${err.message}`);
      }
      try {
        const { startStatsReporter } = require('./utils/stats-reporter');
        startStatsReporter();
      } catch (err) {
        Logger.warn(`[统计上报] 定时器启动失败: ${err.message}`);
      }
    }
  }

  if (!isDemo) {
    startLoadedModule('./utils/model-uptime', 'startUptimeCleanup');
    startLoadedModule('./utils/error-records', 'startErrorRecordsCleanup');
  }

  if (options.listen === false) return null;

  const port = options.port !== undefined ? options.port : PORT;
  const host = options.host;
  return new Promise((resolve, reject) => {
    const onListening = () => {
      const address = httpServer.address();
      setRetentionHealthListener(httpServer);
      const actualPort = address && typeof address === 'object' ? address.port : port;
      Logger.success(`${config.app.name} API 服务运行于 http://${host || 'localhost'}:${actualPort}`);
      // Phase 1：每日聚合调度（数据保留系统）
      if (backgroundTasks) {
        try {
          const agg = require('./utils/usage-agg');
          agg.startDailyAggScheduler();
          agg.startRetentionScheduler();
          backgroundHandles.push(require('./utils/policy/scheduler').startPolicyScheduler());
          require('./utils/hook-notify').startHookNotifyDigestScheduler();
          Logger.info('[每日聚合] 调度器已启动');
          Logger.info('[保留调度] 调度器已启动（每日 04:05）');
          Logger.info('[Hook通知] 合并推送调度器已启动');
        } catch (err) {
          Logger.warn(`[每日聚合] 调度器启动失败: ${err.message}`);
        }
      }
      resolve(httpServer);
    };
    httpServer = http.createServer(app);
    // Attach before listening settles so upgrades cannot race a bound socket.
    require('./utils/agent-connector-hub').hub.attach(httpServer);
    if (host) httpServer.listen(port, host, onListening);
    else httpServer.listen(port, onListening);
    httpServer.once('error', reject);
  });
}

async function stopLoadedModule(modulePath, stopMethod) {
  try {
    const resolved = require.resolve(modulePath);
    const loaded = require.cache[resolved];
    const stop = loaded?.exports?.[stopMethod];
    if (typeof stop === 'function') {
      await stop();
      return null;
    }
    return null;
  } catch (error) {
    Logger.warn(`[嵌入式关闭] ${modulePath}.${stopMethod} 失败: ${error.message}`);
    return error;
  }
}

function stopServer() {
  if (stopServerPromise) return stopServerPromise;
  stopServerPromise = (async () => {
  if (modelTraceSignalHandlers) {
    for (const [signal, handler] of Object.entries(modelTraceSignalHandlers)) process.removeListener(signal, handler);
    modelTraceSignalHandlers = null;
  }
  if (apiKeyUserCacheCleanupTimer) clearInterval(apiKeyUserCacheCleanupTimer);
  apiKeyUserCacheCleanupTimer = null;
  if (httpServer) {
    const server = httpServer;
    httpServer = null;
    const connectorHub = require('./utils/agent-connector-hub').hub;
    await connectorHub.close().catch((error) => {
      Logger.warn(`[连接器] 关闭失败: ${error.message}`);
    });
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  try { await stopLoadedModule('./plugins/registry', 'shutdown'); } catch (_) {}
  for (const handle of backgroundHandles.splice(0)) {
    clearInterval(handle);
    clearTimeout(handle);
  }
  const stopResults = await Promise.all([
    stopLoadedModule('./routes/api', 'stopMaintenanceTimers'),
    stopLoadedModule('./routes/auth', 'stopMaintenanceTimers'),
    stopLoadedModule('./routes/feishu', 'stopMaintenanceTimers'),
    stopLoadedModule('./routes/passkey', 'stopMaintenanceTimers'),
    stopLoadedModule('./routes/github-actions-oidc', 'stopMaintenanceTimers'),
    stopLoadedModule('./utils/PassKey', 'stopMaintenanceTimer'),
    stopLoadedModule('./utils/model-uptime', 'stopUptimeCleanup'),
    stopLoadedModule('./utils/error-records', 'stopErrorRecordsCleanup'),
    stopLoadedModule('./key-refresher', 'stopAll'),
    stopLoadedModule('./utils/provider-quota', 'stopQuotaScheduler'),
    stopLoadedModule('./utils/provider-model-sync', 'stopModelSyncScheduler'),
    stopLoadedModule('./utils/gateway-sync', 'stopGatewaySyncScheduler'),
    stopLoadedModule('./utils/automatic-billing-rates', 'stopAutomaticBillingRatesScheduler'),
    stopLoadedModule('./utils/request-quota-capture', 'stopWorker'),
    stopLoadedModule('./utils/message-analysis-store', 'stopMessageAnalysisWorker'),
    stopLoadedModule('./utils/stats-reporter', 'stopStatsReporter'),
    stopLoadedModule('./utils/plugin-store-updater', 'stop'),
    stopLoadedModule('./utils/usage-agg', 'stopUsageAggSchedulers'),
    stopLoadedModule('./utils/hook-notify', 'stopHookNotifyDigestScheduler'),
    stopLoadedModule('./utils/shortcut-scheduler', 'stopShortcutScheduler'),
    stopLoadedModule('./utils/cloud-agent-workers', 'stopCloudWorkerReconciler'),
    stopLoadedModule('./utils/retention-runner', 'waitForActiveTask'),
    stopLoadedModule('./utils/policy/scheduler', 'stopPolicyScheduler'),
  ]);
  const stopErrors = stopResults.filter(Boolean);
  try {
    if (modelTraceInitialized) {
      await require('./routes/model-trace').getRouter().shutdown();
      modelTraceInitialized = false;
    }
    if (modelTestTasksInitialized) {
      await require('./utils/model-test-tasks').getRouter().shutdown();
      modelTestTasksInitialized = false;
    }
  } catch (_) {
    // model-trace may not have been initialized
  }
  try {
    const quotaPath = require.resolve('./utils/quota-data');
    if (require.cache[quotaPath]) {
      const quota = require(quotaPath);
      if (typeof quota.stopQuotaData === 'function') await quota.stopQuotaData();
    }
  } catch (_) {
    // quota-data may not be loaded in demo mode
  }
  try {
    if (database.ownsPool) await pool.end();
  } catch (error) {
    Logger.warn(`[嵌入式关闭] 自有连接池关闭失败: ${error.message}`);
    stopErrors.push(error);
  }
  if (stopErrors.length) throw new AggregateError(stopErrors, 'One or more embedded shutdown hooks failed');
  })();
  return stopServerPromise;
}

if (!process.env.CR_SKIP_AUTOSTART) {
  startServer().catch((err) => {
    Logger.error(`[启动] ${err && err.message ? err.message : err}`);
    process.exit(1);
  });
}

module.exports = app;
module.exports.startServer = startServer;
module.exports.stopServer = stopServer;
