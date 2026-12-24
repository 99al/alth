'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  DEFAULT_DEVICE_STORE_PATH,
  createE2eeIntegration,
  createInboundMessageDeduper,
  mapE2eeTextMessage,
  safeE2eeErrorClass,
  safeLoadFBClient,
} = require('./e2ee-integration.cjs');
const { createOutboundSendGate, getOutboundSendGate, SEND_PAUSED_CODE } = require('./e2ee-send-gate.cjs');

function createFakeClientFactory(calls, overrides = {}) {
  let client;
  const factory = options => {
    calls.options = options;
    client = {
      listeners: new Map(),
      onEvent(name, callback) {
        this.listeners.set(name, callback);
      },
      async connect() {
        calls.connect = (calls.connect || 0) + 1;
        if (overrides.connect) return overrides.connect();
        return { userId: 'bot-user-123' };
      },
      async connectE2EE(deviceStorePath, userId) {
        calls.connectE2EE = { deviceStorePath, userId };
        if (overrides.connectE2EE) return overrides.connectE2EE(deviceStorePath, userId);
      },
      async sendMessage(input) {
        calls.e2eeMessages.push(input);
        if (overrides.sendMessage) return overrides.sendMessage(input);
        return { messageId: 'synthetic-e2ee-message-id' };
      },
      async sendReaction(input) {
        calls.e2eeReactions.push(input);
        if (overrides.sendReaction) return overrides.sendReaction(input);
      },
      async sendTyping(input) {
        calls.e2eeTyping.push(input);
        if (overrides.sendTyping) return overrides.sendTyping(input);
      },
      async disconnect() {
        calls.disconnects = (calls.disconnects || 0) + 1;
        options.fcaApi.stopListenMqtt?.();
        if (overrides.disconnect) return overrides.disconnect();
      },
    };
    return client;
  };
  factory.getClient = () => client;
  return factory;
}

function createCalls() {
  return { e2eeMessages: [], e2eeReactions: [], e2eeTyping: [], fcaMessages: [], fcaReactions: [], fcaTyping: [], fcaStops: 0 };
}

function createFcaApi(calls) {
  return {
    getCurrentUserID() { return 'bot-user-123'; },
    getAppState() { return []; },
    sendMessage(...args) { calls.fcaMessages.push(args); return Promise.resolve({ messageID: 'plain-id' }); },
    setMessageReaction(...args) { calls.fcaReactions.push(args); },
    sendTypingIndicator(...args) { calls.fcaTyping.push(args); },
    stopListenMqtt() { calls.fcaStops += 1; },
  };
}

const textEvent = Object.freeze({
  id: 'e2ee-message-123',
  threadId: 'group-123',
  senderId: 'user-456',
  senderJid: 'user-456.7@msgr',
  isGroup: true,
  kind: 'text',
  text: 'synthetic command',
  timestampMs: 123456789,
});

test('default DeviceStore is a single file under /data and text mapper ignores non-text events', () => {
  assert.equal(DEFAULT_DEVICE_STORE_PATH, '/data/alth-e2ee-device-store.json');
  assert.equal(mapE2eeTextMessage({ ...textEvent, kind: 'image' }), null);
  assert.deepEqual(mapE2eeTextMessage(textEvent), {
    type: 'message',
    body: 'synthetic command',
    threadID: 'group-123',
    senderID: 'user-456',
    messageID: 'e2ee-message-123',
    isGroup: true,
    senderJid: 'user-456.7@msgr',
    timestamp: 123456789,
    e2ee: true,
  });
});

