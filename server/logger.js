const fs = require('fs');
const path = require('path');

// 日志目录与文件
const logDir = path.join(__dirname, '../log');
if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });

const now = new Date();
const pad = (n) => String(n).padStart(2, '0');
const logFileName = `BSTUDIO-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}.log`;
const logStream = fs.createWriteStream(path.join(logDir, logFileName), { flags: 'a' });

function writeToFile(line) {
  logStream.write(line + '\n');
}

function timestamp() {
  const d = new Date();
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function sanitizeUrl(value) {
  if (typeof value !== 'string') return value;
  try {
    const parsed = new URL(value, 'http://localhost');
    parsed.search = '';
    return parsed.href.replace(/^http:\/\/localhost/, '');
  } catch {
    return value.replace(/[?][^\s]*/g, '');
  }
}

// 仅绝对 URL 才做脱敏；普通日志消息（中文等）交给 URL 解析器会被百分号编码成乱码
function looksLikeAbsoluteUrl(value) {
  return typeof value === 'string' && !/\s/.test(value) && /^https?:\/\//i.test(value);
}

// 兜底脱敏：即使调用方误把凭证放进日志，也不把原文写入控制台或文件。
const SECRET_PATTERNS = [
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, 'sk-***'],
  [/aesgcm:[0-9a-fA-F]+:[0-9a-fA-F]+:[0-9a-fA-F]+/g, 'aesgcm:***'],
  [/\$2[aby]\$\d{2}\$[./A-Za-z0-9]{20,}/g, '[bcrypt-hash]'],
  [/\$argon2(?:id|i|d)\$[^\s"',}]+/g, '[argon2-hash]'],
  [/((?:appSecret|clientSecret|claudeSecret|googleSecret|xSecret|openaiSecret|linuxdoSecret|discordSecret|microsoftSecret|qqSecret|wechatSecret|dingtalkSecret|privateKey|client_secret|password_hash|password|totp_secret|access_token|refresh_token|device_code|code_verifier|api_key|key_value|secret)"\s*:\s*")[^"]*"/g, '$1***"'],
];

function redactSecrets(text) {
  let result = String(text);
  for (const [pattern, replacement] of SECRET_PATTERNS) result = result.replace(pattern, replacement);
  return result;
}

function formatArgs(args) {
  const text = args.map(a => (typeof a === 'object' ? JSON.stringify(a) : (looksLikeAbsoluteUrl(a) ? sanitizeUrl(String(a)) : String(a)))).join(' ');
  return redactSecrets(text);
}

const Logger = {
  info(...args) {
    const msg = formatArgs(args);
    console.log('\x1b[36m[INFO]\x1b[0m ' + msg);
    writeToFile(`[${timestamp()}] [INFO] ${msg}`);
  },

  success(...args) {
    const msg = formatArgs(args);
    console.log('\x1b[32m[SUCCESS]\x1b[0m ' + msg);
    writeToFile(`[${timestamp()}] [SUCCESS] ${msg}`);
  },

  warn(...args) {
    const msg = formatArgs(args);
    console.log('\x1b[33m[WARN]\x1b[0m ' + msg);
    writeToFile(`[${timestamp()}] [WARN] ${msg}`);
  },

  error(...args) {
    const msg = formatArgs(args);
    console.error('\x1b[31m[ERROR]\x1b[0m ' + msg);
    writeToFile(`[${timestamp()}] [ERROR] ${msg}`);
  },

  debug(...args) {
    const msg = formatArgs(args);
    console.log('\x1b[90m[DEBUG]\x1b[0m ' + msg);
    writeToFile(`[${timestamp()}] [DEBUG] ${msg}`);
  },

  stream(...args) {
    const msg = formatArgs(args);
    console.log('\x1b[96m[STREAM]\x1b[0m ' + msg);
    writeToFile(`[${timestamp()}] [STREAM] ${msg}`);
  },

  request(method, url, status, user, duration, ip, errorMsg) {
    errorMsg = errorMsg || '';
    const methodColors = { GET: '\x1b[32m', POST: '\x1b[33m', PUT: '\x1b[36m', DELETE: '\x1b[31m', PATCH: '\x1b[35m' };
    const mColor = methodColors[method] || '\x1b[37m';
    let sColor = '\x1b[32m';
    if (status >= 500) sColor = '\x1b[31m';
    else if (status >= 400) sColor = '\x1b[33m';
    let uColor = '\x1b[90m';
    if (user !== 'Guest') uColor = '\x1b[35m';

    const errStr = errorMsg ? ('\x1b[31m' + errorMsg + '\x1b[0m') : '';
    const safeUrl = sanitizeUrl(url);
    const consoleLine = mColor + method + '\x1b[0m ' + safeUrl + ' ' + sColor + status + '\x1b[0m ' + uColor + '[' + user + ']\x1b[0m \x1b[36m' + duration + 'ms\x1b[0m \x1b[90m[' + ip + ']\x1b[0m' + errStr;
    console.log(consoleLine);

    const fileLine = '[' + timestamp() + '] [REQUEST] ' + method + ' ' + safeUrl + ' ' + status + ' [' + user + '] ' + duration + 'ms [' + ip + ']' + errorMsg;
    writeToFile(fileLine);
  }
};

Logger.redactSecrets = redactSecrets;
module.exports = Logger;
