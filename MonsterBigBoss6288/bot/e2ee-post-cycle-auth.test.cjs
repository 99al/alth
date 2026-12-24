'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createOutboundSendGate } = require('./e2ee-send-gate.cjs');
const { createE2eeCycleRunner } = require('./e2ee-cycle-runner.cjs');
const { createPostCycleAuthorization } = require('./e2ee-post-cycle-auth.cjs');

function event(overrides = {}) {
  return { type: 'message', body: 'ويس', isGroup: true, senderID: 'admin', threadID: 'group', messageID: 'id', ...overrides };
}

test('successful initialization drops incoming commands and keeps all sends blocked until a fresh admin challenge', async () => {
  const gate = createOutboundSendGate();
  gate.block();
  let finish;
  const started = new Promise(resolve => { finish = resolve; });
  const runner = createE2eeCycleRunner({
    sendGate: gate, claimCycle: () => true, pauseCampaigns: async () => {},
    finishCampaignCycle: () => true,
    createIntegration: () => ({ start: () => started, stop: async () => {} }),
  });
  const auth = createPostCycleAuthorization({ sendGate: gate, isAdmin: id => id === 'admin', randomBytes: n => Buffer.alloc(n, 42) });
  const dispatched = [];
  const receive = incoming => {
    if (!auth.intercept(incoming)) dispatched.push(incoming.body);
  };
  const pending = runner.start({});
  await new Promise(resolve => setImmediate(resolve));
  receive(event());
  receive(event({ body: 'جريدة تأكيد' }));
  receive(event({ body: 'تفعيل الإرسال ' + '2a'.repeat(12) }));
  assert.deepEqual(dispatched, []);
  finish({ ready: true });
  assert.equal(await pending, true);
  assert.equal(gate.isBlocked, true);
  const challenge = auth.markReady();
  receive(event({ senderID: 'stranger', body: `تفعيل الإرسال ${challenge}` }));
  receive(event({ isGroup: false, body: `تفعيل الإرسال ${challenge}` }));
  receive(event({ body: 'ويس' }));
  assert.equal(gate.isBlocked, true);
  assert.deepEqual(dispatched, []);
  let confirmed = 0;
  assert.equal(auth.intercept(event({ body: `تفعيل الإرسال ${challenge}` }), () => confirmed++), true);
  assert.equal(confirmed, 1);
  assert.equal(gate.isBlocked, false);
  assert.deepEqual(dispatched, [], 'discarded commands never execute after authorization');
  receive(event({ body: 'جديد بعد التفويض', messageID: 'new' }));
  assert.deepEqual(dispatched, ['جديد بعد التفويض']);
});

test('failed initialization cannot be authorized by an incoming command', async () => {
  const gate = createOutboundSendGate();
  const runner = createE2eeCycleRunner({
    sendGate: gate, claimCycle: () => true, pauseCampaigns: async () => {},
    finishCampaignCycle: () => true,
    createIntegration: () => ({ start: async () => { throw new Error('mock failure'); }, stop: async () => {} }),
  });
  const auth = createPostCycleAuthorization({ sendGate: gate, isAdmin: () => true, randomBytes: n => Buffer.alloc(n) });
  assert.equal(await runner.start({}), false);
  assert.equal(auth.intercept(event({ body: 'تفعيل الإرسال ' + '00'.repeat(12) })), true);
  assert.equal(gate.isBlocked, true);
});

test('missing challenge randomness fails closed', () => {
  const gate = createOutboundSendGate();
  gate.block();
  const auth = createPostCycleAuthorization({ sendGate: gate, isAdmin: () => true, randomBytes: () => { throw new Error('random unavailable'); } });
  assert.throws(() => auth.markReady());
  assert.equal(auth.intercept(event({ body: 'تفعيل الإرسال أي شيء' })), true);
  assert.equal(gate.isBlocked, true);
});

test('reconnection invalidates an unused or already authorized challenge', () => {
  const gate = createOutboundSendGate();
  gate.block();
  let serial = 0;
  const auth = createPostCycleAuthorization({ sendGate: gate, isAdmin: () => true, randomBytes: n => Buffer.alloc(n, ++serial) });
  const old = auth.markReady();
  auth.invalidate();
  assert.equal(auth.intercept(event({ body: `تفعيل الإرسال ${old}` })), true);
  assert.equal(gate.isBlocked, true);
  const fresh = auth.markReady();
  assert.notEqual(fresh, old);
  auth.intercept(event({ body: `تفعيل الإرسال ${fresh}` }));
  assert.equal(gate.isBlocked, false);
  auth.invalidate();
  assert.equal(gate.isBlocked, true);
  auth.intercept(event({ body: `تفعيل الإرسال ${fresh}` }));
  assert.equal(gate.isBlocked, true);
});
