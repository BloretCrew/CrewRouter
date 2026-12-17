'use strict';

// Durable model-test jobs. Each successful result is retained even if the worker
// stops; a restarted worker claims the remaining models with a fresh lease.
const { randomUUID } = require('crypto');

const ACTIVE = ['pending', 'running'];
const ACTIVE_STATUS = "('pending','running')";
const TASK_COLUMNS = `id, request_id, model_ids, total, status, completed, results,
  error, lease_until, created_at, finished_at`;
const CONCURRENCY = 2;
const MAX_MODELS = 500;

function taskError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function normalizeModels(input) {
  if (!Array.isArray(input)) throw taskError('请提供 modelIds 数组');
  const modelIds = [...new Set(input)];
  if (!modelIds.length || modelIds.length > MAX_MODELS || modelIds.some(
    id => typeof id !== 'string' || !id || id.length > 256 || id.includes('\0'))) {
    throw taskError('请提供不超过 500 个有效 modelIds');
  }
  return modelIds;
}

function publicJob(row) {
  return {
    id: row.id, request_id: row.request_id, model_ids: row.model_ids,
    total: row.total, status: row.status, completed: row.completed,
    results: Array.isArray(row.results) ? row.results : [],
    error: row.error, created_at: row.created_at, finished_at: row.finished_at,
  };
}

