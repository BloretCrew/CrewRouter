'use strict';

const pluginProviders = require('./plugin-mcp-providers');

const PROMPTS = [
  {
    name: 'switch-model-for-client',
    description: '引导检查 API Key 当前模型绑定并热切换到目标模型（无需改本地客户端配置）',
    arguments: [
      { name: 'targetModel', description: '目标模型名称或 ID', required: true },
      { name: 'keyId', description: 'API Key ID（可选，不填则先列出 Key 供选择）', required: false },
    ],
  },
  {
    name: 'diagnose-routing-failure',
    description: '排查 CrewRouter 模型请求失败、429 限流或高延迟问题',
    arguments: [
      { name: 'modelId', description: '出问题的模型 ID（可选）', required: false },
    ],
  },
  {
    name: 'cost-review',
    description: '分析近期 CrewRouter 用量、成本与各模型/Key 消耗分布',
    arguments: [
      { name: 'days', description: '统计天数（默认 7）', required: false },
    ],
  },
];

async function listPrompts() {
  return [...PROMPTS, ...pluginProviders.listPrompts()];
}

async function getPrompt(name, args = {}, context = {}) {
  const pluginPrompt = await pluginProviders.getPrompt(name, args, context);
  if (pluginPrompt !== null) return pluginPrompt;
  switch (name) {
    case 'switch-model-for-client':
      return {
        description: '为指定 API Key 热切换模型',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `请帮我将 CrewRouter 路由切换到目标模型「${args.targetModel || '（请询问用户）'}」。`,
                '执行步骤：',
                '1. 先调用 cr_list_models 确认目标模型存在且可用（必要时用 cr_test_model 探活）。',
                args.keyId
                  ? `2. 调用 cr_get_key_config 查看 Key ${args.keyId} 的当前模型配置。`
                  : '2. 调用 cr_list_keys 列出我的 API Key，确认需要修改哪一个 Key。',
                '3. 使用 cr_switch_model_binding 或 cr_set_key_models 完成网关侧模型热切换，并反馈变更前后的对比结果。',
              ].join('\n'),
            },
          },
        ],
      };

    case 'diagnose-routing-failure':
      return {
        description: '排查 CrewRouter 路由故障',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `请帮我排查 CrewRouter 路由异常${args.modelId ? `（重点检查模型 ${args.modelId}）` : ''}：`,
                '1. 调用 cr_status 检查实例和当前状态。',
                '2. 调用 cr_list_providers 和 cr_ping_provider 检查上游供应商连通性。',
                args.modelId ? `3. 调用 cr_test_model 测试模型 ${args.modelId}。` : '3. 调用 cr_list_models 检查模型可用状态。',
                '4. 调用 cr_list_sessions 查看近期失败或异常会话。',
              ].join('\n'),
            },
          },
        ],
      };

    case 'cost-review':
      return {
        description: '近期用量与成本分析',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `请调用 cr_get_usage(days=${Number(args.days) || 7}) 和 cr_get_balance，汇总近期各模型与 API Key 的 Token 消耗、费用趋势以及剩余额度建议。`,
            },
          },
        ],
      };

    default: {
      const err = new Error(`未知 Prompt: ${name}`);
      err.rpcCode = -32602;
      throw err;
    }
  }
}

module.exports = {
  PROMPTS,
  listPrompts,
  getPrompt,
};
