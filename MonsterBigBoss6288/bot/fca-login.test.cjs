'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loginPromiseApi } = require('./fca-login.cjs');

const credentials = Object.freeze({ appState: Object.freeze([{ key: 'synthetic-cookie', value: 'not-a-session' }]) });
const options = Object.freeze({ listenEvents: true, autoMarkRead: false });

test('extracts the direct API returned by the pinned FCA Promise login', async () => {
  const expectedApi = Object.freeze({ listenMqtt() {}, sendMessage() {} });
  let calls = 0;
  const api = await loginPromiseApi(async (receivedCredentials, receivedOptions) => {
    calls += 1;
    assert.strictEqual(receivedCredentials, credentials);
    assert.strictEqual(receivedOptions, options);
    return expectedApi;
  }, credentials, options);
  assert.equal(calls, 1);
  assert.strictEqual(api, expectedApi);
});

test('retains support for legacy login contexts containing api', async () => {
  const expectedApi = Object.freeze({ listenMqtt() {}, sendMessage() {} });
  const result = await loginPromiseApi(async () => ({ api: expectedApi, lastSeqId: 'synthetic-sequence' }), {}, {});
  assert.strictEqual(result, expectedApi);
});

test('rejects invalid login results and non-function login values', async () => {
  await assert.rejects(loginPromiseApi(async () => ({ lastSeqId: 'synthetic-sequence' }), {}, {}), /FCA login returned no API context/);
  await assert.rejects(loginPromiseApi(null, {}, {}), /FCA login must be a function/);
});

test('propagates a mocked login rejection without logging in or exposing its reason', async () => {
  const marker = 'synthetic-private-login-failure';
  await assert.rejects(loginPromiseApi(async () => { throw new Error(marker); }, {}, {}), new RegExp(marker));
});