test('FBClient is required with debug logging disabled, and the environment is restored', () => {
  const previousDebug = process.env.DEBUG;
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.DEBUG = 'synthetic-debug';
  process.env.NODE_ENV = 'development';
  let envDuringRequire;
  try {
    class FakeFBClient {}
    assert.equal(safeLoadFBClient((moduleName) => {
      envDuringRequire = { moduleName, debug: process.env.DEBUG, nodeEnv: process.env.NODE_ENV };
      return { FBClient: FakeFBClient };
    }), FakeFBClient);
    assert.deepEqual(envDuringRequire, {
      moduleName: 'fb-messenger-e2ee',
      debug: undefined,
      nodeEnv: 'production',
    });
    assert.equal(process.env.DEBUG, 'synthetic-debug');
    assert.equal(process.env.NODE_ENV, 'development');
  } finally {
    if (previousDebug === undefined) delete process.env.DEBUG;
    else process.env.DEBUG = previousDebug;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});

test('start uses one FCA API, disables the second listener, and protects Bot 2 MQTT during disconnect', async () => {
  const calls = createCalls();
  const api = createFcaApi(calls);
  const factory = createFakeClientFactory(calls);
  const bridge = createE2eeIntegration({
    api,
    deviceStorePath: '/tmp/bot2-e2ee-test-device.json',
    clientFactory: factory,
  });

  await bridge.start();
  assert.equal(calls.connect, 1);
  assert.deepEqual(calls.connectE2EE, {
    deviceStorePath: '/tmp/bot2-e2ee-test-device.json',
    userId: 'bot-user-123',
  });
  assert.equal(calls.options.listenFca, false);
  assert.equal(calls.options.fcaApi.getCurrentUserID(), 'bot-user-123');
  assert.equal(calls.options.fcaApi.stopListenMqtt, undefined);
  assert.equal(calls.fcaStops, 0);
  assert.equal(await bridge.stop(), true);
  assert.equal(calls.disconnects, 1);
  assert.equal(calls.fcaStops, 0);
});

test('E2EE startup diagnostics count internal retries and never include raw error text', async () => {
  const calls = createCalls();
  const diagnostics = [];
  let attemptCount = 0;
  let client;
  const factory = options => {
    client = {
      controller: {
        async connectE2EEOnce() {
          attemptCount += 1;
          throw Object.assign(new Error('private-cookie=synthetic-secret'), { code: 'ECONNRESET' });
        },
      },
      listeners: new Map(),
      onEvent(name, callback) { this.listeners.set(name, callback); },
      async connect() { return { userId: 'synthetic-user-id' }; },
      async connectE2EE() {
        let lastError;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            await this.controller.connectE2EEOnce();
            return;
          } catch (error) {
            lastError = error;
          }
        }
        throw lastError;
      },
      async sendMessage() {},
      async disconnect() { calls.disconnects = (calls.disconnects || 0) + 1; },
    };
    assert.equal(options.listenFca, false);
    return client;
  };
  const bridge = createE2eeIntegration({
    api: createFcaApi(calls),
    clientFactory: factory,
    onDiagnostic: record => diagnostics.push(record),
  });

  await assert.rejects(bridge.start(), /E2EE_START_FAILED/);
  assert.equal(attemptCount, 3);
  assert.deepEqual(
    diagnostics.filter(item => item.event === 'attempt_started').map(({ attempt, recoveryPath }) => [attempt, recoveryPath]),
    [
      [1, 'initial'],
      [2, 'stored_device_id_retry'],
      [3, 'device_id_cleared_reregister'],
    ],
  );
  assert.deepEqual(
    diagnostics.filter(item => item.event === 'attempt_failed').map(({ attempt, errorClass }) => [attempt, errorClass]),
    [[1, 'ECONNRESET'], [2, 'ECONNRESET'], [3, 'ECONNRESET']],
  );
  assert.equal(diagnostics.at(-1).event, 'initialization_failed');
  assert.equal(JSON.stringify(diagnostics).includes('synthetic-secret'), false);
  assert.equal(JSON.stringify(diagnostics).includes('private-cookie'), false);
  assert.equal(client.controller.connectE2EEOnce.name, 'connectE2EEOnce');
});

test('safe E2EE error classes keep unknown messages and unapproved codes private', () => {
  assert.equal(safeE2eeErrorClass(Object.assign(new Error('Unexpected server response: 403 body=secret'), { code: 'PRIVATE_VALUE' })), 'http_403');
  assert.equal(safeE2eeErrorClass(Object.assign(new Error('cookie=synthetic-secret'), { code: 'PRIVATE_VALUE' })), 'Error');
  assert.equal(safeE2eeErrorClass(Object.assign(new Error('hidden'), { code: 'ECONNRESET' })), 'ECONNRESET');
});

