'use strict';

const crypto = require('node:crypto');

const DEFAULT_DEVICE_STORE_PATH = '/data/alth-e2ee-device-store.json';
const DEFAULT_DEDUPE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_DEDUPE_MAX_ENTRIES = 2000;

function safeLoadFBClient(requireModule = require) {
  const hadDebug = Object.prototype.hasOwnProperty.call(process.env, 'DEBUG');
  const previousDebug = process.env.DEBUG;
  const hadNodeEnv = Object.prototype.hasOwnProperty.call(process.env, 'NODE_ENV');
  const previousNodeEnv = process.env.NODE_ENV;

  try {
    delete process.env.DEBUG;
    process.env.NODE_ENV = 'production';
    const loaded = requireModule('fb-messenger-e2ee');
    if (!loaded || typeof loaded.FBClient !== 'function') {
      throw new Error('E2EE_FBCLIENT_EXPORT_MISSING');
    }
    return loaded.FBClient;
  } catch {
    throw new Error('E2EE_CLIENT_UNAVAILABLE');
  } finally {
    if (hadDebug) process.env.DEBUG = previousDebug;
    else delete process.env.DEBUG;
    if (hadNodeEnv) process.env.NODE_ENV = previousNodeEnv;
    else delete process.env.NODE_ENV;
  }
}