async function runInTransaction(db, operation) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function createTestTaskStore(db, runTest = require('./model-test').testModel) {
  const { saveTestResult } = require('./model-test');
  let initializing;

  async function ensureTables() {
    const { withSchemaLock } = require('./postgres-online-indexes');
    const client = await db.connect();
    try {
      await withSchemaLock(client, 'crewrouter:model-test-tasks:schema', async () => {
        await client.query(`CREATE TABLE IF NOT EXISTS model_test_tasks (
          id UUID PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          request_id VARCHAR(100) NOT NULL,
          model_ids JSONB NOT NULL,
          total INTEGER NOT NULL CHECK (total > 0),
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK (status IN ('pending','running','completed','failed','canceled','interrupted')),
          completed INTEGER NOT NULL DEFAULT 0,
          results JSONB NOT NULL DEFAULT '[]'::jsonb,
          error TEXT,
          lease_until TIMESTAMPTZ,
          lease_token UUID,
          created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
          finished_at TIMESTAMPTZ,
          UNIQUE(user_id, request_id)
        )`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_model_test_tasks_owner
          ON model_test_tasks(user_id, created_at DESC, id DESC)`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_model_test_tasks_active
          ON model_test_tasks(created_at, id) WHERE status IN ${ACTIVE_STATUS}`);
        // Upgrade tables created by early previews of this feature.
        await client.query(`ALTER TABLE model_test_tasks
          ADD COLUMN IF NOT EXISTS completed INTEGER NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS results JSONB NOT NULL DEFAULT '[]'::jsonb,
          ADD COLUMN IF NOT EXISTS error TEXT,
          ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ,
          ADD COLUMN IF NOT EXISTS lease_token UUID`);
      });
    } finally {
      client.release();
    }
  }

  // All operations share one initialization promise, including retries after a
  // partial schema attempt. Initialization failures must not produce a live queue.
  function ready() {
    if (!initializing) {
      initializing = ensureTables().catch(error => { initializing = null; throw error; });
    }
    return initializing;
  }

  async function load(userId, id, client = db) {
    const row = (await client.query(`SELECT ${TASK_COLUMNS} FROM model_test_tasks
      WHERE id=$1 AND user_id=$2`, [id, userId])).rows[0];
    if (!row) throw taskError('任务不存在', 404);
    return publicJob(row);
  }

  function lockTask(client, id, { userId, leaseToken } = {}) {
    return client.query(`SELECT ${TASK_COLUMNS}, lease_token FROM model_test_tasks
      WHERE id=$1 AND ($2::integer IS NULL OR user_id=$2)
        AND ($3::uuid IS NULL OR lease_token=$3) FOR UPDATE`, [id, userId ?? null, leaseToken ?? null]);
  }

  async function listActive(limit = 1000) {
    await ready();
    const rows = (await db.query(`SELECT id, lease_until, lease_token FROM model_test_tasks
      WHERE status IN ${ACTIVE_STATUS} ORDER BY created_at, id LIMIT $1`, [limit])).rows;
    return rows.map(row => ({
      id: row.id, lease_until: row.lease_until,
      leaseToken: row.lease_token,
    }));
  }

  async function claim(id) {
    await ready();
    return runInTransaction(db, async client => {
      const row = (await client.query(`SELECT user_id, ${TASK_COLUMNS} FROM model_test_tasks
        WHERE id=$1 FOR UPDATE SKIP LOCKED`, [id])).rows[0];
      if (!row || !ACTIVE.includes(row.status)) return null;
      if (row.status === 'running' && row.lease_until && row.lease_until > new Date() && row.completed < row.total) return null;
      const token = randomUUID();
      const claimed = (await client.query(`UPDATE model_test_tasks
        SET status='running', lease_token=$2, lease_until=CURRENT_TIMESTAMP + INTERVAL '90 seconds'
        WHERE id=$1 RETURNING user_id, ${TASK_COLUMNS}`, [id, token])).rows[0];
      if (!claimed) return null;
      return { ...publicJob(claimed), user_id: claimed.user_id, leaseToken: token };
    });
  }

  return {
    ready, runTest, listActive, claim, active: job => ACTIVE.includes(job?.status),

    async create(userId, input, requestId) {
      await ready();
      const modelIds = normalizeModels(input);
      if (requestId != null && (typeof requestId !== 'string' || !/^[\w-]{1,100}$/.test(requestId))) {
        throw taskError('无效的 requestId');
      }
      const id = randomUUID();
      // Use the generated id as the default key so every POST without a
      // requestId creates a separate job.
      const key = requestId || id;
      const result = await db.query(`INSERT INTO model_test_tasks
        (id, user_id, request_id, model_ids, total)
        VALUES ($1, $2, $3, $4::jsonb, $5)
        ON CONFLICT (user_id, request_id) DO NOTHING RETURNING ${TASK_COLUMNS}`,
      [id, userId, key, JSON.stringify(modelIds), modelIds.length]);
      if (result.rows[0]) return { created: true, job: publicJob(result.rows[0]), modelIds };
      const row = (await db.query(`SELECT ${TASK_COLUMNS} FROM model_test_tasks
        WHERE user_id=$1 AND request_id=$2`, [userId, key])).rows[0];
      return { created: false, job: publicJob(row), modelIds: row.model_ids };
    },

    async list(userId, limit = 20) {
      await ready();
      return (await db.query(`SELECT ${TASK_COLUMNS} FROM model_test_tasks
        WHERE user_id=$1 ORDER BY created_at DESC, id DESC LIMIT $2`,
      [userId, limit])).rows.map(publicJob);
    },

    async get(userId, id) {
      await ready();
      return load(userId, id);
    },

    async activeTasks() {
      await ready();
      return (await db.query(`SELECT id, status, lease_until, lease_token FROM model_test_tasks
        WHERE status IN ${ACTIVE_STATUS} ORDER BY created_at, id`)).rows;
    },

    async renew(id, leaseToken) {
      await ready();
      const result = await db.query(`UPDATE model_test_tasks
        SET lease_until=CURRENT_TIMESTAMP + INTERVAL '90 seconds'
        WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_until > CURRENT_TIMESTAMP
        RETURNING id`, [id, leaseToken]);
      return result.rowCount > 0;
    },

    async finishResult(id, modelId, result, leaseToken) {
      await ready();
      return runInTransaction(db, async client => {
        const locked = await lockTask(client, id, { leaseToken });
        const task = locked.rows[0];
        if (!task || task.lease_token !== leaseToken || task.status !== 'running'
          || !task.lease_until || task.lease_until <= new Date()) return false;
        const prior = (Array.isArray(task.results) ? task.results : []).find(entry => entry.modelId === modelId);
        if (prior) return true;
        if (!task.model_ids.includes(modelId)) return false;
        const entry = { ...result, modelId };
        const testedAt = await saveTestResult(modelId, entry, client);
        if (!testedAt) throw taskError('无法保存模型测试结果', 500);
        entry.tested_at = new Date(testedAt).toISOString();
        const results = [...task.results, entry];
        const completed = results.length;
        const finished = completed >= task.total;
        await client.query(`UPDATE model_test_tasks SET results=$2::jsonb, completed=$3,
          status=$4, finished_at=CASE WHEN $4='completed' THEN CURRENT_TIMESTAMP ELSE NULL END,
          lease_token=CASE WHEN $4='completed' THEN NULL ELSE lease_token END,
          lease_until=CASE WHEN $4='completed' THEN NULL ELSE lease_until END
          WHERE id=$1`, [id, JSON.stringify(results), completed, finished ? 'completed' : 'running']);
        return !finished;
      });
    },

    async finish(id, status, error, leaseToken) {
      await ready();
      if (status !== 'failed') throw taskError('无效的任务终态');
      const result = await db.query(`UPDATE model_test_tasks
        SET status='failed', error=$3, finished_at=CURRENT_TIMESTAMP, lease_token=NULL, lease_until=NULL
        WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_until > CURRENT_TIMESTAMP`,
      [id, leaseToken, error]);
      return result.rowCount > 0;
    },

    async cancel(userId, id) {
      await ready();
      await db.query(`UPDATE model_test_tasks SET status='canceled', finished_at=CURRENT_TIMESTAMP,
        lease_token=NULL, lease_until=NULL WHERE id=$1 AND user_id=$2 AND status IN ${ACTIVE_STATUS}`,
      [id, userId]);
      return load(userId, id);
    },

    async boot() {
      await ready();
      await db.query(`UPDATE model_test_tasks
        SET completed=LEAST(total, CASE WHEN jsonb_typeof(results)='array'
            THEN jsonb_array_length(results) ELSE 0 END),
          status=CASE WHEN LEAST(total, CASE WHEN jsonb_typeof(results)='array'
            THEN jsonb_array_length(results) ELSE 0 END) >= total
            THEN 'completed' ELSE 'pending' END,
          finished_at=CASE WHEN LEAST(total, CASE WHEN jsonb_typeof(results)='array'
            THEN jsonb_array_length(results) ELSE 0 END) >= total
            THEN COALESCE(finished_at, CURRENT_TIMESTAMP) ELSE NULL END,
          lease_token=NULL, lease_until=NULL
        WHERE status IN ${ACTIVE_STATUS}`);
    },
  };
}

