'use strict';

const commandState = require('./command-state.cjs').defaultStore;

// Retained only as a legacy key; this feature no longer reads or requires recipient opt-in.
const CONSENT_STORE = 'remote-jareed-consents';
const CAMPAIGN_STORE = 'remote-jareed-campaigns';
const INTERVAL_MS = 2 * 60 * 1000;
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 720;
const MAX_MESSAGE_LENGTH = 1000;
const MAX_ACTIVE_CAMPAIGNS = 1;
const FLOW_TTL_MS = 5 * 60 * 1000;
const ID_RE = /^[1-9]\d{4,23}$/u;
const COMMAND = 'جريدة';

function normalizeDigits(value) {
  return String(value)
    .replace(/[٠-٩]/gu, digit => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/gu, digit => String(digit.charCodeAt(0) - 0x06f0));
}

function isPrivate(event) {
  if (!event || event.isGroup === true) return false;
  const threadID = String(event.threadID || '');
  const senderID = String(event.senderID || '');
  return event.isGroup === false || Boolean(threadID && senderID && threadID === senderID);
}

function flowKey(threadID, senderID) {
  return `${String(threadID)}\u0000${String(senderID)}`;
}

function validCampaign(value, recipientID, now = Date.now()) {
  return Boolean(value && typeof value === 'object' &&
    value.stoppedAt === undefined &&
    value.recipientID === String(recipientID) && ID_RE.test(value.recipientID) &&
    typeof value.message === 'string' && value.message.trim().length > 0 && value.message.length <= MAX_MESSAGE_LENGTH &&
    Number.isSafeInteger(value.startedAt) && Number.isSafeInteger(value.expiresAt) &&
    value.expiresAt === value.startedAt + MAX_DURATION_MS &&
    Number.isSafeInteger(value.nextSendAt) &&
    Number.isSafeInteger(value.attempts) && value.attempts >= 0 && value.attempts <= MAX_ATTEMPTS &&
    typeof value.adminID === 'string' && ID_RE.test(value.adminID) &&
    typeof value.controlThreadID === 'string' && value.controlThreadID.length > 0 && value.controlThreadID.length <= 256 &&
    value.startedAt <= now + 60_000);
}

