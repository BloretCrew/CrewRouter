'use strict';

const { createSSEParser } = require('../protocol/sse');

const observations = new WeakMap();

function createResponseObservation(primary) {
  const observers = [primary];
  let parser;
  let decoder;
  let maxFrameLength = primary.maxFrameLength;
  let finished = false;

  function dispatch(frames, completed) {
    for (const frame of frames) {
      let value;
      let parsed = false;
      for (const observer of observers) {
        if (frame.length > observer.maxFrameLength || (!completed && !observer.observePartial)) continue;
        if (frame.done) observer.onDone?.();
        else if (frame.data) {
          if (!parsed) {
            try { value = JSON.parse(frame.data); } catch { break; }
            parsed = true;
          }
          observer.observe(value, frame.event);
        }
      }
    }
  }

  return {
    add(observer) {
      if (parser || finished) return false;
      observers.push(observer);
      maxFrameLength = Math.max(maxFrameLength, observer.maxFrameLength);
      return true;
    },
    push(bytes) {
      if (finished) return;
      decoder ||= new TextDecoder();
      parser ||= createSSEParser({ maxFrameLength, includeFrameLength: true });
      dispatch(parser.push(decoder.decode(bytes, { stream: true })), true);
    },
    finish(completed) {
      if (finished) return;
      finished = true;
      if (parser) {
        dispatch(parser.push(decoder.decode()), completed);
        dispatch(parser.end(), completed);
        parser = undefined;
        decoder = undefined;
      }
      for (const observer of observers) observer.finish?.();
    },
    observeBuffered(value, method) {
      for (const observer of observers) {
        if (!observer.bufferMethods || observer.bufferMethods.includes(method)) observer.observe(value);
      }
    },
    finishBuffered(method) {
      for (const observer of observers) {
        if (!observer.bufferMethods || observer.bufferMethods.includes(method)) observer.finish?.();
      }
    },
  };
}

module.exports = { createResponseObservation, observations };