function createTestRunner({ store, ready = null, concurrency = CONCURRENCY, modelTimeoutMs = 60000 } = {}) {
  const queue = [];
  const active = new Map();
  const jobs = new Map();
  let stopped = false;
  const shutdown = new AbortController();

  async function start(job, controller) {
    const id = job.id;
    const abort = () => controller.abort();
    shutdown.signal.addEventListener('abort', abort, { once: true });
    try {
      if (ready) await (typeof ready === 'function' ? ready() : ready);
      if (stopped) return;
      const task = await store.claim(id);
      if (!task || stopped) return;
      if (task.completed >= task.total) {
        if (task.leaseToken) await store.finish(id, 'failed', '测试未能完成', task.leaseToken);
        return;
      }
      const tested = new Set((task.results || []).map(entry => entry.modelId));
      const remaining = task.model_ids.filter(modelId => !tested.has(modelId));
      if (!remaining.length) {
        await store.finish(id, 'failed', '测试未能完成', task.leaseToken);
        return;
      }
      let leaseLost = false;
      const renewTimer = setInterval(async () => {
        if (leaseLost || stopped || !store.renew) return;
        try {
          if (!await store.renew(id, task.leaseToken)) leaseLost = true;
        } catch (_) {}
      }, 30000);
      renewTimer.unref?.();
      try {
      for (const modelId of remaining) {
        if (stopped || controller.signal.aborted || leaseLost) return;
        if (!await store.renew(id, task.leaseToken)) return;
        let result;
        let timedOut = false;
        let timer;
        let onJobAbort;
        const modelController = new AbortController();
        const linkJobAbort = () => modelController.abort(controller.signal.reason);
        if (controller.signal.aborted) linkJobAbort();
        else controller.signal.addEventListener('abort', linkJobAbort, { once: true });
        try {
          const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              const error = new Error('测试超时');
              error.name = 'TimeoutError';
              modelController.abort(error);
              reject(error);
            }, modelTimeoutMs);
            timer.unref?.();
          });
          const aborted = new Promise((_, reject) => {
            onJobAbort = () => reject(new Error('测试已中止'));
            controller.signal.addEventListener('abort', onJobAbort, { once: true });
          });
          result = await Promise.race([
            store.runTest(modelId, task.user_id, {
              signal: modelController.signal,
              persistResult: false,
            }),
            timeout,
            aborted,
          ]);
          if (timedOut) result = { ok: false, model: modelId, error: '测试超时' };
          else if (!result || typeof result !== 'object') result = { ok: false, model: modelId, error: '测试结果无效' };
        } catch (error) {
          if (stopped || controller.signal.aborted) return;
          timedOut ||= error?.name === 'TimeoutError' || error?.message === '测试超时';
          result = { ok: false, model: modelId, error: timedOut ? '测试超时' : (error.message || '未知错误') };
        } finally {
          clearTimeout(timer);
          controller.signal.removeEventListener('abort', linkJobAbort);
          controller.signal.removeEventListener('abort', onJobAbort);
        }
        if (stopped || controller.signal.aborted) return;
        const keepRunning = await store.finishResult(id, modelId, result, task.leaseToken);
        if (keepRunning === false) return;
      }
      if (!stopped) await store.finish(id, 'failed', '测试未能完成', task.leaseToken);
      } finally {
        clearInterval(renewTimer);
      }
    } catch (_) {
      // DB state remains authoritative; startup recovery will enqueue it again.
    } finally {
      shutdown.signal.removeEventListener('abort', abort);
    }
  }
  function pump() {
    if (stopped) return;
    while (active.size < concurrency && queue.length) {
      const job = queue.shift();
      const controller = new AbortController();
      jobs.set(job.id, controller);
      const promise = Promise.resolve().then(() => start(job, controller)).finally(() => {
        active.delete(job.id);
        pump();
        jobs.delete(job.id);
      });
      active.set(job.id, promise);
    }
  }
  function enqueue(job) {
    const id = typeof job === 'string' ? job : job?.id;
    if (!id || stopped || active.has(id) || queue.some(entry => entry.id === id)) return;
    queue.push(typeof job === 'string' ? { id } : job);
    pump();
  }
  function cancel(id) {
    jobs.get(id)?.abort();
    const queued = queue.findIndex(entry => entry.id === id);
    if (queued >= 0) queue.splice(queued, 1);
    // The database cancellation is authoritative. The worker checks the
    // result against its lease before writing, and a late result is discarded.
  }
  async function stop() {
    if (stopped) return;
    stopped = true;
    queue.length = 0;
    shutdown.abort();
    await Promise.all([...active.values()].map(promise => promise.catch(() => {})));
  }
  return { enqueue, cancel, stop, idle: () => !queue.length && !active.size };
}

