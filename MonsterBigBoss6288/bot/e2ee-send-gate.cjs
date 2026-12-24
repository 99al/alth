'use strict';

const OUTBOUND_METHODS = new Set([
  'sendMessage',
  'sendMessageMqtt',
  'sendTypingIndicator',
  'setMessageReaction',
  'setMessageReactionMqtt',
]);
const SEND_PAUSED_CODE = 'BOT2_E2EE_SEND_PAUSED';
const apiGates = new WeakMap();

function createSendError() {
  const error = new Error(SEND_PAUSED_CODE);
  error.code = SEND_PAUSED_CODE;
  return error;
}

function createOutboundSendGate() {
  let blocked = false;
  let epoch = 0;
  const inFlight = new Set();

  function beginTrackedOperation() {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    inFlight.add(pending);
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      inFlight.delete(pending);
      finish();
    };
  }

  function rejectBlocked(args = []) {
    const error = createSendError();
    const callback = [...args].reverse().find(value => typeof value === 'function');
    if (callback) {
      queueMicrotask(() => {
        try { callback(error); } catch {}
      });
      return undefined;
    }
    const rejected = Promise.reject(error);
    rejected.catch(() => {});
    return rejected;
  }

  function trackResult(result, finish) {
    if (result && typeof result.then === 'function') {
      const tracked = Promise.resolve(result).then(
        value => { finish(); return value; },
        error => { finish(); throw error; },
      );
      tracked.catch(() => {});
      return tracked;
    }
    finish();
    return result;
  }

  function invokeApiSend(target, original, args) {
    if (blocked) return rejectBlocked(args);
    const finish = beginTrackedOperation();
    const callbackIndexes = [];
    const wrappedArgs = args.map((value, index) => {
      if (typeof value !== 'function') return value;
      callbackIndexes.push(index);
      return function (...callbackArgs) {
        finish();
        return value.apply(this, callbackArgs);
      };
    });

    let result;
    try {
      result = original.apply(target, wrappedArgs);
    } catch (error) {
      finish();
      throw error;
    }

    if (result && typeof result.then === 'function') return trackResult(result, finish);
    if (callbackIndexes.length > 0) return result;
    finish();
    return result;
  }

  function wrapApi(api) {
    if (!api || typeof api !== 'object') throw new TypeError('A Messenger API object is required');

    const previous = [];
    try {
      for (const methodName of OUTBOUND_METHODS) {
        const original = api[methodName];
        if (typeof original !== 'function' || original.__bot2E2eeSendGate === true) continue;
        const wrapped = function (...args) {
          return invokeApiSend(api, original, args);
        };
        Object.defineProperty(wrapped, 'length', { value: original.length });
        Object.defineProperty(wrapped, '__bot2E2eeSendGate', { value: true });
        api[methodName] = wrapped;
        if (api[methodName] !== wrapped) throw new Error('SEND_GUARD_INSTALL_FAILED');
        previous.push({ methodName, original });
      }
      apiGates.set(api, gate);
      return api;
    } catch {
      for (const { methodName, original } of previous.reverse()) {
        try { api[methodName] = original; } catch {}
      }
      throw new Error('SEND_GUARD_INSTALL_FAILED');
    }
  }

  function block() {
    epoch += 1;
    blocked = true;
    return true;
  }

  async function drain() {
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
    return true;
  }

  function release() {
    blocked = false;
    return true;
  }

  function run(operation) {
    if (typeof operation !== 'function') throw new TypeError('A send operation is required');
    if (blocked) return rejectBlocked();
    const finish = beginTrackedOperation();
    let result;
    try {
      if (blocked) return trackResult(Promise.reject(createSendError()), finish);
      result = operation();
    } catch (error) {
      finish();
      throw error;
    }
    return trackResult(result, finish);
  }

  function assertAllowed() {
    if (blocked) throw createSendError();
    return true;
  }

  function captureTicket() {
    assertAllowed();
    return epoch;
  }

  function assertTicket(ticket) {
    if (blocked || ticket !== epoch) throw createSendError();
    return true;
  }

  const gate = Object.freeze({
    wrapApi,
    block,
    drain,
    release,
    run,
    assertAllowed,
    captureTicket,
    assertTicket,
    get isBlocked() { return blocked; },
    get inFlightCount() { return inFlight.size; },
  });
  return gate;
}

function associateOutboundSendGate(api, gate) {
  if (!api || typeof api !== 'object' || !gate || typeof gate.run !== 'function') {
    throw new TypeError('An API object and outbound gate are required');
  }
  apiGates.set(api, gate);
}

module.exports = {
  OUTBOUND_METHODS, SEND_PAUSED_CODE, createOutboundSendGate, associateOutboundSendGate,
  getOutboundSendGate: api => apiGates.get(api),
};
