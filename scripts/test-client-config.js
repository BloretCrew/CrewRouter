'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const TOML = require('../CrewRouter-Desktop/node_modules/@iarna/toml');
const YAML = require('../CrewRouter-Desktop/node_modules/yaml');

const context = vm.createContext({ window: {} });
vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/client-config.js'), 'utf8'), context);
const { generate, generateShellCommand, ccSwitchConfig } = context.window.CrewRouterClientConfig;
const tools = ['claude', 'claude_desktop', 'codex', 'grok', 'opencode', 'qwen_code', 'hermes', 'openclaw', 'deepseek', 'gemini_cli', 'agy', 'pi', 'kimi_code', 'qoder_cli', 'zcode', 'cursor', 'unify_chat_provider', 'blora_agent'];
const mergeOnly = new Set(['qoder_cli', 'zcode']);
const parse = (tool, content) => ['codex', 'grok', 'kimi_code'].includes(tool)
  ? TOML.parse(content)
  : ['hermes', 'deepseek'].includes(tool) ? YAML.parse(content) : JSON.parse(content);
const parseEnv = content => Object.fromEntries(content.split(/\r?\n/)
  .map(line => line.trim())
  .filter(line => line && !line.startsWith('#'))
  .map(line => {
    const index = line.indexOf('=');
    assert.ok(index > 0, '.env 行必须包含 =');
    const value = line.slice(index + 1).trim();
    return [line.slice(0, index).trim(), value.startsWith('"') && value.endsWith('"') ? JSON.parse(value) : value];
  }));

function extractHeredocBody(shell) {
  const open = shell.match(/<<'([^']+)'\n/);
  assert.ok(open, 'shell 应使用 quoted heredoc');
  const delimiter = open[1];
  const start = open.index + open[0].length;
  const endMarker = '\n' + delimiter + '\n';
  const end = shell.indexOf(endMarker, start);
  assert.ok(end > start, 'shell heredoc 应正确闭合');
  return shell.slice(start, end);
}

