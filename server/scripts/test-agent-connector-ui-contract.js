'use strict';

// Contract for the Blora Agent run-location selector.
//
// The console's `blora-select` control emits native `input`/`change` events.
// `blora-change` is only emitted by tabs, segmented controls and similar
// components. Binding the run-location selector to `blora-change` silently
// leaves the page on the previous location, so messages keep going to the
// cloud (or the previously selected machine). Keep the listener and the
// vendored component contract in lockstep here as a fast regression check.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const agentSource = fs.readFileSync(path.join(root, 'public/js/blora-agent.js'), 'utf8');
const consoleHtml = fs.readFileSync(path.join(root, 'public/pages/console.html'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

assert.match(consoleHtml, /<blora-select id="baRunLocation"/, 'run location must be a blora-select');
const bindings = [...agentSource.matchAll(/getElementById\('baRunLocation'\)\?\.addEventListener\('([^']+)'([^\n]*)/g)];
assert.equal(bindings.length, 1, 'expected exactly one baRunLocation listener');
assert.equal(bindings[0][1], 'change', 'blora-select emits native change, not blora-change');
assert.match(bindings[0][2], /selectRunLocation\(event\.currentTarget\.value\)/,
  'the listener must forward the select value');

// Top bar mirrors the BA header: one summary control, while run location,
// project, mode and permission live in its popover instead of the toolbar.
assert.match(consoleHtml, /id="baContextBtn"/, 'context summary button is missing');
assert.match(consoleHtml, /id="baContextPanel"[^>]*hidden/, 'context panel must start hidden');
assert.ok(consoleHtml.indexOf('id="baContextPanel"') < consoleHtml.indexOf('<blora-select id="baRunLocation"'),
  'run location must live inside the context panel');
assert.match(agentSource, /toggleContextPanel\(/, 'context panel toggle is missing');
assert.match(agentSource, /renderContextSummary\(/, 'context summary renderer is missing');
assert.match(agentSource, /getElementById\('baLocalContext'\)/, 'local context group must mount in the panel');

// Structured ask_user cards: choices are one per row with inline descriptions,
// and the tool summary must name the questions instead of "[object Object]".
const agentCss = fs.readFileSync(path.join(root, 'public/css/blora-agent.css'), 'utf8');
assert.match(agentCss, /\.ba-question__choices\s*\{[^}]*display:\s*grid/, 'question choices must stack');
assert.match(agentCss, /\.ba-choice\s*\{[^}]*display:\s*grid/, 'question choices must be structured rows');
assert.match(agentCss, /\.ba-choice \.ba-question__hint\s*\{[^}]*grid-column:\s*2/, 'option descriptions must sit under the label');
assert.match(agentSource, /Array\.isArray\(value\.questions\)/, 'ask_user summary must not stringify questions');
assert.match(agentSource, /个问题/, 'ask_user summary must count the questions');
assert.match(agentSource, /data-question-prev/, 'question cards must page backwards');
assert.match(agentSource, /data-question-next/, 'question cards must page forwards');
assert.match(agentSource, /data-question-page-label/, 'question cards must show the page number');
assert.match(agentCss, /\.ba-question-nav\s*\{[^}]*display:\s*flex/, 'question pager must sit in the card header');
assert.match(agentSource, /message\.reasoning\s*\? `<details class="ba-thinking-detail"/, 'cloud reasoning must collapse');
assert.match(agentSource, /保存对话失败/, 'conversation save failures must be surfaced');

// daemon 会回显 CR 已经乐观推送的提示：必须去重，否则一条消息会显示两次。
assert.match(agentSource, /pendingUserEchoes/, 'agent page must track pending user echoes');
assert.match(agentSource, /this\.pendingUserEchoes\.push\(text\)/, 'sending must register the pending echo');
assert.match(agentSource, /this\.pendingUserEchoes\.splice\(echoIndex, 1\)/, 'the daemon echo must consume the pending echo');

// The BA checklist arrives as plan.updated events; CR stores the latest one
// on the thread and renders it above the transcript.
assert.match(agentCss, /\.ba-plan\s*\{[^}]*flex:\s*0 0 auto/, 'plan card must stay above the transcript');
assert.match(agentSource, /canonical\.type === 'plan\.updated'/, 'plan.updated must update the checklist');
assert.match(agentSource, /renderLocalPlan\(/, 'plan renderer is missing');
assert.match(consoleHtml, /id="baPlan"/, 'plan host is missing');
const connectorSchemaSource = fs.readFileSync(path.join(root, 'server/utils/agent-connector-schema.js'), 'utf8');
assert.match(connectorSchemaSource, /agent_threads ADD COLUMN IF NOT EXISTS plan JSONB/, 'thread plan column is missing');
const hubSourceEarly = fs.readFileSync(path.join(root, 'server/utils/agent-connector-hub.js'), 'utf8');
assert.match(hubSourceEarly, /type === 'plan\.updated'/, 'plan.updated must be persisted');

// Project selection follows the daemon's startup workspace, and adding a
// project uses a server-backed folder picker rather than a free-form path.
assert.match(agentSource, /workspace\.default === true/, 'the picker must fall back to the daemon default workspace');
assert.match(agentSource, /workspaces\/browse/, 'the add-project dialog must browse folders');
assert.match(agentSource, /ba-folder-picker/, 'the folder picker markup is missing');
assert.match(agentCss, /\.ba-folder-picker__list\s*\{[^}]*overflow:\s*auto/, 'folder picker list must scroll');
assert.match(agentSource, /<input id="baWorkspacePath"[^>]*class="[^"]*ba-folder-picker__path/, 'folder picker address bar must be an editable input');
assert.match(agentSource, /data-folder-go/, 'folder picker needs a go button for typed paths');
assert.match(agentSource, /pathInput\.addEventListener\('keydown'/, 'pressing Enter in the address bar must navigate');
assert.match(agentCss, /\.ba-folder-picker__address\s*\{[^}]*display:\s*flex/, 'address bar and go button must share a row');

// Device cards expose rename next to rotate inside the manage details block.
assert.match(agentSource, /data-rename="\$\{id\}"[^>]*>\$\{t\('重命名设备'\)\}/, 'connector card rename action is missing');
assert.match(agentSource, /postWithSudo\(`\/api\/connectors\/\$\{encodeURIComponent\(connector\.id\)\}`[^)]*'PATCH'\)/, 'rename must PATCH the connector route');
const routesSourceEarly = fs.readFileSync(path.join(root, 'server/routes/connectors.js'), 'utf8');
assert.match(routesSourceEarly, /router\.get\('\/:id\/workspaces\/browse'/, 'workspace browse route is missing');
assert.match(routesSourceEarly, /SELECT connector_sequence, plan FROM agent_threads/, 'thread must return the stored plan');
assert.match(routesSourceEarly, /opened\?\.plan/, 'thread open must backfill the latest plan');
const protocolSourceEarly = fs.readFileSync(path.join(root, 'server/utils/agent-connector-protocol.js'), 'utf8');
for (const method of ['sessions.mode', 'workspaces.list', 'workspaces.add', 'workspaces.browse']) {
  assert.ok(protocolSourceEarly.includes(`'${method}'`), `${method} must be relayable`);
}

const designVersion = pkg.dependencies?.['@bloret-crew/blora-design'];
assert.ok(designVersion, 'blora-design dependency is missing');
const selectPath = path.join(root, 'public/vendor', `blora-${designVersion}`, 'components/select/index.js');
const selectSource = fs.readFileSync(selectPath, 'utf8');
assert.match(selectSource, /dispatchEvent\(new Event\("change"/,
  'vendored blora-select must still dispatch native change');
assert.doesNotMatch(selectSource, /blora-change/,
  'vendored blora-select unexpectedly dispatches blora-change; update the listener');

// Local daemon status panel: reachable from the local run location and wired
// to the read-only relay method.
assert.match(consoleHtml, /id="baDaemonToggle"/, 'daemon status toggle is missing');
assert.match(consoleHtml, /id="baDaemonPanel"/, 'daemon status panel is missing');
assert.match(agentSource, /getElementById\('baDaemonToggle'\)\?\.addEventListener\('click'/,
  'daemon status toggle must be bound');
assert.match(agentSource, /\/api\/connectors\/\$\{encodeURIComponent\(connector\.id\)\}\/daemon/,
  'daemon status must be fetched from the connector daemon route');
assert.match(agentSource, /renderDaemonPanel\(connector, data\)/, 'daemon status panel renderer is missing');
assert.match(agentSource, /formatUptime\(Number\(data\.uptimeMs/, 'daemon status must show uptime');

const protocolSource = fs.readFileSync(path.join(root, 'server/utils/agent-connector-protocol.js'), 'utf8');
assert.match(protocolSource, /'daemon\.status'/, 'daemon.status must be relayable');
const routesSource = fs.readFileSync(path.join(root, 'server/routes/connectors.js'), 'utf8');
assert.match(routesSource, /router\.get\('\/:id\/daemon'/,
  'connector daemon route is missing');
assert.match(routesSource, /hub\.request\(connector\.id, 'daemon\.status'/,
  'daemon route must call daemon.status');
assert.match(routesSource, /router\.post\('\/:id\/sessions\/bind'/,
  'local session bind route is missing');
assert.match(routesSource, /hub\.importSessionHistory\(/,
  'thread loading must backfill daemon history');
assert.match(agentSource, /bindLocalSession\(sessionId\)/, 'history must bind unbound daemon sessions');
assert.match(agentSource, /\/api\/connectors\/\$\{encodeURIComponent\(this\.connectorId\)\}\/sessions/,
  'local history must list daemon sessions');
assert.match(protocolSource, /'events\.history'/,
  'events.history must be relayable');
const hubSource = fs.readFileSync(path.join(root, 'server/utils/agent-connector-hub.js'), 'utf8');
assert.match(hubSource, /async importSessionHistory\(/, 'history importer is missing');
assert.match(hubSource, /notifyHookEvent\(event\)/, 'connector events must feed hook notifications');
assert.match(hubSource, /_reconcileConnectorRuns/, 'reconnect must reconcile interrupted/running runs');
assert.match(hubSource, /offlineGraceMs/, 'offline transitions must wait for a reconnect grace window');
assert.match(hubSource, /watchThread\(/, 'sessions must stay observed after the page closes');
assert.match(hubSource, /approval\.resolved/, 'TUI approval decisions must dismiss CR cards');
assert.match(hubSource, /permission\.changed/, 'permission changes must reach CR');
assert.match(protocolSource, /'sessions\.permission'/, 'sessions.permission must be relayable');
assert.match(routesSource, /sessions\.permission/, 'CR must push permission changes to the daemon');
assert.match(agentSource, /persistLocalPermission/, 'CR must persist permission changes immediately');
assert.match(agentSource, /\['auto', t\('自动模式'\)\],\s*\['acceptEdits', t\('允许编辑'\)\],\s*\['default', t\('默认确认'\)\],\s*\['plan', t\('计划（只读）'\)\],\s*\['bypassPermissions', t\('全自动'\)\]/, 'permission selector must expose the canonical five modes and labels');
assert.match(agentSource, /permission_mode: permission/, 'permission persistence must use the canonical API field');
assert.match(agentSource, /confirmed \? \{ confirmed: true \} : \{\}/, 'explicit bypass selection must carry confirmation');
const shellCss = fs.readFileSync(path.join(root, 'public/css/console-blora.css'), 'utf8');
assert.match(shellCss, /@keyframes cr-fade-in/, 'shared fade-in animation is missing');
assert.match(shellCss, /@keyframes cr-fade-out/, 'shared fade-out animation is missing');
assert.match(agentSource, /cr-fade-in/, 'agent transcript must fade new rows in');
assert.match(agentSource, /fadeRemove\(/, 'resolved cards must fade out');
assert.match(agentSource, /approval\.resolved/, 'CR must handle approval resolutions from the TUI');
assert.match(agentSource, /A run started from the local TUI/, 'TUI-origin runs must be adopted');

const panelSource = fs.readFileSync(path.join(root, 'public/js/ba-right-panel.js'), 'utf8');
for (const id of ['baRightToggle', 'baRightResizer', 'baRightPanel', 'baRpFiles', 'baRpTerminal', 'baRpChat']) {
  assert.equal(consoleHtml.split(`id="${id}"`).length, 2, `expected one ${id}`);
}
assert.match(consoleHtml, /ba-right-panel\.js\?v=[^"]+" defer/);
assert.match(consoleHtml, /id="baRightPanel"[^>]*hidden/);
assert.match(agentSource, /this\.runLocation === 'local';\s*window\.BaRightPanel\?\.sync\(this, local && connector\?\.online/);
assert.match(agentCss, /\.ba-body\.ba-rp-open[^{}]*\{\s*grid-template-columns: 240px minmax\(0, 1fr\) var\(--ba-right-width, 360px\)/);
assert.match(agentCss, /\.ba-rp-drawer #baRightPanel\s*\{\s*position: fixed/);
assert.match(panelSource, /page\.mountBloraLoader\(|page\.bloraStar\(/, 'must share the main BA loading animation');
const { CONNECTOR_RELAY_METHODS } = require('../utils/agent-connector-protocol');
for (const method of ['files.list', 'files.read', 'files.write', 'processes.list', 'processes.output', 'processes.kill']) {
  assert.ok(CONNECTOR_RELAY_METHODS.includes(method), `${method} must be relayable`);
}
for (const method of ['attachments.upload.begin', 'attachments.upload.chunk', 'attachments.upload.finish', 'attachments.upload.abort']) {
  assert.ok(CONNECTOR_RELAY_METHODS.includes(method), `${method} must be relayable`);
}
assert.match(agentSource, /uploadLocalAttachments\(threadId/, 'local images must be uploaded to the connector before running');
assert.match(agentSource, /reconcileLocalMessages\(/, 'transcript polling must reconcile rows instead of replacing them');
assert.match(agentSource, /reportCurrentConversation\(/, 'message context menu must expose conversation reporting');
assert.match(consoleHtml, /data-bubble-action="report"/, 'report menu item is missing');
require('./test-agent-right-panel');

console.log('Agent run-location and daemon UI contract: select wiring and daemon relay verified.');
