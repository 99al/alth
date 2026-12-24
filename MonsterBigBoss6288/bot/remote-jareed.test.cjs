'use strict';

const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createCommandStateStore } = require('./command-state.cjs');
const { createRemoteJareed, CONSENT_STORE, CAMPAIGN_STORE, INTERVAL_MS, MAX_ATTEMPTS } = require('./remote-jareed.cjs');

const ADMIN_ID = '61596420267592';
const TARGET_ID = '61593671330821';
let instanceNumber = 0;

function harness() {
  const store = createCommandStateStore({
    filePath: path.join(os.tmpdir(), `bot2-remote-jareed-${process.pid}-${++instanceNumber}`, 'state.json'),
  });
  const command = createRemoteJareed({ store });
  const replies = [];
  const sent = [];
  const api = {
    async sendMessage(message, threadID) { replies.push({ message, threadID: String(threadID) }); },
  };
  const sendCampaignMessage = async (message, recipientID) => { sent.push({ message, recipientID: String(recipientID) }); };
  const admin = { isAdmin: id => String(id) === ADMIN_ID, secureSendReady: true, sendCampaignMessage };
  const group = { threadID: 'group-remote-1', senderID: ADMIN_ID, isGroup: true };
  const recipient = { threadID: TARGET_ID, senderID: TARGET_ID, isGroup: false };
  return { command, store, replies, sent, api, admin, group, recipient };
}

async function flush() {
  for (let index = 0; index < 8; index += 1) await new Promise(resolve => setImmediate(resolve));
}

async function preparePreview(h, message = 'رسالة اختبار', recipientID = TARGET_ID) {
  await h.command.handle(h.api, { ...h.group, body: 'جريدة' }, h.admin);
  await h.command.handle(h.api, { ...h.group, body: `جريدة رسالة ${message}` }, h.admin);
  await h.command.handle(h.api, { ...h.group, body: `جريدة إلى ${recipientID}` }, h.admin);
}

async function confirm(h, options = {}) {
  await h.command.handle(h.api, { ...h.group, body: 'جريدة تأكيد' }, { ...h.admin, ...options });
}

function cleanUp(t, h, extra = () => {}) {
  t.after(() => {
    h.command.pauseAll();
    extra();
    h.store.clear(CONSENT_STORE);
    h.store.clear(CAMPAIGN_STORE);
  });
}

test('admin can preview a campaign without any message from the recipient', async t => {
  const h = harness();
  cleanUp(t, h);
  await preparePreview(h, 'رسالة بلا خطوة من المستلم');
  assert.match(h.replies.at(-1).message, new RegExp(TARGET_ID));
  assert.match(h.replies.at(-1).message, /رسالة بلا خطوة من المستلم/u);
  assert.match(h.replies.at(-1).message, /حملة واحدة في الوقت نفسه/u);
  assert.equal(h.store.get(CONSENT_STORE, TARGET_ID), undefined);
  assert.equal(h.sent.length, 0);
});

test('admin group flow previews exact message and target, sends nothing before explicit confirmation, repeats every two minutes, and stops by target ID', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness();
  cleanUp(t, h);
  await preparePreview(h, 'مرحبًا');
  const preview = h.replies.at(-1).message;
  assert.match(preview, new RegExp(TARGET_ID));
  assert.match(preview, /مرحبًا/u);
  assert.match(preview, /دقيقتان/u);
  assert.match(preview, /720 محاولة/u);
  assert.match(preview, /E2EE فقط/u);
  assert.equal(h.sent.length, 0);

  await confirm(h);
  assert.equal(h.sent.length, 0);
  t.mock.timers.tick(0);
  await flush();
  assert.deepEqual(h.sent, [{ message: 'مرحبًا', recipientID: TARGET_ID }]);
  t.mock.timers.tick(INTERVAL_MS);
  await flush();
  assert.equal(h.sent.length, 2);

  await h.command.handle(h.api, { ...h.group, body: `جريدة إيقاف ${TARGET_ID}` }, h.admin);
  assert.equal(h.command.isActive(TARGET_ID), false);
  assert.equal(h.store.get(CAMPAIGN_STORE, TARGET_ID), undefined);
  t.mock.timers.tick(INTERVAL_MS * 5);
  await flush();
  assert.equal(h.sent.length, 2);
});

