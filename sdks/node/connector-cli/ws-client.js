// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export class WebSocketConnectError extends Error {
  constructor(message, statusCode) {
    super(message);
    this.name = "WebSocketConnectError";
    this.statusCode = statusCode;
  }
}

function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  const mask = randomBytes(4);
  let headerLen = 2 + 4;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;

  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }
  mask.copy(frame, offset);
  offset += 4;
  for (let i = 0; i < len; i++) {
    frame[offset + i] = payloadBuf[i] ^ mask[i & 3];
  }
  return frame;
}

/**
 * Opens an outbound WebSocket connection passing `Authorization: Bearer <token>`
 * exclusively in the HTTP upgrade header. Returns a ConnectorTransport.
 */
export function connectWebSocket(wsUrl, { token, rejectUnauthorized = true, timeoutMs = 15_000 } = {}) {
  const url = new URL(wsUrl);
  if (url.search || url.hash || url.username || url.password) {
    return Promise.reject(new Error("WebSocket URL must not contain credentials, query, or fragment"));
  }
  const isTls = url.protocol === "wss:";
  const isLoopbackPlain = url.protocol === "ws:"
    && (url.hostname === "127.0.0.1" || url.hostname === "::1" || url.hostname === "[::1]");
  if (!isTls && !isLoopbackPlain) {
    return Promise.reject(new Error("WebSocket URL must use wss://"));
  }
  if (typeof token !== "string" || token.length === 0) {
    return Promise.reject(new Error("Connector token is required"));
  }

  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString("base64");
    const expectedAccept = createHash("sha1").update(key + WS_GUID).digest("base64");
    const requestFn = isTls ? httpsRequest : httpRequest;
    const httpUrl = new URL(url.toString());
    httpUrl.protocol = isTls ? "https:" : "http:";

    const req = requestFn(httpUrl, {
      method: "GET",
      rejectUnauthorized,
      timeout: timeoutMs,
      headers: {
        authorization: `Bearer ${token}`,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": key,
      },
    });

    let settled = false;
    const failConnect = err => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(err);
    };

    req.on("timeout", () => failConnect(new WebSocketConnectError("WebSocket upgrade timed out")));
    req.on("error", err => failConnect(new WebSocketConnectError(err.message)));

    req.on("response", res => {
      res.resume();
      failConnect(new WebSocketConnectError(
        `WebSocket upgrade rejected with HTTP ${res.statusCode}`,
        res.statusCode,
      ));
    });

    req.on("upgrade", (res, socket, head) => {
      if (res.headers["sec-websocket-accept"] !== expectedAccept) {
        socket.destroy();
        failConnect(new WebSocketConnectError("Invalid Sec-WebSocket-Accept header"));
        return;
      }
      settled = true;

      const messageHandlers = new Set();
      const closeHandlers = new Set();
      let closed = false;
      let buffer = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
      let fragOpcode = null;
      let fragChunks = [];

      const emitClose = reason => {
        if (closed) return;
        closed = true;
        for (const h of closeHandlers) {
          try { h(reason); } catch {}
        }
      };

      const processBuffer = () => {
        while (buffer.length >= 2) {
          const b0 = buffer[0];
          const b1 = buffer[1];
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let payloadLen = b1 & 0x7f;
          let offset = 2;

          if (payloadLen === 126) {
            if (buffer.length < 4) return;
            payloadLen = buffer.readUInt16BE(2);
            offset = 4;
          } else if (payloadLen === 127) {
            if (buffer.length < 10) return;
            const big = buffer.readBigUInt64BE(2);
            if (big > BigInt(16 * 1024 * 1024)) {
              socket.destroy();
              emitClose({ code: 1009, reason: "Frame too large" });
              return;
            }
            payloadLen = Number(big);
            offset = 10;
          }

          const maskLen = masked ? 4 : 0;
          if (buffer.length < offset + maskLen + payloadLen) return;

          let payload = buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
          if (masked) {
            const mask = buffer.subarray(offset, offset + 4);
            payload = Buffer.from(payload);
            for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
          }
          buffer = buffer.subarray(offset + maskLen + payloadLen);

          if (opcode === 0x8) {
            const closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
            const closeReason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
            try { socket.write(encodeFrame(0x8, Buffer.alloc(0))); } catch {}
            socket.end();
            emitClose({ code: closeCode, reason: closeReason });
            return;
          }
          if (opcode === 0x9) {
            try { socket.write(encodeFrame(0xA, payload)); } catch {}
            continue;
          }
          if (opcode === 0xA) {
            continue;
          }

          if (opcode === 0x0) {
            if (fragOpcode === null) continue;
            fragChunks.push(payload);
            if (!fin) continue;
            payload = Buffer.concat(fragChunks);
            fragOpcode = null;
            fragChunks = [];
          } else if (!fin) {
            fragOpcode = opcode;
            fragChunks = [payload];
            continue;
          }

          const text = payload.toString("utf8");
          let parsed;
          try {
            parsed = JSON.parse(text);
          } catch {
            continue;
          }
          for (const h of messageHandlers) {
            try { h(parsed); } catch {}
          }
        }
      };

      socket.on("data", chunk => {
        buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
        processBuffer();
      });
      socket.on("close", () => emitClose({ code: 1006, reason: "Socket closed" }));
      socket.on("error", err => emitClose({ code: 1006, reason: err?.message || "Socket error" }));

      if (buffer.length > 0) processBuffer();

      resolve({
        send(message) {
          if (closed) throw new Error("WebSocket is closed");
          const data = Buffer.from(JSON.stringify(message), "utf8");
          socket.write(encodeFrame(0x1, data));
        },
        onMessage(handler) {
          messageHandlers.add(handler);
          return () => messageHandlers.delete(handler);
        },
        onClose(handler) {
          closeHandlers.add(handler);
          return () => closeHandlers.delete(handler);
        },
        close() {
          if (closed) return;
          closed = true;
          try { socket.write(encodeFrame(0x8, Buffer.alloc(0))); } catch {}
          socket.end();
          setTimeout(() => socket.destroy(), 150).unref();
        },
      });
    });

    req.end();
  });
}
