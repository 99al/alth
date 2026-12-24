'use strict';

const E2EE_ENABLED_ENV = 'BOT2_E2EE_ENABLED';
const E2EE_CYCLE_OPT_IN_ENV = 'BOT2_E2EE_CYCLE_ENABLED';

function isE2eeCycleExplicitlyEnabled(env = process.env) {
  return env[E2EE_ENABLED_ENV] === 'true' && env[E2EE_CYCLE_OPT_IN_ENV] === 'true';
}

function shouldBlockOutboundUntilE2eeReady(env = process.env) {
  return env[E2EE_ENABLED_ENV] === 'true';
}

function startE2eeCycleIfExplicitlyEnabled(api, runner, env = process.env) {
  if (!isE2eeCycleExplicitlyEnabled(env)) return null;
  if (!runner || typeof runner.start !== 'function') throw new TypeError('An E2EE cycle runner is required');
  return runner.start(api);
}

module.exports = {
  E2EE_ENABLED_ENV,
  E2EE_CYCLE_OPT_IN_ENV,
  isE2eeCycleExplicitlyEnabled,
  shouldBlockOutboundUntilE2eeReady,
  startE2eeCycleIfExplicitlyEnabled,
};
