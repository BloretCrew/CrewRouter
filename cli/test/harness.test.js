'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const {
  detectHarnesses,
  installHarness,
  uninstallHarness,
} = require('../lib/harness');

test('installHarness & uninstallHarness safely merge configs and create backups', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-harness-test-'));
  try {
    // Seed existing Claude and Codex configs to verify non-destructive merge
    fs.writeFileSync(path.join(tmpHome, '.claude.json'), JSON.stringify({
      mcpServers: { other: { command: 'npx', args: ['other-mcp'] } },
      theme: 'dark',
    }, null, 2));
    fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.codex', 'config.toml'), 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "echo"\n');

    // Install to claude-code, cursor, codex, opencode, gemini-cli
    for (const id of ['claude-code', 'cursor', 'codex', 'opencode', 'gemini-cli']) {
      const res = installHarness(id, {
        serverUrl: 'https://router.example.com',
        apiKey: 'sk-test-123',
        homeDir: tmpHome,
      });
      assert.equal(res.mcpUrl, 'https://router.example.com/mcp');
    }

    // Verify existing entries preserved in Claude
    const claudeCfg = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude.json'), 'utf8'));
    assert.equal(claudeCfg.theme, 'dark');
    assert.ok(claudeCfg.mcpServers.other);
    assert.equal(claudeCfg.mcpServers.crewrouter.url, 'https://router.example.com/mcp');

    // Verify backup created
    const backups = fs.readdirSync(tmpHome).filter((f) => f.startsWith('.claude.json.bak.'));
    assert.equal(backups.length, 1);

    // Verify Codex TOML preserved model and added crewrouter
    const codexToml = fs.readFileSync(path.join(tmpHome, '.codex', 'config.toml'), 'utf8');
    assert.match(codexToml, /model = "gpt-5"/);
    assert.match(codexToml, /\[mcp_servers\.other\]/);
    assert.match(codexToml, /\[mcp_servers\.crewrouter\]/);

    // Detect reports all 5 configured
    const detected = detectHarnesses({ homeDir: tmpHome, env: { PATH: '' } });
    assert.equal(detected.filter((d) => d.mcpConfigured).length, 5);

    // Uninstall removes only crewrouter
    const un = uninstallHarness('claude-code', { homeDir: tmpHome });
    assert.equal(un.changed, true);
    const claudeAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude.json'), 'utf8'));
    assert.ok(claudeAfter.mcpServers.other);
    assert.equal(claudeAfter.mcpServers.crewrouter, undefined);

    const unCodex = uninstallHarness('codex', { homeDir: tmpHome });
    assert.equal(unCodex.changed, true);
    const codexAfter = fs.readFileSync(path.join(tmpHome, '.codex', 'config.toml'), 'utf8');
    assert.match(codexAfter, /\[mcp_servers\.other\]/);
    assert.doesNotMatch(codexAfter, /\[mcp_servers\.crewrouter\]/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
