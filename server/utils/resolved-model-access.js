'use strict';

const AUTHORIZED_MODEL_RESOLUTION = `
  FROM unnest($1::text[]) WITH ORDINALITY AS requested(input, position)
  LEFT JOIN models exact ON exact.id = requested.input AND exact.enabled = TRUE
  LEFT JOIN LATERAL (
    SELECT candidate.id FROM models candidate
     WHERE exact.id IS NULL AND candidate.alias = requested.input
       AND candidate.alias != '' AND candidate.enabled = TRUE
     ORDER BY candidate.id LIMIT 1
  ) alias_match ON TRUE
  LEFT JOIN LATERAL (
    SELECT candidate.id FROM models candidate
     WHERE $3::boolean AND exact.id IS NULL AND alias_match.id IS NULL
       AND candidate.upstream_model_id = requested.input AND candidate.enabled = TRUE
     ORDER BY candidate.id LIMIT 1
  ) upstream_match ON TRUE
  JOIN models model ON model.id = COALESCE(exact.id, alias_match.id, upstream_match.id)
  JOIN providers p ON p.id = model.provider AND p.enabled = TRUE
  WHERE EXISTS (
    SELECT 1 FROM team_models tm
    JOIN user_teams ut ON ut.team_id = tm.team_id AND ut.user_id = $2
    WHERE tm.model_id = model.id AND tm.enabled = TRUE
  )
  ORDER BY requested.position`;

// Resolve globally first, then authorize that exact local row. Searching only
// authorized aliases can borrow access from a different model with the same name.
async function resolveModelConfig(db, input, { allowUpstream = false } = {}) {
  const id = String(input || '').trim();
  if (!id) return null;
  const exact = await db.query('SELECT * FROM models WHERE id = $1 AND enabled = TRUE', [id]);
  if (exact.rows[0]) return exact.rows[0];
  const alias = await db.query("SELECT * FROM models WHERE alias = $1 AND alias != '' AND enabled = TRUE ORDER BY id LIMIT 1", [id]);
  if (alias.rows[0]) return alias.rows[0];
  if (!allowUpstream) return null;
  const upstream = await db.query('SELECT * FROM models WHERE upstream_model_id = $1 AND enabled = TRUE ORDER BY id LIMIT 1', [id]);
  return upstream.rows[0] || null;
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

module.exports = { resolveModelConfig, getAuthorizedModelMatches, getAuthorizedModelInputs, resolveAuthorizedModelConfig };
