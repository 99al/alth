'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createCommandStateStore } = require('./command-state.cjs');
const { createAddLockHandler, eventDepartedIDs, parseAddLockCommand } = require('./addlock.cjs');

const BOT_ID = '9000000001';
const ADMIN_ID = '8000000001';
const GROUP_ID = '7000000001';
const MEMBER_ID = '6000000001';
const TARGET_ONE = '5000000001';
const TARGET_TWO = '4000000001';

function makeFixture(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'addlock-test-'));
  const filePath = path.join(dir, 'state.json');
  const participants = new Set(options.participants || [BOT_ID, ADMIN_ID, MEMBER_ID]);
  const admins = new Set(options.admins || [BOT_ID, ADMIN_ID]);
  const messages = [];
  const added = [];
  const validated = [];
  const api = {
    getCurrentUserID: () => BOT_ID,
    getThreadInfo: async threadID => {
      assert.equal(String(threadID), GROUP_ID);
      return { isGroup: true, participantIDs: [...participants], adminIDs: [...admins] };
    },
    getUserInfo: async id => {
      validated.push(String(id));
      if (options.invalidIDs && options.invalidIDs.has(String(id))) return {};
      return { [String(id)]: { id: String(id), name: 'test account' } };
    },
    addUserToGroup: async (id, threadID) => {
      assert.equal(String(threadID), GROUP_ID);
      added.push(String(id));
      if (options.addFailure) throw options.addFailure;
      participants.add(String(id));
      return { success: true };
    },
    sendMessage: async (message, threadID) => {
      messages.push({ message: String(message), threadID: String(threadID) });
      return true;
    }
  };
  const store = createCommandStateStore({ filePath });
  const handler = createAddLockHandler({ store, now: options.now || (() => 1_800_000_000_000) });
  const command = (body, overrides = {}) => handler.handleCommand(api, {
    type: 'message', isGroup: true, threadID: GROUP_ID, senderID: ADMIN_ID, body,
    ...overrides
  }, { isAdmin: id => id === ADMIN_ID });
  const event = (messageID, departedID = MEMBER_ID, overrides = {}) => ({
    type: 'event', isGroup: true, threadID: GROUP_ID, messageID, timestamp: '1800000000000',
    logMessageType: 'log:unsubscribe', logMessageData: { leftParticipantFbId: departedID },
    ...overrides
  });
  return { dir, filePath, participants, admins, messages, added, validated, api, store, handler, command, event };
}

function cleanup(fixture) {
  fs.rmSync(fixture.dir, { recursive: true, force: true });
}

async function configure(fixture, ids = [TARGET_ONE]) {
  await fixture.command(`AddLock إضافة ${ids.join(' ')}`);
  await fixture.command('AddLock تفعيل');
}

test('parser recognizes the AddLock command and Arabic/English actions only', () => {
  assert.equal(parseAddLockCommand('hello'), null);
  assert.deepEqual(parseAddLockCommand('AddLock إضافة 123 456'), { action: 'add', ids: ['123', '456'] });
  assert.deepEqual(parseAddLockCommand('addlock on'), { action: 'enable', ids: [] });
  assert.deepEqual(eventDepartedIDs({ logMessageType: 'log:unsubscribe', logMessageData: { leftParticipantFbId: ['123', '456'] } }), ['123', '456']);
  assert.deepEqual(eventDepartedIDs({ logMessageType: 'log:subscribe', logMessageData: { leftParticipantFbId: '123' } }), []);
});

test('a listed administrator of this exact group can configure AddLock', async () => {
  const f = makeFixture();
  try {
    await f.command(`AddLock إضافة ${TARGET_ONE}`);
    assert.deepEqual(f.store.get('AddLock', GROUP_ID).ids, [TARGET_ONE]);
    assert.deepEqual(f.validated, [TARGET_ONE]);
  } finally { cleanup(f); }
});

test('a non-admin is rejected without changing state even if an external admin checker approves', async () => {
  const f = makeFixture();
  try {
    await f.handler.handleCommand(f.api, { isGroup: true, threadID: GROUP_ID, senderID: '123456789', body: `AddLock إضافة ${TARGET_ONE}` }, { isAdmin: () => true });
    assert.equal(f.store.get('AddLock', GROUP_ID), undefined);
    assert.equal(f.validated.length, 0);
    assert.match(f.messages.at(-1).message, /المخوّلين/u);
  } finally { cleanup(f); }
});

