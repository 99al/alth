'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  isE2eeCycleExplicitlyEnabled,
  shouldBlockOutboundUntilE2eeReady,
  startE2eeCycleIfExplicitlyEnabled,
} = require('./e2ee-startup-policy.cjs');

test('E2EE enabled alone cannot start a cycle or touch the persistent marker', () => {
  let starts = 0;
  let markerClaims = 0;
  const runner = { start() { starts += 1; markerClaims += 1; } };
  const env = { BOT2_E2EE_ENABLED: 'true' };

  assert.equal(isE2eeCycleExplicitlyEnabled(env), false);
  assert.equal(shouldBlockOutboundUntilE2eeReady(env), true);
  assert.equal(startE2eeCycleIfExplicitlyEnabled({}, runner, env), null);
  assert.equal(starts, 0);
  assert.equal(markerClaims, 0);
});

test('the cycle requires both E2EE and the separate explicit cycle opt-in', async () => {
  let starts = 0;
  const runner = { start(api) { starts += 1; return Promise.resolve(api); } };

  assert.equal(startE2eeCycleIfExplicitlyEnabled({}, runner, { BOT2_E2EE_CYCLE_ENABLED: 'true' }), null);
  assert.equal(startE2eeCycleIfExplicitlyEnabled({}, runner, {
    BOT2_E2EE_ENABLED: 'true',
    BOT2_E2EE_CYCLE_ENABLED: 'false',
  }), null);
  assert.equal(starts, 0);
  assert.equal(isE2eeCycleExplicitlyEnabled({
    BOT2_E2EE_ENABLED: 'true',
    BOT2_E2EE_CYCLE_ENABLED: 'true',
  }), true);
  const api = { marker: 'mock' };
  const result = startE2eeCycleIfExplicitlyEnabled(api, runner, {
    BOT2_E2EE_ENABLED: 'true',
    BOT2_E2EE_CYCLE_ENABLED: 'true',
  });
  assert.equal(starts, 1);
  assert.equal(await result, api);
});

test('the outbound gate stays closed whenever E2EE is enabled but not ready', () => {
  assert.equal(shouldBlockOutboundUntilE2eeReady({ BOT2_E2EE_ENABLED: 'true' }), true);
  assert.equal(shouldBlockOutboundUntilE2eeReady({ BOT2_E2EE_ENABLED: 'false' }), false);
  assert.equal(shouldBlockOutboundUntilE2eeReady({}), false);
});
