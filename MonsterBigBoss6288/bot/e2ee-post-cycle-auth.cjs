'use strict';

const crypto = require('node:crypto');
const COMMAND = 'تفعيل الإرسال';

function createPostCycleAuthorization({ sendGate, isAdmin, randomBytes = crypto.randomBytes } = {}) {
  if (!sendGate || typeof sendGate.release !== 'function' || typeof sendGate.block !== 'function' || typeof isAdmin !== 'function') {
    throw new TypeError('A send gate and admin verifier are required');
  }
  let challenge = null;
  let authorized = false;

  function markReady() {
    if (challenge || authorized) throw new Error('POST_CYCLE_ALREADY_PREPARED');
    const bytes = randomBytes(12);
    if (!Buffer.isBuffer(bytes) || bytes.length !== 12) throw new Error('POST_CYCLE_RANDOM_FAILED');
    challenge = bytes.toString('hex');
    return challenge;
  }

  function handle(event) {
    if (!challenge || authorized || !event || event.isGroup !== true ||
        !['message', 'message_reply'].includes(event.type) ||
        !String(event.threadID || '') || !String(event.messageID || '') ||
        String(event.body || '').trim() !== `${COMMAND} ${challenge}`) return false;
    let allowed = false;
    try { allowed = isAdmin(String(event.senderID || '')) === true; } catch {}
    if (!allowed) return false;
    sendGate.release();
    if (sendGate.isBlocked !== false) return false;
    authorized = true;
    challenge = null;
    return true;
  }

  function intercept(event, onAuthorized = () => {}) {
    if (!sendGate.isBlocked) return false;
    if (handle(event)) onAuthorized();
    return true;
  }

  function invalidate() {
    challenge = null;
    authorized = false;
    sendGate.block();
  }

  return Object.freeze({ markReady, intercept, invalidate, get authorized() { return authorized; } });
}

module.exports = { COMMAND, createPostCycleAuthorization };
