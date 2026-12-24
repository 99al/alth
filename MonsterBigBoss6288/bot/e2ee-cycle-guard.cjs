'use strict';

const fs = require('node:fs');
const path = require('node:path');
const DEFAULT_E2EE_CYCLE_MARKER_PATH = '/data/.bot2-e2ee-init-once';

function createE2eeCycleGuard({
  filePath = DEFAULT_E2EE_CYCLE_MARKER_PATH,
  fileSystem = fs,
} = {}) {
  if (typeof filePath !== 'string' || !filePath.startsWith('/')) {
    throw new TypeError('E2EE cycle marker path must be absolute');
  }
  if (!fileSystem || typeof fileSystem.openSync !== 'function' ||
      typeof fileSystem.writeFileSync !== 'function' ||
      typeof fileSystem.fsyncSync !== 'function' ||
      typeof fileSystem.closeSync !== 'function') {
    throw new TypeError('A compatible filesystem is required');
  }

  let claimedInProcess = false;

  function claim() {
    if (claimedInProcess) return false;
    claimedInProcess = true;

    let descriptor;
    let directoryDescriptor;
    try {
      descriptor = fileSystem.openSync(filePath, 'wx', 0o600);
      fileSystem.writeFileSync(descriptor, 'E2EE_INITIALIZATION_CYCLE_CLAIMED\n');
      fileSystem.fsyncSync(descriptor);
      // The file's data and its parent directory entry must both be durable
      // before a client can be created. Failure at either step is fail-closed.
      directoryDescriptor = fileSystem.openSync(path.dirname(filePath), 'r');
      fileSystem.fsyncSync(directoryDescriptor);
      return true;
    } catch {
      return false;
    } finally {
      if (directoryDescriptor !== undefined) {
        try { fileSystem.closeSync(directoryDescriptor); } catch {}
      }
      if (descriptor !== undefined) {
        try { fileSystem.closeSync(descriptor); } catch {}
      }
    }
  }

  return Object.freeze({
    claim,
    get claimedInProcess() { return claimedInProcess; },
  });
}

module.exports = {
  DEFAULT_E2EE_CYCLE_MARKER_PATH,
  createE2eeCycleGuard,
};
