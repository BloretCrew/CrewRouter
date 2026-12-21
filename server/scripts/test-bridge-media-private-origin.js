'use strict';

const assert = require('node:assert/strict');
const validator = require('../utils/url-validator');
const bridge = require('../gateway/bridge-proxy');

(async () => {
  const previous = process.env.CR_PROVIDER_PRIVATE_ORIGINS;
  try {
    process.env.CR_PROVIDER_PRIVATE_ORIGINS = 'http://100.64.0.7:3425';
    validator.setProviderPrivateOrigins(process.env.CR_PROVIDER_PRIVATE_ORIGINS);

    const calls = [];
    const ir = { messages: [{ blocks: [{ type: 'media', uri: 'http://100.64.0.7:3425/image.png' }] }] };
    await bridge.materializeMedia(ir, { format: 'openai' }, {
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return new Response(Buffer.from('image-bytes'), {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-length': '11' }
        });
      }
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://100.64.0.7:3425/image.png');
    assert.equal(ir.messages[0].blocks[0].data, Buffer.from('image-bytes').toString('base64'));

    await assert.rejects(
      bridge.materializeMedia({ messages: [{ blocks: [{ type: 'media', uri: 'http://100.64.0.7:3426/image.png' }] }] }, { format: 'openai' }, {
        fetchImpl: async () => { throw new Error('fetch must not run for an unlisted origin'); }
      }),
      /不允许请求内网地址/
    );
    console.log('bridge media private origin tests passed');
  } finally {
    validator.setProviderPrivateOrigins(previous || '');
    if (previous === undefined) delete process.env.CR_PROVIDER_PRIVATE_ORIGINS;
    else process.env.CR_PROVIDER_PRIVATE_ORIGINS = previous;
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
