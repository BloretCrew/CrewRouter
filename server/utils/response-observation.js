'use strict';

const { createSSEFrameReader } = require('../protocol/sse');

const observations = new WeakMap();
const bufferedMethods = new Set(['json', 'text', 'arrayBuffer', 'bytes', 'blob', 'formData']);
const streamMethods = new Set(['pipeTo', 'pipeThrough', 'values', 'tee', Symbol.asyncIterator]);

function boundProperty(target, property) {
  const value = Reflect.get(target, property, target);
  return typeof value === 'function' ? value.bind(target) : value;
}

function createResponseObservation(primary) {
  const observers = [primary];
  let parser;
  let decoder;
  let unconditionalFrameLimit = primary.isActive ? null : primary.maxFrameLength;
  const conditionalObservers = primary.isActive ? [primary] : [];
  let started = false;
  let finished = false;
  let completed = true;

  function activeFrameLimit() {
    let limit = unconditionalFrameLimit;
    for (const observer of conditionalObservers) {
      if (limit !== null && observer.maxFrameLength <= limit) continue;
      if (observer.isActive() !== false) limit = observer.maxFrameLength;
    }
    return limit;
  }

  function dispatch(frame) {
    let value;
    let parsed = false;
    for (const observer of observers) {
      if (frame.length > observer.maxFrameLength || (!completed && !observer.observePartial) || observer.isActive?.() === false) continue;
      if (frame.done) observer.onDone?.();
      else if (frame.data) {
        if (!parsed) {
          try { value = JSON.parse(frame.data); } catch { break; }
          parsed = true;
        }
        observer.observe(value, frame.event);
      }
    }
    if (!conditionalObservers.length) return;
    const limit = activeFrameLimit();
    if (limit === null) return false;
    parser.setMaxFrameLength(limit);
  }

  return {
    add(observer) {
      if (started || finished) return false;
      observers.push(observer);
      if (observer.isActive) conditionalObservers.push(observer);
      else unconditionalFrameLimit = Math.max(unconditionalFrameLimit ?? 0, observer.maxFrameLength);
      return true;
    },
    push(chunk) {
      if (finished) return;
      const maxFrameLength = activeFrameLimit();
      if (maxFrameLength === null) {
        parser = undefined;
        decoder = undefined;
        return;
      }
      started = true;
      if (parser) parser.setMaxFrameLength(maxFrameLength);
      else parser = createSSEFrameReader(dispatch, { maxFrameLength, includeFrameLength: true });
      if (typeof chunk !== 'string') decoder ||= new TextDecoder();
      const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      parser.push(text);
      if (activeFrameLimit() === null) {
        parser = undefined;
        decoder = undefined;
      }
    },
    finish(streamCompleted) {
      if (finished) return;
      finished = true;
      completed = streamCompleted;
      if (parser) {
        if (decoder) parser.push(decoder.decode());
        parser.end();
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
    observesBuffered(method) {
      return observers.some(observer => !observer.bufferMethods || observer.bufferMethods.includes(method));
    },
    finishBuffered(method) {
      for (const observer of observers) {
        if (!observer.bufferMethods || observer.bufferMethods.includes(method)) observer.finish?.();
      }
    },
  };
}

function wrapObservedResponse(response, observation, { onEnd, onError, onCancel, onCancelStart, metadata } = {}) {
  let streamTerminal = false;
  function finishStream(completed) {
    if (streamTerminal) return false;
    streamTerminal = true;
    observation.finish(completed);
    return true;
  }
  const cancel = async operation => {
    if (streamTerminal) return operation();
    onCancelStart?.();
    finishStream(false);
    try { return await operation(); } finally { if (onCancel) await onCancel(); }
  };
  const wrapReader = reader => {
    let released = false;
    const read = async (...args) => {
      try {
        const result = await reader.read(...args);
        if (result.done) {
          if (finishStream(true) && onEnd) await onEnd();
        } else observation.push(result.value);
        return result;
      } catch (error) {
        if (!released && finishStream(false) && onError) await onError(error);
        throw error;
      }
    };
    const cancelReader = (...args) => released ? reader.cancel(...args) : cancel(() => reader.cancel(...args));
    const releaseLock = () => {
      reader.releaseLock();
      released = true;
    };
    return new Proxy(reader, {
      get(target, property) {
        if (property === 'read') return read;
        if (property === 'cancel') return cancelReader;
        if (property === 'releaseLock' && typeof target.releaseLock === 'function') return releaseLock;
        return boundProperty(target, property);
      },
    });
  };

  const rawBody = response.body;
  let adaptedBody;
  function lazyBody() {
    if (adaptedBody) return adaptedBody;
    let reader;
    let cancelling = false;
    function releaseReader() {
      reader?.releaseLock();
      reader = undefined;
    }
    adaptedBody = new ReadableStream({
      async pull(controller) {
        try {
          reader ||= wrapReader(rawBody.getReader());
          const result = await reader.read();
          if (cancelling) return;
          if (result.done) {
            controller.close();
            releaseReader();
          } else controller.enqueue(result.value);
        } catch (error) {
          if (cancelling) return;
          controller.error(error);
          releaseReader();
        }
      },
      async cancel(reason) {
        cancelling = true;
        reader ||= wrapReader(rawBody.getReader());
        try { await reader.cancel(reason); } finally { releaseReader(); }
      },
    }, { highWaterMark: 0 });
    return adaptedBody;
  }

  const body = rawBody && new Proxy(rawBody, {
    get(target, property) {
      if (streamMethods.has(property)) return (...args) => {
        const stream = !adaptedBody && target.locked ? target : lazyBody();
        return stream[property](...args);
      };
      if (property === 'locked' && adaptedBody) return adaptedBody.locked;
      if (property === 'getReader') return (...args) => adaptedBody ? adaptedBody.getReader(...args) : wrapReader(target.getReader(...args));
      if (property === 'cancel') return (...args) => {
        const stream = adaptedBody || target;
        return stream.locked || adaptedBody ? stream.cancel(...args) : cancel(() => stream.cancel(...args));
      };
      return boundProperty(target, property);
    },
  });

  const wrapped = new Proxy(response, {
    get(target, property) {
      if (metadata && Object.hasOwn(metadata, property)) return metadata[property];
      if (property === 'body') return body;
      if (bufferedMethods.has(property) && typeof target[property] === 'function') return async (...args) => {
        if (target.bodyUsed || rawBody?.locked) return target[property](...args);
        if (adaptedBody?.locked) throw new TypeError('Response body is locked');
        try {
          const value = await target[property](...args);
          if (property !== 'formData' && observation.observesBuffered(property)) {
            let parsed = value;
            if (property !== 'json') {
              let text = value;
              if (property === 'arrayBuffer' || property === 'bytes') text = new TextDecoder().decode(value);
              if (property === 'blob') text = await value.text();
              try { parsed = JSON.parse(text); } catch { parsed = undefined; }
            }
            observation.observeBuffered(parsed, property);
          }
          if (onEnd) await onEnd();
          return value;
        } catch (error) {
          if (onError) await onError(error, property);
          throw error;
        } finally { observation.finishBuffered(property); }
      };
      return boundProperty(target, property);
    },
  });
  observations.set(wrapped, observation);
  return wrapped;
}

function observeResponse(response, observer) {
  if (observations.get(response)?.add(observer)) return response;
  return wrapObservedResponse(response, createResponseObservation(observer));
}

module.exports = { createResponseObservation, observeResponse, wrapObservedResponse };