function createBorrowedFcaApi(api) {
  if (!api || typeof api !== 'object') {
    throw new TypeError('A logged-in FCA API object is required');
  }

  return new Proxy(api, {
    get(target, property, receiver) {
      // fb-messenger-e2ee@0.1.12 calls stopListenMqtt() on disconnect even
      // when listenFca:false. The FCA listener belongs to Bot 2, not this client.
      if (property === 'stopListenMqtt') return undefined;
      // The E2EE client must never downgrade an encrypted send to FCA plaintext.
      if (property === 'sendMessage') {
        return (...args) => withOptionalCallback(
          Promise.reject(e2eeError('E2EE_PLAINTEXT_FALLBACK_BLOCKED')),
          args,
        );
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function e2eeError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function withOptionalCallback(promise, args) {
  const callback = args.find(value => typeof value === 'function');
  if (typeof callback !== 'function') return promise;
  return Promise.resolve(promise).then(
    result => {
      callback(null, result);
      return result;
    },
    error => {
      callback(error);
      throw error;
    },
  );
}

function createE2eeMessageApi(api, client, event) {
  const eventThreadId = String(event.threadID || '');
  const rawSendMessage = typeof api.sendMessage === 'function'
    ? api.sendMessage.bind(api)
    : null;
  const rawSetMessageReaction = typeof api.setMessageReaction === 'function'
    ? api.setMessageReaction.bind(api)
    : null;
  const rawSendTypingIndicator = typeof api.sendTypingIndicator === 'function'
    ? api.sendTypingIndicator.bind(api)
    : null;

  return new Proxy(api, {
    get(target, property, receiver) {
      if (property === 'sendMessage' && rawSendMessage) {
        return (...args) => {
          const [message, threadId] = args;
          if (String(threadId || '') !== eventThreadId) {
            return rawSendMessage(...args);
          }
          if (typeof message !== 'string') {
            return Promise.reject(e2eeError('E2EE_UNSUPPORTED_CONTENT'));
          }
          const result = Promise.resolve().then(() => client.sendMessage({
            threadId: eventThreadId,
            text: message,
          }));
          return withOptionalCallback(result, args);
        };
      }

      if (property === 'setMessageReaction' && rawSetMessageReaction) {
        return (...args) => {
          const [reaction, messageId] = args;
          if (
            String(messageId || '') !== String(event.messageID || '') ||
            !eventThreadId
          ) {
            return rawSetMessageReaction(...args);
          }
          if (event.isGroup && !event.senderJid) {
            return Promise.reject(e2eeError('E2EE_GROUP_REACTION_SENDER_MISSING'));
          }
          const result = Promise.resolve().then(() => client.sendReaction({
            threadId: eventThreadId,
            messageId: String(messageId),
            ...(event.senderJid ? { senderJid: event.senderJid } : {}),
            reaction: String(reaction || ''),
          }));
          return withOptionalCallback(result, args);
        };
      }

      if (property === 'sendTypingIndicator' && rawSendTypingIndicator) {
        return (...args) => {
          const [threadId, active] = args;
          if (String(threadId || '') !== eventThreadId) {
            return rawSendTypingIndicator(...args);
          }
          if (typeof client.sendTyping !== 'function') {
            return Promise.reject(e2eeError('E2EE_TYPING_UNAVAILABLE'));
          }
          const result = Promise.resolve().then(() => client.sendTyping({
            threadId: eventThreadId,
            isTyping: active === true,
          }));
          return withOptionalCallback(result, args);
        };
      }

      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function mapE2eeTextMessage(message) {
  if (!message || message.kind !== 'text' || typeof message.text !== 'string') {
    return null;
  }
  const threadID = String(message.threadId || '');
  const senderID = String(message.senderId || '');
  const messageID = String(message.id || '');
  if (!threadID || !senderID || !messageID || !message.text) return null;

  return {
    type: 'message',
    body: message.text,
    threadID,
    senderID,
    messageID,
    isGroup: message.isGroup === true,
    ...(typeof message.senderJid === 'string' ? { senderJid: message.senderJid } : {}),
    ...(Number.isFinite(Number(message.timestampMs)) ? { timestamp: Number(message.timestampMs) } : {}),
    e2ee: true,
  };
}

function createInboundMessageDeduper(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const ttlMs = Number.isSafeInteger(options.ttlMs) && options.ttlMs > 0
    ? options.ttlMs
    : DEFAULT_DEDUPE_TTL_MS;
  const maxEntries = Number.isSafeInteger(options.maxEntries) && options.maxEntries > 0
    ? options.maxEntries
    : DEFAULT_DEDUPE_MAX_ENTRIES;
  const seen = new Map();

  return {
    isDuplicate(messageId, body) {
      const id = String(messageId || '');
      const text = typeof body === 'string' ? body : '';
      if (!id || !text) return false;

      const currentTime = Number(now());
      for (const [entryId, entry] of seen) {
        if (currentTime < entry.timestamp || currentTime - entry.timestamp > ttlMs) {
          seen.delete(entryId);
        }
      }

      const digest = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
      const previous = seen.get(id);
      seen.delete(id);
      seen.set(id, { digest, timestamp: currentTime });
      while (seen.size > maxEntries) {
        seen.delete(seen.keys().next().value);
      }
      return Boolean(previous && previous.digest === digest && currentTime >= previous.timestamp && currentTime - previous.timestamp <= ttlMs);
    },
    size() {
      return seen.size;
    },
  };
}

function createE2eeIntegration(options = {}) {
  const api = options.api;
  const onMessage = typeof options.onMessage === 'function' ? options.onMessage : async () => {};
  const onError = typeof options.onError === 'function' ? options.onError : () => {};
  const deviceStorePath = options.deviceStorePath || DEFAULT_DEVICE_STORE_PATH;
  const clientFactory = typeof options.clientFactory === 'function'
    ? options.clientFactory
    : clientOptions => {
      const FBClient = safeLoadFBClient();
      return new FBClient(clientOptions);
    };

  if (!api || typeof api !== 'object') {
    throw new TypeError('A logged-in FCA API object is required');
  }
  if (typeof deviceStorePath !== 'string' || !deviceStorePath.startsWith('/')) {
    throw new TypeError('DeviceStore path must be an absolute path');
  }

  let client = null;
  let started = false;
  let stopped = false;
  let startPromise = null;
  let disconnectPromise = null;

  function reportError(stage) {
    try {
      onError(stage);
    } catch {}
  }

  async function disconnectClient(targetClient) {
    const current = targetClient || client;
    if (!current || typeof current.disconnect !== 'function') return false;
    if (disconnectPromise) return disconnectPromise;

    disconnectPromise = Promise.resolve()
      .then(() => current.disconnect())
      .then(() => true)
      .catch(() => {
        reportError('disconnect');
        return false;
      })
      .finally(() => {
        if (client === current) client = null;
        started = false;
        disconnectPromise = null;
      });
    return disconnectPromise;
  }

  async function dispatchMessage(rawMessage) {
    const event = mapE2eeTextMessage(rawMessage);
    if (!event || !client) return false;
    try {
      await onMessage(event, createE2eeMessageApi(api, client, event), client);
      return true;
    } catch {
      reportError('message');
      return false;
    }
  }

  async function start() {
    if (started) return client;
    if (startPromise) return startPromise;
    stopped = false;

    startPromise = (async () => {
      const borrowedApi = createBorrowedFcaApi(api);
      const activeClient = clientFactory({ fcaApi: borrowedApi, listenFca: false });
      if (
        !activeClient ||
        typeof activeClient.onEvent !== 'function' ||
        typeof activeClient.connect !== 'function' ||
        typeof activeClient.connectE2EE !== 'function' ||
        typeof activeClient.disconnect !== 'function' ||
        typeof activeClient.sendMessage !== 'function'
      ) {
        throw new TypeError('Incompatible FBClient API');
      }
      client = activeClient;
      activeClient.onEvent('error', () => reportError('client'));
      activeClient.onEvent('e2ee_message', dispatchMessage);

      const connection = await activeClient.connect();
      const userId = String(connection && connection.userId || '');
      if (!userId) throw new Error('E2EE_CONNECTION_USER_ID_MISSING');
      await activeClient.connectE2EE(deviceStorePath, userId);
      started = true;
      if (stopped) {
        await disconnectClient(activeClient);
        return null;
      }
      return activeClient;
    })();

    try {
      return await startPromise;
    } catch {
      reportError('start');
      if (client) await disconnectClient(client);
      throw new Error('E2EE_START_FAILED');
    } finally {
      startPromise = null;
    }
  }

  async function stop() {
    stopped = true;
    if (client) return disconnectClient(client);
    if (startPromise) {
      try {
        await startPromise;
      } catch {}
      if (client) return disconnectClient(client);
    }
    return false;
  }

  async function sendDirectMessage(threadId, text) {
    const targetID = String(threadId || '');
    if (!started || !client || typeof client.sendMessage !== 'function') {
      throw new Error('E2EE_NOT_READY');
    }
    if (!/^[1-9]\d{4,23}$/u.test(targetID) || typeof text !== 'string' || !text.trim()) {
      throw new Error('E2EE_INVALID_DIRECT_MESSAGE');
    }
    return client.sendMessage({ threadId: targetID, text });
  }

  return Object.freeze({
    start,
    stop,
    sendDirectMessage,
    get started() { return started; },
  });
}

module.exports = {
  DEFAULT_DEVICE_STORE_PATH,
  createE2eeIntegration,
  createInboundMessageDeduper,
  mapE2eeTextMessage,
  safeLoadFBClient,
};
