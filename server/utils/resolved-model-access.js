'use strict';

const modelResolutionJoins = allowUpstreamParameter => `
  LEFT JOIN models exact ON exact.id = requested.input AND exact.enabled = TRUE
  LEFT JOIN LATERAL (
    SELECT candidate.id FROM models candidate
     WHERE exact.id IS NULL AND candidate.alias = requested.input
       AND candidate.alias != '' AND candidate.enabled = TRUE
     ORDER BY candidate.id LIMIT 1
  ) alias_match ON TRUE
  LEFT JOIN LATERAL (
    SELECT candidate.id FROM models candidate
     WHERE ${allowUpstreamParameter}::boolean AND exact.id IS NULL AND alias_match.id IS NULL
       AND candidate.upstream_model_id = requested.input AND candidate.enabled = TRUE
     ORDER BY candidate.id LIMIT 1
  ) upstream_match ON TRUE
  JOIN models model ON model.id = COALESCE(exact.id, alias_match.id, upstream_match.id)`;

const AUTHORIZED_MODEL_RESOLUTION = `
  FROM unnest($1::text[]) WITH ORDINALITY AS requested(input, position)
  ${modelResolutionJoins('$3')}
  JOIN providers p ON p.id = model.provider AND p.enabled = TRUE
  WHERE EXISTS (
    SELECT 1 FROM team_models tm
    JOIN user_teams ut ON ut.team_id = tm.team_id AND ut.user_id = $2
    WHERE tm.model_id = model.id AND tm.enabled = TRUE
  )
  ORDER BY requested.position`;

async function resolveModelConfig(db, input, { allowUpstream = false } = {}) {
  const id = String(input || '').trim();
  if (!id) return null;
  const result = await db.query(
    `SELECT model.* FROM (VALUES ($1::text)) AS requested(input) ${modelResolutionJoins('$2')}`,
    [id, allowUpstream]
  );
  return result.rows[0] || null;
}

async function getAuthorizedModelMatches(db, userId, modelIds, { allowUpstream = false } = {}) {
  const inputs = [...new Set((modelIds || []).map(id => String(id || '').trim()).filter(Boolean))];
  if (!inputs.length || !userId) return new Map();
  const result = await db.query(
    `SELECT requested.input, (upstream_match.id IS NOT NULL) AS upstream_only ${AUTHORIZED_MODEL_RESOLUTION}`,
    [inputs, userId, allowUpstream]
  );
  return new Map(result.rows.map(row => [row.input, { upstreamOnly: row.upstream_only }]));
}

async function getAuthorizedModelInputs(db, userId, modelIds, options) {
  return new Set((await getAuthorizedModelMatches(db, userId, modelIds, options)).keys());
}

async function resolveAuthorizedModelConfig(db, userId, input, { allowUpstream = false } = {}) {
  const id = String(input || '').trim();
  if (!id || !userId) return null;
  const result = await db.query(
    `SELECT model.* ${AUTHORIZED_MODEL_RESOLUTION}`,
    [[id], userId, allowUpstream]
  );
  return result.rows[0] || null;
}

async function listAuthorizedModelIds(db, userId) {
  const result = await db.query(`SELECT DISTINCT m.id FROM models m
    JOIN providers p ON p.id = m.provider AND p.enabled = TRUE
    JOIN team_models tm ON tm.model_id = m.id AND tm.enabled = TRUE
    JOIN user_teams ut ON ut.team_id = tm.team_id AND ut.user_id = $1
    WHERE m.enabled = TRUE ORDER BY m.id`, [userId]);
  return result.rows.map(row => row.id);
}

module.exports = { resolveModelConfig, getAuthorizedModelMatches, getAuthorizedModelInputs, resolveAuthorizedModelConfig, listAuthorizedModelIds };