test('recipient can stop their own active campaign from private chat without prior in-bot opt-in', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness();
  cleanUp(t, h);
  await preparePreview(h, 'رسالة قابلة للإيقاف');
  await confirm(h);
  t.mock.timers.tick(0);
  await flush();
  assert.equal(h.sent.length, 1);
  await h.command.handle(h.api, { ...h.recipient, body: 'جريدة إيقاف' }, h.admin);
  assert.match(h.replies.at(-1).message, /أوقفت الحملة/u);
  assert.equal(h.command.isActive(TARGET_ID), false);
  assert.equal(h.store.get(CAMPAIGN_STORE, TARGET_ID), undefined);
  t.mock.timers.tick(INTERVAL_MS * 2);
  await flush();
  assert.equal(h.sent.length, 1);
});

test('campaign confirmation refuses to start unless the E2EE sender is ready', async t => {
  const h = harness();
  cleanUp(t, h);
  await preparePreview(h);
  await confirm(h, { secureSendReady: false });
  assert.match(h.replies.at(-1).message, /E2EE غير جاهز/u);
  assert.equal(h.store.get(CAMPAIGN_STORE, TARGET_ID), undefined);
  assert.equal(h.sent.length, 0);
});

test('unauthorized group controls are silently ignored and cannot create pending state', async t => {
  const h = harness();
  cleanUp(t, h);
  const before = h.replies.length;
  const handled = await h.command.handle(h.api, { ...h.group, senderID: '61500000000000', body: 'جريدة' }, h.admin);
  assert.equal(handled, true);
  assert.equal(h.replies.length, before);
  await h.command.handle(h.api, { ...h.group, body: 'جريدة رسالة ممنوع' }, h.admin);
  assert.match(h.replies.at(-1).message, /ابدأ أولًا/u);
});

test('E2EE send failures stop without retrying, while persistent attempts are advanced before dispatch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness();
  cleanUp(t, h);
  await preparePreview(h);
  const failingSender = async () => { throw new Error('synthetic send failure'); };
  await confirm(h, { sendCampaignMessage: failingSender });
  t.mock.timers.tick(0);
  await flush();
  assert.equal(h.store.get(CAMPAIGN_STORE, TARGET_ID), undefined);
  assert.equal(h.command.isActive(TARGET_ID), false);
  assert.equal(h.replies.some(item => /لن أكرر المحاولة تلقائيًا/u.test(item.message)), true);
});

test('E2EE pause never resumes automatically; only a separate admin confirmation after readiness resumes the campaign', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness();
  cleanUp(t, h);
  await preparePreview(h);
  await confirm(h);
  t.mock.timers.tick(0);
  await flush();
  assert.equal(h.sent.length, 1);
  await h.command.pauseForE2eeCycle();
  assert.equal(h.command.isActive(TARGET_ID), false);
  assert.equal(h.store.get(CAMPAIGN_STORE, TARGET_ID)?.recipientID, TARGET_ID);
  assert.equal(h.sent.length, 1);
  await h.command.handle(h.api, { ...h.group, body: `جريدة استئناف ${TARGET_ID}` }, h.admin);
  await h.command.handle(h.api, { ...h.group, body: `جريدة استئناف تأكيد ${TARGET_ID}` }, { ...h.admin, secureSendReady: false });
  assert.match(h.replies.at(-1).message, /E2EE غير جاهز/u);
  assert.equal(h.sent.length, 1);
  h.command.finishE2eeCycle(true);
  await h.command.handle(h.api, { ...h.group, body: `جريدة استئناف تأكيد ${TARGET_ID}` }, h.admin);
  t.mock.timers.tick(INTERVAL_MS);
  await flush();
  assert.equal(h.sent.length, 2);
  await h.command.handle(h.api, { ...h.group, body: `جريدة إيقاف ${TARGET_ID}` }, h.admin);
  t.mock.timers.tick(INTERVAL_MS * 4);
  await flush();
  assert.equal(h.sent.length, 2);
});

