'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { installDelayedSendMessage } = require('./delayed-send-message.cjs');
const { OUTBOUND_METHODS, SEND_PAUSED_CODE, createOutboundSendGate } = require('./e2ee-send-gate.cjs');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function tick() {
  return new Promise(resolve => setImmediate(resolve));
}

test('wrapApi covers every documented FCA send alias and rejects blocked sends', async () => {
  const calls = [];
  const api = Object.fromEntries([...OUTBOUND_METHODS].map(name => [name, (...args) => {
    calls.push({ name, args });
    return Promise.resolve({ name });
  }]));
  const gate = createOutboundSendGate();
  assert.equal(gate.wrapApi(api), api);
  assert.equal(gate.wrapApi(api), api, 'wrapping the same API twice is idempotent');

  for (const name of OUTBOUND_METHODS) await api[name]('synthetic argument');
  assert.deepEqual(calls.map(call => call.name), [...OUTBOUND_METHODS]);

  gate.block();
  for (const name of OUTBOUND_METHODS) {
    await assert.rejects(api[name]('must be blocked'), error => error.code === SEND_PAUSED_CODE);
  }
  assert.equal(calls.length, OUTBOUND_METHODS.size, 'blocked methods never reach FCA');
});

test('blocked callback-based FCA sends report the guard error through their callback', async () => {
  const calls = [];
  const api = {
    sendMessage(...args) { calls.push(args); },
    setMessageReaction(...args) { calls.push(args); },
    sendTypingIndicator(...args) { calls.push(args); },
  };
  const gate = createOutboundSendGate();
  gate.wrapApi(api);
  gate.block();

  const callbackResults = [];
  assert.equal(api.sendMessage('message', 'thread', error => callbackResults.push(error.code)), undefined);
  assert.equal(api.setMessageReaction('👍', 'message-id', 'thread', error => callbackResults.push(error.code)), undefined);
  assert.equal(api.sendTypingIndicator('thread', true, error => callbackResults.push(error.code)), undefined);
  await tick();

  assert.deepEqual(callbackResults, [SEND_PAUSED_CODE, SEND_PAUSED_CODE, SEND_PAUSED_CODE]);
  assert.equal(calls.length, 0);
});

test('block drains already-running Promise and callback sends before the cycle continues', async () => {
  const callbackSend = { callback: null };
  const promiseSend = deferred();
  const calls = [];
  const api = {
    sendMessage(_message, _threadID, callback) {
      calls.push('callback-send-started');
      callbackSend.callback = callback;
    },
    sendMessageMqtt() {
      calls.push('promise-send-started');
      return promiseSend.promise;
    },
  };
  const gate = createOutboundSendGate();
  gate.wrapApi(api);

  api.sendMessage('before', 'thread', () => calls.push('callback-send-finished'));
  const pendingPromiseSend = api.sendMessageMqtt('before');
  gate.block();
  let drained = false;
  const drain = gate.drain().then(() => { drained = true; });
  await tick();
  assert.equal(drained, false);
  assert.equal(gate.inFlightCount, 2);

  await assert.rejects(api.sendMessageMqtt('after'), error => error.code === SEND_PAUSED_CODE);
  callbackSend.callback(null, { messageID: 'synthetic-id' });
  promiseSend.resolve({ messageID: 'synthetic-id-2' });
  await Promise.all([pendingPromiseSend, drain]);

  assert.equal(drained, true);
  assert.equal(gate.inFlightCount, 0);
  assert.ok(calls.includes('callback-send-finished'));
  assert.equal(calls.filter(value => value === 'promise-send-started').length, 1);
});

test('run blocks direct E2EE operations while initialized sends are released afterward', async () => {
  const gate = createOutboundSendGate();
  const calls = [];
  gate.block();
  await assert.rejects(gate.run(() => calls.push('blocked')), error => error.code === SEND_PAUSED_CODE);
  assert.deepEqual(calls, []);
  gate.release();
  await gate.run(async () => { calls.push('allowed'); });
  assert.deepEqual(calls, ['allowed']);
});

test('delayed-send wrapper cannot bypass the gate installed beneath it', async () => {
  let actualSendCount = 0;
  const api = {
    sendMessage(_message, _threadID, _callback) { actualSendCount += 1; return Promise.resolve({ messageID: 'synthetic' }); },
    sendTypingIndicator() { return Promise.resolve(); },
  };
  const gate = createOutboundSendGate();
  gate.wrapApi(api);
  installDelayedSendMessage(api, {
    typingDurationForText: () => 0,
    postTypingDelayMs: 0,
    sendTimeoutMs: 100,
  });
  gate.block();

  await assert.rejects(api.sendMessage('synthetic', 'thread'), error => error.code === SEND_PAUSED_CODE);
  assert.equal(actualSendCount, 0);
});

test('queued sends from before or during a cycle never escape after a later release', async () => {
  const calls = [];
  const api = {
    sendMessage(message) { calls.push(['send', message]); return Promise.resolve(); },
    sendTypingIndicator(_thread, active) { calls.push(['typing', active]); return Promise.resolve(); },
  };
  const gate = createOutboundSendGate();
  gate.wrapApi(api);
  installDelayedSendMessage(api, { sendGate: gate, typingDurationForText: () => 30, postTypingDelayMs: 0 });
  gate.wrapApi(api);
  const oldSend = api.sendMessage('before-cycle', 'thread');
  oldSend.catch(() => {});
  await tick();
  assert.equal(gate.inFlightCount, 1, 'delayed request is tracked from enqueue');
  gate.block();
  await assert.rejects(api.sendMessage('during-cycle', 'thread'), error => error.code === SEND_PAUSED_CODE);
  gate.release();
  await assert.rejects(oldSend, error => error.code === SEND_PAUSED_CODE);
  await gate.drain();
  assert.equal(gate.inFlightCount, 0);
  assert.deepEqual(calls, [['typing', true]], 'no old message or stale typing event crosses the cycle boundary');
  await api.sendMessage('fresh-authorized-send', 'thread');
  assert.ok(calls.some(([kind, message]) => kind === 'send' && message === 'fresh-authorized-send'));
});

test('drain waits for a queued send to be invalidated before initialization', async () => {
  const api = { sendMessage() { throw new Error('must not reach FCA'); } };
  const gate = createOutboundSendGate();
  gate.wrapApi(api);
  installDelayedSendMessage(api, { sendGate: gate, typingDurationForText: () => 20, postTypingDelayMs: 0 });
  gate.wrapApi(api);
  const pending = api.sendMessage('old', 'thread');
  pending.catch(() => {});
  await tick();
  gate.block();
  let drained = false;
  const drain = gate.drain().then(() => { drained = true; });
  await tick();
  assert.equal(drained, false);
  await assert.rejects(pending, error => error.code === SEND_PAUSED_CODE);
  await drain;
  assert.equal(drained, true);
});