function createRemoteJareed({ store = commandState, now = () => Date.now() } = {}) {
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function' ||
      typeof store.remove !== 'function' || typeof store.getAll !== 'function') {
    throw new TypeError('A compatible command-state store is required');
  }

  const pendingSetups = new Map();
  const pendingConfirmations = new Map();
  const pendingResumes = new Map();
  const active = new Map();
  const inFlightCampaignSends = new Set();
  let e2eeCyclePaused = false;

  function readCampaign(recipientID) {
    try {
      const campaign = store.get(CAMPAIGN_STORE, String(recipientID));
      if (!validCampaign(campaign, String(recipientID), Number(now()))) return null;
      if (Number(now()) >= campaign.expiresAt || campaign.attempts >= MAX_ATTEMPTS) {
        try { store.remove(CAMPAIGN_STORE, String(recipientID)); } catch {}
        return null;
      }
      return campaign;
    } catch {
      return null;
    }
  }

  function hasCampaignCapacity(recipientID) {
    const targetID = String(recipientID);
    for (const activeID of active.keys()) {
      if (activeID === targetID || active.size >= MAX_ACTIVE_CAMPAIGNS) return false;
    }
    let saved;
    try { saved = store.getAll(CAMPAIGN_STORE); }
    catch { return false; }
    const currentTime = Number(now());
    for (const [savedID, campaign] of Object.entries(saved)) {
      if (active.has(savedID)) return false;
      if (validCampaign(campaign, savedID, currentTime) && currentTime < campaign.expiresAt && campaign.attempts < MAX_ATTEMPTS) {
        return false;
      }
    }
    return true;
  }

  async function reply(api, event, text) {
    if (!api || typeof api.sendMessage !== 'function') return false;
    await Promise.resolve(api.sendMessage(text, String(event.threadID || '')));
    return true;
  }

  function clearTimer(entry) {
    if (entry && entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  async function notifyControl(entry, text) {
    if (!entry || !entry.api || typeof entry.api.sendMessage !== 'function') return;
    try { await Promise.resolve(entry.api.sendMessage(text, entry.campaign.controlThreadID)); } catch {}
  }

  function removeCampaignState(recipientID) {
    try { store.remove(CAMPAIGN_STORE, String(recipientID)); return true; }
    catch { return false; }
  }

  function markCampaignStopped(campaign, reason) {
    if (!campaign || !campaign.recipientID) return false;
    try {
      store.set(CAMPAIGN_STORE, campaign.recipientID, {
        ...campaign,
        stoppedAt: Number(now()),
        stopReason: String(reason || 'stopped').slice(0, 40),
      });
      return true;
    } catch {
      return false;
    }
  }

  function endCampaign(entry, { message, notify = true, reason = 'stopped' } = {}) {
    const recipientID = entry.campaign.recipientID;
    if (active.get(recipientID) === entry) active.delete(recipientID);
    clearTimer(entry);
    const marked = markCampaignStopped(entry.campaign, reason);
    const removed = removeCampaignState(recipientID);
    if (notify && message) {
      const suffix = removed || marked ? '' : ' تعذر حفظ الإيقاف في التخزين الدائم؛ تحقّق من حالة الخدمة.';
      void notifyControl(entry, `${message}${suffix}`);
    }
    return removed || marked;
  }

  function scheduleAttempt(entry, delay) {
    if (active.get(entry.campaign.recipientID) !== entry) return false;
    clearTimer(entry);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void attemptCampaign(entry);
    }, Math.max(0, Number(delay) || 0));
    return true;
  }

  async function attemptCampaign(entry) {
    const campaign = entry.campaign;
    const recipientID = campaign.recipientID;
    if (e2eeCyclePaused || active.get(recipientID) !== entry) return;

    const currentTime = Number(now());
    if (currentTime >= campaign.expiresAt || campaign.attempts >= MAX_ATTEMPTS) {
      endCampaign(entry, {
        message: `✅ انتهت حملة «${COMMAND}» للمستلم ${recipientID} عند حدّها الزمني أو حدّ الإرسال.`,
      });
      return;
    }

    if (typeof entry.sendCampaignMessage !== 'function') {
      endCampaign(entry, { message: `⏹️ توقفت حملة «${COMMAND}» للمستلم ${recipientID} لعدم توفر مرسل E2EE.` });
      return;
    }

    campaign.attempts += 1;
    campaign.nextSendAt = currentTime + INTERVAL_MS;
    try {
      // Persist the consumed attempt before sending so a crash cannot replay it.
      store.set(CAMPAIGN_STORE, recipientID, campaign);
    } catch {
      endCampaign(entry, { message: `⏹️ لم يبدأ إرسال «${COMMAND}» للمستلم ${recipientID} لتعذر حفظ حالة المحاولة.` });
      return;
    }

    let resolveInFlight;
    const trackedSend = new Promise(resolve => { resolveInFlight = resolve; });
    inFlightCampaignSends.add(trackedSend);
    try {
      await entry.sendCampaignMessage(campaign.message, recipientID);
    } catch {
      endCampaign(entry, { message: `⏹️ توقفت حملة «${COMMAND}» للمستلم ${recipientID} بعد تعذّر محاولة الإرسال؛ لن أكرر المحاولة تلقائيًا.` });
      return;
    } finally {
      inFlightCampaignSends.delete(trackedSend);
      resolveInFlight();
    }

    if (active.get(recipientID) !== entry) return;
    const afterSend = Number(now());
    if (afterSend >= campaign.expiresAt || campaign.attempts >= MAX_ATTEMPTS) {
      endCampaign(entry, {
        message: `✅ انتهت حملة «${COMMAND}» للمستلم ${recipientID} عند حدّها الزمني أو حدّ الإرسال.`,
      });
      return;
    }
    campaign.nextSendAt = afterSend + INTERVAL_MS;
    try {
      store.set(CAMPAIGN_STORE, recipientID, campaign);
    } catch {
      endCampaign(entry, { message: `⏹️ توقفت حملة «${COMMAND}» للمستلم ${recipientID} لتعذّر حفظ توقيت المحاولة التالية.` });
      return;
    }
    scheduleAttempt(entry, campaign.nextSendAt - afterSend);
  }

  function startCampaign(api, campaign, sendCampaignMessage) {
    const recipientID = campaign.recipientID;
    if (e2eeCyclePaused || active.has(recipientID)) return false;
    const existing = readCampaign(recipientID);
    if (existing && existing.startedAt !== campaign.startedAt) return false;
    const entry = { api, campaign, sendCampaignMessage, timer: null };
    active.set(recipientID, entry);
    const delay = Math.max(0, campaign.nextSendAt - Number(now()));
    scheduleAttempt(entry, delay);
    return true;
  }

  function stopCampaign(recipientID, { notify = false } = {}) {
    const id = String(recipientID);
    for (const [key, pending] of pendingResumes) {
      if (pending.recipientID === id) pendingResumes.delete(key);
    }
    const entry = active.get(id);
    if (entry) {
      if (active.get(id) === entry) active.delete(id);
      clearTimer(entry);
    }
    let campaign = entry && entry.campaign;
    if (!campaign) {
      try { campaign = store.get(CAMPAIGN_STORE, id); } catch {}
    }
    const marked = markCampaignStopped(campaign, 'admin_or_recipient_stop');
    let removed;
    try { removed = store.remove(CAMPAIGN_STORE, id); }
    catch { removed = false; }
    if (entry && notify) {
      const text = removed || marked
        ? `⏹️ أوقفت حملة «${COMMAND}» للمستلم ${id}.`
        : `⏹️ أوقفت الإرسال الجاري للمستلم ${id}، لكن تعذر حفظ الإيقاف الدائم.`;
      void notifyControl(entry, text);
    }
    return Boolean(entry || removed || marked);
  }

  function pauseAll() {
    const count = active.size;
    for (const entry of active.values()) clearTimer(entry);
    active.clear();
    pendingSetups.clear();
    pendingConfirmations.clear();
    pendingResumes.clear();
    return count;
  }

  async function pauseForE2eeCycle() {
    e2eeCyclePaused = true;
    const pendingSends = [...inFlightCampaignSends];
    const pausedCount = pauseAll();
    await Promise.allSettled(pendingSends);
    return pausedCount;
  }

  function finishE2eeCycle(ready) {
    if (ready === true) e2eeCyclePaused = false;
    return !e2eeCyclePaused;
  }

  async function handle(api, event, dependencies = {}) {
    if (!event || typeof event.body !== 'string') return false;
    const body = String(event.body).trim();
    const senderID = String(event.senderID || '');
    const threadID = String(event.threadID || '');
    const isAdmin = typeof dependencies.isAdmin === 'function' && dependencies.isAdmin(senderID) === true;
    const privateMessage = isPrivate(event);
    const hasOtherActiveCampaign = () => {
      try {
        return typeof dependencies.hasOtherActiveCampaign === 'function' && dependencies.hasOtherActiveCampaign() === true;
      } catch {
        return true;
      }
    };

    if (privateMessage && ID_RE.test(senderID) && (
      body === `${COMMAND} إيقاف` || body === `${COMMAND} ايقاف` ||
      body === `${COMMAND} إلغاء الموافقة` || body === `${COMMAND} الغاء الموافقة`
    )) {
      const stopped = stopCampaign(senderID);
      await reply(api, event, stopped
        ? '⏹️ أوقفت الحملة والرسائل المكررة لهذا الحساب.'
        : 'ℹ️ لا توجد حملة نشطة لهذا الحساب.');
      return true;
    }

    if (event.isGroup !== true || !threadID || !/^جريدة(?:\s|$)/u.test(body)) return false;

    const normalizedBody = normalizeDigits(body);
    const suffix = normalizedBody === COMMAND ? '' : normalizedBody.slice(COMMAND.length).trim();
    const recognized = suffix === '' || suffix === 'إلغاء' || suffix === 'الغاء' || suffix === 'تأكيد' ||
      /^استئناف(?:\s|$)/u.test(suffix) ||
      /^رسالة(?:\s|$)/u.test(suffix) || /^إلى(?:\s|$)/u.test(suffix) || /^(?:إيقاف|ايقاف)\s+\S+$/u.test(suffix);
    if (!recognized) return false;
    if (!isAdmin) return true;

    const key = flowKey(threadID, senderID);
    const pendingSetup = pendingSetups.get(key);
    if (pendingSetup && Number(now()) - pendingSetup.createdAt > FLOW_TTL_MS) pendingSetups.delete(key);
    const confirmation = pendingConfirmations.get(key);
    if (confirmation && Number(now()) - confirmation.createdAt > FLOW_TTL_MS) pendingConfirmations.delete(key);

    if (suffix === '') {
      pendingSetups.set(key, { createdAt: Number(now()), step: 'message' });
      pendingConfirmations.delete(key);
      pendingResumes.delete(key);
      await reply(api, event, `📝 اكتب الرسالة بهذه الصيغة: «${COMMAND} رسالة <نص الرسالة>».`);
      return true;
    }

    if (suffix === 'إلغاء' || suffix === 'الغاء') {
      const hadPending = pendingSetups.delete(key) || pendingConfirmations.delete(key) || pendingResumes.delete(key);
      await reply(api, event, hadPending ? '✅ أُلغيت الإعدادات المعلّقة.' : 'ℹ️ لا يوجد إعداد معلّق.');
      return true;
    }

    const resumeConfirmationMatch = suffix.match(/^استئناف\s+تأكيد\s+([1-9]\d{4,23})$/u);
    if (resumeConfirmationMatch) {
      const recipientID = resumeConfirmationMatch[1];
      const pending = pendingResumes.get(key);
      if (!pending || pending.recipientID !== recipientID || Number(now()) - pending.createdAt > FLOW_TTL_MS) {
        pendingResumes.delete(key);
        await reply(api, event, `ℹ️ لا توجد معاينة استئناف سارية للمستلم ${recipientID}. أرسل «${COMMAND} استئناف ${recipientID}» أولًا.`);
        return true;
      }
      if (e2eeCyclePaused || dependencies.secureSendReady !== true || typeof dependencies.sendCampaignMessage !== 'function') {
        await reply(api, event, '⏸️ لم تُستأنف الحملة لأن اتصال E2EE غير جاهز. أعد التأكيد بعد ظهور جاهزية E2EE.');
        return true;
      }
      if (hasOtherActiveCampaign()) {
        pendingResumes.delete(key);
        await reply(api, event, '⚠️ توجد حملة legacy نشطة؛ أوقفها أولًا قبل استئناف حملة أخرى.');
        return true;
      }
      const campaign = readCampaign(recipientID);
      if (!campaign || campaign.startedAt !== pending.startedAt) {
        pendingResumes.delete(key);
        await reply(api, event, `⚠️ لم تعد الحملة المحفوظة للمستلم ${recipientID} متاحة للاستئناف.`);
        return true;
      }
      if (active.size >= MAX_ACTIVE_CAMPAIGNS || !startCampaign(api, campaign, dependencies.sendCampaignMessage)) {
        pendingResumes.delete(key);
        await reply(api, event, '⚠️ توجد حملة أخرى نشطة؛ أوقفها أولًا قبل الاستئناف.');
        return true;
      }
      pendingResumes.delete(key);
      await reply(api, event, `✅ تم استئناف الحملة للمستلم ${recipientID} بعد تأكيد المشرف؛ سيُرسل الموعد التالي المحفوظ أو يبدأ الآن إذا حان موعده.`);
      return true;
    }

    const resumePreviewMatch = suffix.match(/^استئناف\s+([1-9]\d{4,23})$/u);
    if (resumePreviewMatch) {
      const recipientID = resumePreviewMatch[1];
      const campaign = readCampaign(recipientID);
      if (!campaign) {
        pendingResumes.delete(key);
        await reply(api, event, `ℹ️ لا توجد حملة محفوظة قابلة للاستئناف للمستلم ${recipientID}.`);
        return true;
      }
      if (active.has(recipientID)) {
        await reply(api, event, `ℹ️ الحملة للمستلم ${recipientID} نشطة بالفعل.`);
        return true;
      }
      pendingResumes.set(key, {
        createdAt: Number(now()),
        recipientID,
        startedAt: campaign.startedAt,
      });
      const remaining = Math.max(0, MAX_ATTEMPTS - campaign.attempts);
      await reply(api, event,
        `معاينة استئناف الحملة المحفوظة:\nالمستلم: ${recipientID}\nالرسالة: ${campaign.message}\nالمتبقي: ${remaining} محاولة كحد أقصى، وتنتهي الحملة في موعدها الأصلي.\nلن يُرسل شيء قبل تأكيدك الصريح. للاستئناف أرسل «${COMMAND} استئناف تأكيد ${recipientID}»، وللإلغاء «${COMMAND} إلغاء».`);
      return true;
    }

    if (suffix === 'تأكيد') {
      const pending = pendingConfirmations.get(key);
      if (!pending) {
        await reply(api, event, `ℹ️ لا توجد معاينة بانتظار التأكيد. ابدأ بـ«${COMMAND}».`);
        return true;
      }
      if (e2eeCyclePaused || dependencies.secureSendReady !== true || typeof dependencies.sendCampaignMessage !== 'function') {
        await reply(api, event, '⏸️ لم تبدأ الحملة لأن اتصال E2EE غير جاهز. أعد التأكيد بعد ظهور جاهزية E2EE.');
        return true;
      }
      if (active.has(pending.recipientID) || readCampaign(pending.recipientID) ||
          !hasCampaignCapacity(pending.recipientID) || hasOtherActiveCampaign()) {
        pendingConfirmations.delete(key);
        await reply(api, event, `⚠️ توجد حملة محفوظة بالفعل أو حملة أخرى نشطة؛ يُسمح بحملة واحدة في الوقت نفسه.`);
        return true;
      }
      const startedAt = Number(now());
      const campaign = {
        recipientID: pending.recipientID,
        message: pending.message,
        startedAt,
        expiresAt: startedAt + MAX_DURATION_MS,
        nextSendAt: startedAt,
        attempts: 0,
        adminID: senderID,
        controlThreadID: threadID,
      };
      try { store.set(CAMPAIGN_STORE, campaign.recipientID, campaign); }
      catch {
        pendingConfirmations.delete(key);
        await reply(api, event, '❌ تعذر حفظ الحملة؛ لم يبدأ الإرسال.');
        return true;
      }
      if (!startCampaign(api, campaign, dependencies.sendCampaignMessage)) {
        try { store.remove(CAMPAIGN_STORE, campaign.recipientID); } catch {}
        pendingConfirmations.delete(key);
        await reply(api, event, '❌ لم أتمكن من بدء الحملة.');
        return true;
      }
      pendingConfirmations.delete(key);
      await reply(api, event, `✅ بدأت الحملة للمستلم ${campaign.recipientID}: محاولة أولى الآن، ثم كل دقيقتين، وتتوقف تلقائيًا خلال 24 ساعة أو بعد 720 محاولة. للإيقاف: «${COMMAND} إيقاف ${campaign.recipientID}».`);
      return true;
    }

    if (/^(?:إيقاف|ايقاف)(?:\s|$)/u.test(suffix)) {
      const match = suffix.match(/^(?:إيقاف|ايقاف)\s+([1-9]\d{4,23})$/u);
      if (!match) {
        await reply(api, event, `⚠️ الصيغة: ${COMMAND} إيقاف <آيدي المستلم>`);
        return true;
      }
      const stopped = stopCampaign(match[1]);
      await reply(api, event, stopped
        ? `✅ أُوقفت الحملة للمستلم ${match[1]}.`
        : `ℹ️ لا توجد حملة نشطة للمستلم ${match[1]}.`);
      return true;
    }

    if (/^رسالة(?:\s|$)/u.test(suffix)) {
      const setup = pendingSetups.get(key);
      const message = suffix.slice('رسالة'.length).trim();
      if (!setup || setup.step !== 'message') {
        await reply(api, event, `ابدأ أولًا بإرسال «${COMMAND}» في هذه المجموعة.`);
        return true;
      }
      if (!message || message.length > MAX_MESSAGE_LENGTH) {
        await reply(api, event, `⚠️ يجب أن تكون الرسالة بين حرف واحد و${MAX_MESSAGE_LENGTH} حرفًا.`);
        return true;
      }
      setup.message = message;
      setup.step = 'recipient';
      setup.createdAt = Number(now());
      await reply(api, event, `👤 أرسل آيدي المستلم بهذه الصيغة: «${COMMAND} إلى <الآيدي>». لن يبدأ الإرسال قبل معاينة الحملة وتأكيدك.`);
      return true;
    }

    if (/^إلى(?:\s|$)/u.test(suffix)) {
      const setup = pendingSetups.get(key);
      const recipientID = normalizeDigits(suffix.slice('إلى'.length).trim());
      if (!setup || setup.step !== 'recipient' || !setup.message) {
        await reply(api, event, `أرسل «${COMMAND}» ثم الرسالة أولًا.`);
        return true;
      }
      if (!ID_RE.test(recipientID)) {
        await reply(api, event, '⚠️ آيدي المستلم غير صالح.');
        return true;
      }
      if (active.has(recipientID) || readCampaign(recipientID)) {
        pendingSetups.delete(key);
        await reply(api, event, `⚠️ توجد حملة محفوظة للمستلم ${recipientID} بالفعل.`);
        return true;
      }
      if (!hasCampaignCapacity(recipientID)) {
        pendingSetups.delete(key);
        await reply(api, event, '⚠️ توجد حملة أخرى نشطة أو محفوظة؛ يُسمح بحملة واحدة في الوقت نفسه.');
        return true;
      }
      pendingSetups.delete(key);
      pendingConfirmations.set(key, {
        createdAt: Number(now()),
        recipientID,
        message: setup.message,
      });
      await reply(api, event,
        `معاينة الحملة:\nالمستلم: ${recipientID}\nالرسالة: ${setup.message}\nالفاصل: دقيقتان\nالمدة القصوى: 24 ساعة\nالحد الأقصى: 720 محاولة\nحملة واحدة في الوقت نفسه.\nالإرسال يستخدم E2EE فقط.\nللبدء أرسل «${COMMAND} تأكيد»، وللإلغاء «${COMMAND} إلغاء».`);
      return true;
    }

    return false;
  }

  return Object.freeze({ handle, pauseAll, pauseForE2eeCycle, finishE2eeCycle, stopCampaign,
    isActive: recipientID => recipientID === undefined ? active.size > 0 : active.has(String(recipientID)),
    hasActiveCampaigns: () => active.size > 0,
    constants: Object.freeze({ INTERVAL_MS, MAX_DURATION_MS, MAX_ATTEMPTS, MAX_MESSAGE_LENGTH }) });
}

const defaultRemoteJareed = createRemoteJareed();

module.exports = {
  COMMAND,
  CONSENT_STORE,
  CAMPAIGN_STORE,
  INTERVAL_MS,
  MAX_DURATION_MS,
  MAX_ATTEMPTS,
  MAX_MESSAGE_LENGTH,
  createRemoteJareed,
  defaultRemoteJareed,
};
