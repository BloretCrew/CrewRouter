'use strict';

const { decryptSecret } = require('./secret-crypto');

const ROOT_PROVIDER = 'SELECT * FROM providers WHERE id = $1 AND enabled = TRUE';
const PROVIDER_GROUP = `WITH root AS (${ROOT_PROVIDER})
  SELECT * FROM root
  UNION ALL
  SELECT peer.* FROM root JOIN providers peer ON peer.grp = root.grp AND peer.id <> root.id
   WHERE root.grp <> '' AND peer.enabled = TRUE
  ORDER BY id`;

async function readProviderCandidates(db, providerId, { selectGroup = true, decryptApiKey = true } = {}) {
  const { rows } = await db.query(selectGroup ? PROVIDER_GROUP : ROOT_PROVIDER, [providerId]);
  const rootIndex = rows.findIndex(row => row.id === providerId);
  if (rootIndex === -1) return null;
  const candidates = decryptApiKey ? rows.map(row => ({ ...row, api_key: decryptSecret(row.api_key) })) : rows;
  return { provider: candidates[rootIndex], candidates };
}

module.exports = { readProviderCandidates };
