'use strict';

const crypto = require('node:crypto');
const { associateOutboundSendGate } = require('./e2ee-send-gate.cjs');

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

const SAFE_E2EE_ERROR_CODES = new Set([
  'E2EE_CLIENT_UNAVAILABLE', 'E2EE_FBCLIENT_EXPORT_MISSING', 'E2EE_START_FAILED',
  'E2EE_CONNECTION_USER_ID_MISSING', 'ECONNRESET', 'ETIMEDOUT', 'ESOCKETTIMEDOUT',
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'EPIPE', 'ECONNABORTED',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_NETWORK', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
]);
const SAFE_E2EE_ERROR_NAMES = new Set([
  'Error', 'TypeError', 'RangeError', 'AbortError', 'TimeoutError', 'FetchError',
  'WebSocketError', 'AggregateError',
]);

function safeE2eeErrorClass(error) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  if (SAFE_E2EE_ERROR_CODES.has(code)) return code;

  const message = error && typeof error.message === 'string' ? error.message : '';
  if (/unexpected server response\s*:?\s*\d{3}/iu.test(message)) {
    const status = message.match(/unexpected server response\s*:?\s*(\d{3})/iu)?.[1];
    return status ? `http_${status}` : 'http_error';
  }
  if (/fetch failed/iu.test(message)) return 'network_fetch_failed';
  if (/socket hang up|connection reset|socket closed/iu.test(message)) return 'network_connection_interrupted';
  if (/timed?\s*out|timeout/iu.test(message)) return 'network_timeout';
  if (/certificate|tls handshake/iu.test(message)) return 'tls_certificate_or_handshake_error';

  const name = error && typeof error.name === 'string' ? error.name : '';
  return SAFE_E2EE_ERROR_NAMES.has(name) ? name : 'unknown';
}

function emitSafeE2eeDiagnostic(onDiagnostic, record) {
  try {
    onDiagnostic(Object.freeze(record));
  } catch {}
}

