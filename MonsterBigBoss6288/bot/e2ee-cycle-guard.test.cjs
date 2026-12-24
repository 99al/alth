'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createE2eeCycleGuard } = require('./e2ee-cycle-guard.cjs');
const { createE2eeCycleRunner } = require('./e2ee-cycle-runner.cjs');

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
  const bridge = { async start() { calls.push('connectE2EE-cycle'); return { ready: true }; }, async stop() { calls.push('disconnect'); } };
  const runner = createE2eeCycleRunner({
    pauseCampaigns: async () => { calls.push('pause-campaigns'); },
    claimCycle: () => { calls.push('claim-cycle'); return true; },
    createIntegration: () => { calls.push('create-integration'); return bridge; },
    onReady: async () => { calls.push('ready'); },
    finishCampaignCycle: ready => { calls.push(`finish:${ready}`); },
  });
  assert.equal(await runner.start({}), true);
  assert.equal(await runner.start({}), false);
  assert.deepEqual(calls, [
    'pause-campaigns', 'claim-cycle', 'create-integration', 'connectE2EE-cycle', 'ready', 'finish:true',
  ]);
});

test('failed cycle stays claimed and never launches another initialization', async () => {
  const calls = [];
  const bridge = { async start() { calls.push('connectE2EE-cycle'); throw new Error('synthetic'); }, async stop() { calls.push('stop'); } };
  const runner = createE2eeCycleRunner({
    pauseCampaigns: async () => { calls.push('pause-campaigns'); },
    claimCycle: () => { calls.push('claim-cycle'); return true; },
    createIntegration: () => bridge,
    finishCampaignCycle: ready => { calls.push(`finish:${ready}`); },
    onFailure: reason => { calls.push(`failure:${reason}`); },
  });
  assert.equal(await runner.start({}), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await runner.start({}), false);
  assert.equal(calls.filter(value => value === 'connectE2EE-cycle').length, 1);
  assert.equal(calls.filter(value => value === 'claim-cycle').length, 1);
  assert.ok(calls.includes('finish:false'));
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