test('the bot identity does not bypass this group\'s admin list', async () => {
  const f = makeFixture({ admins: [ADMIN_ID] });
  try {
    await f.handler.handleCommand(f.api, { isGroup: true, threadID: GROUP_ID, senderID: BOT_ID, body: `AddLock إضافة ${TARGET_ONE}` });
    assert.equal(f.store.get('AddLock', GROUP_ID), undefined);
    assert.equal(f.validated.length, 0);
    assert.match(f.messages.at(-1).message, /المخوّلين/u);
  } finally { cleanup(f); }
});

test('AddLock management by direct message is rejected without reply or state change', async () => {
  const f = makeFixture();
  try {
    const handled = await f.handler.handleCommand(f.api, {
      isGroup: false, threadID: '6000000009', senderID: ADMIN_ID, body: `AddLock إضافة ${TARGET_ONE}`
    }, { isAdmin: () => true });
    assert.equal(handled, true);
    assert.equal(f.messages.length, 0);
    assert.equal(f.store.get('AddLock', '6000000009'), undefined);
    assert.equal(f.validated.length, 0);
  } finally { cleanup(f); }
});

test('non-AddLock group commands and private bot-admin command authorization remain unaffected', () => {
  const fsText = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
  assert.match(fsText, /if \(addLockRuntime[\s\S]*handleCommand\(api, event, \{ isAdmin: canAdmin \}\)\) return;/u);
  assert.match(fsText, /if \(!canAdmin\(senderID\)\) return;/u);
  assert.match(fsText, /body\.startsWith\('كاتش '\)/u);
  assert.match(fsText, /if \(matchedJareedName\)[\s\S]*if \(!canAdmin\(senderID\)\)/u);
});

test('validates each ID once when saving, supports multiple IDs, and lists them', async () => {
  const f = makeFixture();
  try {
    await f.command(`AddLock إضافة ${TARGET_ONE} ${TARGET_TWO} ${TARGET_ONE}`);
    assert.deepEqual(f.validated, [TARGET_ONE, TARGET_TWO]);
    assert.deepEqual(f.store.get('AddLock', GROUP_ID).ids, [TARGET_ONE, TARGET_TWO]);
    assert.equal(f.store.get('AddLock', GROUP_ID).enabled, false);
    await f.command('AddLock عرض');
    assert.match(f.messages.at(-1).message, new RegExp(TARGET_ONE));
    assert.match(f.messages.at(-1).message, new RegExp(TARGET_TWO));
  } finally { cleanup(f); }
});

test('does not save any IDs when one fails the single validation attempt', async () => {
  const f = makeFixture({ invalidIDs: new Set([TARGET_TWO]) });
  try {
    await f.command(`AddLock إضافة ${TARGET_ONE} ${TARGET_TWO}`);
    assert.deepEqual(f.validated, [TARGET_ONE, TARGET_TWO]);
    assert.equal(f.store.get('AddLock', GROUP_ID), undefined);
    assert.match(f.messages.at(-1).message, /لم يُحفظ شيء/u);
  } finally { cleanup(f); }
});

test('activation requires bot membership but not group-admin status', async () => {
  const f = makeFixture({ admins: [ADMIN_ID] });
  try {
    await f.command(`AddLock إضافة ${TARGET_ONE}`);
    await f.command('AddLock تفعيل');
    assert.equal(f.store.get('AddLock', GROUP_ID).enabled, true);
    assert.match(f.messages.at(-1).message, /AddLock مفعّل/u);
  } finally { cleanup(f); }
});

test('refuses activation when the bot is not a group member', async () => {
  const f = makeFixture({ participants: [ADMIN_ID, MEMBER_ID], admins: [ADMIN_ID] });
  try {
    await f.command(`AddLock إضافة ${TARGET_ONE}`);
    await f.command('AddLock تفعيل');
    assert.equal(f.store.get('AddLock', GROUP_ID).enabled, false);
    assert.match(f.messages.at(-1).message, /غير موجود عضوًا/u);
  } finally { cleanup(f); }
});

test('re-adds absent configured accounts after a member leaves, but ignores an exact duplicate event', async () => {
  const f = makeFixture();
  try {
    await configure(f, [TARGET_ONE, TARGET_TWO]);
    const e = f.event('leave-event-1');
    await f.handler.handleEvent(f.api, e);
    await f.handler.handleEvent(f.api, e);
    assert.deepEqual(f.added, [TARGET_ONE, TARGET_TWO]);
    assert.equal(f.store.get('AddLock', GROUP_ID).enabled, true);
  } finally { cleanup(f); }
});

test('attempts to add configured accounts when the bot is a member but not an admin', async () => {
  const f = makeFixture({ admins: [ADMIN_ID] });
  try {
    await configure(f);
    await f.handler.handleEvent(f.api, f.event('non-admin-bot-leave-event'));
    assert.deepEqual(f.added, [TARGET_ONE]);
    assert.equal(f.store.get('AddLock', GROUP_ID).enabled, true);
    assert.equal(f.messages.filter(entry => entry.message.includes('ليس عضوًا')).length, 0);
  } finally { cleanup(f); }
});