function instrumentE2eeAttemptDiagnostics(client, onDiagnostic) {
  const controller = client && client.controller;
  const original = controller && controller.connectE2EEOnce;
  if (!controller || typeof original !== 'function') {
    emitSafeE2eeDiagnostic(onDiagnostic, { event: 'attempt_tracking_unavailable' });
    return () => 0;
  }

  let attempts = 0;
  const wrapped = function (...args) {
    attempts += 1;
    const attempt = attempts;
    const recoveryPath = attempt === 1
      ? 'initial'
      : attempt === 2
        ? 'stored_device_id_retry'
        : attempt === 3
          ? 'device_id_cleared_reregister'
          : 'additional_attempt';
    emitSafeE2eeDiagnostic(onDiagnostic, { event: 'attempt_started', attempt, recoveryPath });
    return Promise.resolve()
      .then(() => original.apply(this, args))
      .then(
        result => {
          emitSafeE2eeDiagnostic(onDiagnostic, { event: 'attempt_succeeded', attempt, recoveryPath });
          return result;
        },
        error => {
          emitSafeE2eeDiagnostic(onDiagnostic, {
            event: 'attempt_failed',
            attempt,
            recoveryPath,
            errorClass: safeE2eeErrorClass(error),
          });
          throw error;
        },
      );
  };

  try {
    controller.connectE2EEOnce = wrapped;
  } catch {
    emitSafeE2eeDiagnostic(onDiagnostic, { event: 'attempt_tracking_unavailable' });
    return () => 0;
  }
  if (controller.connectE2EEOnce !== wrapped) {
    emitSafeE2eeDiagnostic(onDiagnostic, { event: 'attempt_tracking_unavailable' });
    return () => 0;
  }

  return () => {
    try {
      if (controller.connectE2EEOnce === wrapped) controller.connectE2EEOnce = original;
    } catch {}
    emitSafeE2eeDiagnostic(onDiagnostic, { event: 'attempt_count', attempts });
    return attempts;
  };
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

function createE2eeMessageApi(api, client, event, sendGate) {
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
  function secureSend(operation) {
    return sendGate && typeof sendGate.run === 'function'
      ? sendGate.run(operation)
      : Promise.resolve().then(operation);
  }

  const secureApi = new Proxy(api, {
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
          const result = secureSend(() => client.sendMessage({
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
          const result = secureSend(() => client.sendReaction({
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
          const result = secureSend(() => client.sendTyping({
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
  if (sendGate) associateOutboundSendGate(secureApi, sendGate);
  return secureApi;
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
  const sendGate = options.sendGate || null;
  const onMessage = typeof options.onMessage === 'function' ? options.onMessage : async () => {};
  const onError = typeof options.onError === 'function' ? options.onError : () => {};
  const onDiagnostic = typeof options.onDiagnostic === 'function' ? options.onDiagnostic : () => {};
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

  function diagnostic(record) {
    emitSafeE2eeDiagnostic(onDiagnostic, record);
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
      await onMessage(event, createE2eeMessageApi(api, client, event, sendGate), client);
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
      diagnostic({ event: 'stage_started', stage: 'client_creation' });
      const borrowedApi = createBorrowedFcaApi(api);
      let activeClient;
      try {
        activeClient = clientFactory({ fcaApi: borrowedApi, listenFca: false });
      } catch (error) {
        diagnostic({ event: 'stage_failed', stage: 'client_creation', errorClass: safeE2eeErrorClass(error) });
        throw error;
      }
      if (
        !activeClient ||
        typeof activeClient.onEvent !== 'function' ||
        typeof activeClient.connect !== 'function' ||
        typeof activeClient.connectE2EE !== 'function' ||
        typeof activeClient.disconnect !== 'function' ||
        typeof activeClient.sendMessage !== 'function'
      ) {
        diagnostic({ event: 'stage_failed', stage: 'client_api_validation', errorClass: 'incompatible_client_api' });
        throw new TypeError('Incompatible FBClient API');
      }
      client = activeClient;
      diagnostic({ event: 'stage_succeeded', stage: 'client_creation' });
      activeClient.onEvent('error', event => {
        reportError('client');
        diagnostic({ event: 'client_error_event', errorClass: safeE2eeErrorClass(event) });
      });
      activeClient.onEvent('e2ee_message', dispatchMessage);

      diagnostic({ event: 'stage_started', stage: 'fca_bridge_connect' });
      let connection;
      try {
        connection = await activeClient.connect();
        diagnostic({ event: 'stage_succeeded', stage: 'fca_bridge_connect' });
      } catch (error) {
        diagnostic({ event: 'stage_failed', stage: 'fca_bridge_connect', errorClass: safeE2eeErrorClass(error) });
        throw error;
      }
      const userId = String(connection && connection.userId || '');
      if (!userId) {
        diagnostic({ event: 'stage_failed', stage: 'fca_bridge_identity', errorClass: 'E2EE_CONNECTION_USER_ID_MISSING' });
        throw new Error('E2EE_CONNECTION_USER_ID_MISSING');
      }
      const stopAttemptDiagnostics = instrumentE2eeAttemptDiagnostics(activeClient, diagnostic);
      diagnostic({ event: 'stage_started', stage: 'e2ee_connect' });
      try {
        await activeClient.connectE2EE(deviceStorePath, userId);
        diagnostic({ event: 'stage_succeeded', stage: 'e2ee_connect' });
      } catch (error) {
        diagnostic({ event: 'stage_failed', stage: 'e2ee_connect', errorClass: safeE2eeErrorClass(error) });
        throw error;
      } finally {
        stopAttemptDiagnostics();
      }
      started = true;
      if (stopped) {
        await disconnectClient(activeClient);
        return null;
      }
      return activeClient;
    })();

    try {
      return await startPromise;
    } catch (error) {
      diagnostic({ event: 'initialization_failed', errorClass: safeE2eeErrorClass(error) });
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
    return sendGate && typeof sendGate.run === 'function'
      ? sendGate.run(() => client.sendMessage({ threadId: targetID, text }))
      : client.sendMessage({ threadId: targetID, text });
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
  safeE2eeErrorClass,
  safeLoadFBClient,
};
