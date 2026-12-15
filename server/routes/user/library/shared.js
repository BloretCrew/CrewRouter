'use strict';
const { pool } = require('../../../models/database');
const { requireAuth } = require('../../../middleware/auth');
const Logger = require('../../../logger');

function mergeBillingRateQuotes(details, quotes) {
  const parsed = typeof details === 'string' ? (() => { try { return JSON.parse(details); } catch { return null; } })() : details;
  const availableQuotes = Array.isArray(quotes) ? quotes : [];
  if (!parsed && availableQuotes.length === 0) return null;
  return { ...(parsed && typeof parsed === 'object' ? parsed : {}), quotes: availableQuotes.map(quote => ({
    ...quote,
    source_label: quote.source_label || quote.source,
    input_price: Number(quote.input_price),
    output_price: Number(quote.output_price),
    cached_input_price: quote.cached_input_price == null ? null : Number(quote.cached_input_price),
    image_input_price: quote.image_input_price == null ? null : Number(quote.image_input_price),
    exchange_rate: quote.exchange_rate == null ? null : Number(quote.exchange_rate),
  })) };
}

function hasDuplicateIds(ids) {
  return new Set(ids.map(id => String(id))).size !== ids.length;
}

async function ensureUserTeamAccess(userId, teamId) {
  const membership = await pool.query(
    'SELECT 1 FROM user_teams WHERE team_id = $1 AND user_id = $2',
    [teamId, userId]
  );
  return membership.rows.length > 0;
}

async function validateProviderOrder(userId, teamId, providerIds) {
  if (!await ensureUserTeamAccess(userId, teamId)) return false;
  const result = await pool.query(`
    SELECT DISTINCT p.id
    FROM team_models tm
    JOIN models m ON tm.model_id = m.id
    JOIN providers p ON m.provider = p.id
    WHERE tm.team_id = $1 AND tm.enabled = TRUE AND m.enabled = TRUE
      AND p.id = ANY($2::VARCHAR[])
  `, [teamId, providerIds]);
  return result.rows.length === providerIds.length;
}

async function validateModelOrder(userId, teamId, providerId, modelIds) {
  if (!await ensureUserTeamAccess(userId, teamId)) return false;
  const result = await pool.query(`
    SELECT m.id
    FROM team_models tm
    JOIN models m ON tm.model_id = m.id
    WHERE tm.team_id = $1 AND m.provider = $2
      AND tm.enabled = TRUE AND m.enabled = TRUE
      AND m.id = ANY($3::VARCHAR[])
  `, [teamId, providerId, modelIds]);
  return result.rows.length === modelIds.length;
}

async function replaceLibraryOrder(client, userId, scope, { teamId, providerId, orderedIds }) {
  if (scope === 'team') {
    await client.query('DELETE FROM user_model_library_team_orders WHERE user_id = $1', [userId]);
    for (let i = 0; i < orderedIds.length; i++) {
      await client.query(
        `INSERT INTO user_model_library_team_orders (user_id, team_id, sort_order, updated_at)
         VALUES ($1, $2, $3, CURRENT_TIMESTAMP)`,
        [userId, orderedIds[i], i]
      );
    }
    return;
  }

  if (scope === 'provider') {
    await client.query(
      'DELETE FROM user_model_library_provider_orders WHERE user_id = $1 AND team_id = $2',
      [userId, teamId]
    );
    for (let i = 0; i < orderedIds.length; i++) {
      await client.query(
        `INSERT INTO user_model_library_provider_orders (user_id, team_id, provider_id, sort_order, updated_at)
         VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)`,
        [userId, teamId, orderedIds[i], i]
      );
    }
    return;
  }

  if (scope === 'model') {
    await client.query(
      'DELETE FROM user_model_library_model_orders WHERE user_id = $1 AND team_id = $2 AND provider_id = $3',
      [userId, teamId, providerId]
    );
    for (let i = 0; i < orderedIds.length; i++) {
      await client.query(
        `INSERT INTO user_model_library_model_orders (user_id, team_id, provider_id, model_id, sort_order, updated_at)
         VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)`,
        [userId, teamId, providerId, orderedIds[i], i]
      );
    }
  }
}

async function validateLibraryProviderAccess(userId, teamId, providerId) {
  if (!await ensureUserTeamAccess(userId, teamId)) return false;
  const result = await pool.query(`
    SELECT 1
    FROM team_models tm
    JOIN models m ON tm.model_id = m.id
    WHERE tm.team_id = $1 AND m.provider = $2
      AND tm.enabled = TRUE AND m.enabled = TRUE
    LIMIT 1
  `, [teamId, providerId]);
  return result.rows.length > 0;
}

async function validateLibraryModelAccess(userId, teamId, providerId, modelId) {
  if (!await ensureUserTeamAccess(userId, teamId)) return false;
  const result = await pool.query(`
    SELECT 1
    FROM team_models tm
    JOIN models m ON tm.model_id = m.id
    WHERE tm.team_id = $1 AND m.provider = $2 AND m.id = $3
      AND tm.enabled = TRUE AND m.enabled = TRUE
    LIMIT 1
  `, [teamId, providerId, modelId]);
  return result.rows.length > 0;
}

module.exports = { pool, requireAuth, Logger, hasDuplicateIds, ensureUserTeamAccess, validateProviderOrder, validateModelOrder, replaceLibraryOrder, validateLibraryProviderAccess, validateLibraryModelAccess, mergeBillingRateQuotes };
