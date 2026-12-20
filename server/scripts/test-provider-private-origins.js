'use strict';

const assert = require('node:assert/strict');
const dns = require('node:dns').promises;
const validator = require('../utils/url-validator');

(async () => {
  const previous = process.env.CR_PROVIDER_PRIVATE_ORIGINS;
  const lookup = dns.lookup;
  try {
    process.env.CR_PROVIDER_PRIVATE_ORIGINS = 'http://100.64.0.7:3425,https://llm.example.internal:443';
    assert.equal((await validator.validateProviderUrl('http://100.64.0.7:3425/v1/models')).ok, true);
    assert.equal((await validator.validateProviderUrl('http://100.64.0.7:3426/v1/models')).ok, false);
    assert.equal((await validator.validateProviderUrl('https://100.64.0.7:3425/v1/models')).ok, false);
    assert.equal((await validator.validateProviderUrl('http://192.168.1.10:3425/v1/models')).ok, false);
    for (const invalid of [
      'http://100.64.0.7:3425/path', 'http://user@100.64.0.7:3425',
      'http://user:pass@100.64.0.7:3425', 'http://*.example.internal:3425',
      '100.64.0.7/32', 'http://100.64.0.7:3425,https://x.example/path'
    ]) assert.equal(validator.normalizeAllowlistOrigin(invalid), '', `should reject ${invalid}`);

    dns.lookup = async hostname => hostname === 'llm.example.internal'
      ? [{ address: '192.168.22.4', family: 4 }]
      : lookup(hostname, { all: true, verbatim: true });
    assert.equal((await validator.validateProviderUrl('https://llm.example.internal:443/v1/models')).ok, true);
    assert.equal((await validator.validateProviderUrl('https://other.example.internal/v1/models')).ok, false);
    console.log('provider private origins tests passed');
  } finally {
    dns.lookup = lookup;
    if (previous === undefined) delete process.env.CR_PROVIDER_PRIVATE_ORIGINS;
    else process.env.CR_PROVIDER_PRIVATE_ORIGINS = previous;
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