test('does not add accounts if the bot is no longer a member after activation', async () => {
  const f = makeFixture({ admins: [ADMIN_ID] });
  try {
    await configure(f);
    f.participants.delete(BOT_ID);
    await f.handler.handleEvent(f.api, f.event('bot-no-longer-member'));
    assert.deepEqual(f.added, []);
    assert.match(f.messages.at(-1).message, /غير موجود عضوًا/u);
  } finally { cleanup(f); }
});

test('reports a permission refusal safely for a non-admin bot and deduplicates the event', async () => {
  const f = makeFixture({ admins: [ADMIN_ID], addFailure: Object.assign(new Error('private detail'), { code: 403 }) });
  try {
    await configure(f);
    const event = f.event('non-admin-permission-refusal');
    await f.handler.handleEvent(f.api, event);
    await f.handler.handleEvent(f.api, event);
    assert.deepEqual(f.added, [TARGET_ONE]);
    assert.match(f.messages.at(-1).message, /صلاحية/u);
    assert.doesNotMatch(f.messages.at(-1).message, /private detail/u);
    assert.equal(f.store.get('AddLock', GROUP_ID).processedEvents.length, 1);
  } finally { cleanup(f); }
});

test('a distinct later departure retries an account only if it is no longer a member', async () => {
  const f = makeFixture();
  try {
    await configure(f);
    await f.handler.handleEvent(f.api, f.event('leave-event-1'));
    assert.deepEqual(f.added, [TARGET_ONE]);
    f.participants.delete(TARGET_ONE);
    await f.handler.handleEvent(f.api, f.event('leave-event-2', '3000000002'));
    assert.deepEqual(f.added, [TARGET_ONE, TARGET_ONE]);
  } finally { cleanup(f); }
});

test('does not call addUserToGroup when the configured account is already a member', async () => {
  const f = makeFixture({ participants: [BOT_ID, ADMIN_ID, MEMBER_ID, TARGET_ONE] });
  try {
    await configure(f);
    await f.handler.handleEvent(f.api, f.event('already-member-event'));
    assert.deepEqual(f.added, []);
  } finally { cleanup(f); }
});

test('does not act when the bot itself is the departing account', async () => {
  const f = makeFixture();
  try {
    await configure(f);
    await f.handler.handleEvent(f.api, f.event('bot-leave-event', BOT_ID));
    assert.deepEqual(f.added, []);
    assert.equal(f.messages.filter(entry => entry.message.includes('فشل AddLock')).length, 0);
  } finally { cleanup(f); }
});

test('reports a sanitized failure reason in the group without leaking raw API text', async () => {
  const f = makeFixture({ addFailure: Object.assign(new Error('raw secret detail'), { code: 403 }) });
  try {
    await configure(f);
    await f.handler.handleEvent(f.api, f.event('failed-add-event'));
    const message = f.messages.at(-1).message;
    assert.match(message, /فشل AddLock/u);
    assert.match(message, /صلاحية/u);
    assert.doesNotMatch(message, /raw secret detail/u);
    assert.match(message, /…0001/u);
  } finally { cleanup(f); }
});

test('configuration and processed event dedupe survive a handler/store restart', async () => {
  const f = makeFixture();
  try {
    await configure(f);
    await f.handler.handleEvent(f.api, f.event('persisted-event'));
    assert.deepEqual(f.added, [TARGET_ONE]);
    f.participants.delete(TARGET_ONE);
    const restartedStore = createCommandStateStore({ filePath: f.filePath });
    const restarted = createAddLockHandler({ store: restartedStore, now: () => 1_800_000_000_000 });
    const state = restartedStore.get('AddLock', GROUP_ID);
    assert.equal(state.enabled, true);
    assert.deepEqual(state.ids, [TARGET_ONE]);
    await restarted.handleEvent(f.api, f.event('persisted-event'));
    assert.deepEqual(f.added, [TARGET_ONE]);
  } finally { cleanup(f); }
});

test('disable and remove commands persist and remove the final ID disables AddLock', async () => {
  const f = makeFixture();
  try {
    await configure(f);
    await f.command(`AddLock حذف ${TARGET_ONE}`);
    assert.deepEqual(f.store.get('AddLock', GROUP_ID).ids, []);
    assert.equal(f.store.get('AddLock', GROUP_ID).enabled, false);
    await f.command('AddLock تشغيل');
    assert.match(f.messages.at(-1).message, /أضف حسابًا/u);
  } finally { cleanup(f); }
});
