'use strict';

/**
 * 将上传的文档提取为纯文本。只支持文本型 PDF、DOCX、XLSX 与常见文本格式；
 * 旧版 .doc/.xls 与扫描版 PDF 明确拒绝或标记。
 */

const MAX_EXTRACTED_CHARS = 120000;
const MAX_PDF_PAGES = 100;
const MAX_XLSX_SHEETS = 20;
const MAX_XLSX_ROWS = 5000;
const MAX_XLSX_COLS = 200;
const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.markdown', '.csv', '.json', '.yaml', '.yml', '.log']);
const TEXT_MIMES = new Set([
  'text/plain', 'text/markdown', 'text/csv', 'application/json',
  'application/yaml', 'application/x-yaml', 'text/yaml'
]);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.mkv']);
const AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac']);

function extensionOf(name) {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot) : '';
}

class ExtractError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function startsWith(buffer, signature) {
  if (buffer.length < signature.length) return false;
  return signature.every((byte, index) => buffer[index] === byte);
}

function sniffImageMime(buffer) {
  if (startsWith(buffer, [0x89, 0x50, 0x4e, 0x47])) return 'image/png';
  if (startsWith(buffer, [0xff, 0xd8])) return 'image/jpeg';
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF'
      && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buffer.toString('ascii', 0, 6) === 'GIF87a' || buffer.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif';
  return '';
}

function isZip(buffer) {
  return startsWith(buffer, [0x50, 0x4b, 0x03, 0x04])
    || startsWith(buffer, [0x50, 0x4b, 0x05, 0x06])
    || startsWith(buffer, [0x50, 0x4b, 0x07, 0x08]);
}

function decodeText(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
  const withoutBom = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
    ? buffer.subarray(3) : buffer;
  if (withoutBom.includes(0)) return null;
  const decoders = ['utf-8', 'gb18030'];
  for (const encoding of decoders) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(withoutBom);
      return text.replace(/\r\n?/g, '\n');
    } catch (_) { /* 尝试下一个编码 */ }
  }
  return null;
}

function limitText(text) {
  const normalized = String(text || '').replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
  if (normalized.length <= MAX_EXTRACTED_CHARS) {
    return { text: normalized, truncated: false };
  }
  return { text: normalized.slice(0, MAX_EXTRACTED_CHARS), truncated: true };
}

async function extractPdfText(buffer) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const document = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    useWorkerFetch: false,
    verbosity: 0
  }).promise;
  try {
    const pages = [];
    const warnings = [];
    const total = Math.min(document.numPages, MAX_PDF_PAGES);
    if (document.numPages > MAX_PDF_PAGES) warnings.push('page_limit');
    for (let pageNumber = 1; pageNumber <= total; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      const text = content.items
        .map(item => (item && typeof item.str === 'string' ? item.str : ''))
        .filter(Boolean)
        .join(' ');
      pages.push(text);
      page.cleanup();
    }
    const joined = pages.join('\n\n').trim();
    if (joined.length < 20) warnings.push('scanned_pdf');
    return { text: joined, warnings, meta: { pages: document.numPages } };
  } finally {
    await document.destroy();
  }
}

async function extractDocxText(buffer) {
  const mammoth = require('mammoth');
  const result = await mammoth.extractRawText({ buffer });
  return {
    text: result.value || '',
    warnings: Array.isArray(result.messages) && result.messages.length ? ['docx_warnings'] : [],
    meta: {}
  };
}

async function extractXlsxText(buffer) {
  const ExcelJS = require('exceljs');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const lines = [];
  const warnings = [];
  const sheets = workbook.worksheets.slice(0, MAX_XLSX_SHEETS);
  if (workbook.worksheets.length > MAX_XLSX_SHEETS) warnings.push('sheet_limit');
  let totalChars = 0;
  outer:
  for (const sheet of sheets) {
    lines.push(`# ${sheet.name}`);
    totalChars += sheet.name.length + 3;
    const rowCount = Math.min(sheet.rowCount || 0, MAX_XLSX_ROWS);
    const columnCount = Math.min(sheet.columnCount || 0, MAX_XLSX_COLS);
    if ((sheet.rowCount || 0) > MAX_XLSX_ROWS || (sheet.columnCount || 0) > MAX_XLSX_COLS) {
      warnings.push('cell_limit');
    }
    for (let rowNumber = 1; rowNumber <= rowCount; rowNumber += 1) {
      const row = sheet.getRow(rowNumber);
      const cells = [];
      for (let column = 1; column <= columnCount; column += 1) {
        const cell = row.getCell(column);
        cells.push(cell && cell.text != null ? String(cell.text) : '');
      }
      while (cells.length && cells[cells.length - 1] === '') cells.pop();
      if (cells.length) {
        const line = cells.join('\t');
        lines.push(line);
        totalChars += line.length + 1;
      }
      if (totalChars > MAX_EXTRACTED_CHARS) {
        warnings.push('char_limit');
        break outer;
      }
    }
  }
  return { text: lines.join('\n'), warnings: [...new Set(warnings)], meta: { sheets: workbook.worksheets.length } };
}