test('remote direct sends require a ready E2EE client and never fall back to FCA', async () => {
  const calls = createCalls();
  const bridge = createE2eeIntegration({
    api: createFcaApi(calls),
    deviceStorePath: '/tmp/bot2-e2ee-test-device.json',
    clientFactory: createFakeClientFactory(calls),
  });

  await assert.rejects(bridge.sendDirectMessage('61596420267592', 'synthetic private message'), /E2EE_NOT_READY/);
  await bridge.start();
  await assert.rejects(
    calls.options.fcaApi.sendMessage('must not become plaintext', '61593671330821'),
    error => error.code === 'E2EE_PLAINTEXT_FALLBACK_BLOCKED',
  );
  await bridge.sendDirectMessage('61593671330821', 'synthetic private message');
  assert.deepEqual(calls.e2eeMessages, [{ threadId: '61593671330821', text: 'synthetic private message' }]);
  assert.equal(calls.fcaMessages.length, 0);
  await assert.rejects(bridge.sendDirectMessage('not-an-id', 'synthetic private message'), /E2EE_INVALID_DIRECT_MESSAGE/);
  await bridge.stop();
});

test('encrypted text replies, reactions, and typing use the E2EE client; other threads retain FCA behavior', async () => {
  const calls = createCalls();
  const api = createFcaApi(calls);
  const factory = createFakeClientFactory(calls);
  let eventApi;
  const bridge = createE2eeIntegration({
    api,
    deviceStorePath: '/tmp/bot2-e2ee-test-device.json',
    clientFactory: factory,
    onMessage: async (event, secureApi) => {
      assert.equal(event.e2ee, true);
      eventApi = secureApi;
      await secureApi.sendMessage('synthetic encrypted reply', event.threadID);
      await secureApi.setMessageReaction('👍', event.messageID);
      await secureApi.sendTypingIndicator(event.threadID, true);
    },
  });

  await bridge.start();
  const listener = factory.getClient().listeners.get('e2ee_message');
  assert.equal(typeof listener, 'function');
  assert.equal(await listener(textEvent), true);
  assert.deepEqual(calls.e2eeMessages, [{ threadId: 'group-123', text: 'synthetic encrypted reply' }]);
  assert.deepEqual(calls.e2eeReactions, [{
    threadId: 'group-123',
    messageId: 'e2ee-message-123',
    senderJid: 'user-456.7@msgr',
    reaction: '👍',
  }]);
  assert.deepEqual(calls.e2eeTyping, [{ threadId: 'group-123', isTyping: true }]);
  assert.equal(calls.fcaMessages.length, 0);
  assert.equal(calls.fcaReactions.length, 0);
  assert.equal(calls.fcaTyping.length, 0);

  await eventApi.sendMessage('preserve existing cross-thread command', 'other-thread');
  assert.deepEqual(calls.fcaMessages, [['preserve existing cross-thread command', 'other-thread']]);
  await bridge.stop();
  assert.equal(calls.fcaStops, 0);
});

test('send gate blocks direct E2EE messages, reactions, typing, and remote campaigns during initialization', async () => {
  const calls = createCalls();
  const sendGate = createOutboundSendGate();
  sendGate.block();
  const api = createFcaApi(calls);
  sendGate.wrapApi(api);
  const factory = createFakeClientFactory(calls);
  let eventApi;
  const bridge = createE2eeIntegration({
    api,
    sendGate,
    deviceStorePath: '/tmp/bot2-e2ee-test-device.json',
    clientFactory: factory,
    onMessage: async (_event, secureApi) => { eventApi = secureApi; },
  });

  await bridge.start();
  await factory.getClient().listeners.get('e2ee_message')(textEvent);
  assert.equal(getOutboundSendGate(eventApi), sendGate, 'the E2EE proxy carries the MQTT guard');
  await assert.rejects(eventApi.sendMessage('blocked direct reply', 'group-123'), error => error.code === SEND_PAUSED_CODE);
  await assert.rejects(eventApi.sendMessage('blocked FCA fallback', 'other-thread'), error => error.code === SEND_PAUSED_CODE);
  await assert.rejects(eventApi.setMessageReaction('👍', 'e2ee-message-123'), error => error.code === SEND_PAUSED_CODE);
  await assert.rejects(eventApi.sendTypingIndicator('group-123', true), error => error.code === SEND_PAUSED_CODE);
  await assert.rejects(bridge.sendDirectMessage('61593671330821', 'blocked campaign'), error => error.code === SEND_PAUSED_CODE);
  assert.equal(calls.e2eeMessages.length, 0);
  assert.equal(calls.e2eeReactions.length, 0);
  assert.equal(calls.e2eeTyping.length, 0);
  assert.equal(calls.fcaMessages.length, 0);

  sendGate.release();
  await eventApi.sendMessage('allowed encrypted reply', 'group-123');
  await bridge.sendDirectMessage('61593671330821', 'allowed encrypted campaign');
  assert.deepEqual(calls.e2eeMessages, [
    { threadId: 'group-123', text: 'allowed encrypted reply' },
    { threadId: '61593671330821', text: 'allowed encrypted campaign' },
  ]);
  assert.equal(calls.fcaMessages.length, 0);
  await bridge.stop();
});