function checkShellCommand(tool, options, generated) {
  const shellOutput = generateShellCommand(tool, options);
  assert.equal(shellOutput.content, generated.content);
  assert.equal(shellOutput.path, generated.path);
  assert.equal(shellOutput.supported, generated.supported);
  if (!generated.supported) {
    assert.equal(shellOutput.shell, '');
    return;
  }
  assert.ok(shellOutput.shell);
  assert.match(shellOutput.shell, /mkdir -p "\$HOME\//);
  assert.match(shellOutput.shell, /chmod 600 "\$HOME\//);
  if (mergeOnly.has(tool)) {
    assert.match(shellOutput.shell, /node - "\$HOME\//);
    assert.ok(!shellOutput.shell.includes(generated.content), '合并文件不应整文件写入');
    return;
  }
  assert.match(shellOutput.shell, /cat > "\$HOME\//);
  assert.equal(extractHeredocBody(shellOutput.shell), generated.content);
  assert.ok(!shellOutput.shell.includes('<<CREWROUTER_EOF'), 'heredoc 分隔符应加引号');
}

function checkConfigs(options) {
  const base = options.baseUrl.replace(/\/+$/, '');
  const v1 = base.endsWith('/v1') ? base : base + '/v1';
  for (const tool of tools) {
    const model = options.model ?? (tool === 'gemini_cli' ? 'gemini-2.5-pro' : 'claude-fable-5');
    const output = generate(tool, options);
    assert.deepEqual(Object.keys(output).sort(), ['content', 'path', 'reason', 'supported', 'title']);
    assert.ok(output.title && output.content);
    if (tool !== 'deepseek') assert.ok(output.path);
    assert.equal(output.supported, !['deepseek', 'claude_desktop', 'cursor', 'unify_chat_provider', 'blora_agent'].includes(tool));
    assert.equal(output.reason.length > 0, ['deepseek', 'agy', 'claude_desktop', 'cursor', 'unify_chat_provider', 'blora_agent'].includes(tool));
    if (tool === 'deepseek') assert.equal(output.path, '无需 CrewRouter 配置');
    checkShellCommand(tool, options, output);
    const shellOutput = generateShellCommand(tool, options);
    const config = ['cursor', 'deepseek', 'blora_agent'].includes(tool) ? null : ['gemini_cli'].includes(tool) ? parseEnv(output.content) : parse(tool, output.content);
    switch (tool) {
      case 'claude':
        assert.deepEqual(config, {
          env: {
            ANTHROPIC_BASE_URL: base.replace(/\/v1$/, ''), ANTHROPIC_AUTH_TOKEN: options.apiKey, ANTHROPIC_MODEL: model,
            ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
            ANTHROPIC_DEFAULT_SONNET_MODEL: model,
            ANTHROPIC_DEFAULT_OPUS_MODEL: model
          },
          model, effortLevel: 'high',
          includeCoAuthoredBy: false,
          attribution: { commit: '', pr: '', sessionUrl: false }
        });
        break;
      case 'codex':
        assert.equal(config.model, model);
        assert.equal(config.model_provider, 'crewrouter');
        assert.deepEqual(config.model_providers.crewrouter, {
          name: 'CrewRouter', base_url: v1, experimental_bearer_token: options.apiKey,
          wire_api: 'responses', requires_openai_auth: false
        });
        break;
      case 'grok':
        assert.deepEqual(Object.keys(config).sort(), ['model', 'models']);
        assert.equal(config.models.default, 'crewrouter');
        assert.equal(config.model.crewrouter.model, model);
        assert.equal(config.model.crewrouter.base_url, v1);
        assert.equal(config.model.crewrouter.api_key, options.apiKey);
        assert.equal(config.model.crewrouter.api_backend, 'chat_completions');
        break;
      case 'opencode':
        assert.equal(config.model, 'crewrouter/' + model);
        assert.equal(config.provider.crewrouter.npm, '@ai-sdk/openai-compatible');
        assert.deepEqual(config.provider.crewrouter.options, { baseURL: v1, apiKey: options.apiKey });
        assert.deepEqual(config.provider.crewrouter.models[model], { name: model });
        break;
      case 'qwen_code':
        assert.equal(config.model.name, model);
        assert.deepEqual(config.security.auth, { selectedType: 'openai', apiKey: options.apiKey, baseUrl: v1 });
        assert.deepEqual(config.providerProtocol, { crewrouter: 'openai' });
        assert.deepEqual(config.modelProviders.crewrouter, [{ id: model, name: model, baseUrl: v1 }]);
        break;
      case 'hermes':
        assert.deepEqual(config.model, { provider: 'custom:crewrouter', default: model });
        assert.deepEqual(config.providers.crewrouter, {
          base_url: v1, api_key: options.apiKey, transport: 'openai_chat', default_model: model
        });
        assert.equal(output.path, '~/.hermes/config.yaml');
        break;
      case 'openclaw':
        assert.equal(config.agents.defaults.model.primary, 'crewrouter/' + model);
        assert.deepEqual(config.models.providers.crewrouter, {
          baseUrl: v1, apiKey: options.apiKey, api: 'openai-completions', models: [{ id: model, name: model }]
        });
        break;
      case 'deepseek':
        assert.equal(output.supported, false);
        assert.equal(output.path, '无需 CrewRouter 配置');
        assert.equal(output.reason, 'OpenCode Console 官方集成由 DSH 插件直接连接 Console，不通过 CrewRouter；如需经 CrewRouter 路由，请使用 CrewRouter API Key 配置。');
        assert.match(output.content, /npx @opencode\/console setup deepseek-harness/);
        assert.match(output.content, /npx @opencode\/console status/);
        assert.match(output.content, /--remove/);
        assert.match(output.content, /不要把 OIDC 身份 JWT 当作/);
        break;
      case 'gemini_cli':
        assert.equal(output.path, '~/.gemini/.env');
        assert.deepEqual(config, {
          GEMINI_API_KEY: options.apiKey,
          GOOGLE_GEMINI_BASE_URL: base,
          GEMINI_MODEL: model
        });
        assert.ok(!output.content.includes('/v1beta'));
        assert.ok(shellOutput.shell.includes('selectedType'));
        assert.ok(shellOutput.shell.includes('gemini-api-key'));
        break;
      case 'agy':
        assert.equal(output.path, '~/.crewrouter/agy/antigravity-cli/settings.json');
        assert.deepEqual(config, { modelProvider: 'gemini' });
        assert.ok(!output.content.includes(options.apiKey));
        assert.ok(shellOutput.shell.includes('agy --gemini_dir='));
        assert.ok(shellOutput.shell.includes('GEMINI_API_KEY='));
        assert.ok(shellOutput.shell.includes('GOOGLE_GEMINI_BASE_URL='));
        break;
      case 'claude_desktop':
        assert.equal(output.path, '~/Library/Application Support/Claude-3p/configLibrary/crewrouter.json');
        assert.deepEqual(config, {
          coworkEgressAllowedHosts: ['*'],
          disableDeploymentModeChooser: true,
          inferenceGatewayApiKey: options.apiKey,
          inferenceGatewayAuthScheme: 'bearer',
          inferenceGatewayBaseUrl: base.replace(/\/v1$/, ''),
          inferenceProvider: 'gateway',
          inferenceModels: [model]
        });
        assert.match(output.reason, /Claude-3p/);
        break;
      case 'pi':
        assert.equal(output.path, '~/.pi/agent/models.json');
        assert.equal(config.$schema, 'https://pi.dev/schemas/models.schema.json');
        assert.deepEqual(config.providers.crewrouter, {
          name: 'CrewRouter', baseUrl: v1, api: 'openai-completions', apiKey: options.apiKey,
          models: [{ id: model, name: model, contextWindow: 200000, maxTokens: 64000 }]
        });
        assert.ok(shellOutput.shell.includes('defaultProvider'));
        break;
      case 'kimi_code':
        assert.equal(output.path, '~/.kimi-code/config.toml');
        assert.equal(config.default_model, 'crewrouter/' + model);
        assert.deepEqual(config.providers.crewrouter, { type: 'openai', base_url: v1, api_key: options.apiKey });
        assert.deepEqual(config.models['crewrouter/' + model], {
          provider: 'crewrouter', model, display_name: model, max_context_size: 200000, capabilities: ['tool_use']
        });
        break;
      case 'qoder_cli':
        assert.equal(output.path, '~/.qoder/settings.json');
        assert.deepEqual(config.providers.crewrouter, {
          type: 'openai-compatible', protocol: 'openai', authType: 'bearer', displayName: 'CrewRouter',
          baseUrl: v1, apiKey: options.apiKey, model,
          models: [{ model, displayName: model, contextWindow: 200000, maxOutputTokens: 64000,
            capabilities: { tools: true, vision: false } }]
        });
        assert.match(shellOutput.shell, /doc\.providers\.crewrouter/);
        break;
      case 'cursor':
        assert.equal(output.path, '~/.config/Cursor/User/globalStorage/state.vscdb');
        assert.match(output.content, /Override OpenAI Base URL/);
        assert.ok(output.content.includes(options.apiKey));
        assert.ok(output.content.includes(v1));
        assert.ok(output.content.includes(model));
        break;
      case 'unify_chat_provider':
        assert.deepEqual(config, {
          type: 'openai-chat-completion', name: 'CrewRouter', baseUrl: v1,
          auth: { method: 'api-key', apiKey: options.apiKey }, models: [model]
        });
        assert.match(output.path, /Import From Config Content/);
        break;
      case 'zcode':
        assert.equal(output.path, '~/.zcode/v2/provider_config.json');
        assert.equal(config.schemaVersion, 1);
        assert.deepEqual(config.config.providerConfigRules.providerRules[0], {
          providerId: 'crewrouter', templateId: null, providerName: 'CrewRouter', enabled: true,
          config: {
            group: 'standard-personal', logo: null, access: { type: 'api-key', apiKey: options.apiKey },
            api: { type: 'openai-chat-completions', baseUrl: v1, headers: {} },
            personalModelIds: [model], modelOrder: [model], visibility: 'visible'
          }
        });
        assert.deepEqual(config.config.modelConfigRules.providerModelRules, []);
        assert.deepEqual(config.config.modelConfigRules.manualProviderModelRules[0], {
          providerId: 'crewrouter', modelId: model,
          config: {
            enabled: true,
            properties: {
              contextWindow: 200000,
              inputFormat: { supportsImage: false, supportsVideo: false, supportsPdf: false },
              supportsJsonSchemaOutput: false, supportsNativeWebSearch: false, supportsMidConversationSystem: false
            },
            optionSpecs: { maxOutputTokens: { max: 32768 }, reasoningLevel: { values: ['disabled'], map: '{}' } }
          }
        });
        assert.deepEqual(config.config.providerOrder, ['crewrouter']);
        assert.deepEqual(config.config.defaultModelSelection, { providerId: 'crewrouter', modelId: model });
        assert.match(shellOutput.shell, /doc\.config\.providerConfigRules/);
        break;
      case 'blora_agent':
        assert.equal(output.path, 'Web/TUI 界面');
        assert.equal(output.content, '在 Web/TUI 界面使用 /connect 命令来连接 CrewRouter');
        assert.equal(output.reason, '在 Web/TUI 界面使用 /connect 命令来连接 CrewRouter');
        break;
    }
  }
}

async function checkClaudeRoute() {
  const source = require('../server/scripts/test-support/router-source').read('server/routes/user.js');
  const start = source.indexOf("router.get('/api-keys/:id/config'");
  const end = source.indexOf('// 获取用户总使用统计', start);
  let handler;
  const routeContext = vm.createContext({
    router: { get: (_path, _auth, callback) => { handler = callback; } },
    requireAuth: () => {},
    getApiKeyAccess: async () => ({ is_owner: true, can_manage: true }),
    pool: { query: async () => ({ rows: [{ key_value: 'test-only-key', current_model_id: 'upstream-model' }] }) },
    config: { app: { host: 'example.test' } },
    Logger: { error: () => { throw new Error('配置路由不应记录错误'); } }
  });
  vm.runInContext(source.slice(start, end), routeContext);
  let output;
  await handler(
    { params: { id: 1 }, session: { user: { id: 1 } }, authUser: { id: 1 } },
    { json: value => { output = value; }, status(code) { this.statusCode = code; return this; } }
  );
  assert.deepEqual(JSON.parse(JSON.stringify(output)), {
    env: {
      ANTHROPIC_BASE_URL: 'https://example.test', ANTHROPIC_AUTH_TOKEN: 'test-only-key',
      ANTHROPIC_MODEL: 'claude-fable-5',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-fable-5',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-fable-5',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-fable-5'
    },
    model: 'claude-fable-5', effortLevel: 'high',
    includeCoAuthoredBy: false,
    attribution: { commit: '', pr: '', sessionUrl: false }
  });
}

async function main() {
  checkConfigs({ baseUrl: 'https://example.test///', apiKey: 'test-only-key' });
  checkConfigs({ baseUrl: 'https://example.test/v1/', apiKey: 'test-only-key', model: 'custom-model' });
  checkConfigs({
    baseUrl: 'https://example.test/"\\\n# injected\t\u0000\u007f/雪',
    apiKey: 'test-only-"\\\n\r\t\b\f\u0000\u0001\u001f\u007f\'$(echo injected)雪😀',
    model: '__proto__'
  });
  checkConfigs({ baseUrl: 'https://example.test', apiKey: 'test-only-key', model: 'model"\\\n\u0000雪😀' });
  const supplied = { env: { ANTHROPIC_BASE_URL: 'https://example.test', ANTHROPIC_AUTH_TOKEN: 'test-only-key' },
    permissions: { defaultMode: 'bypassPermissions' }, effortLevel: 'xhigh' };
  const before = JSON.stringify(supplied);
  assert.deepEqual(JSON.parse(generate('claude', { claudeConfig: supplied }).content), {
    env: {
      ANTHROPIC_BASE_URL: 'https://example.test', ANTHROPIC_AUTH_TOKEN: 'test-only-key',
      ANTHROPIC_MODEL: 'claude-fable-5',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-fable-5',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-fable-5',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-fable-5'
    },
    model: 'claude-fable-5', effortLevel: 'high',
    includeCoAuthoredBy: false,
    attribution: { commit: '', pr: '', sessionUrl: false }
  });
  assert.equal(JSON.stringify(supplied), before);
  assert.deepEqual(JSON.parse(JSON.stringify(ccSwitchConfig('claude', { baseUrl: 'https://example.test/v1/', apiKey: 'k' }))), {
    env: { ANTHROPIC_AUTH_TOKEN: 'k', ANTHROPIC_BASE_URL: 'https://example.test', ANTHROPIC_MODEL: 'claude-fable-5' },
    includeCoAuthoredBy: false,
    attribution: { commit: '', pr: '', sessionUrl: false }
  });
  const unknown = generate('unknown', { baseUrl: 'https://example.test', apiKey: 'test-only-key' });
  assert.equal(unknown.supported, false);
  assert.equal(unknown.content, '');
  assert.equal(generateShellCommand('unknown', { baseUrl: 'https://example.test', apiKey: 'test-only-key' }).shell, '');
  const delimiterClash = generateShellCommand('claude', {
    baseUrl: 'https://example.test',
    apiKey: 'test-only-key\nCREWROUTER_EOF\nCREWROUTER_EOF_1\nstill-secret'
  });
  assert.match(delimiterClash.shell, /<<'CREWROUTER_EOF_2'/);
  assert.equal(extractHeredocBody(delimiterClash.shell), delimiterClash.content);
  assert.deepEqual(JSON.parse(JSON.stringify(ccSwitchConfig('gemini', { baseUrl: 'https://example.test/', apiKey: 'k' }))), {
    env: {
      GEMINI_API_KEY: 'k',
      GOOGLE_GEMINI_BASE_URL: 'https://example.test',
      GEMINI_MODEL: 'gemini-2.5-pro'
    }
  });
  assert.deepEqual(JSON.parse(JSON.stringify(ccSwitchConfig('agy', { baseUrl: 'https://example.test/', apiKey: 'k' }))), {
    env: { GEMINI_API_KEY: 'k', GOOGLE_GEMINI_BASE_URL: 'https://example.test' }
  });
  assert.deepEqual(JSON.parse(JSON.stringify(ccSwitchConfig('claude-desktop', { baseUrl: 'https://example.test/v1/', apiKey: 'k' }))), {
    env: { ANTHROPIC_AUTH_TOKEN: 'k', ANTHROPIC_BASE_URL: 'https://example.test', ANTHROPIC_MODEL: 'claude-fable-5' }
  });
  assert.deepEqual(JSON.parse(JSON.stringify(ccSwitchConfig('pi', { baseUrl: 'https://example.test/', apiKey: 'k', model: 'm' }))), {
    name: 'CrewRouter', baseUrl: 'https://example.test/v1', apiKey: 'k', api: 'openai-completions',
    models: [{ id: 'm', name: 'm' }]
  });
  assert.deepEqual(JSON.parse(JSON.stringify(ccSwitchConfig('kimi', { baseUrl: 'https://example.test/', apiKey: 'k', model: 'm' }))), {
    provider: { type: 'openai', base_url: 'https://example.test/v1', api_key: 'k' },
    models: { m: { model: 'm', max_context_size: 131072, capabilities: ['tool_use'] } }
  });
  assert.equal(/"GEMINI_BASE_URL"/.test(JSON.stringify(ccSwitchConfig('gemini', { baseUrl: 'https://example.test', apiKey: 'k' }))), false);
  assert.throws(() => ccSwitchConfig('unknown', { baseUrl: 'https://example.test', apiKey: 'k' }), /未知客户端应用/);
  for (const invalid of [undefined, {}, { baseUrl: 1, apiKey: 'test-only-key' },
    { baseUrl: 'https://example.test', apiKey: '' },
    { baseUrl: 'https://example.test', apiKey: 'test-only-key', model: '\ud800' }]) {
    assert.throws(() => generate('claude', invalid), /客户端配置参数无效/);
    assert.throws(() => generateShellCommand('claude', invalid), /客户端配置参数无效/);
  }
  await checkClaudeRoute();
  console.log('客户端配置测试通过：16 种工具、终端命令、格式解析、安全转义、Claude 路由。');
}

main().catch(() => {
  console.error('客户端配置测试失败（不输出配置或凭证）。');
  process.exitCode = 1;
});