// ---------- 插件文档提取器注册表 ----------
const pluginExtractors = new Map();
const MAX_EXTRACTORS_PER_PLUGIN = 10;

function registerPluginExtractor(definition = {}) {
  const pluginId = String(definition.pluginId || '').trim();
  if (!pluginId) throw new Error('registerDocumentExtractor 需要插件 ID');
  const name = String(definition.name || '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{1,31}$/.test(name)) throw new Error(`文档提取器名称无效: ${definition.name || ''}`);
  if (typeof definition.extract !== 'function') throw new Error(`文档提取器 ${name} 需要 extract 函数`);
  if (pluginExtractors.has(name)) throw new Error(`文档提取器 ${name} 已被占用`);
  const own = [...pluginExtractors.values()].filter(item => item.pluginId === pluginId).length;
  if (own >= MAX_EXTRACTORS_PER_PLUGIN) throw new Error(`每个插件最多注册 ${MAX_EXTRACTORS_PER_PLUGIN} 个文档提取器`);
  const entry = {
    pluginId,
    name,
    label: typeof definition.label === 'string' && definition.label.trim() ? definition.label.trim().slice(0, 100) : name,
    extensions: Array.isArray(definition.extensions) ? definition.extensions.map(ext => String(ext).toLowerCase()).filter(ext => /^\.[a-z0-9]{1,16}$/.test(ext)).slice(0, 20) : [],
    mimes: Array.isArray(definition.mimes) ? definition.mimes.map(v => String(v).toLowerCase()).slice(0, 20) : [],
    priority: Number.isFinite(Number(definition.priority)) ? Number(definition.priority) : 100,
    extract: definition.extract,
  };
  pluginExtractors.set(name, entry);
  return { name: entry.name, label: entry.label, extensions: entry.extensions, mimes: entry.mimes };
}

function unregisterPluginExtractors(pluginId) {
  let removed = 0;
  for (const [name, entry] of pluginExtractors.entries()) {
    if (entry.pluginId === pluginId) { pluginExtractors.delete(name); removed++; }
  }
  return removed;
}

function listPluginExtractors() {
  return [...pluginExtractors.values()].map(entry => ({
    name: entry.name, label: entry.label, extensions: entry.extensions, mimes: entry.mimes, pluginId: entry.pluginId,
  }));
}

function findPluginExtractor(filename, mime) {
  const lowerName = String(filename || '').toLowerCase();
  const lowerMime = String(mime || '').toLowerCase();
  const matches = [];
  for (const entry of pluginExtractors.values()) {
    const extMatch = entry.extensions.some(ext => lowerName.endsWith(ext));
    const mimeMatch = lowerMime && entry.mimes.some(candidate => lowerMime === candidate || lowerMime.startsWith(`${candidate};`));
    if (extMatch || mimeMatch) matches.push(entry);
  }
  matches.sort((a, b) => a.priority - b.priority);
  return matches[0] || null;
}

async function tryPluginExtractor(bytes, filename, mime) {
  const extractor = findPluginExtractor(filename, mime);
  if (!extractor) return null;
  try {
    const timeout = new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('插件文档提取超时')), 30000);
      timer.unref?.();
    });
    const result = await Promise.race([
      Promise.resolve().then(() => extractor.extract({ bytes, buffer: bytes, filename, mime, maxChars: MAX_EXTRACTED_CHARS, content: bytes.toString('base64') })),
      timeout,
    ]);
    if (!result || typeof result !== 'object') {
      return { ok: false, code: 'extract_failed', error: `插件提取器 ${extractor.name} 返回无效结果` };
    }
    if (result.ok === false) {
      return { ok: false, code: result.code || 'unsupported_type', error: String(result.error || '不支持的文件类型').slice(0, 500) };
    }
    const limited = limitText(result.text || '');
    return {
      ok: true, kind: result.kind || 'document', mime: result.mime || mime || 'application/octet-stream',
      text: limited.text, truncated: limited.truncated || result.truncated === true,
      warnings: Array.isArray(result.warnings) ? result.warnings.slice(0, 20).map(String) : [],
      meta: result.meta && typeof result.meta === 'object' ? result.meta : {},
      pluginExtractor: extractor.name,
    };
  } catch (error) {
    return { ok: false, code: 'extract_failed', error: `插件提取器 ${extractor.name} 解析失败: ${String(error?.message || error).slice(0, 300)}` };
  }
}