test('unsupported same-thread attachments never fall back to FCA plaintext', async () => {
  const calls = createCalls();
  const api = createFcaApi(calls);
  const factory = createFakeClientFactory(calls);
  let eventApi;
  const bridge = createE2eeIntegration({
    api,
    deviceStorePath: '/tmp/bot2-e2ee-test-device.json',
    clientFactory: factory,
    onMessage: async (_event, secureApi) => { eventApi = secureApi; },
  });

  await bridge.start();
  await factory.getClient().listeners.get('e2ee_message')(textEvent);
  await assert.rejects(
    eventApi.sendMessage({ attachment: { type: 'image', payload: 'synthetic' } }, 'group-123'),
    error => error.code === 'E2EE_UNSUPPORTED_CONTENT',
  );
  assert.equal(calls.fcaMessages.length, 0);
  assert.equal(calls.e2eeMessages.length, 0);
  await bridge.stop();
});

test('group reactions without senderJid are rejected without a plaintext fallback', async () => {
  const calls = createCalls();
  const api = createFcaApi(calls);
  const factory = createFakeClientFactory(calls);
  let eventApi;
  const bridge = createE2eeIntegration({
    api,
    deviceStorePath: '/tmp/bot2-e2ee-test-device.json',
    clientFactory: factory,
    onMessage: async (_event, secureApi) => { eventApi = secureApi; },
  });
  await bridge.start();
  await factory.getClient().listeners.get('e2ee_message')({ ...textEvent, senderJid: undefined });
  await assert.rejects(
    eventApi.setMessageReaction('👍', 'e2ee-message-123'),
    error => error.code === 'E2EE_GROUP_REACTION_SENDER_MISSING',
  );
  assert.equal(calls.fcaReactions.length, 0);
  assert.equal(calls.e2eeReactions.length, 0);
  await bridge.stop();
});

test('E2EE startup errors remain isolated from the existing FCA listener', async () => {
  const calls = createCalls();
  const api = createFcaApi(calls);
  const errors = [];
  const factory = createFakeClientFactory(calls, {
    connect() { throw new Error('synthetic private failure'); },
  });
  const bridge = createE2eeIntegration({
    api,
    deviceStorePath: '/tmp/bot2-e2ee-test-device.json',
    clientFactory: factory,
    onError: stage => errors.push(stage),
  });

  await assert.rejects(bridge.start(), /E2EE_START_FAILED/);
  assert.deepEqual(errors, ['start']);
  assert.equal(calls.fcaStops, 0);
  assert.equal(calls.disconnects, 1);
});

test('error and message handler failures are sanitized and do not escape the E2EE event callback', async () => {
  const calls = createCalls();
  const errors = [];
  const api = createFcaApi(calls);
  const factory = createFakeClientFactory(calls);
  const bridge = createE2eeIntegration({
    api,
    deviceStorePath: '/tmp/bot2-e2ee-test-device.json',
    clientFactory: factory,
    onMessage: async () => { throw new Error('synthetic message content must not be logged'); },
    onError: stage => errors.push(stage),
  });
  await bridge.start();
  const client = factory.getClient();
  client.listeners.get('error')({ message: 'synthetic client error' });
  assert.equal(await client.listeners.get('e2ee_message')(textEvent), false);
  assert.deepEqual(errors, ['client', 'message']);
  await bridge.stop();
});

test('inbound deduper uses message ID plus an in-memory body digest and expires entries', () => {
  let clock = 1000;
  const deduper = createInboundMessageDeduper({ ttlMs: 100, maxEntries: 2, now: () => clock });
  assert.equal(deduper.isDuplicate('id-1', 'one'), false);
  assert.equal(deduper.isDuplicate('id-1', 'different body'), false);
  assert.equal(deduper.isDuplicate('id-1', 'different body'), true);
  assert.equal(deduper.isDuplicate('', 'one'), false);
  deduper.isDuplicate('id-2', 'two');
  deduper.isDuplicate('id-3', 'three');
  assert.equal(deduper.size(), 2);
  clock += 101;
  assert.equal(deduper.isDuplicate('id-1', 'different body'), false);
});
