'use strict';

const crypto = require('node:crypto');

const STATE_KEY = 'AddLock';
const MAX_TARGETS = 20;
const MAX_PROCESSED_EVENTS = 256;
const PROCESSED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const FALLBACK_DEDUPE_BUCKET_MS = 10 * 1000;

function validUserID(value) {
  return /^[1-9]\d{0,39}$/.test(String(value == null ? '' : value));
}

function uniqueIDs(values) {
  const result = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const id = typeof value === 'string' || typeof value === 'number'
      ? String(value)
      : value && typeof value === 'object'
        ? String(value.id || value.userID || value.userId || value.uid || '')
        : '';
    if (validUserID(id) && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

function parseAddLockCommand(body) {
  const match = String(body || '').trim().match(/^addlock(?:\s+([\s\S]*))?$/iu);
  if (!match) return null;
  const rest = String(match[1] || '').trim();
  if (!rest) return { action: 'help', ids: [] };
  const parts = rest.split(/\s+/u);
  const rawAction = parts.shift().toLowerCase();
  const aliases = {
    add: 'add', 'إضافة': 'add', 'اضافة': 'add', 'أضف': 'add', 'اضف': 'add', 'ضف': 'add',
    remove: 'remove', delete: 'remove', 'حذف': 'remove', 'احذف': 'remove', 'إزالة': 'remove', 'ازالة': 'remove',
    on: 'enable', enable: 'enable', 'تفعيل': 'enable', 'تشغيل': 'enable',
    off: 'disable', disable: 'disable', 'إيقاف': 'disable', 'ايقاف': 'disable', 'تعطيل': 'disable',
    list: 'list', show: 'list', status: 'list', 'عرض': 'list', 'قائمة': 'list', 'حالة': 'list',
    help: 'help', 'مساعدة': 'help', 'أوامر': 'help', 'اوامر': 'help'
  };
  const action = aliases[rawAction];
  if (!action) return { action: 'help', ids: [], unknown: true };
  if (action !== 'add' && action !== 'remove') return { action, ids: [] };
  const ids = parts.join(' ').split(/[\s,;،]+/u).filter(Boolean);
  return { action, ids };
}

function normalizeState(value) {
  const state = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const ids = uniqueIDs(state.ids);
  const processedEvents = Array.isArray(state.processedEvents)
    ? state.processedEvents
      .filter(item => item && typeof item.key === 'string' && /^[a-f0-9]{32}$/.test(item.key) &&
        Number.isFinite(Number(item.at)))
      .map(item => ({ key: item.key, at: Number(item.at) }))
      .slice(-MAX_PROCESSED_EVENTS)
    : [];
  return { enabled: state.enabled === true && ids.length > 0, ids: ids.slice(0, MAX_TARGETS), processedEvents };
}

function getBotID(api, suppliedBotID) {
  const supplied = String(typeof suppliedBotID === 'function' ? suppliedBotID() || '' : suppliedBotID || '');
  if (validUserID(supplied)) return supplied;
  try {
    const value = api && typeof api.getCurrentUserID === 'function' ? api.getCurrentUserID() : '';
    return validUserID(value) ? String(value) : '';
  } catch {
    return '';
  }
}

function getThreadInfoIDs(info, key, fallbackKey) {
  return uniqueIDs(info && (info[key] || info[fallbackKey]) || []);
}

function isGroupThread(event, info) {
  if (event && event.isGroup === false) return false;
  if (event && event.isGroup === true) return true;
  if (event && String(event.logMessageType || '').toLowerCase() === 'log:unsubscribe') return true;
  if (!info || typeof info !== 'object') return false;
  if (info.isGroup === true || info.is_group === true) return true;
  if (String(info.threadType || info.thread_type || info.type || '').toUpperCase() === 'GROUP') return true;
  return getThreadInfoIDs(info, 'participantIDs', 'participantIds').length > 2;
}

function eventDepartedIDs(event) {
  const eventType = String(event && (event.logMessageType || event.eventType || event.type) || '').toLowerCase();
  if (eventType !== 'log:unsubscribe' && eventType !== 'remove_participants' && eventType !== 'participant_left') return [];
  const data = event && (event.logMessageData || event.eventData || event.data) || {};
  const values = data.leftParticipantFbId || data.participantsRemoved || data.participants_removed ||
    (event && event.leftParticipantFbId) || [];
  return uniqueIDs(Array.isArray(values) ? values : [values]);
}

function eventDedupeKey(event, threadID, departedID, now) {
  const data = event && (event.logMessageData || event.eventData || event.data) || {};
  const eventRef = String((event && (event.messageID || event.messageId || event.eventID || event.timestamp || event.timestamp_precise)) ||
    data.messageID || data.messageId || data.timestamp || data.timestamp_precise || '');
  const fallbackBucket = eventRef ? '' : String(Math.floor(now / FALLBACK_DEDUPE_BUCKET_MS));
  return crypto.createHash('sha256')
    .update([threadID, 'log:unsubscribe', departedID, String(event && (event.author || event.senderID) || ''), eventRef, fallbackBucket].join('\0'))
    .digest('hex').slice(0, 32);
}

function wasUserInfoFound(result, userID) {
  if (!result) return false;
  if (Array.isArray(result)) {
    return result.some(entry => entry && typeof entry === 'object' &&
      String(entry.id || entry.userID || entry.userId || entry.uid || '') === userID);
  }
  if (typeof result !== 'object') return false;
  const directID = result.id || result.userID || result.userId || result.uid;
  if (directID != null) return String(directID) === userID;
  return Object.prototype.hasOwnProperty.call(result, userID) && Boolean(result[userID]);
}

function safeFailureReason(error) {
  const code = String(error && error.code || '');
  const message = String(error && error.message || '');
  const safe = `${code} ${message}`.toLowerCase();
  if (/rate.?limit|too many|429|temporar(?:y|ily) blocked/.test(safe)) {
    return 'رفضت الخدمة الطلب بسبب حدّ مؤقت؛ انتظر قبل أي محاولة أخرى.';
  }
  if (/not.?admin|admin.?required|permission|forbidden|\b403\b|not allowed/.test(safe)) {
    return 'لا يملك البوت صلاحية إضافة الأعضاء؛ تحقق من كونه مشرفًا بالمجموعة.';
  }
  if (/cannot.?invite|not.?invitable|invite.?disabled|privacy|blocked|restricted/.test(safe)) {
    return 'إعدادات الدعوات أو قيود الحساب تمنع إضافته إلى المجموعة.';
  }
  return 'رفض Messenger الطلب؛ تحقق من صلاحية البوت وإعدادات دعوات المجموعة.';
}

function maskUserID(userID) {
  const id = String(userID || '');
  return id.length <= 4 ? '…' : `…${id.slice(-4)}`;
}

function createAddLockHandler({ store, now = Date.now } = {}) {
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') {
    throw new TypeError('AddLock requires a persistent command-state store');
  }

  const queues = new Map();

  function readState(threadID) {
    return normalizeState(store.get(STATE_KEY, String(threadID)));
  }

  function writeState(threadID, state) {
    const clean = normalizeState(state);
    store.set(STATE_KEY, String(threadID), clean);
    return clean;
  }

  async function send(api, threadID, message) {
    if (!api || typeof api.sendMessage !== 'function') return false;
    try {
      await api.sendMessage(String(message), String(threadID));
      return true;
    } catch {
      return false;
    }
  }

  async function getGroupContext(api, event, suppliedBotID) {
    const threadID = String(event && event.threadID || '');
    if (!threadID) return { error: 'group_only', threadID: '' };
    if (event && event.isGroup === false) return { error: 'group_only', threadID };
    if (!api || typeof api.getThreadInfo !== 'function') return { error: 'thread_info_unavailable', threadID };
    let info;
    try {
      info = await api.getThreadInfo(threadID);
    } catch {
      return { error: 'thread_info_failed', threadID };
    }
    if (!isGroupThread(event, info)) return { error: 'group_only', threadID };
    const participantIDs = getThreadInfoIDs(info, 'participantIDs', 'participantIds');
    const adminIDs = getThreadInfoIDs(info, 'adminIDs', 'adminIds');
    const botID = getBotID(api, suppliedBotID);
    return {
      threadID,
      info,
      botID,
      participantIDs,
      adminIDs,
      botIsMember: Boolean(botID && participantIDs.includes(botID)),
      botIsAdmin: Boolean(botID && adminIDs.includes(botID))
    };
  }

  function authorized(senderID, adminIDs) {
    return validUserID(senderID) && Array.isArray(adminIDs) && adminIDs.includes(String(senderID));
  }

  async function respondContextError(api, threadID, error) {
    if (error === 'thread_info_unavailable' || error === 'thread_info_failed') {
      await send(api, threadID, '❌ تعذر قراءة بيانات المجموعة؛ لم يتغير إعداد AddLock.');
    }
  }

  async function handleCommand(api, event, options = {}) {
    const parsed = parseAddLockCommand(event && event.body);
    if (!parsed) return false;
    const threadID = String(event && event.threadID || '');
    const suppliedBotID = options.getBotAccountID;
    const context = await getGroupContext(api, event, suppliedBotID);
    if (context.error) {
      await respondContextError(api, threadID, context.error);
      return true;
    }
    const senderID = String(event && (event.senderID || event.author) || '');
    if (!authorized(senderID, context.adminIDs)) {
      await send(api, threadID, '❌ هذا الأمر متاح للمشرفين المخوّلين فقط.');
      return true;
    }

    let state;
    try { state = readState(threadID); }
    catch {
      await send(api, threadID, '❌ تعذر قراءة إعداد AddLock الدائم؛ لم يتغير شيء.');
      return true;
    }

    if (parsed.action === 'help') {
      await send(api, threadID,
        'أوامر AddLock:\nAddLock إضافة <ID> [ID ...]\nAddLock حذف <ID> [ID ...]\nAddLock تفعيل\nAddLock إيقاف\nAddLock عرض');
      return true;
    }

    if (parsed.action === 'add' || parsed.action === 'remove') {
      const ids = parsed.ids;
      if (!ids.length || ids.length > MAX_TARGETS || ids.some(id => !validUserID(id))) {
        await send(api, threadID, `❌ أدخل من 1 إلى ${MAX_TARGETS} من معرّفات الحسابات الرقمية الصحيحة.`);
        return true;
      }
      const unique = [...new Set(ids)];
      if (parsed.action === 'add') {
        const newIDs = unique.filter(id => !state.ids.includes(id));
        if (state.ids.length + newIDs.length > MAX_TARGETS) {
          await send(api, threadID, `❌ الحد الأقصى ${MAX_TARGETS} حسابًا لكل مجموعة.`);
          return true;
        }
        if (!newIDs.length) {
          await send(api, threadID, 'ℹ️ كل هذه الحسابات موجودة مسبقًا في قائمة AddLock.');
          return true;
        }
        if (typeof api.getUserInfo !== 'function') {
          await send(api, threadID, '❌ لا تتوفر وسيلة للتحقق من الحساب؛ لم يُحفظ أي ID.');
          return true;
        }
        const invalid = [];
        for (const id of newIDs) {
          let result;
          try { result = await api.getUserInfo(id); }
          catch { invalid.push(id); continue; }
          if (!wasUserInfoFound(result, id)) invalid.push(id);
        }
        if (invalid.length) {
          await send(api, threadID, `❌ لم يُحفظ شيء؛ تعذر التحقق مرة واحدة من الحساب/الحسابات: ${invalid.map(maskUserID).join(', ')}.`);
          return true;
        }
        try {
          writeState(threadID, { ...state, ids: [...state.ids, ...newIDs] });
        } catch {
          await send(api, threadID, '❌ تعذر حفظ الحسابات في التخزين الدائم؛ لم يُفعّل التغيير.');
          return true;
        }
        await send(api, threadID, `✅ أُضيفت إلى قائمة AddLock: ${newIDs.join(', ')}. التفعيل منفصل بأمر «AddLock تفعيل».`);
        return true;
      }

      const removeSet = new Set(unique);
      const kept = state.ids.filter(id => !removeSet.has(id));
      const removed = state.ids.filter(id => removeSet.has(id));
      try {
        writeState(threadID, { ...state, ids: kept, enabled: state.enabled && kept.length > 0 });
      } catch {
        await send(api, threadID, '❌ تعذر حفظ التغيير في التخزين الدائم؛ لم يُحذف شيء.');
        return true;
      }
      await send(api, threadID, removed.length
        ? `✅ حُذفت من قائمة AddLock: ${removed.join(', ')}.`
        : 'ℹ️ لم تكن هذه الحسابات محفوظة في قائمة AddLock.');
      return true;
    }

    if (parsed.action === 'enable') {
      if (!state.ids.length) {
        await send(api, threadID, '❌ أضف حسابًا واحدًا على الأقل أولًا: AddLock إضافة <ID>.');
        return true;
      }
      if (!context.botIsMember || !context.botIsAdmin) {
        await send(api, threadID, '❌ لم أفعّل AddLock: تعذر تأكيد أن البوت عضو ومشرف بالمجموعة؛ اجعل البوت مشرفًا ثم أعد الأمر.');
        return true;
      }
      try { writeState(threadID, { ...state, enabled: true }); }
      catch {
        await send(api, threadID, '❌ تعذر حفظ التفعيل في التخزين الدائم؛ لم تبدأ الحماية.');
        return true;
      }
      await send(api, threadID, `✅ AddLock مفعّل لهذه المجموعة. الحسابات: ${state.ids.join(', ')}.`);
      return true;
    }

    if (parsed.action === 'disable') {
      try { writeState(threadID, { ...state, enabled: false }); }
      catch {
        await send(api, threadID, '❌ تعذر حفظ الإيقاف في التخزين الدائم؛ تحقق من التخزين ثم أعد الأمر.');
        return true;
      }
      await send(api, threadID, '⏹️ تم إيقاف AddLock لهذه المجموعة.');
      return true;
    }

    if (parsed.action === 'list') {
      const status = state.enabled ? 'مفعّل' : 'متوقف';
      const accounts = state.ids.length ? state.ids.map(id => `• ${id}`).join('\n') : 'لا توجد حسابات محددة.';
      await send(api, threadID, `حالة AddLock: ${status}\n${accounts}`);
      return true;
    }

    return false;
  }

  function enqueue(threadID, task) {
    const previous = queues.get(threadID) || Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    queues.set(threadID, next);
    return next.finally(() => {
      if (queues.get(threadID) === next) queues.delete(threadID);
    });
  }

  async function processDeparture(api, event, threadID, departedID, botID) {
    let state;
    try { state = readState(threadID); }
    catch {
      await send(api, threadID, '❌ تعذر قراءة إعداد AddLock؛ لم تُنفذ إضافة.');
      return;
    }
    if (!state.enabled || !state.ids.length) return;

    let info;
    try { info = await api.getThreadInfo(threadID); }
    catch {
      await send(api, threadID, '❌ تعذر التحقق من أعضاء المجموعة وصلاحيات البوت؛ لم تُنفذ الإضافة.');
      return;
    }
    if (!isGroupThread(event, info)) return;
    const participants = new Set(getThreadInfoIDs(info, 'participantIDs', 'participantIds'));
    const admins = new Set(getThreadInfoIDs(info, 'adminIDs', 'adminIds'));
    if (!botID || !participants.has(botID) || !admins.has(botID)) {
      await send(api, threadID, '❌ فشل AddLock: البوت ليس عضوًا/مشرفًا مؤكدًا بالمجموعة، لذلك لم يحاول إضافة الحسابات.');
      return;
    }
    if (typeof api.addUserToGroup !== 'function') {
      await send(api, threadID, '❌ فشل AddLock: واجهة إضافة الأعضاء غير متاحة في اتصال البوت.');
      return;
    }

    for (const targetID of state.ids) {
      if (participants.has(targetID)) continue;
      try {
        const result = await api.addUserToGroup(targetID, threadID);
        if (result === false || (result && typeof result === 'object' &&
            (result.success === false || result.error))) {
          const error = result && result.error ? result.error : Object.assign(new Error('API rejected'), { code: result && result.code });
          throw error;
        }
        participants.add(targetID);
      } catch (error) {
        await send(api, threadID, `❌ فشل AddLock للحساب ${maskUserID(targetID)} بعد مغادرة عضو: ${safeFailureReason(error)}`);
      }
    }
  }

  async function handleEvent(api, event) {
    const departedIDs = eventDepartedIDs(event);
    if (!departedIDs.length || (event && event.isGroup === false)) return false;
    const threadID = String(event && event.threadID || '');
    if (!threadID) return false;
    const botID = getBotID(api);
    if (!botID) return false;

    let state;
    try { state = readState(threadID); }
    catch {
      await send(api, threadID, '❌ تعذر قراءة إعداد AddLock؛ لم تُنفذ أي إضافة.');
      return true;
    }
    if (!state.enabled || !state.ids.length) return false;

    let handled = false;
    for (const departedID of departedIDs) {
      if (departedID === botID) continue;
      const at = Number(now());
      const key = eventDedupeKey(event, threadID, departedID, at);
      const existing = state.processedEvents.some(item => item.key === key);
      if (existing) continue;
      const retained = state.processedEvents.filter(item => at - item.at <= PROCESSED_TTL_MS).slice(-MAX_PROCESSED_EVENTS + 1);
      const nextState = { ...state, processedEvents: [...retained, { key, at }] };
      try { state = writeState(threadID, nextState); }
      catch {
        await send(api, threadID, '❌ تعذر تسجيل الحدث لمنع التكرار؛ لم تُنفذ الإضافة.');
        return true;
      }
      handled = true;
      try {
        await enqueue(threadID, () => processDeparture(api, event, threadID, departedID, botID));
      } catch {
        await send(api, threadID, '❌ تعذر إكمال إجراء AddLock لهذا الحدث.');
      }
    }
    return handled;
  }

  return Object.freeze({ handleCommand, handleEvent });
}

module.exports = {
  STATE_KEY,
  MAX_TARGETS,
  parseAddLockCommand,
  eventDepartedIDs,
  eventDedupeKey,
  safeFailureReason,
  createAddLockHandler
};
