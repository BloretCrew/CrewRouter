// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

import { once } from "node:events";
import { createServer } from "node:http";

/** Minimal OpenAI-compatible SSE server so daemon-backed tests need no network. */
export async function startFakeModelServer(t) {
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) {
      // Drain the request body before replying.
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end([
      'data: {"choices":[{"index":0,"delta":{"content":"scripted reply"},"finish_reason":null}]}',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}',
      "data: [DONE]",
      "",
    ].join("\n\n"));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t?.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/v1`;
}

export function modelEnv(baseUrl) {
  return {
    BLORA_PROVIDER: "openai",
    BLORA_API_BASE: baseUrl,
    BLORA_API_KEY: "sdk-test-key",
    BLORA_MODEL: "sdk-test-model",
  };
}
