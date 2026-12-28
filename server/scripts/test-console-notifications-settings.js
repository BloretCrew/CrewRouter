'use strict';

/**
 * 控制台设置页「通知」分组契约测试。
 *
 * 通知设置（Bark、事件推送、Harness Hook）位于通知分组，
 * 我的通知记录从顶部通知入口以弹窗展示。
 * 这里只做静态契约断言，浏览器行为由 scripts 下的 CDP 测试覆盖。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

const html = read('public/pages/console.html');
const settingsJs = read('public/js/app/settings.js');
const notificationsJs = read('server/utils/notifications.js');
const baseMigration = read('server/db/migrations/base.js');
const zh = JSON.parse(read('lang/zh.json'));
const en = JSON.parse(read('lang/en.json'));

test('通知相关设置合并为单一分类入口', () => {
  assert.equal((html.match(/data-settings-category="notifications"/g) || []).length, 1);
  assert.equal((html.match(/data-settings-category="events"/g) || []).length, 0);
  assert.equal((html.match(/data-settings-category="notificationHistory"/g) || []).length, 0);
  assert.equal((html.match(/settings-category-events/g) || []).length, 0);
  assert.match(html, /通知/);
});

test('通知分组包含 Bark、事件推送、合并推送与 Harness Hook，通知记录位于弹窗', () => {
  const sections = html.match(/content-section settings-section settings-category-notifications/g) || [];
  assert.equal(sections.length, 4);
  for (const marker of ['id="barkEnabled"', 'id="hookNotifyPushEnabled"', 'id="hookNotifyDigestEnabled"', 'class="harness-hook-list"']) {
    assert.ok(html.includes(marker), `missing ${marker}`);
  }
  assert.doesNotMatch(html, /data-settings-category="notificationHistory"/);
  assert.doesNotMatch(html, /data-settings-panel="notificationHistory"/);
  assert.match(html, /id="notificationsButton"/);
  assert.match(html, /id="notificationsButtonMobile"/);
  assert.match(html, /id="notificationsModal"/);
  const modalStart = html.indexOf('id="notificationsModal"');
  const modalEnd = html.indexOf('</blora-dialog>', modalStart);
  assert.ok(modalStart >= 0 && modalEnd > modalStart, 'missing notifications modal');
  assert.ok(html.slice(modalStart, modalEnd).includes('id="notificationsList"'), 'notification list belongs to notifications modal');
  assert.match(html, /id="notificationsClearBtn"/);
  assert.match(html, /data-i18n="查看通知记录"/);
});

test('Harness Hook 区块覆盖五个 P1 harness 且命令可复制', () => {
  const rows = [...html.matchAll(/data-hook-row="([a-z_]+)"/g)].map((match) => match[1]);
  assert.deepEqual(rows, ['claude_code', 'codex', 'qwen_code', 'grok', 'opencode']);
  for (const cli of ['claude-code', 'codex', 'qwen-code', 'grok', 'opencode']) {
    assert.ok(html.includes(`cr hooks install ${cli} --yes`), `missing install command for ${cli}`);
  }
  assert.ok(html.includes('cr hooks uninstall &lt;ID&gt; --yes'));
  assert.match(settingsJs, /copyHarnessHookCommand\(cli\)/);
  assert.match(settingsJs, /\/api\/client-events\/live\?window=86400/);
  assert.match(settingsJs, /refreshHarnessHookStatus\(\)/);
  assert.match(html, /\/js\/app\/settings\.js\?v=/);
});

test('新增文案在中英文目录中都有条目', () => {
  const keys = [
    '站内通知、Bark 推送与客户端事件',
    'Harness Hook 上报',
    '在本地终端运行命令，为各 AI 客户端安装 CrewRouter hook，将会话与工具调用事件上报到本机网关。',
    '复制命令',
    '尚未检查',
    '刷新最近上报',
    '近 24 小时无上报',
    '已刷新',
    '已复制安装命令',
    '安装默认仅预览（dry-run），加 --yes 才会写入；卸载使用',
    '合并推送',
    '开启后，事件会先暂存在安静窗口内，60 秒无新事件后合并成一条摘要；摘要会列出待处理与错误的原因，并统计工具调用次数；只有一条可处理事件时保留完整内容。',
    '开启后，事件会先暂存在安静窗口内，{seconds} 秒无新事件后合并成一条摘要；摘要会列出待处理与错误的原因，并统计工具调用次数；只有一条可处理事件时保留完整内容。',
    '安静 {seconds} 秒',
    '工具调用（计入摘要次数）',
    '已开启合并推送',
    '已关闭合并推送',
    '通知记录',
    '查看通知记录',
  ];
  for (const key of keys) {
    assert.equal(typeof zh[key], 'string', `zh missing: ${key}`);
    assert.equal(typeof en[key], 'string', `en missing: ${key}`);
  }
  assert.equal(en['Harness Hook 上报'], 'Harness Hook Reporting');
  assert.equal(en['复制命令'], 'Copy command');
  assert.equal(en['合并推送'], 'Digest notifications');
});

test('通知历史使用与游标一致的 id 倒序，并具备对应复合索引', () => {
  assert.doesNotMatch(notificationsJs, /ORDER BY created_at DESC/);
  assert.equal((notificationsJs.match(/ORDER BY id DESC LIMIT \$2/g) || []).length, 2);
  assert.match(baseMigration, /CREATE INDEX IF NOT EXISTS idx_user_notifications_user_id\s+ON user_notifications\(user_id, id DESC\)/);
});