/**
 * 根据魔数判断附件类型并提取文本。
 * @returns {Promise<{ok:boolean, code?:string, error?:string, kind?:string, mime?:string,
 *   text?:string, truncated?:boolean, warnings?:string[], meta?:object}>}
 */
async function extractDocumentText({ bytes, filename = '', mime = '' } = {}) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) {
    return { ok: false, code: 'empty_file', error: '文件为空' };
  }
  const pluginResult = await tryPluginExtractor(bytes, filename, mime);
  if (pluginResult) return pluginResult;
  const imageMime = sniffImageMime(bytes);
  if (imageMime) {
    return { ok: true, kind: 'image', mime: imageMime, text: '', truncated: false, warnings: [], meta: {} };
  }
  const lowerName = String(filename || '').toLowerCase();
  const lowerMime = String(mime || '').toLowerCase();
  // 视频/音频不提取正文，只作为可预览的附件记录（bytes 存库，content 端点可回放）。
  if (lowerMime.startsWith('video/') || VIDEO_EXTENSIONS.has(extensionOf(lowerName))
    || lowerMime.startsWith('audio/') || AUDIO_EXTENSIONS.has(extensionOf(lowerName))) {
    const kind = lowerMime.startsWith('audio/') || AUDIO_EXTENSIONS.has(extensionOf(lowerName)) ? 'audio' : 'video';
    return { ok: true, kind, mime: lowerMime || (kind === 'video' ? 'video/mp4' : 'audio/mpeg'), text: '', truncated: false, warnings: [], meta: {} };
  }
  if (lowerName.endsWith('.doc') || lowerName.endsWith('.xls')) {
    return { ok: false, code: 'legacy_office_unsupported', error: '旧版 .doc/.xls 不支持，请另存为 .docx/.xlsx' };
  }
  try {
    if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46])) {
      const result = await extractPdfText(bytes);
      const limited = limitText(result.text);
      return {
        ok: true, kind: 'document', mime: 'application/pdf',
        text: limited.text, truncated: limited.truncated,
        warnings: result.warnings, meta: result.meta
      };
    }
    if (isZip(bytes)) {
      if (lowerName.endsWith('.docx') || lowerMime.includes('wordprocessingml')) {
        const result = await extractDocxText(bytes);
        const limited = limitText(result.text);
        return {
          ok: true, kind: 'document', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          text: limited.text, truncated: limited.truncated, warnings: result.warnings, meta: result.meta
        };
      }
      if (lowerName.endsWith('.xlsx') || lowerMime.includes('spreadsheetml')) {
        const result = await extractXlsxText(bytes);
        const limited = limitText(result.text);
        return {
          ok: true, kind: 'document', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          text: limited.text, truncated: limited.truncated, warnings: result.warnings, meta: result.meta
        };
      }
      return { ok: false, code: 'unsupported_zip', error: '不支持的压缩文件类型，请上传 .docx 或 .xlsx' };
    }
    const extension = lowerName.includes('.') ? lowerName.slice(lowerName.lastIndexOf('.')) : '';
    const text = decodeText(bytes);
    if (text !== null && (TEXT_EXTENSIONS.has(extension) || TEXT_MIMES.has(lowerMime) || !extension)) {
      const limited = limitText(text);
      return {
        ok: true, kind: 'document', mime: lowerMime || 'text/plain',
        text: limited.text, truncated: limited.truncated, warnings: [], meta: {}
      };
    }
    return { ok: false, code: 'unsupported_type', error: '不支持的文件类型' };
  } catch (error) {
    if (error instanceof ExtractError) {
      return { ok: false, code: error.code, error: error.message };
    }
    return { ok: false, code: 'extract_failed', error: `解析失败: ${error.message || '未知错误'}` };
  }
}

module.exports = {
  MAX_EXTRACTED_CHARS,
  MAX_PDF_PAGES,
  MAX_XLSX_SHEETS,
  MAX_XLSX_ROWS,
  MAX_XLSX_COLS,
  sniffImageMime,
  decodeText,
  limitText,
  extractDocumentText,
  registerPluginExtractor,
  unregisterPluginExtractors,
  listPluginExtractors,
  findPluginExtractor
};
