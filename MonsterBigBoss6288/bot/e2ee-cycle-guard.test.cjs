'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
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

test('file and parent directory are synced before creating the E2EE client', async () => {
  const calls = [];
  const fakeFs = {
    openSync(name, flags, mode) {
      calls.push(['open', name, flags, mode]);
      return flags === 'wx' ? 10 : 11;
    },
    writeFileSync(fd, value) { calls.push(['write', fd, value]); },
    fsyncSync(fd) { calls.push(['sync', fd]); },
    closeSync(fd) { calls.push(['close', fd]); },
  };
  const guard = createE2eeCycleGuard({ filePath: '/durable/marker', fileSystem: fakeFs });
  const runner = createE2eeCycleRunner({
    claimCycle: () => guard.claim(),
    pauseCampaigns: async () => {},
    finishCampaignCycle: () => true,
    createIntegration: () => {
      calls.push(['create-client']);
      return { async start() { return {}; }, async stop() {} };
    },
  });

  assert.equal(await runner.start({}), true);
  assert.deepEqual(calls, [
    ['open', '/durable/marker', 'wx', 0o600],
    ['write', 10, 'E2EE_INITIALIZATION_CYCLE_CLAIMED\n'],
    ['sync', 10],
    ['open', '/durable', 'r', undefined],
    ['sync', 11],
    ['close', 11],
    ['close', 10],
    ['create-client'],
  ]);
});

test('sync and directory-open failures prevent client creation and leave the marker locked', async t => {
  for (const failure of ['file-sync', 'directory-open', 'directory-sync']) {
    await t.test(failure, async t => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot2-e2ee-durable-fail-'));
      t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
      const marker = path.join(directory, 'cycle-once');
      let markerFd;
      let directoryFd;
      const closed = [];
      const failingFs = {
        openSync(name, flags, mode) {
          if (flags === 'r' && failure === 'directory-open') throw new Error('synthetic directory open failure');
          const fd = fs.openSync(name, flags, mode);
          if (flags === 'wx') markerFd = fd;
          if (flags === 'r') directoryFd = fd;
          return fd;
        },
        writeFileSync: (...args) => fs.writeFileSync(...args),
        fsyncSync(fd) {
          if ((failure === 'file-sync' && fd === markerFd) ||
              (failure === 'directory-sync' && fd === directoryFd)) {
            throw new Error('synthetic sync failure');
          }
          fs.fsyncSync(fd);
        },
        closeSync(fd) { closed.push(fd); fs.closeSync(fd); },
      };
      const guard = createE2eeCycleGuard({ filePath: marker, fileSystem: failingFs });
      const gate = createOutboundSendGate();
      let clientCreated = false;
      const runner = createE2eeCycleRunner({
        sendGate: gate,
        claimCycle: () => guard.claim(),
        pauseCampaigns: async () => {},
        finishCampaignCycle: () => true,
        createIntegration: () => { clientCreated = true; throw new Error('must not run'); },
      });

      assert.equal(await runner.start({}), false);
      assert.equal(clientCreated, false);
      assert.equal(gate.isBlocked, true);
      assert.equal(guard.claim(), false);
      assert.equal(fs.existsSync(marker), true);
      assert.equal(createE2eeCycleGuard({ filePath: marker }).claim(), false);
      assert.ok(closed.includes(markerFd));
      if (directoryFd !== undefined) assert.ok(closed.includes(directoryFd));
    });
  }
});

test('concurrent processes can durably claim only one cycle', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot2-e2ee-concurrent-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const marker = path.join(directory, 'cycle-once');
  const guardModule = path.join(__dirname, 'e2ee-cycle-guard.cjs');
  const script = 'const {createE2eeCycleGuard}=require(process.argv[1]);' +
    'process.stdout.write(createE2eeCycleGuard({filePath:process.argv[2]}).claim()?"1":"0")';
  const results = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script, guardModule, marker], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(`child ${code}: ${stderr}`)));
  })));
  assert.equal(results.filter(result => result === '1').length, 1);
  assert.equal(results.filter(result => result === '0').length, 7);
  assert.equal(createE2eeCycleGuard({ filePath: marker }).claim(), false);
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
