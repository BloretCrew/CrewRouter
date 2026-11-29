'use strict';

function createRatings({ q, withClient, getPlugin, storeError, iso }) {
async function recomputeRatingStats(clientOrQueryOrConfig, pluginId) {
  const run = clientOrQueryOrConfig && clientOrQueryOrConfig.query
    ? (sql, params) => clientOrQueryOrConfig.query(sql, params)
    : (sql, params) => q(sql, params);
  const stats = await run(
    `SELECT COALESCE(AVG(stars)::numeric(3,2),0) AS avg, COUNT(*)::int AS cnt FROM plugin_store_ratings WHERE plugin_id = $1`,
    [pluginId]
  );
  const avg = Number(stats.rows[0].avg || 0);
  const cnt = Number(stats.rows[0].cnt || 0);
  await run(`UPDATE plugin_store_plugins SET rating_avg=$2, rating_count=$3, updated_at=updated_at WHERE id=$1`, [
    pluginId, avg, cnt,
  ]);
  return { ratingAvg: avg, ratingCount: cnt };
}

function ratingRowToPublic(row, replies) {
  if (!row) return null;
  return {
    pluginId: row.plugin_id,
    username: row.username,
    stars: Number(row.stars),
    comment: row.comment || '',
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    replies: Array.isArray(replies) ? replies : [],
  };
}

function replyRowToPublic(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    pluginId: row.plugin_id,
    ratingUsername: row.rating_username,
    username: row.username,
    body: row.body || '',
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

async function listRepliesForRatings(pluginId, ratingUsernames) {
  if (!ratingUsernames || !ratingUsernames.length) return new Map();
  const res = await q(
    `SELECT * FROM plugin_store_rating_replies WHERE plugin_id = $1 AND rating_username = ANY($2::text[]) ORDER BY created_at ASC`,
    [pluginId, ratingUsernames]
  );
  const map = new Map();
  for (const row of res.rows) {
    const key = row.rating_username;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(replyRowToPublic(row));
  }
  return map;
}

async function listRatings(pluginId, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 20, 1), 50);
  const offset = Math.max(Number(opts.offset) || 0, 0);

  const distRes = await q(
    `SELECT stars, COUNT(*)::int AS c FROM plugin_store_ratings WHERE plugin_id = $1 GROUP BY stars`,
    [pluginId]
  );
  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const row of distRes.rows) distribution[Number(row.stars)] = Number(row.c);

  const plugin = await getPlugin(pluginId);
  if (!plugin) throw storeError('插件不存在', 'NOT_FOUND');

  const listRes = await q(
    `SELECT * FROM plugin_store_ratings WHERE plugin_id = $1 ORDER BY updated_at DESC LIMIT $2 OFFSET $3`,
    [pluginId, limit, offset]
  );
  const usernames = listRes.rows.map((r) => r.username);
  const repliesMap = await listRepliesForRatings(pluginId, usernames);

  return {
    avg: plugin.ratingAvg || 0,
    count: plugin.ratingCount || 0,
    distribution,
    ratings: listRes.rows.map((row) => ratingRowToPublic(row, repliesMap.get(row.username) || [])),
    limit,
    offset,
  };
}

async function getUserRating(pluginId, username) {
  if (!username) return null;
  const res = await q(`SELECT * FROM plugin_store_ratings WHERE plugin_id = $1 AND username = $2`, [
    pluginId, username,
  ]);
  return ratingRowToPublic(res.rows[0]);
}

async function upsertRating(pluginId, username, input) {
  const plugin = await getPlugin(pluginId);
  if (!plugin) throw storeError('插件不存在', 'NOT_FOUND');
  if (plugin.status !== 'approved') throw storeError('仅已上架插件可评分', 'FORBIDDEN');
  const stars = Number(input && input.stars);
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
    throw storeError('stars 必须是 1–5 的整数', 'VALIDATION');
  }
  const comment = String((input && input.comment) || '').trim();
  if (comment.length > 500) throw storeError('评论最多 500 字', 'VALIDATION');

  return withClient(async (client) => {
    await client.query('BEGIN');
    try {
      const res = await client.query(
        `INSERT INTO plugin_store_ratings (plugin_id, username, stars, comment)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (plugin_id, username) DO UPDATE SET stars=EXCLUDED.stars, comment=EXCLUDED.comment, updated_at=NOW()
         RETURNING *`,
        [pluginId, username, stars, comment]
      );
      const stats = await recomputeRatingStats(client, pluginId);
      await client.query('COMMIT');
      return { rating: ratingRowToPublic(res.rows[0]), ...stats };
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw e;
    }
  });
}

async function deleteRating(pluginId, username) {
  return withClient(async (client) => {
    await client.query('BEGIN');
    try {
      const res = await client.query(
        `DELETE FROM plugin_store_ratings WHERE plugin_id = $1 AND username = $2 RETURNING *`,
        [pluginId, username]
      );
      if (!res.rows[0]) throw storeError('尚未评分', 'NOT_FOUND');
      const stats = await recomputeRatingStats(client, pluginId);
      await client.query('COMMIT');
      return stats;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw e;
    }
  });
}

async function createRatingReply(pluginId, ratingUsername, username, body) {
  const plugin = await getPlugin(pluginId);
  if (!plugin) throw storeError('插件不存在', 'NOT_FOUND');
  if (plugin.status !== 'approved') throw storeError('仅已上架插件可回复评论', 'FORBIDDEN');
  const target = String(ratingUsername || '').trim();
  if (!target) throw storeError('缺少被回复的评论', 'VALIDATION');
  const text = String(body || '').trim();
  if (!text) throw storeError('回复内容不能为空', 'VALIDATION');
  if (text.length > 500) throw storeError('回复最多 500 字', 'VALIDATION');

  const ratingRes = await q(`SELECT username FROM plugin_store_ratings WHERE plugin_id = $1 AND username = $2`, [
    pluginId, target,
  ]);
  if (!ratingRes.rows[0]) throw storeError('评论不存在', 'NOT_FOUND');

  const res = await q(
    `INSERT INTO plugin_store_rating_replies (plugin_id, rating_username, username, body) VALUES ($1,$2,$3,$4) RETURNING *`,
    [pluginId, target, username, text]
  );
  return replyRowToPublic(res.rows[0]);
}

async function deleteRatingReply(pluginId, replyId, actor) {
  const id = Number(replyId);
  if (!Number.isFinite(id) || id <= 0) throw storeError('无效的回复 id', 'VALIDATION');
  const existing = await q(`SELECT * FROM plugin_store_rating_replies WHERE id = $1 AND plugin_id = $2`, [
    id, pluginId,
  ]);
  const row = existing.rows[0];
  if (!row) throw storeError('回复不存在', 'NOT_FOUND');

  const actorName = actor && actor.username;
  const isOwner = actorName && actorName === row.username;
  const isAdmin = actor && actor.admin;
  if (!isOwner && !isAdmin) throw storeError('无权删除此回复', 'FORBIDDEN');

  await q(`DELETE FROM plugin_store_rating_replies WHERE id = $1`, [id]);
  return { ok: true, id: String(id) };
}


  return { recomputeRatingStats, ratingRowToPublic, replyRowToPublic, listRepliesForRatings, listRatings, getUserRating, upsertRating, deleteRating, createRatingReply, deleteRatingReply };
}

module.exports = { createRatings };
