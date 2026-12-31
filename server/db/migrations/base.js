'use strict';

// 账户、团队、会话与产品等基础表的增量迁移。
// 每个函数幂等（CREATE/ALTER ... IF NOT EXISTS），由 server/db/migrations/index.js 在启动时按序调用。
const { pool } = require('../../models/database');
const Logger = require('../../logger');

// ========== 自动迁移：确保兑换码表存在 ==========
async function ensureRedemptionCodesTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS redemption_codes (
        id SERIAL PRIMARY KEY,
        code VARCHAR(32) UNIQUE NOT NULL,
        amount DECIMAL(10, 4) NOT NULL,
        max_uses INTEGER DEFAULT 1,
        used_count INTEGER DEFAULT 0,
        expires_at TIMESTAMP,
        batch_name VARCHAR(255),
        created_by INTEGER REFERENCES users(id),
        refundable BOOLEAN DEFAULT FALSE,
        fee_rate DECIMAL(5, 4) DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    // Migration: add refundable/fee_rate if missing
    const colCheck = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'redemption_codes' AND column_name = 'refundable'
    `);
    if (colCheck.rows.length === 0) {
      await pool.query(`ALTER TABLE redemption_codes ADD COLUMN refundable BOOLEAN DEFAULT FALSE`);
      await pool.query(`ALTER TABLE redemption_codes ADD COLUMN fee_rate DECIMAL(5, 4) DEFAULT 0`);
    }
  } catch (err) {
    Logger.error(`[迁移] redemption_codes 表创建跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：用户余额拆分 + 兑换码使用记录 ==========
async function ensureBalanceAndRedemptionUseTable() {
  try {
    // Add refund_balance to users
    const colCheck = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'refund_balance'
    `);
    if (colCheck.rows.length === 0) {
      await pool.query(`ALTER TABLE users ADD COLUMN refund_balance DECIMAL(10, 4) DEFAULT 0`);
      Logger.info('[迁移] 已为 users 表添加 refund_balance 列');
    }

    // Create redemption_code_uses table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS redemption_code_uses (
        id SERIAL PRIMARY KEY,
        code_id INTEGER NOT NULL REFERENCES redemption_codes(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        used_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(code_id, user_id)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_rcu_code_user ON redemption_code_uses(code_id, user_id)`);
  } catch (err) {
    Logger.error(`[迁移] balance/refund 表迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：用户兑换码余额明细表 ==========
async function ensureUserCodeBalancesTable() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize this startup migration across application instances and keep
    // table creation plus legacy balance import in one atomic transaction.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('crewrouter:user-code-balances-import'))");
    await client.query(`
      CREATE TABLE IF NOT EXISTS user_code_balances (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_id INTEGER NOT NULL REFERENCES redemption_codes(id) ON DELETE CASCADE,
        amount DECIMAL(10, 4) NOT NULL DEFAULT 0,
        fee_rate DECIMAL(5, 4) NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, code_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ucb_user ON user_code_balances(user_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ucb_user_code ON user_code_balances(user_id, code_id)`);

    // 迁移：将已有的 refund_balance 按 redemption_code_uses 拆分到 user_code_balances
    const hasData = await client.query(`SELECT 1 FROM user_code_balances LIMIT 1`);
    if (hasData.rows.length === 0) {
      // 查找有 refund_balance 的用户
      const { compareMoney, moneyToString, subtractMoney } = require('../../utils/money');
      const usersWithRefund = await client.query(
        `SELECT id, refund_balance::text AS refund_balance
         FROM users WHERE refund_balance > 0 ORDER BY id FOR UPDATE`
      );
      for (const user of usersWithRefund.rows) {
        // 查找该用户使用过的可退款兑换码（按 fee_rate 降序）
        const usedCodes = await client.query(
          `SELECT rcu.code_id, rc.amount::text AS amount, rc.fee_rate::text AS fee_rate
           FROM redemption_code_uses rcu
           JOIN redemption_codes rc ON rc.id = rcu.code_id
           WHERE rcu.user_id = $1 AND rc.refundable = TRUE
           ORDER BY rc.fee_rate DESC, rcu.code_id ASC`,
          [user.id]
        );
        let remaining = moneyToString(user.refund_balance);
        for (const code of usedCodes.rows) {
          if (compareMoney(remaining, 0) <= 0) break;
          const codeAmount = moneyToString(code.amount);
          if (compareMoney(codeAmount, 0) < 0 || compareMoney(code.fee_rate || 0, 0) < 0) {
            throw new Error(`用户 ${user.id} 的历史兑换码余额来源无效`);
          }
          if (compareMoney(codeAmount, 0) === 0) continue;
          const deduct = compareMoney(remaining, codeAmount) < 0 ? remaining : codeAmount;
          await client.query(
            `INSERT INTO user_code_balances (user_id, code_id, amount, fee_rate)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (user_id, code_id) DO UPDATE SET amount = EXCLUDED.amount, fee_rate = EXCLUDED.fee_rate`,
            [user.id, code.code_id, deduct, code.fee_rate || 0]
          );
          remaining = subtractMoney(remaining, deduct);
        }
        // 缺少可追溯来源时回滚整次导入，不能写入部分明细后继续运行。
        if (compareMoney(remaining, 0) > 0) {
          throw new Error(`用户 ${user.id} 有 ¥${remaining} 退款余额无法匹配可退款兑换码`);
        }
      }
      Logger.info('[迁移] 已将 refund_balance 拆分到 user_code_balances');
    } else {
      const mismatches = await client.query(`
        SELECT count(*)::int AS count
        FROM users u
        WHERE abs(COALESCE(u.refund_balance, 0) - COALESCE((
          SELECT sum(ucb.amount) FROM user_code_balances ucb WHERE ucb.user_id = u.id
        ), 0)) > 0.0001
      `);
      if (mismatches.rows[0].count > 0) {
        Logger.error(`[迁移] 检测到 ${mismatches.rows[0].count} 个用户的可退款汇总与明细不一致；未自动修正`);
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error(`[迁移] user_code_balances 表迁移跳过: ${err.message}`);
    throw err;
  } finally {
    client.release();
  }
}

// ========== 自动迁移：创建对话历史表 ==========
async function ensureConversationsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS conversations (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title VARCHAR(255) DEFAULT '新对话',
        model VARCHAR(100),
        system_prompt TEXT DEFAULT '',
        temperature REAL DEFAULT 1.0,
        max_tokens INTEGER DEFAULT 4096,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS conversation_messages (
        id SERIAL PRIMARY KEY,
        conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role VARCHAR(20) NOT NULL,
        content TEXT NOT NULL,
        reasoning TEXT,
        meta JSONB,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations(user_id, updated_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_conv_messages_conv ON conversation_messages(conversation_id)`);

    // 兼容旧表：添加 reasoning 和 meta 列
    const msgCols = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'conversation_messages'`);
    const msgColNames = msgCols.rows.map(r => r.column_name);
    if (!msgColNames.includes('reasoning')) {
      await pool.query(`ALTER TABLE conversation_messages ADD COLUMN reasoning TEXT`);
      Logger.info('[迁移] 已为 conversation_messages 表添加 reasoning 列');
    }
    if (!msgColNames.includes('meta')) {
      await pool.query(`ALTER TABLE conversation_messages ADD COLUMN meta JSONB`);
      Logger.info('[迁移] 已为 conversation_messages 表添加 meta 列');
    }
  } catch (err) {
    Logger.error(`[迁移] conversations 表创建跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 providers 添加 grp 列 ==========
async function ensureProvidersGrpColumn() {
  try {
    const colCheck = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'providers' AND column_name = 'grp'
    `);
    if (colCheck.rows.length === 0) {
      await pool.query(`ALTER TABLE providers ADD COLUMN grp VARCHAR(100) DEFAULT ''`);
      Logger.info('[迁移] 已为 providers 表添加 grp 列');
    }
  } catch (err) {
    Logger.error(`[迁移] providers.grp 列添加跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 providers 添加 models_url 列 ==========
async function ensureProvidersModelsUrlColumn() {
  try {
    const colCheck = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'providers' AND column_name = 'models_url'
    `);
    if (colCheck.rows.length === 0) {
      await pool.query(`ALTER TABLE providers ADD COLUMN models_url VARCHAR(500) DEFAULT ''`);
      Logger.info('[迁移] 已为 providers 表添加 models_url 列');
    }
  } catch (err) {
    Logger.error(`[迁移] providers.models_url 列添加跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 models 添加 series 列 ==========
async function ensureModelsSeriesColumn() {
  try {
    const colCheck = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'models' AND column_name = 'series'
    `);
    if (colCheck.rows.length === 0) {
      await pool.query(`ALTER TABLE models ADD COLUMN series VARCHAR(100) DEFAULT ''`);
      Logger.info('[迁移] 已为 models 表添加 series 列');
    }
  } catch (err) {
    Logger.error(`[迁移] models.series 列添加跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 models 添加榜单数据 ==========
async function ensureModelsBenchmarkRankingsColumn() {
  try {
    await pool.query("ALTER TABLE models ADD COLUMN IF NOT EXISTS benchmark_rankings JSONB NOT NULL DEFAULT '[]'::jsonb");
    Logger.info('[迁移] models.benchmark_rankings 列已就绪');
  } catch (err) {
    Logger.error(`[迁移] models.benchmark_rankings 列添加跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：创建 series 表（系列图标管理） ==========
async function ensureSeriesTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS series (
        name VARCHAR(100) PRIMARY KEY,
        icon_url VARCHAR(500) DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    const defaultSeriesIcons = [
      ['Claude', '/icons/series/claude.svg'],
      ['GPT', '/icons/series/gpt.svg'],
      ['Gemini', '/icons/series/gemini.svg'],
      ['DeepSeek', '/icons/series/deepseek.svg'],
      ['GLM', '/icons/series/glm.svg'],
      ['MiniMax', '/icons/series/minimax.svg'],
      ['Qwen', '/icons/series/qwen.svg'],
      ['Xiaomi Mimo', '/icons/series/xiaomi-mimo.svg'],
      ['hunyuan', '/icons/series/hunyuan.svg'],
      ['InferX', '/icons/series/inferx.svg'],
      ['OpenCode', '/icons/series/opencode.svg'],
      ['CrewRouter', '/icons/series/crewrouter.png'],
      ['Grok', '/icons/series/grok.svg'],
      ['Gemma', '/icons/series/gemma.svg'],
      ['Kimi', '/icons/series/kimi.svg'],
      ['Meta', '/icons/series/meta.svg'],
      ['NVIDIA', '/icons/series/nvidia.svg'],
      ['Mistral', '/icons/series/mistral.svg'],
      ['Step', '/icons/series/stepfun.svg'],
      ['ByteDance', '/icons/series/bytedance.svg'],
      ['Baidu', '/icons/series/baidu.svg'],
      ['Alibaba', '/icons/series/alibaba.svg'],
      ['LongCat', '/icons/series/longcat.svg'],
      ['Perplexity', '/icons/series/perplexity.svg'],
      ['Midjourney', '/icons/series/midjourney.svg'],
      ['Cohere', '/icons/series/cohere.svg'],
      ['AI2', '/icons/series/ai2.svg'],
      ['Aion', '/icons/series/aion.svg'],
      ['Arcee', '/icons/series/arcee.svg'],
      ['AWS', '/icons/series/aws.svg'],
      ['BAAI', '/icons/series/baai.svg'],
      ['Baichuan', '/icons/series/baichuan.svg'],
      ['DBRX', '/icons/series/dbrx.svg'],
      ['DeepCogito', '/icons/series/deepcogito.svg'],
      ['Dots', '/icons/series/dots.svg'],
      ['ElevenLabs', '/icons/series/elevenlabs.ico'],
      ['Fastino', '/icons/series/fastino.png'],
      ['Fireworks', '/icons/series/fireworks.svg'],
      ['Flux', '/icons/series/flux.svg'],
      ['HappyHorse', '/icons/series/happyhorse.svg'],
      ['IBM', '/icons/series/ibm.svg'],
      ['Inception', '/icons/series/inception.svg'],
      ['Inference', '/icons/series/inference.svg'],
      ['InternLM', '/icons/series/internlm.svg'],
      ['Kling', '/icons/series/kling.svg'],
      ['Kolors', '/icons/series/kolors.svg'],
      ['Kwaipilot', '/icons/series/kwaipilot.svg'],
      ['Ling', '/icons/series/ling.svg'],
      ['Liquid', '/icons/series/liquid.svg'],
      ['Microsoft', '/icons/series/microsoft.svg'],
      ['Morph', '/icons/series/morph.svg'],
      ['Particle', '/icons/series/particle.png'],
      ['Perceptron', '/icons/series/perceptron.svg'],
      ['PixVerse', '/icons/series/pixverse.svg'],
      ['Poolside', '/icons/series/poolside.svg'],
      ['Prism', '/icons/series/prism.png'],
      ['Reflection', '/icons/series/reflection.svg'],
      ['Reka', '/icons/series/reka.svg'],
      ['Relace', '/icons/series/relace.svg'],
      ['Sakana', '/icons/series/sakana.svg'],
      ['ScaleDown', '/icons/series/scaledown.png'],
      ['SenseNova', '/icons/series/sensenova.svg'],
      ['Snowflake', '/icons/series/snowflake.svg'],
      ['Spark', '/icons/series/spark.svg'],
      ['SubQ', '/icons/series/subq.svg'],
      ['Suno', '/icons/series/suno.svg'],
      ['Thinking Machines', '/icons/series/thinkingmachines.png'],
      ['TypeSafe', '/icons/series/typesafe.svg'],
      ['Upstage', '/icons/series/upstage.svg'],
      ['Vidu', '/icons/series/vidu.svg'],
      ['Motif', '/icons/series/motif.png'],
      ['RadixArk', '/icons/series/radixark.png'],
      ['Recursive', '/icons/series/recursive.png'],
      ['Ricursive', '/icons/series/ricursiveai.png'],
      ['NeoHorse', '/icons/series/neohorse.png'],
      ['KT', '/icons/series/kt.ico'],
      ['XingChen', '/icons/series/xingchen.png'],
      ['Moondream', '/icons/series/moondream.png'],
      ['Nex', '/icons/series/nex.svg'],
      ['BigCode', '/icons/series/bigcode.svg'],
      ['NetEase Youdao', '/icons/series/netease.png'],
      ['Writer', '/icons/series/writer.png'],
      ['TeleAI', '/icons/series/teleai.ico'],
      ['Mancer', '/icons/series/mancer.svg'],
      ['Unbiased', '/icons/series/unbiased.svg'],
      ['Apodex', '/icons/series/apodex.png'],
      ['Elorian', '/icons/series/elorian.svg'],
      ['FunAudioLLM', '/icons/series/funaudio.png'],
      ['Sao10K', '/icons/series/sao10k.png'],
      ['TheDrummer', '/icons/series/thedrummer.png'],
      ['MiniCPM', '/icons/series/minicpm.svg'],
      ['Agnes', '/icons/series/agnes.svg']
    ];
    const staleSeriesIcons = defaultSeriesIcons
      .filter(([, iconUrl]) => iconUrl.startsWith('/icons/series/'))
      .map(([name, iconUrl]) => ({ name, iconUrl }));
    for (const [name, iconUrl] of defaultSeriesIcons) {
      await pool.query(
        `INSERT INTO series (name, icon_url) VALUES ($1, $2)
         ON CONFLICT (name) DO NOTHING`,
        [name, iconUrl]
      );
    }
    for (const { name, iconUrl } of staleSeriesIcons) {
      await pool.query(
        `UPDATE series
            SET icon_url = $2
          WHERE name = $1
            AND (icon_url IS NULL OR icon_url = '' OR icon_url ~* '^https?://(?:(?:www\.)?deepseek\.com|img\.bloret\.net)/')
            AND icon_url IS DISTINCT FROM $2`,
        [name, iconUrl]
      );
    }
    Logger.info('[迁移] series 表已就绪');
  } catch (err) {
    Logger.error(`[迁移] series 表创建跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：回填空白的 models.series ==========
async function ensureModelsSeriesBackfill() {
  try {
    const { fillMissingModelSeries } = require('../../utils/model-series');
    const result = await pool.query(
      `SELECT id, name, alias, series, upstream_model_id
         FROM models
        WHERE COALESCE(series, '') = ''`
    );
    const changed = await fillMissingModelSeries(pool, result.rows || []);
    if (changed > 0) Logger.info(`[迁移] 已回填 ${changed} 个模型的默认系列`);
  } catch (err) {
    Logger.warn(`[迁移] models.series 回填跳过: ${err.message}`);
  }
}

// ========== 自动迁移：为 models 添加 alias 列 ==========
async function ensureModelsAliasColumn() {
  try {
    const colCheck = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'models' AND column_name = 'alias'
    `);
    if (colCheck.rows.length === 0) {
      await pool.query(`ALTER TABLE models ADD COLUMN alias VARCHAR(100) DEFAULT ''`);
      Logger.info('[迁移] 已为 models 表添加 alias 列');
    }
  } catch (err) {
    Logger.error(`[迁移] models.alias 列添加跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 models 添加多维定价字段 ==========
async function ensureModelsPricingFields() {
  try {
    const cols = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'models'`);
    const colNames = new Set(cols.rows.map(r => r.column_name));
    const requiredColumns = [
      ['completion_ratio', 'REAL DEFAULT 1.0'],
      ['image_ratio', 'REAL DEFAULT 1.0'],
      ['audio_ratio', 'REAL DEFAULT 0.0'],
      ['model_price', 'REAL DEFAULT 0'],
      ['billing_mode', "VARCHAR(20) DEFAULT 'ratio'"]
    ];
    let added = false;
    for (const [name, definition] of requiredColumns) {
      if (colNames.has(name)) continue;
      await pool.query(`ALTER TABLE models ADD COLUMN IF NOT EXISTS ${name} ${definition}`);
      added = true;
    }
    if (colNames.has('image_ratio')) {
      await pool.query(`ALTER TABLE models ALTER COLUMN image_ratio SET DEFAULT 1.0`);
    }
    if (added) Logger.info('[迁移] 已为 models 表添加多维定价字段');
  } catch (err) {
    Logger.error(`[迁移] models 多维定价字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 models 添加思考模式路由字段 ==========
async function ensureModelsThinkingFields() {
  try {
    const cols = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'models'`);
    const colNames = cols.rows.map(r => r.column_name);
    if (!colNames.includes('thinking_model_id')) {
      await pool.query(`ALTER TABLE models ADD COLUMN thinking_model_id VARCHAR(100) DEFAULT ''`);
      await pool.query(`ALTER TABLE models ADD COLUMN non_thinking_model_id VARCHAR(100) DEFAULT ''`);
      Logger.info('[迁移] 已为 models 表添加思考模式路由字段');
    }
  } catch (err) {
    Logger.error(`[迁移] models 思考模式路由字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 models 添加 reasoning_effort 透传开关 ==========
async function ensureModelsForwardReasoningEffort() {
  try {
    const cols = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'models'`);
    const colNames = cols.rows.map(r => r.column_name);
    if (!colNames.includes('forward_reasoning_effort')) {
      await pool.query(`ALTER TABLE models ADD COLUMN forward_reasoning_effort BOOLEAN DEFAULT FALSE`);
      Logger.info('[迁移] 已为 models 表添加 forward_reasoning_effort 字段');
    }
  } catch (err) {
    Logger.error(`[迁移] models forward_reasoning_effort 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 models 添加缓存命中倍率 ==========
async function ensureModelsCacheMultiplierColumn() {
  try {
    const cols = await pool.query(`SELECT column_name, column_default FROM information_schema.columns WHERE table_name = 'models'`);
    const col = cols.rows.find(r => r.column_name === 'cache_multiplier');
    if (!col) {
      await pool.query(`ALTER TABLE models ADD COLUMN cache_multiplier DECIMAL(10, 4) DEFAULT 1.0`);
      Logger.info('[迁移] 已为 models 表添加 cache_multiplier 字段');
      return;
    }
    // 早期版本默认 0.1；升级为 1.0（标准倍率，默认不打折）。
    // 仅当列默认值仍为 0.1 时执行一次，避免覆盖管理员后来配置的值。
    if (col.column_default != null && Number(col.column_default) === 0.1) {
      await pool.query(`ALTER TABLE models ALTER COLUMN cache_multiplier SET DEFAULT 1.0`);
      await pool.query(`UPDATE models SET cache_multiplier = 1.0 WHERE cache_multiplier IS NULL OR cache_multiplier = 0.1`);
      Logger.info('[迁移] 已将 models.cache_multiplier 默认值升级为 1.0');
    }
  } catch (err) {
    Logger.error(`[迁移] models cache_multiplier 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 models 添加 upstream_model_id 列（支持同名模型来自不同供应商） ==========
async function ensureModelsUpstreamIdColumn() {
  try {
    const colCheck = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'models' AND column_name = 'upstream_model_id'
    `);
    if (colCheck.rows.length === 0) {
      await pool.query(`ALTER TABLE models ADD COLUMN upstream_model_id VARCHAR(255) DEFAULT ''`);
      await pool.query(`UPDATE models SET upstream_model_id = id WHERE upstream_model_id = ''`);
      Logger.info('[迁移] 已为 models 表添加 upstream_model_id 列并迁移数据');
    }
  } catch (err) {
    Logger.error(`[迁移] models.upstream_model_id 列添加跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：账号模式、PassPort 用户与邀请 ==========
async function ensureAuthModeTables() {
  try {
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS passport_username VARCHAR(255) UNIQUE');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_users_passport_username ON users(passport_username)');
    await pool.query(`CREATE TABLE IF NOT EXISTS auth_invites (
      id BIGSERIAL PRIMARY KEY,
      token_hash TEXT UNIQUE NOT NULL,
      created_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      expires_at TIMESTAMPTZ NOT NULL,
      used BOOLEAN DEFAULT FALSE,
      used_by INTEGER REFERENCES users(id),
      used_at TIMESTAMPTZ
    )`);
    await pool.query('ALTER TABLE auth_invites ADD COLUMN IF NOT EXISTS max_uses INTEGER NOT NULL DEFAULT 1');
    await pool.query('ALTER TABLE auth_invites ADD COLUMN IF NOT EXISTS used_count INTEGER NOT NULL DEFAULT 0');
    await pool.query('ALTER TABLE auth_invites ADD COLUMN IF NOT EXISTS team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL');
    await pool.query('ALTER TABLE auth_invites ADD COLUMN IF NOT EXISTS group_id INTEGER REFERENCES user_groups(id) ON DELETE SET NULL');
    await pool.query(`UPDATE auth_invites SET used_count = 1 WHERE used = TRUE AND used_count = 0`);
    const setup = await pool.query("SELECT 1 FROM settings WHERE key = 'setup_complete' LIMIT 1");
    const mode = await pool.query("SELECT 1 FROM settings WHERE key = 'auth_mode' LIMIT 1");
    if (setup.rows.length && !mode.rows.length) {
      await pool.query("INSERT INTO settings (key, value) VALUES ('auth_mode', $1::jsonb) ON CONFLICT (key) DO NOTHING", [JSON.stringify('feishu')]);
    }
  } catch (err) { Logger.error(`[迁移] auth_mode/passport 迁移跳过: ${err.message}`); throw err; }
}

// ========== 自动迁移：清除历史默认密码 123456 ==========
/**
 * 历史 init-db 会给无密码用户写入 bcrypt(123456)。
 * 这会导致飞书用户 needsPasswordSetup 永远为 false。
 * 一次性将这些哈希清空（幂等：用 settings 标记完成）。
 */
async function clearDefaultPasswords123456() {
  try {
    const flag = await pool.query(
      "SELECT value FROM settings WHERE key = 'migration_clear_default_password_123456'"
    );
    if (flag.rows.length > 0) return;

    const bcrypt = require('bcryptjs');
    const users = await pool.query(
      `SELECT id, username, password_hash, feishu_open_id
       FROM users
       WHERE password_hash IS NOT NULL AND password_hash <> ''`
    );

    let cleared = 0;
    for (const u of users.rows) {
      try {
        const isDefault = await bcrypt.compare('123456', u.password_hash);
        if (isDefault) {
          await pool.query('UPDATE users SET password_hash = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [u.id]);
          cleared++;
          Logger.info(`[迁移] 已清除用户 ${u.username}(id=${u.id}) 的默认密码 123456${u.feishu_open_id ? ' [飞书]' : ''}`);
        }
      } catch (e) {
        // 单个用户失败不影响整体
      }
    }

    await pool.query(
      `INSERT INTO settings (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      ['migration_clear_default_password_123456', JSON.stringify({ cleared, at: new Date().toISOString() })]
    );
    Logger.info(`[迁移] 默认密码 123456 清理完成，共 ${cleared} 个账号`);
  } catch (err) {
    Logger.error(`[迁移] 清理默认密码跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 users 添加 2FA、GitHub、PassKey 字段 ==========
async function ensureAuthEnhancements() {
  try {
    // 添加 2FA 相关字段
    const twoFactorCol = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'two_factor_enabled'
    `);
    if (twoFactorCol.rows.length === 0) {
      await pool.query(`ALTER TABLE users ADD COLUMN two_factor_enabled BOOLEAN DEFAULT FALSE`);
      await pool.query(`ALTER TABLE users ADD COLUMN totp_secret JSONB`);
      await pool.query(`ALTER TABLE users ADD COLUMN temp_totp_secret JSONB`);
      Logger.info('[迁移] 已为 users 表添加 2FA 相关字段');
    }

    // 邮箱写入统一使用 normalizeEmail；唯一索引与 LOWER(email) 语义一致并允许多个 NULL。冲突时让迁移失败并阻止启动。
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_unique ON users (LOWER(email)) WHERE email IS NOT NULL`);

    // 添加 GitHub ID 字段
    const githubCol = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'github_id'
    `);
    if (githubCol.rows.length === 0) {
      await pool.query(`ALTER TABLE users ADD COLUMN github_id VARCHAR(255)`);
      Logger.info('[迁移] 已为 users 表添加 github_id 字段');
    }

    // 添加飞书 Open ID 字段
    const feishuCol = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'feishu_open_id'
    `);
    if (feishuCol.rows.length === 0) {
      await pool.query(`ALTER TABLE users ADD COLUMN feishu_open_id VARCHAR(255)`);
      Logger.info('[迁移] 已为 users 表添加 feishu_open_id 字段');
    }

    // 第三方身份必须由数据库原子约束保证唯一，避免并发绑定到多个用户。
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS users_github_id_unique ON users (github_id) WHERE github_id IS NOT NULL`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS users_feishu_open_id_unique ON users (feishu_open_id) WHERE feishu_open_id IS NOT NULL`);

    // 添加 PassKeys 字段
    const passkeysCol = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'passkeys'
    `);
    if (passkeysCol.rows.length === 0) {
      await pool.query(`ALTER TABLE users ADD COLUMN passkeys JSONB DEFAULT '[]'`);
      Logger.info('[迁移] 已为 users 表添加 passkeys 字段');
    }

    // 清除历史「默认密码 123456」：视为未设置，强制用户自行设密
    await clearDefaultPasswords123456();
  } catch (err) {
    Logger.error(`[迁移] 2FA/GitHub/PassKey 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：邮箱验证状态字段 ==========
async function ensureEmailVerification() {
  try {
    const emailVerifiedCol = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'email_verified'
    `);
    if (emailVerifiedCol.rows.length === 0) {
      await pool.query(`ALTER TABLE users ADD COLUMN email_verified BOOLEAN DEFAULT TRUE`);
      Logger.info('[迁移] 已为 users 表添加 email_verified 字段');
    }
  } catch (err) {
    Logger.error(`[迁移] 邮箱验证字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：Bark 通知与用户通知 ==========
async function ensureNotificationSettings() {
  try {
    const columns = [
      ['bark_enabled', 'BOOLEAN DEFAULT FALSE'],
      ['bark_server_key', 'TEXT'],
      ['bark_endpoint', "VARCHAR(500) DEFAULT 'https://api.day.app'"],
      ['notify_quota_enabled', 'BOOLEAN DEFAULT TRUE'],
      ['notify_error_enabled', 'BOOLEAN DEFAULT TRUE'],
    ];
    for (const [name, definition] of columns) {
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ${name} ${definition}`);
    }
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_notifications (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type VARCHAR(50) NOT NULL,
        title VARCHAR(200) NOT NULL,
        body TEXT NOT NULL,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        read_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_user_notifications_user_created ON user_notifications(user_id, created_at DESC)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_user_notifications_user_id ON user_notifications(user_id, id DESC)');
    Logger.info('[迁移] Bark 通知与用户通知表已就绪');
  } catch (err) {
    Logger.error(`[迁移] Bark 通知迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：管理后台弹窗通知 ==========
async function ensurePopupNotices() {
  try {
    await require('../../utils/popup-notices').ensurePopupNoticeSchema(pool);
    Logger.info('[迁移] 弹窗通知表已就绪');
  } catch (err) {
    Logger.error(`[迁移] 弹窗通知迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：hook 事件通知订阅规则 ==========
async function ensureHookNotifyRules() {
  try {
    // 总开关默认关，避免所有用户被事件推送轰炸
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS hook_notify_push_enabled BOOLEAN DEFAULT FALSE`);
    // 合并推送默认开：连续事件在安静窗口后合成一条摘要，避免积压补发时逐条轰炸。
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS hook_notify_digest_enabled BOOLEAN DEFAULT TRUE`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hook_notify_rules (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL DEFAULT '',
        harness TEXT NOT NULL DEFAULT '*',
        event_type TEXT NOT NULL DEFAULT '*',
        tool_name_pattern TEXT DEFAULT '',
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_hook_notify_rules_user ON hook_notify_rules(user_id, enabled)');
    // 合并窗口计数：一行 = 某用户某 Harness 某类别待发送的数量。
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hook_notify_digest (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        harness TEXT NOT NULL,
        category TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        first_event_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_event_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        claimed_at TIMESTAMPTZ,
        UNIQUE (user_id, harness, category)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_hook_notify_digest_flush ON hook_notify_digest(last_event_at) WHERE claimed_at IS NULL`);
    // 单条事件直接发完整内容：记录最后一条事件的快照，供摘要窗口内仅一条时使用。
    await pool.query(`ALTER TABLE hook_notify_digest ADD COLUMN IF NOT EXISTS last_event JSONB`);
    // 摘要明细样本：保留近期事件的会话/原因快照，生成更具体的中文摘要。
    await pool.query(`ALTER TABLE hook_notify_digest ADD COLUMN IF NOT EXISTS samples JSONB NOT NULL DEFAULT '[]'::jsonb`);
    // 旧默认订阅只有 session_end + notification：补发时逐条轰炸，却收不到任务完成与错误。
    // 只迁移仍是旧默认组合的用户（全部启用事件都属于旧集合），避免覆盖用户自定义选择。
    const legacy = await pool.query(`
      SELECT user_id FROM hook_notify_rules
       WHERE enabled = TRUE
       GROUP BY user_id
      HAVING bool_and(event_type IN ('session_end', 'notification'))
    `);
    const legacyUserIds = legacy.rows.map(row => row.user_id);
    if (legacyUserIds.length) {
      await pool.query(`
        INSERT INTO hook_notify_rules (user_id, name, harness, event_type, tool_name_pattern, enabled)
        SELECT DISTINCT r.user_id, '', r.harness, e.event_type, '', TRUE
          FROM hook_notify_rules r
          CROSS JOIN (VALUES ('tool_use_failure'), ('response_stop_failure')) AS e(event_type)
         WHERE r.user_id = ANY($1::int[])
           AND r.enabled = TRUE
           AND r.event_type = 'session_end'
           AND NOT EXISTS (
             SELECT 1 FROM hook_notify_rules n
              WHERE n.user_id = r.user_id AND n.harness = r.harness
                AND n.event_type = e.event_type AND n.enabled = TRUE
           )
      `, [legacyUserIds]);
      await pool.query(`
        UPDATE hook_notify_rules
           SET event_type = 'response_stop'
         WHERE user_id = ANY($1::int[])
           AND enabled = TRUE
           AND event_type = 'session_end'
      `, [legacyUserIds]);
    }
    Logger.info('[迁移] hook 事件通知规则表已就绪');
  } catch (err) {
    Logger.error(`[迁移] hook 通知规则表迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：额度预警相关字段 ==========
async function ensureBalanceAlertSettings() {
  try {
    // 添加预警设置字段到 users 表
    const alertEnabledCol = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'alert_enabled'
    `);
    if (alertEnabledCol.rows.length === 0) {
      await pool.query(`ALTER TABLE users ADD COLUMN alert_enabled BOOLEAN DEFAULT FALSE`);
      await pool.query(`ALTER TABLE users ADD COLUMN alert_balance_threshold DECIMAL(10, 4) DEFAULT 5`);
      await pool.query(`ALTER TABLE users ADD COLUMN alert_daily_usage_threshold DECIMAL(10, 4) DEFAULT 50`);
      Logger.info('[迁移] 已为 users 表添加预警设置字段');
    }

    // 创建预警记录表
    await pool.query(`
      CREATE TABLE IF NOT EXISTS balance_alerts (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        alert_type VARCHAR(50) NOT NULL,
        message TEXT NOT NULL,
        details TEXT,
        sent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_balance_alerts_user ON balance_alerts(user_id, alert_type, sent_at)`);
    Logger.info('[迁移] 表 balance_alerts 已就绪');
  } catch (err) {
    Logger.error(`[迁移] 额度预警字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：商品表 ==========
async function ensureProductsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS products (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        description TEXT,
        price DECIMAL(10, 4) DEFAULT 0,
        image_url TEXT,
        link TEXT,
        is_active BOOLEAN DEFAULT TRUE,
        sort_order INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    // Migration: add link if missing
    const colCheck = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'products' AND column_name = 'link'
    `);
    if (colCheck.rows.length === 0) {
      await pool.query(`ALTER TABLE products ADD COLUMN link TEXT`);
      Logger.info('[迁移] 已为 products 表添加 link 列');
    }
    Logger.info('[迁移] 表 products 已就绪');
  } catch (err) {
    Logger.error(`[迁移] products 表创建跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：会话总结表 ==========
async function ensureSessionSummariesTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS session_summaries (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        session_key TEXT NOT NULL,
        summary TEXT NOT NULL,
        model TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, session_key)
      )
    `);
    Logger.info('[迁移] 表 session_summaries 已就绪');
  } catch (err) {
    Logger.error(`[迁移] session_summaries 表创建失败: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：按小时聚合使用数据表 ==========
async function ensureQuotaDataTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS quota_data (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        model_name VARCHAR(100),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        token_used INTEGER DEFAULT 0,
        count INTEGER DEFAULT 0,
        quota DECIMAL(10, 4) DEFAULT 0
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_quota_data_user ON quota_data(user_id, created_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_quota_data_model ON quota_data(model_name, created_at DESC)`);
    // 添加唯一约束以支持 ON CONFLICT
    try {
      await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_quota_data_unique ON quota_data(user_id, model_name, created_at)`);
    } catch (e) {
      // 索引可能已存在，忽略
    }
    Logger.info('[迁移] 表 quota_data 已就绪');
  } catch (err) {
    Logger.error(`[迁移] quota_data 表创建跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：CrewRouter Team 系统 ==========
async function ensureTeamsTables() {
  try {
    // 创建 teams 表
    await pool.query(`
      CREATE TABLE IF NOT EXISTS teams (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL UNIQUE,
        description TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    Logger.info('[迁移] 表 teams 已就绪');

    // 为 teams 添加 is_default 字段（默认 Team 功能）
    const isDefaultCol = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'teams' AND column_name = 'is_default'
    `);
    if (isDefaultCol.rows.length === 0) {
      await pool.query(`ALTER TABLE teams ADD COLUMN is_default BOOLEAN DEFAULT FALSE`);
      Logger.info('[迁移] 已为 teams 表添加 is_default 字段');
    }

    // 为 teams 添加 is_frontier 字段（前沿 team，新模型自动添加）
    const isFrontierCol = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'teams' AND column_name = 'is_frontier'
    `);
    if (isFrontierCol.rows.length === 0) {
      await pool.query(`ALTER TABLE teams ADD COLUMN is_frontier BOOLEAN DEFAULT FALSE`);
      Logger.info('[迁移] 已为 teams 表添加 is_frontier 字段');
    }

    // 为 teams 添加 hide_provider_quota 字段（本 Team 成员不可见供应商额度）
    const hideProviderQuotaCol = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'teams' AND column_name = 'hide_provider_quota'
    `);
    if (hideProviderQuotaCol.rows.length === 0) {
      await pool.query(`ALTER TABLE teams ADD COLUMN hide_provider_quota BOOLEAN DEFAULT FALSE`);
      Logger.info('[迁移] 已为 teams 表添加 hide_provider_quota 字段');
    }

    // 为 teams 添加 quota_bonuses 字段（临时额度福利倍率）
    await pool.query(`ALTER TABLE teams ADD COLUMN IF NOT EXISTS quota_bonuses JSONB NOT NULL DEFAULT '[]'::jsonb`);


    // 为 users 添加 team_id 字段（保留兼容）
    const teamIdCol = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'team_id'
    `);
    if (teamIdCol.rows.length === 0) {
      await pool.query(`ALTER TABLE users ADD COLUMN team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL`);
      Logger.info('[迁移] 已为 users 表添加 team_id 字段');
    }


    // 创建 user_teams 表（用户与 Team 多对多关系）
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_teams (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, team_id)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_teams_user ON user_teams(user_id)`);
    await pool.query(`ALTER TABLE user_teams ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_teams_team ON user_teams(team_id)`);
    Logger.info('[迁移] 表 user_teams 已就绪');


    // 迁移旧数据：将 users.team_id 复制到 user_teams
    try {
      await pool.query(`
        INSERT INTO user_teams (user_id, team_id)
        SELECT u.id, u.team_id FROM users u
        WHERE u.team_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM user_teams ut WHERE ut.user_id = u.id)
        ON CONFLICT (user_id, team_id) DO NOTHING
      `);
    } catch (e) {
      // 忽略迁移错误
    }


    // 创建 team_models 表（Team 可用的模型映射）
    await pool.query(`
      CREATE TABLE IF NOT EXISTS team_models (
        id SERIAL PRIMARY KEY,
        team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        model_id VARCHAR(100) NOT NULL REFERENCES models(id) ON DELETE CASCADE,
        enabled BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(team_id, model_id)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_team_models_team ON team_models(team_id)`);
    Logger.info('[迁移] 表 team_models 已就绪');

    // 为 api_keys 添加 CrewRouter 字段
    const customNameCol = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'api_keys' AND column_name = 'custom_model_name'
    `);
    if (customNameCol.rows.length === 0) {
      await pool.query(`ALTER TABLE api_keys ADD COLUMN custom_model_name VARCHAR(200) DEFAULT 'claude-fable-5'`);
      await pool.query(`ALTER TABLE api_keys ADD COLUMN current_model_id VARCHAR(100)`);
      Logger.info('[迁移] 已为 api_keys 表添加 custom_model_name 和 current_model_id 字段');
    }
  } catch (err) {
    Logger.error(`[迁移] CrewRouter Team 系统迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：用户组系统 ==========
async function ensureUserGroupsTables() {
  try {
    // 创建 user_groups 表
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_groups (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL UNIQUE,
        description TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    Logger.info('[迁移] 表 user_groups 已就绪');

    // 创建 user_group_rules 表（用户组规则）
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_group_rules (
        id SERIAL PRIMARY KEY,
        group_id INTEGER NOT NULL REFERENCES user_groups(id) ON DELETE CASCADE,
        rule_type VARCHAR(50) NOT NULL,
        rule_value BIGINT NOT NULL DEFAULT 0,
        duration_hours INTEGER,
        description TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_ugr_group ON user_group_rules(group_id)`);
    Logger.info('[迁移] 表 user_group_rules 已就绪');

    // 为 users 添加 group_id 字段
    const groupIdCol = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'group_id'
    `);
    if (groupIdCol.rows.length === 0) {
      await pool.query(`ALTER TABLE users ADD COLUMN group_id INTEGER REFERENCES user_groups(id) ON DELETE SET NULL`);
      Logger.info('[迁移] 已为 users 表添加 group_id 字段');
    }

    // 为 user_groups 添加 is_default 字段
    await pool.query(`ALTER TABLE user_groups ADD COLUMN IF NOT EXISTS is_default BOOLEAN DEFAULT FALSE`);
    Logger.info('[迁移] user_groups.is_default 字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] 用户组系统迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：兼容字段 + 个人账户 Team ==========
// 默认 API Key 仅在用户注册/OOBE 时创建，与普通 Key 相同、可删除；启动时不再强制补建。
async function ensureReservedResources() {
  try {
    // 为 api_keys 添加 is_system 字段（历史兼容，不再赋予特殊语义）
    const isSystemCol = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'api_keys' AND column_name = 'is_system'
    `);
    if (isSystemCol.rows.length === 0) {
      await pool.query(`ALTER TABLE api_keys ADD COLUMN is_system BOOLEAN DEFAULT FALSE`);
      Logger.info('[迁移] 已为 api_keys 表添加 is_system 字段');
    }

    // 清除历史「系统保留」标记，全部按普通 Key 处理
    try {
      const cleared = await pool.query(
        `UPDATE api_keys SET is_system = FALSE WHERE is_system = TRUE`
      );
      if (cleared.rowCount > 0) {
        Logger.info(`[迁移] 已将 ${cleared.rowCount} 个系统保留 Key 降为普通 Key（可删除）`);
      }
    } catch (e) {
      Logger.error(`[迁移] 清除 is_system 标记跳过: ${e.message}`);
      throw e;
    }

    // 为 teams 添加 is_personal 字段
    const isPersonalCol = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'teams' AND column_name = 'is_personal'
    `);
    if (isPersonalCol.rows.length === 0) {
      await pool.query(`ALTER TABLE teams ADD COLUMN is_personal BOOLEAN DEFAULT FALSE`);
      Logger.info('[迁移] 已为 teams 表添加 is_personal 字段');
    }

    // 为现有用户补建个人账户 Team
    const usersWithoutTeam = await pool.query(`
      SELECT u.id, u.username FROM users u
      WHERE u.team_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM user_teams assigned WHERE assigned.user_id = u.id)
        AND NOT EXISTS (
        SELECT 1 FROM user_teams ut JOIN teams t ON ut.team_id = t.id
        WHERE ut.user_id = u.id AND t.is_personal = TRUE
      )
    `);
    for (const user of usersWithoutTeam.rows) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // A new personal Team is invisible to other transactions until commit.
        // Lock the existing user first, then recheck both assignment projections.
        const current = await client.query('SELECT id, username, team_id FROM users WHERE id = $1 FOR UPDATE', [user.id]);
        const assigned = await client.query('SELECT team_id FROM user_teams WHERE user_id = $1', [user.id]);
        if (!current.rows.length || current.rows[0].team_id != null || assigned.rows.length) {
          await client.query('COMMIT');
          continue;
        }
        const teamResult = await client.query(
          'INSERT INTO teams (name, description, is_personal) VALUES ($1, $2, TRUE) RETURNING id',
          [`${current.rows[0].username} 的个人账户`, '个人账户，系统自动创建']
        );
        await require('../../utils/team-membership').setUserTeam(client, user.id, teamResult.rows[0].id);
        await client.query('COMMIT');
        Logger.info(`[迁移] 已为用户 ${user.username} 创建个人账户 Team`);
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        Logger.error(`[迁移] 为用户 ${user.username} 创建个人账户 Team 失败: ${e.message}`);
        throw e;
      } finally { client.release(); }
    }
    if (usersWithoutTeam.rows.length > 0) {
      Logger.info(`[迁移] 共为 ${usersWithoutTeam.rows.length} 个用户补建了个人账户 Team`);
    }
  } catch (err) {
    Logger.error(`[迁移] 个人账户/兼容字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// 为 models 添加 created_by 字段（标记用户自建模型）
async function ensureModelCreatedBy() {
  try {
    const col = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'models' AND column_name = 'created_by'
    `);
    if (col.rows.length === 0) {
      await pool.query(`ALTER TABLE models ADD COLUMN created_by INTEGER REFERENCES users(id) ON DELETE SET NULL`);
      Logger.info('[迁移] 已为 models 表添加 created_by 字段');
    }
  } catch (err) {
    Logger.error(`[迁移] created_by 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：实例 edition 设置单行表 ==========
async function ensureInstanceSettingsTable() {
  await pool.query(`CREATE TABLE IF NOT EXISTS instance_settings (
    singleton_key VARCHAR(32) PRIMARY KEY CHECK (singleton_key = 'instance'),
    edition VARCHAR(16) NOT NULL CHECK (edition IN ('personal', 'team')),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`);
}

// ========== 自动迁移：策略平台表 ==========
async function ensurePolicyPlatformSchema() {
  await require('../../utils/policy/schema').ensurePolicySchema(pool);
}

module.exports = {
  ensureModelsBenchmarkRankingsColumn, ensureInstanceSettingsTable, ensurePolicyPlatformSchema, ensureRedemptionCodesTable, ensureBalanceAndRedemptionUseTable, ensureUserCodeBalancesTable, ensureConversationsTable, ensureProvidersGrpColumn, ensureProvidersModelsUrlColumn, ensureModelsSeriesColumn, ensureSeriesTable, ensureModelsSeriesBackfill, ensureModelsAliasColumn, ensureModelsPricingFields, ensureModelsThinkingFields, ensureModelsForwardReasoningEffort, ensureModelsCacheMultiplierColumn, ensureModelsUpstreamIdColumn, ensureAuthModeTables, ensureAuthEnhancements, ensureEmailVerification, ensureNotificationSettings, ensurePopupNotices, ensureHookNotifyRules, ensureBalanceAlertSettings, ensureProductsTable, ensureSessionSummariesTable, ensureQuotaDataTable, ensureUserGroupsTables, ensureReservedResources, ensureModelCreatedBy, ensureTeamsTables };
