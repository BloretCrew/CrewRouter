'use strict';

function createCatalog({ q, rowToPlugin, publicView }) {
  async function listPlugins(opts = {}) {
    const isAdmin = !!opts.admin;
    const username = opts.username || null;
    const params = [];
    const where = [];
  
    if (opts.scope === 'mine' && username) {
      params.push(username);
      where.push(`author_username = $${params.length}`);
    } else if (opts.scope === 'admin' && isAdmin) {
      // 管理员看全部
    } else if (isAdmin) {
      // 管理员默认不过滤状态
    } else if (username) {
      params.push(username);
      where.push(`(status = 'approved' OR author_username = $${params.length})`);
    } else {
      where.push(`status = 'approved'`);
    }
  
    if (opts.status) {
      if (opts.status === 'pending') {
        where.push(`(status = 'pending' OR pending_update IS NOT NULL)`);
      } else {
        params.push(opts.status);
        where.push(`status = $${params.length}`);
      }
    }
  
    if (opts.tag) {
      params.push(opts.tag.toLowerCase());
      where.push(
        `EXISTS (SELECT 1 FROM jsonb_array_elements_text(tags) AS t(val) WHERE lower(t.val) = $${params.length})`
      );
    }
  
    if (opts.q) {
      params.push(`%${opts.q.toLowerCase()}%`);
      const i = params.length;
      where.push(
        `(lower(id) LIKE $${i} OR lower(name) LIKE $${i} OR lower(COALESCE(author,'')) LIKE $${i} OR lower(COALESCE(description,'')) LIKE $${i} OR lower(tags::text) LIKE $${i})`
      );
    }
  
    let orderBy = 'updated_at DESC';
    if (opts.sort === 'rating') {
      orderBy = 'rating_avg DESC NULLS LAST, rating_count DESC, updated_at DESC';
    } else if (opts.sort === 'installs') {
      orderBy = 'install_count DESC, updated_at DESC';
    }
  
    const sql = `SELECT * FROM plugin_store_plugins ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${orderBy}`;
    const res = await q(sql, params);
    const includePending = opts.scope === 'mine' || opts.scope === 'admin';
    return res.rows.map((row) => publicView(rowToPlugin(row), { includePending }));
  }
  
  async function getPlugin(id) {
    const res = await q('SELECT * FROM plugin_store_plugins WHERE id = $1', [id]);
    return rowToPlugin(res.rows[0]);
  }
  
  async function listRelated(plugin, opts = {}) {
    if (!plugin || !plugin.id) return [];
    const limit = Math.min(Math.max(Number(opts.limit) || 6, 1), 12);
    const tags = Array.isArray(plugin.tags) ? plugin.tags : [];
    const res = await q(
      `SELECT p.*,
        (SELECT COUNT(*)::int FROM jsonb_array_elements_text(p.tags) AS t(val) WHERE lower(t.val) = ANY($2::text[])) AS tag_overlap
       FROM plugin_store_plugins p
       WHERE p.status = 'approved' AND p.id <> $1
       ORDER BY tag_overlap DESC, p.rating_count DESC, p.install_count DESC, p.updated_at DESC
       LIMIT $3`,
      [plugin.id, tags.map((t) => String(t).toLowerCase()), limit]
    );
    return res.rows.map((row) => publicView(rowToPlugin(row)));
  }
  return { listPlugins, getPlugin, listRelated };
}

module.exports = { createCatalog };