test('recipient stop persists across controller reload and leaves no campaign to resume', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness();
  let reloaded;
  cleanUp(t, h, () => reloaded?.pauseAll());
  await preparePreview(h, 'إيقاف دائم');
  await confirm(h);
  t.mock.timers.tick(0);
  await flush();
  assert.equal(h.sent.length, 1);

  await h.command.handle(h.api, { ...h.recipient, body: 'جريدة إيقاف' }, h.admin);
  assert.equal(h.store.get(CAMPAIGN_STORE, TARGET_ID), undefined);
  assert.equal(h.command.isActive(TARGET_ID), false);

  reloaded = createRemoteJareed({ store: h.store });
  assert.equal(typeof reloaded.resumeAll, 'undefined');
  t.mock.timers.tick(INTERVAL_MS * 3);
  await flush();
  assert.equal(h.sent.length, 1);
});

test('only one recipient campaign can be active at once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness();
  cleanUp(t, h);
  const otherID = '61593671330000';
  await preparePreview(h, 'الحملة الأولى');
  await confirm(h);
  t.mock.timers.tick(0);
  await flush();
  assert.equal(h.sent.length, 1);

  await h.command.handle(h.api, { ...h.group, body: 'جريدة' }, h.admin);
  await h.command.handle(h.api, { ...h.group, body: 'جريدة رسالة الحملة الثانية' }, h.admin);
  await h.command.handle(h.api, { ...h.group, body: `جريدة إلى ${otherID}` }, h.admin);
  assert.match(h.replies.at(-1).message, /حملة واحدة في الوقت نفسه/u);
  assert.equal(h.store.get(CAMPAIGN_STORE, otherID), undefined);
  await confirm(h);
  assert.equal(h.store.get(CAMPAIGN_STORE, otherID), undefined);
  assert.equal(h.sent.length, 1);
});

test('remote confirmation and resume refuse to run beside an active legacy campaign', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness();
  cleanUp(t, h);
  await preparePreview(h, 'حملة تتطلب قفلًا مشتركًا');
  await confirm(h, { hasOtherActiveCampaign: () => true });
  assert.equal(h.store.get(CAMPAIGN_STORE, TARGET_ID), undefined);
  assert.equal(h.sent.length, 0);
  assert.match(h.replies.at(-1).message, /حملة واحدة في الوقت نفسه/u);

  await preparePreview(h, 'حملة محفوظة للاستئناف');
  await confirm(h);
  await h.command.pauseForE2eeCycle();
  h.command.finishE2eeCycle(true);
  await h.command.handle(h.api, { ...h.group, body: `جريدة استئناف ${TARGET_ID}` }, h.admin);
  await h.command.handle(h.api, { ...h.group, body: `جريدة استئناف تأكيد ${TARGET_ID}` }, {
    ...h.admin,
    hasOtherActiveCampaign: () => true,
  });
  assert.equal(h.command.isActive(TARGET_ID), false);
  assert.match(h.replies.at(-1).message, /legacy نشطة/u);
  assert.equal(h.sent.length, 0);
});

test('second profile legacy `جريدة ايقاف` passes through to its existing handler', async t => {
  const h = harness();
  cleanUp(t, h);
  const legacyCalls = [];
  const legacyHandler = { async execute(_api, event) { legacyCalls.push(event.body); } };
  const { handleMessage } = require('./main.js');
  await handleMessage(h.api, { ...h.group, body: 'جريدة ايقاف' }, {
    commands: new Map([['جريدة', legacyHandler]]),
    isAdmin: id => String(id) === ADMIN_ID,
    isCommandEnabled: () => true,
    commandProfile: { id: 'second', nm: { commandName: 'nmm', aliases: [] }, jareed: { commandName: 'جريدة', aliases: ['جريدة البوت'] } },
    adminIdHandler: { async handle() { return false; } },
    remoteJareedHandler: h.command,
  });
  assert.deepEqual(legacyCalls, ['جريدة ايقاف']);
});