let singleton;
function createModelTestRouter({ store = null } = {}) {
    const express = require('express');
    const router = express.Router();
    let initialized = false;
    let initialization = null;
    let ready = false;
    let start;
    const startup = new Promise((resolve) => { start = resolve; });
    const taskStore = store || createTestTaskStore(require('../models/database').pool);
    const runner = createTestRunner({ store: taskStore, ready: startup });
    const action = fn => async (req, res) => {
      try { await fn(req, res); }
      catch (error) {
        res.status(error.status || 503).json({ error: error.status ? error.message : '模型测试暂不可用，请稍后重试' });
      }
    };
    router.use((req, res, next) => {
      if (!req.session?.user?.id) return res.status(401).json({ error: '请先登录' });
      if (!ready) return res.status(503).json({ error: '模型测试暂未就绪' });
      if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
      if (req.headers.authorization || req.headers['x-api-key']) {
        return res.status(403).json({ error: '请使用登录会话与 CSRF 校验' });
      }
      return require('../middleware/csrf').csrfProtection(req, res, next);
    });
    router.get('/', action(async (req, res) => {
      const limit = Math.max(1, Math.min(50, Number.parseInt(req.query.limit, 10) || 20));
      res.json({ jobs: await taskStore.list(req.session.user.id, limit) });
    }));
    router.post('/', action(async (req, res) => {
      const body = req.body || {};
      const modelIds = normalizeModels(body.modelIds);
      const created = await taskStore.create(req.session.user.id, modelIds, body.requestId);
      if (created.created && taskStore.active?.(created.job)) runner.enqueue(created.job);
      const job = await taskStore.get(req.session.user.id, created.job.id);
      res.status(created.created ? 202 : 200).json({ job });
    }));
    router.get('/:id', action(async (req, res) => {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) {
        return res.status(404).json({ error: '任务不存在' });
      }
      res.json({ job: await taskStore.get(req.session.user.id, req.params.id) });
    }));
    router.post('/:id/cancel', action(async (req, res) => {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) {
        return res.status(404).json({ error: '任务不存在' });
      }
      const job = await taskStore.cancel(req.session.user.id, req.params.id);
      runner.cancel(req.params.id);
      res.json({ job });
    }));
    router.initialize = () => {
      if (initialized) return Promise.resolve();
      if (!initialization) {
        initialization = (async () => {
          if (taskStore.ready) await taskStore.ready();
          if (taskStore.boot) await taskStore.boot();
          ready = true;
          start();
          for (const raw of await taskStore.listActive()) runner.enqueue(raw);
          initialized = true;
        })().catch(error => {
          ready = false;
          throw error;
        }).finally(() => {
          initialization = null;
        });
      }
      return initialization;
    };
    router.shutdown = () => runner.stop();
    router.store = taskStore;
    router.runner = runner;
    return router;
}

function getRouter() {
  if (!singleton) singleton = createModelTestRouter();
  return singleton;
}

module.exports = { createModelTestRouter, createTestTaskStore, createTestRunner, getRouter };
