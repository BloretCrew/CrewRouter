'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getRequestMetrics,
  markActiveToken,
} = require('../utils/request-metrics');

function withClock(fn) {
  const original = Date.now;
  let current = 10_000;
  Date.now = () => current;
  try {
    return fn({
      set(value) { current = value; },
      now() { return current; },
    });
  } finally {
    Date.now = original;
  }
}

function begin(req, providerId) {
  return getRequestMetrics(req).beginAttempt({ stream: true, model: 'model', providerId });
}

function finish(attempt, tokens, reasoning = 0) {
  return attempt.finish({ promptTokens: 50, completionTokens: tokens, reasoningTokens: reasoning, completed: true });
}

test('Chat, Messages, Responses and Gemini event patterns feed one shared metric state', () => {
  withClock(clock => {
    const scenario = providerId => {
      const start = clock.now();
      const req = { _requestStartedAt: start, _upstreamAttemptContext: {} };
      const attempt = begin(req, providerId);
      return { req, attempt, at: offset => clock.set(start + offset) };
    };

    // Chat: visible content only, with a late usage-only chunk that does not add a token.
    let { req, attempt, at } = scenario('p-chat');
    at(200); markActiveToken(req, 'content', 80);
    at(500); markActiveToken(req, 'content', 220);
    at(1200); attempt.captureHeaders({ 'x-request-id': 'usage-only' });
    at(1400);
    let snapshot = finish(attempt, 120);
    assert.equal(snapshot.firstTextMs, 200);
    assert.equal(snapshot.generationMs, 300);
    assert.equal(snapshot.decodeEligible, true);
    assert.equal(snapshot.decodeTokens, 120);
    assert.equal(snapshot.decodeMs, 300);

    // Messages: visible reasoning starts the window, first text starts the content flow.
    ({ req, attempt, at } = scenario('p-messages'));
    at(200); markActiveToken(req, 'reasoning', 40);
    at(500); markActiveToken(req, 'content', 100);
    at(800); markActiveToken(req, 'content', 300);
    at(1200); markActiveToken(req, 'content', 100);
    at(1400);
    snapshot = finish(attempt, 150, 30);
    assert.equal(snapshot.firstReasoningMs, 200);
    assert.equal(snapshot.firstTextMs, 500);
    assert.equal(snapshot.generationMs, 1000);
    assert.equal(snapshot.flowMs, 875);
    assert.equal(snapshot.decodeEligible, true);
    assert.equal(snapshot.decodeTokens, 150);
    assert.equal(snapshot.decodeMs, 1000);

    // Responses: a tool-only reply has a first token and speed but no first text.
    ({ req, attempt, at } = scenario('p-responses'));
    at(200); markActiveToken(req, 'tool');
    at(1200); markActiveToken(req, 'tool');
    at(1300);
    snapshot = finish(attempt, 120);
    assert.equal(snapshot.firstTextMs, null);
    assert.equal(snapshot.ttftMs, 200);
    assert.equal(snapshot.decodeEligible, true);
    assert.equal(snapshot.decodeTokens, 120);
    assert.equal(snapshot.decodeMs, 1000);

    // Gemini bridge: usage arrives after the final content chunk; timing ends at the chunk.
    ({ req, attempt, at } = scenario('p-gemini'));
    at(200); markActiveToken(req, 'content', 100);
    at(700); markActiveToken(req, 'content', 400);
    at(1500); attempt.captureHeaders({ 'x-request-id': 'gemini-usage' });
    at(1900);
    snapshot = finish(attempt, 120);
    assert.equal(snapshot.generationMs, 500);
    assert.equal(snapshot.e2eMs, 1900);
    assert.equal(snapshot.flowMs, 625);
    assert.equal(snapshot.decodeEligible, true);

    // Hidden reasoning: answer-only tokens from first text, no reasoning start exposed.
    ({ req, attempt, at } = scenario('p-hidden'));
    at(800); markActiveToken(req, 'content', 100);
    at(1100); markActiveToken(req, 'content', 300);
    at(1300);
    snapshot = finish(attempt, 150, 30);
    assert.equal(snapshot.firstReasoningMs, null);
    assert.equal(snapshot.decodeEligible, true);
    assert.equal(snapshot.decodeTokens, 120);
    assert.equal(snapshot.decodeMs, 300);
  });
});
