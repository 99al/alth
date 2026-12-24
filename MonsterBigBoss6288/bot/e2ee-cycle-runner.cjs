'use strict';

function createE2eeCycleRunner({
  claimCycle,
  pauseCampaigns,
  finishCampaignCycle,
  createIntegration,
  sendGate,
  onReady = () => {},
  onFailure = () => {},
} = {}) {
  if (typeof claimCycle !== 'function' || typeof pauseCampaigns !== 'function' ||
      typeof finishCampaignCycle !== 'function' || typeof createIntegration !== 'function') {
    throw new TypeError('E2EE cycle runner dependencies are required');
  }
  if (sendGate && (typeof sendGate.block !== 'function' || typeof sendGate.drain !== 'function' ||
      typeof sendGate.release !== 'function')) {
    throw new TypeError('A compatible E2EE send gate is required');
  }

  let attempted = false;

  function fail(reason, integration) {
    try { finishCampaignCycle(false); } catch {}
    try { onFailure(reason); } catch {}
    if (integration && typeof integration.stop === 'function') {
      Promise.resolve().then(() => integration.stop()).catch(() => {});
    }
    return false;
  }

  async function start(api) {
    if (attempted) return false;
    attempted = true;

    let sendGateBlocked = false;
    try {
      if (sendGate) {
        sendGateBlocked = true;
        try {
          sendGate.block();
          await sendGate.drain();
        } catch {
          return fail('send_gate_failed');
        }
      }

      try { await pauseCampaigns(); }
      catch { return fail('campaign_pause_failed'); }

      let claimed = false;
      try { claimed = claimCycle() === true; } catch {}
      if (!claimed) return fail('cycle_already_claimed');

      let integration;
      try {
        integration = createIntegration(api);
        if (!integration || typeof integration.start !== 'function' || typeof integration.stop !== 'function') {
          return fail('integration_unavailable', integration);
        }
        const client = await integration.start();
        if (!client) return fail('initialization_failed', integration);
        const ready = await onReady(api, integration, client);
        if (ready === false) return fail('readiness_rejected', integration);
        try { finishCampaignCycle(true); } catch { return fail('campaign_gate_failed', integration); }
        return true;
      } catch {
        return fail('initialization_failed', integration);
      }
    } finally {
      if (sendGateBlocked) {
        try { sendGate.release(); } catch {}
      }
    }
  }

  return Object.freeze({
    start,
    get attempted() { return attempted; },
  });
}

module.exports = { createE2eeCycleRunner };
