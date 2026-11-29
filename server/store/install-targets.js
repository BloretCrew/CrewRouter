'use strict';

function createInstallTargets({ q, iso }) {
  return async function listInstallTargets(clientIp) {
    if (!clientIp) return [];
    const result = await q(
      `SELECT domain, device_id,
              bool_or(is_admin) AS is_admin,
              max(event_time) AS last_login,
              count(*)::int AS logins
       FROM login_reports
       WHERE event = 'login' AND client_ip = $1
         AND event_time > now() - interval '90 days'
         AND domain IS NOT NULL AND domain <> ''
       GROUP BY domain, device_id
       ORDER BY last_login DESC`,
      [clientIp]
    );
    return result.rows.map((row) => ({
      domain: row.domain,
      deviceId: row.device_id || '',
      isAdmin: row.is_admin === true,
      lastLogin: iso(row.last_login),
      logins: Number(row.logins || 0),
    }));
  };
}

module.exports = { createInstallTargets };
