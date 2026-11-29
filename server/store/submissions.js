'use strict';

function createSubmissions({ q, getPlugin, validatePluginId, isHttpsUrl, normalizeScreenshots, normalizePermissions, normalizeTags, normalizeSha256, storeError, canSeePending, editableFieldsFromPlugin, rowToPlugin, publicView, Logger }) {
  async function createPlugin(input, authorUsername) {
    const idErr = validatePluginId(input.id);
    if (idErr) throw storeError(idErr, 'VALIDATION');
    if (!input.name || !String(input.name).trim()) throw storeError('插件名称必填', 'VALIDATION');
    if (!input.version || !String(input.version).trim()) throw storeError('版本号必填', 'VALIDATION');
    if (!input.download || !isHttpsUrl(input.download)) throw storeError('download 必须是 https:// 外链', 'VALIDATION');
    if (input.url && !isHttpsUrl(input.url)) throw storeError('主页 url 必须是 https://', 'VALIDATION');
    if (input.icon && !(isHttpsUrl(input.icon) || String(input.icon).startsWith('/'))) {
      throw storeError('icon 必须是 https:// 或站内路径', 'VALIDATION');
    }
  
    const screenshots = normalizeScreenshots(input.screenshots);
    const sha256 = normalizeSha256(input.sha256);
    const signature = String(input.signature || '').trim();
    const signatureKeyId = String(input.signatureKeyId || input.signature_key_id || '').trim();
    const signatureAlgorithm = String(input.signatureAlgorithm || input.signature_algorithm || '').trim();
    if (signature && (!signatureKeyId || signatureAlgorithm !== 'Ed25519')) throw storeError('签名必须提供 signatureKeyId 且 signatureAlgorithm=Ed25519', 'VALIDATION');
    const plugin = {
      id: String(input.id).trim(),
      name: String(input.name).trim(),
      version: String(input.version).trim(),
      author: String(input.author || authorUsername || '').trim() || authorUsername,
      authorUsername,
      description: String(input.description || '').trim(),
      longDescription: String(input.longDescription || input.long_description || '').trim(),
      url: input.url ? String(input.url).trim() : '',
      icon: input.icon ? String(input.icon).trim() : '',
      download: String(input.download).trim(),
      sha256,
      signature,
      signatureKeyId,
      signatureAlgorithm,
      permissions: normalizePermissions(input.permissions),
      tags: normalizeTags(input.tags),
      screenshots,
    };
  
    try {
      const res = await q(
        `INSERT INTO plugin_store_plugins (
          id, name, version, author, author_username, description, long_description,
          url, icon, download, sha256, signature, signature_key_id, signature_algorithm, permissions, tags, screenshots, status, reject_reason, install_count
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb,$17::jsonb,'pending','',0)
        RETURNING *`,
        [
          plugin.id, plugin.name, plugin.version, plugin.author, plugin.authorUsername,
          plugin.description, plugin.longDescription, plugin.url, plugin.icon, plugin.download,
          plugin.sha256, plugin.signature, plugin.signatureKeyId, plugin.signatureAlgorithm,
          JSON.stringify(plugin.permissions), JSON.stringify(plugin.tags),
          JSON.stringify(plugin.screenshots),
        ]
      );
      Logger.info('[store] 创建插件', plugin.id, 'by', authorUsername);
      return publicView(rowToPlugin(res.rows[0]));
    } catch (e) {
      if (e && e.code === '23505') throw storeError('插件 id 已存在', 'DUPLICATE');
      Logger.error('[store] 创建失败', e.message);
      throw e;
    }
  }
  
  async function updatePlugin(id, input, user) {
    const existing = await getPlugin(id);
    if (!existing) throw storeError('插件不存在', 'NOT_FOUND');
  
    const isOwner = user && user.username === existing.authorUsername;
    const isAdmin = user && user.admin;
    if (!isOwner && !isAdmin) throw storeError('无权修改此插件', 'FORBIDDEN');
  
    let baseFields = editableFieldsFromPlugin(existing);
    if (isOwner && !isAdmin && existing.status === 'approved' && existing.pendingUpdate) {
      baseFields = {
        ...baseFields,
        ...editableFieldsFromPlugin({
          name: existing.pendingUpdate.name,
          version: existing.pendingUpdate.version,
          author: existing.pendingUpdate.author,
          description: existing.pendingUpdate.description,
          longDescription: existing.pendingUpdate.longDescription,
          url: existing.pendingUpdate.url,
          icon: existing.pendingUpdate.icon,
          download: existing.pendingUpdate.download,
          sha256: existing.pendingUpdate.sha256,
          signature: existing.pendingUpdate.signature,
          signatureKeyId: existing.pendingUpdate.signatureKeyId,
          signatureAlgorithm: existing.pendingUpdate.signatureAlgorithm,
          permissions: existing.pendingUpdate.permissions,
          tags: existing.pendingUpdate.tags,
          screenshots: existing.pendingUpdate.screenshots,
        }),
      };
    }
  
    const next = { ...baseFields };
    if (input.name !== undefined) next.name = String(input.name ?? '').trim();
    if (input.version !== undefined) next.version = String(input.version ?? '').trim();
    if (input.author !== undefined) next.author = String(input.author ?? '').trim();
    if (input.description !== undefined) next.description = String(input.description ?? '').trim();
    if (input.download !== undefined) {
      if (!isHttpsUrl(input.download)) throw storeError('download 必须是 https:// 外链', 'VALIDATION');
      next.download = String(input.download).trim();
    }
    if (input.sha256 !== undefined) next.sha256 = normalizeSha256(input.sha256);
    if (input.signature !== undefined) next.signature = String(input.signature || '').trim();
    if (input.signatureKeyId !== undefined || input.signature_key_id !== undefined) next.signatureKeyId = String(input.signatureKeyId ?? input.signature_key_id ?? '').trim();
    if (input.signatureAlgorithm !== undefined || input.signature_algorithm !== undefined) next.signatureAlgorithm = String(input.signatureAlgorithm ?? input.signature_algorithm ?? '').trim();
    if (input.url !== undefined) {
      if (input.url && !isHttpsUrl(input.url)) throw storeError('主页 url 必须是 https://', 'VALIDATION');
      next.url = input.url ? String(input.url).trim() : '';
    }
    if (input.icon !== undefined) next.icon = input.icon ? String(input.icon).trim() : '';
    if (input.permissions !== undefined) next.permissions = normalizePermissions(input.permissions);
    if (input.tags !== undefined) next.tags = normalizeTags(input.tags);
    if (input.screenshots !== undefined) next.screenshots = normalizeScreenshots(input.screenshots);
    if (input.longDescription !== undefined || input.long_description !== undefined) {
      next.longDescription = String(input.longDescription ?? input.long_description ?? '').trim();
    }
    const packageIdentityChanged = next.version !== existing.version || next.sha256 !== existing.sha256
      || JSON.stringify([...next.permissions].sort()) !== JSON.stringify([...existing.permissions].sort());
    if (packageIdentityChanged && input.signature === undefined) {
      next.signature = '';
      next.signatureKeyId = '';
      next.signatureAlgorithm = '';
    }
    if (next.signature && (!next.signatureKeyId || next.signatureAlgorithm !== 'Ed25519')) {
      throw storeError('签名必须提供 signatureKeyId 且 signatureAlgorithm=Ed25519', 'VALIDATION');
    }
    if (!next.name) throw storeError('插件名称必填', 'VALIDATION');
    if (!next.version) throw storeError('版本号必填', 'VALIDATION');
    if (!next.download || !isHttpsUrl(next.download)) throw storeError('download 必须是 https:// 外链', 'VALIDATION');
  
    let featured = existing.featured;
    if (input.featured !== undefined && isAdmin) featured = !!input.featured;
  
    let status = existing.status;
    let rejectReason = existing.rejectReason || '';
    let reviewedAt = existing.reviewedAt;
    let reviewedBy = existing.reviewedBy;
    let pendingUpdate = existing.pendingUpdate;
    let applyToMain = true;
  
    if (isAdmin) {
      applyToMain = true;
      if (input.clearPendingUpdate || input.clearDraft) pendingUpdate = null;
    } else if (existing.status === 'pending' || existing.status === 'rejected') {
      applyToMain = true;
      if (existing.status === 'rejected') {
        status = 'pending';
        rejectReason = '';
        reviewedAt = null;
        reviewedBy = null;
      }
      pendingUpdate = null;
    } else if (existing.status === 'approved' && isOwner) {
      applyToMain = false;
      pendingUpdate = { ...next, submittedAt: new Date().toISOString() };
      rejectReason = '';
    }
  
    let res;
    if (applyToMain) {
      res = await q(
        `UPDATE plugin_store_plugins SET
          name=$2, version=$3, author=$4, description=$5, long_description=$6, url=$7, icon=$8,
          download=$9, sha256=$10, signature=$11, signature_key_id=$12, signature_algorithm=$13, permissions=$14::jsonb, tags=$15::jsonb, screenshots=$16::jsonb,
          status=$17, reject_reason=$18, reviewed_at=$19::timestamptz, reviewed_by=$20, featured=$21,
          pending_update=$22::jsonb, updated_at=NOW()
        WHERE id=$1 RETURNING *`,
        [
          id, next.name, next.version, next.author, next.description, next.longDescription || '',
          next.url, next.icon, next.download, next.sha256 || '', next.signature || '', next.signatureKeyId || '', next.signatureAlgorithm || '',
          JSON.stringify(next.permissions || []), JSON.stringify(next.tags || []), JSON.stringify(next.screenshots || []), status, rejectReason,
          reviewedAt, reviewedBy, !!featured, pendingUpdate ? JSON.stringify(pendingUpdate) : null,
        ]
      );
    } else {
      res = await q(
        `UPDATE plugin_store_plugins SET pending_update=$2::jsonb, reject_reason=$3, updated_at=NOW() WHERE id=$1 RETURNING *`,
        [id, pendingUpdate ? JSON.stringify(pendingUpdate) : null, rejectReason]
      );
    }
  
    Logger.info('[store] 更新插件', id, 'by', user && user.username, applyToMain ? 'main' : 'pending_update');
    return publicView(rowToPlugin(res.rows[0]), { includePending: true });
  }
  
  async function reviewPlugin(id, action, reason, reviewerUsername) {
    if (action !== 'approve' && action !== 'reject') {
      throw storeError('action 必须是 approve 或 reject', 'VALIDATION');
    }
    const existing = await getPlugin(id);
    if (!existing) throw storeError('插件不存在', 'NOT_FOUND');
  
    const draft = existing.pendingUpdate;
    const rejectReason = action === 'approve' ? '' : String(reason || '').trim() || '未通过审核';
  
    let res;
    if (draft) {
      if (action === 'approve') {
        res = await q(
          `UPDATE plugin_store_plugins SET
            name=$2, version=$3, author=$4, description=$5, long_description=$6, url=$7, icon=$8,
            download=$9, sha256=$10, signature=$11, signature_key_id=$12, signature_algorithm=$13, permissions=$14::jsonb, tags=$15::jsonb, screenshots=$16::jsonb,
            status='approved', reject_reason='', pending_update=NULL, reviewed_at=NOW(), reviewed_by=$17, updated_at=NOW()
          WHERE id=$1 RETURNING *`,
          [
            id,
            draft.name || existing.name,
            draft.version || existing.version,
            draft.author != null ? draft.author : existing.author,
            draft.description != null ? draft.description : existing.description,
            draft.longDescription != null ? draft.longDescription : existing.longDescription || '',
            draft.url != null ? draft.url : existing.url || '',
            draft.icon != null ? draft.icon : existing.icon || '',
            draft.download || existing.download,
            draft.sha256 != null ? draft.sha256 : existing.sha256 || '',
            draft.signature != null ? draft.signature : existing.signature || '',
            draft.signatureKeyId != null ? draft.signatureKeyId : existing.signatureKeyId || '',
            draft.signatureAlgorithm != null ? draft.signatureAlgorithm : existing.signatureAlgorithm || '',
            JSON.stringify(draft.permissions || existing.permissions || []),
            JSON.stringify(draft.tags || existing.tags || []),
            JSON.stringify(draft.screenshots || existing.screenshots || []),
            reviewerUsername,
          ]
        );
      } else {
        res = await q(
          `UPDATE plugin_store_plugins SET pending_update=NULL, reject_reason=$2, reviewed_at=NOW(), reviewed_by=$3, updated_at=NOW() WHERE id=$1 RETURNING *`,
          [id, rejectReason, reviewerUsername]
        );
      }
    } else {
      const status = action === 'approve' ? 'approved' : 'rejected';
      res = await q(
        `UPDATE plugin_store_plugins SET status=$2, reject_reason=$3, reviewed_at=NOW(), reviewed_by=$4, pending_update=NULL, updated_at=NOW() WHERE id=$1 RETURNING *`,
        [id, status, rejectReason, reviewerUsername]
      );
    }
  
    if (!res.rows[0]) throw storeError('插件不存在', 'NOT_FOUND');
    Logger.info('[store] 审核', action, id, 'by', reviewerUsername, draft ? 'draft' : 'plugin');
    return publicView(rowToPlugin(res.rows[0]), { includePending: true });
  }
  
  async function incrementInstall(id) {
    const res = await q(
      `UPDATE plugin_store_plugins SET install_count = install_count + 1 WHERE id = $1 AND status = 'approved' RETURNING id, install_count`,
      [id]
    );
    if (!res.rows[0]) {
      const exists = await getPlugin(id);
      if (!exists) throw storeError('插件不存在', 'NOT_FOUND');
      throw storeError('仅已上架插件可统计安装', 'FORBIDDEN');
    }
    return { id: res.rows[0].id, installCount: Number(res.rows[0].install_count) };
  }
  return { createPlugin, updatePlugin, reviewPlugin, incrementInstall };
}

module.exports = { createSubmissions };