test('automatically stops after the 720-attempt limit even if no stop command is sent', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness();
  cleanUp(t, h);
  await preparePreview(h, 'حد الإرسال');
  await confirm(h);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    t.mock.timers.tick(attempt === 0 ? 0 : INTERVAL_MS);
    await flush();
  }
  assert.equal(h.sent.length, MAX_ATTEMPTS);
  assert.equal(h.command.isActive(TARGET_ID), false);
  assert.equal(h.store.get(CAMPAIGN_STORE, TARGET_ID), undefined);
  t.mock.timers.tick(INTERVAL_MS * 2);
  await flush();
  assert.equal(h.sent.length, MAX_ATTEMPTS);
});


test('persisted campaigns stay paused after E2EE startup and require a separate admin preview and confirmation to resume', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness();
  let reloaded;
  cleanUp(t, h, () => reloaded?.pauseAll());
  await preparePreview(h, 'استئناف بعد الجاهزية');
  await confirm(h);
  t.mock.timers.tick(0);
  await flush();
  assert.equal(h.sent.length, 1);
  await h.command.pauseForE2eeCycle();
  assert.equal(h.command.isActive(TARGET_ID), false);
  assert.equal(h.store.get(CAMPAIGN_STORE, TARGET_ID)?.recipientID, TARGET_ID);

  reloaded = createRemoteJareed({ store: h.store });
  t.mock.timers.tick(INTERVAL_MS * 3);
  await flush();
  assert.equal(h.sent.length, 1);
  assert.equal(typeof reloaded.resumeAll, 'undefined');
  assert.equal(reloaded.finishE2eeCycle(true), true);
  assert.equal(reloaded.isActive(TARGET_ID), false);
  assert.equal(h.sent.length, 1);

  await reloaded.handle(h.api, { ...h.group, body: `جريدة استئناف ${TARGET_ID}` }, h.admin);
  assert.match(h.replies.at(-1).message, /معاينة استئناف/u);
  assert.match(h.replies.at(-1).message, /استئناف بعد الجاهزية/u);
  assert.equal(h.sent.length, 1);
  await reloaded.handle(h.api, { ...h.group, body: `جريدة استئناف تأكيد ${TARGET_ID}` }, { ...h.admin, secureSendReady: false });
  assert.match(h.replies.at(-1).message, /E2EE غير جاهز/u);
  assert.equal(h.sent.length, 1);
  await reloaded.handle(h.api, { ...h.group, body: `جريدة استئناف تأكيد ${TARGET_ID}` }, h.admin);
  assert.match(h.replies.at(-1).message, /تم استئناف الحملة/u);
  t.mock.timers.tick(INTERVAL_MS * 2);
  await flush();
  assert.equal(h.sent.length, 2);
});

test('E2EE cycle pause waits for an in-flight send and schedules no further campaign attempts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness();
  cleanUp(t, h);
  await preparePreview(h, 'إيقاف آمن أثناء التهيئة');
  let releaseSend;
  let sendStarted;
  const started = new Promise(resolve => { sendStarted = resolve; });
  const slowSender = async (message, recipientID) => {
    sendStarted();
    await new Promise(resolve => { releaseSend = resolve; });
    h.sent.push({ message, recipientID: String(recipientID) });
  };
  await confirm(h, { sendCampaignMessage: slowSender });
  t.mock.timers.tick(0);
  await started;
  let pauseFinished = false;
  const pause = h.command.pauseForE2eeCycle().then(() => { pauseFinished = true; });
  await flush();
  assert.equal(pauseFinished, false);
  releaseSend();
  await pause;
  assert.equal(pauseFinished, true);
  assert.equal(h.sent.length, 1);
  assert.equal(h.command.isActive(TARGET_ID), false);
  h.command.finishE2eeCycle(true);
  t.mock.timers.tick(INTERVAL_MS * 3);
  await flush();
  assert.equal(h.sent.length, 1);
});
