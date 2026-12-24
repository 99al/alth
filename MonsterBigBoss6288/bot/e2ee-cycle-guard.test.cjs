'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createE2eeCycleGuard } = require('./e2ee-cycle-guard.cjs');
const { createE2eeCycleRunner } = require('./e2ee-cycle-runner.cjs');
const { createOutboundSendGate } = require('./e2ee-send-gate.cjs');

test('persistent cycle marker can be claimed once across process instances', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot2-e2ee-cycle-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const marker = path.join(directory, 'cycle-once');
  const firstProcess = createE2eeCycleGuard({ filePath: marker });
  assert.equal(firstProcess.claim(), true);
  assert.equal(firstProcess.claim(), false);
  const nextProcess = createE2eeCycleGuard({ filePath: marker });
  assert.equal(nextProcess.claim(), false);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'E2EE_INITIALIZATION_CYCLE_CLAIMED\n');
});

test('cycle marker failure is fail-closed and cannot be retried in process', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot2-e2ee-cycle-fail-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const guard = createE2eeCycleGuard({ filePath: path.join(directory, 'missing', 'cycle-once') });
  assert.equal(guard.claim(), false);
  assert.equal(guard.claim(), false);
});

test('cycle runner pauses campaigns before its single public initialization call', async () => {
  const calls = [];
  const sendGate = {
    blocked: false,
    block() { calls.push('send-block'); this.blocked = true; },
    async drain() { calls.push('send-drain'); },
    release() { calls.push('send-release'); this.blocked = false; },
  };
  const bridge = { async start() { calls.push('connectE2EE-cycle'); return { ready: true }; }, async stop() { calls.push('disconnect'); } };
  const runner = createE2eeCycleRunner({
    sendGate,
    pauseCampaigns: async () => { calls.push('pause-campaigns'); },
    claimCycle: () => { calls.push('claim-cycle'); return true; },
    createIntegration: () => { calls.push('create-integration'); return bridge; },
    onReady: async () => { assert.equal(sendGate.blocked, true); calls.push('ready'); },
    finishCampaignCycle: ready => { calls.push(`finish:${ready}`); },
  });
  assert.equal(await runner.start({}), true);
  assert.equal(await runner.start({}), false);
  assert.deepEqual(calls, [
    'send-block', 'send-drain', 'pause-campaigns', 'claim-cycle', 'create-integration',
    'connectE2EE-cycle', 'ready', 'finish:true',
  ]);
  assert.equal(sendGate.blocked, true, 'success still requires a separate admin authorization');
});

test('a successful E2EE runner never releases the send gate automatically', async () => {
  const sendGate = createOutboundSendGate();
  let completeConnection;
  let resumed = false;
  const runner = createE2eeCycleRunner({
    sendGate,
    pauseCampaigns: async () => {},
    claimCycle: () => true,
    createIntegration: () => ({
      start: () => new Promise(resolve => { completeConnection = resolve; }),
      async stop() {},
    }),
    finishCampaignCycle: () => true,
  });

  const attempt = runner.start({});
  const resumeAfterAttempt = attempt.then(() => {
    assert.equal(sendGate.isBlocked, true);
    resumed = true;
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof completeConnection, 'function');
  assert.equal(sendGate.isBlocked, true);
  assert.equal(resumed, false);

  completeConnection({ ready: true });
  assert.equal(await attempt, true);
  await resumeAfterAttempt;
  assert.equal(resumed, true);
});

test('failed cycle stays claimed and never launches another initialization', async () => {
  const calls = [];
  const sendGate = createOutboundSendGate();
  const bridge = { async start() { calls.push('connectE2EE-cycle'); throw new Error('synthetic'); }, async stop() { calls.push('stop'); } };
  const runner = createE2eeCycleRunner({
    pauseCampaigns: async () => { calls.push('pause-campaigns'); },
    claimCycle: () => { calls.push('claim-cycle'); return true; },
    createIntegration: () => bridge,
    sendGate,
    finishCampaignCycle: ready => { calls.push(`finish:${ready}`); },
    onFailure: reason => { calls.push(`failure:${reason}`); },
  });
  assert.equal(await runner.start({}), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await runner.start({}), false);
  assert.equal(calls.filter(value => value === 'connectE2EE-cycle').length, 1);
  assert.equal(calls.filter(value => value === 'claim-cycle').length, 1);
  assert.ok(calls.includes('finish:false'));
  assert.equal(sendGate.isBlocked, true, 'failure keeps the fail-closed send gate active');
});

test('a previously claimed persistent cycle never constructs an E2EE client', async () => {
  const calls = [];
  const runner = createE2eeCycleRunner({
    pauseCampaigns: async () => { calls.push('pause-campaigns'); },
    claimCycle: () => false,
    createIntegration: () => { calls.push('create-integration'); throw new Error('must not run'); },
    finishCampaignCycle: ready => { calls.push(`finish:${ready}`); },
  });
  assert.equal(await runner.start({}), false);
  assert.equal(calls.includes('create-integration'), false);
  assert.ok(calls.includes('finish:false'));
});

test('a rejected cycle claim keeps the send gate closed and does not construct an E2EE client', async () => {
  const sendGate = createOutboundSendGate();
  const calls = [];
  const runner = createE2eeCycleRunner({
    sendGate,
    pauseCampaigns: async () => { calls.push('pause-campaigns'); },
    claimCycle: () => false,
    createIntegration: () => { calls.push('create-integration'); throw new Error('must not run'); },
    finishCampaignCycle: ready => { calls.push(`finish:${ready}`); },
  });

  assert.equal(await runner.start({}), false);
  assert.equal(sendGate.isBlocked, true);
  assert.deepEqual(calls, ['pause-campaigns', 'finish:false']);
});

test('failed initialization blocks both FCA API sends and direct E2EE sends', async () => {
  const sendGate = createOutboundSendGate();
  const sent = [];
  const api = {
    sendMessage() { sent.push('fca-message'); return Promise.resolve(); },
    sendMessageMqtt() { sent.push('fca-mqtt'); return Promise.resolve(); },
  };
  sendGate.wrapApi(api);
  const runner = createE2eeCycleRunner({
    sendGate,
    pauseCampaigns: async () => {},
    claimCycle: () => true,
    createIntegration: () => ({
      async start() { throw new Error('synthetic only'); },
      async stop() {},
    }),
    finishCampaignCycle: () => true,
  });

  assert.equal(await runner.start(api), false);
  await assert.rejects(api.sendMessage('mock'), error => error.code === 'BOT2_E2EE_SEND_PAUSED');
  await assert.rejects(api.sendMessageMqtt('mock'), error => error.code === 'BOT2_E2EE_SEND_PAUSED');
  await assert.rejects(sendGate.run(async () => sent.push('e2ee-direct')), error => error.code === 'BOT2_E2EE_SEND_PAUSED');
  assert.equal(sendGate.isBlocked, true);
  assert.deepEqual(sent, []);
});
