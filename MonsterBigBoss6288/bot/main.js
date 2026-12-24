const fs = require('fs');
const path = require('path');
const adminStore = require('./admin-store.cjs');
const nmCommand = require('./nm-command.standalone');
const { createAdminIdHandler, commandEntries } = require('./admin-id-commands.cjs');
const { getBotCommandProfile } = require('./bot-command-profile.cjs');
const privateChatDiagnostics = require('./private-chat-diagnostics.cjs');
const botControlState = require('./bot-control-state.cjs').defaultStore;
const { createPrivateAdminControl, registerBotAccountAsAdmin } = require('./private-admin-control.cjs');
const remoteJareed = require('./remote-jareed.cjs').defaultRemoteJareed;
const serviceCommandProfile = getBotCommandProfile();
const adminIdHandler = createAdminIdHandler({ store: adminStore });
let botAccountID = null;
let privateAdminControlHandler = createPrivateAdminControl({
  adminStore,
  controlStore: botControlState,
  getBotAccountID: () => botAccountID
});

function configurePrivateAdminControl(actions = {}) {
  privateAdminControlHandler = createPrivateAdminControl({
    adminStore,
    controlStore: botControlState,
    actions,
    getBotAccountID: () => botAccountID
  });
  return privateAdminControlHandler;
}

function setBotAccountID(id) {
  botAccountID = /^[1-9]\d*$/.test(String(id || '')) ? String(id) : null;
  return botAccountID;
}

function registerBotIdentityAsAdmin(id) {
  return registerBotAccountAsAdmin(adminStore, id);
}

function isBotControlPaused() {
  return botControlState.isPaused();
}

// ─── قراءة المشرفين من ملف admins-config.json ───
function loadAdmins(configPath = path.join(__dirname, 'admins-config.json')) {
  try {
    const raw = fs.readFileSync(configPath, 'utf8');

    const config = JSON.parse(raw);

    if (
      !config ||
      typeof config !== 'object' ||
      Array.isArray(config) ||
      !Array.isArray(config.admins) ||
      config.admins.some(id => typeof id !== 'string' || !/^[1-9]\d*$/.test(id))
    ) {
      return new Set();
    }

    return new Set(config.admins);
  } catch {
    return new Set();
  }
}

const commandRegistry = new Map();
const pendingLegacyResumePreviews = new Map();
const LEGACY_RESUME_PREVIEW_TTL_MS = 5 * 60 * 1000;

// ─── عداد الرسائل لكل جروب ───
// كل 568 رسالة يتفاعل البوت
const msgCounters = new Map();

const REACTION_EMOJIS = [
  '🖤',
  '🥒',
  '☠️',
  '💀',
  '🔥'
];

const REACTION_MILESTONE = 568;

// ─── اسم البوت ───
const BOT_NICKNAME = `┌─── ⋆⋅☠︎⋅⋆ ───┐
 🖤 الث • الث 🖤 
└─── ⋆⋅☠︎⋅⋆ ───┘`;

// ─── التحقق من المشرف ───
function isAdmin(senderID) {
  return adminStore.isAdmin(senderID);
}

async function handleLegacyJareedResume(api, event, dependencies = {}) {
  const canAdmin = dependencies.isAdmin || isAdmin;
  const commandEnabled = dependencies.isCommandEnabled || isCommandEnabled;
  const commandProfile = dependencies.commandProfile || serviceCommandProfile;
  const commands = dependencies.commands || commandRegistry;
  const body = String(event.body || '').trim();
  const threadID = String(event.threadID || '');
  const senderID = String(event.senderID || '');
  const prefix = `${commandProfile.jareed.commandName} استئناف قديم`;
  if (commandProfile.id !== 'second' || dependencies.e2eeEnabled !== true ||
      !(body === prefix || body.startsWith(`${prefix} `))) return false;
  if (!canAdmin(senderID)) return true;
  if (dependencies.secureSendReady !== true) return true;
  if (!commandEnabled(commandProfile.jareed.commandName)) return true;
  const isPrivate = event.isGroup === false || (event.isGroup !== true && threadID && senderID && threadID === senderID);
  if (!isPrivate) return true;
  const command = commands.get(commandProfile.jareed.commandName);
  if (!command || typeof command.getSavedScheduleForE2eeResume !== 'function') {
    await api.sendMessage('تعذر فتح معاينة الجدول القديم الآن.', threadID);
    return true;
  }

  const stopMatch = body.match(/^جريدة استئناف قديم إيقاف ([1-9]\d{4,24})$/u) ||
    body.match(/^جريدة استئناف قديم ايقاف ([1-9]\d{4,24})$/u);
  if (stopMatch) {
    try {
      const stopped = command.stopE2eeResume(stopMatch[1]);
      await api.sendMessage(stopped ? '⏹️ أُوقف استئناف الجدول القديم.' : 'لا يوجد استئناف قديم نشط بهذا المعرّف.', threadID);
    } catch {
      await api.sendMessage('تعذر حفظ إيقاف الجدول القديم.', threadID);
    }
    return true;
  }

  if (body === `${prefix} إلغاء` || body === `${prefix} الغاء`) {
    pendingLegacyResumePreviews.delete(senderID);
    await api.sendMessage('أُلغيت معاينة استئناف الجدول القديم.', threadID);
    return true;
  }

  const confirmMatch = body.match(/^جريدة استئناف قديم تأكيد ([1-9]\d{4,24})$/u);
  if (confirmMatch) {
    const pending = pendingLegacyResumePreviews.get(senderID);
    if (!pending || pending.threadID !== confirmMatch[1] || Date.now() > pending.expiresAt) {
      pendingLegacyResumePreviews.delete(senderID);
      await api.sendMessage('انتهت المعاينة أو لا توجد معاينة مطابقة. أعد طلب المعاينة ثم راجعها.', threadID);
      return true;
    }
    if (remoteJareed.hasActiveCampaigns()) {
      await api.sendMessage('⚠️ توجد حملة «جريدة» أخرى نشطة؛ أوقفها أولًا قبل استئناف الجدول القديم.', threadID);
      return true;
    }
    const result = command.resumeSavedScheduleE2EE(api, pending.threadID, {
      expectedSnapshot: pending.snapshot,
      notificationThreadID: threadID,
      secureSendReady: dependencies.secureSendReady === true,
      sendCampaignMessage: dependencies.sendCampaignMessage,
    });
    if (result.ok) {
      pendingLegacyResumePreviews.delete(senderID);
      await api.sendMessage('✅ بدأ استئناف الجدول بعد تأكيدك؛ الإرسال مشفر فقط، كل دقيقتين، ويتوقف عند 24 ساعة أو 720 محاولة. بعد إعادة تشغيل أخرى ستلزم معاينة وتأكيد جديدان.', threadID);
    } else {
      await api.sendMessage(result.reason === 'changed'
        ? 'تغير الجدول منذ المعاينة؛ لم يبدأ. أعد المعاينة.'
        : 'لم يبدأ الاستئناف؛ الجدول غير متاح أو لم تعد قناة E2EE جاهزة.', threadID);
    }
    return true;
  }

  const previewMatch = body.match(/^جريدة استئناف قديم ([1-9]\d{4,24})$/u);
  if (!previewMatch) {
    await api.sendMessage(`الصيغة في الخاص: ${prefix} <معرّف المحادثة>، أو ${prefix} إيقاف <معرّف المحادثة>.`, threadID);
    return true;
  }
  const preview = command.getSavedScheduleForE2eeResume(previewMatch[1]);
  if (!preview) {
    await api.sendMessage('لا يوجد جدول قديم صالح للاستئناف بهذا المعرّف، أو أنه نشط/منتهي/متوقف.', threadID);
    return true;
  }
  pendingLegacyResumePreviews.set(senderID, {
    threadID: preview.threadID,
    snapshot: preview.snapshot,
    expiresAt: Date.now() + LEGACY_RESUME_PREVIEW_TTL_MS,
  });
  const recipientSummary = preview.recipients.map(item => `${item.name || 'محادثة'} — ${item.threadID}`).join('\n');
  const remainingHours = (preview.remainingMs / (60 * 60 * 1000)).toFixed(2);
  const text = `⚠️ معاينة جدول «جريدة» قديم؛ لم يبدأ أي إرسال.\nالمحادثة المحفوظة: ${preview.threadID}\nالمستلم/المحادثات:\n${recipientSummary}\nالرسالة كما حُفظت:\n${preview.message}\n\nعند التأكيد: E2EE فقط، محاولة كل دقيقتين، حد أقصى 24 ساعة إجمالًا و720 محاولة إجمالًا. المتبقي لهذا الجدول: نحو ${remainingHours} ساعة و${preview.remainingAttempts} محاولة.\nللتأكيد: ${commandProfile.jareed.commandName} استئناف قديم تأكيد ${preview.threadID}\nللإلغاء: ${commandProfile.jareed.commandName} استئناف قديم إلغاء`;
  await api.sendMessage(text, threadID);
  return true;
}

// ─── تحميل الأوامر ───
function loadCommands() {
  const commandsPath = path.join(__dirname, 'Commands');
  const registerAdminIdCommands = () => {
    for (const command of commandEntries(adminIdHandler)) commandRegistry.set(command.name, command);
    console.log('[الث] Admin ID commands ready');
  };

  if (!fs.existsSync(commandsPath)) {
    console.error('[الث] تعذر تحميل الأوامر.');

    commandRegistry.clear();
    commandRegistry.set(serviceCommandProfile.nm.commandName, nmCommand);
    registerAdminIdCommands();
    return;
  }

  const files = fs
    .readdirSync(commandsPath)
    .filter(f => f.endsWith('.js') && f !== 'قروب.js');

  commandRegistry.clear();

  for (const file of files) {
    try {
      const filePath = path.join(commandsPath, file);

      // حذف النسخة القديمة من الذاكرة
      delete require.cache[require.resolve(filePath)];

      const cmd = require(filePath);

      if (!cmd || !cmd.name) {
        console.error('[الث] تم تجاهل تعريف أمر غير صالح.');
        continue;
      }

      commandRegistry.set(cmd.name, cmd);

    } catch {
      console.error('[الث] تعذر تحميل أحد الأوامر.');
    }
  }

  commandRegistry.set(serviceCommandProfile.nm.commandName, nmCommand);
  registerAdminIdCommands();

  console.log('[الث] اكتمل تحميل الأوامر.');
}

// ─── التحقق من تفعيل الأمر ───
function isCommandEnabled(name) {
  try {
    const configPath = path.join(
      __dirname,
      'commands-config.json'
    );

    if (!fs.existsSync(configPath)) {
      return true;
    }

    const config = JSON.parse(
      fs.readFileSync(configPath, 'utf8')
    );

    if (name in config) {
      return config[name].enabled !== false;
    }

    return true;

  } catch (e) {
    return true;
  }
}

// ─── معالجة الرسائل ───
async function handleMessage(api, event, dependencies = {}) {
  if (!event || !event.body) {
    return;
  }

  const commands = dependencies.commands || commandRegistry;
  const canAdmin = dependencies.isAdmin || isAdmin;
  const commandEnabled = dependencies.isCommandEnabled || isCommandEnabled;
  const commandProfile = dependencies.commandProfile || serviceCommandProfile;
  const adminCommands = dependencies.adminIdHandler || adminIdHandler;
  const chatDiagnostics = dependencies.privateChatDiagnostics || privateChatDiagnostics.diagnostics;

  const body = String(event.body || '').trim();

  const threadID = String(
    event.threadID || ''
  );

  const senderID = String(
    event.senderID || ''
  );

  const controlHandler = dependencies.privateAdminControl;
  if (controlHandler && typeof controlHandler.handle === 'function') {
    try {
      if (await controlHandler.handle(api, event)) return;
    } catch {
      console.error('[الث] تعذر معالجة أمر إدارة خاص.');
    }
  }

  // The logged-in Messenger account can issue private control commands to itself.
  // Ignore every other self-authored event so enabling selfListen cannot form a reply loop.
  const currentBotID = String(dependencies.botAccountID || '');
  if (currentBotID && senderID === currentBotID) return;

  const paused = typeof dependencies.isBotPaused === 'function'
    ? dependencies.isBotPaused() === true
    : false;
  if (paused) return;

  const defaultRemoteCampaignHandler = typeof remoteJareed !== 'undefined' ? remoteJareed : null;
  const remoteCampaignHandler = dependencies.remoteJareedHandler || defaultRemoteCampaignHandler;
  if (remoteCampaignHandler && typeof remoteCampaignHandler.handle === 'function') {
    try {
      if (await remoteCampaignHandler.handle(api, event, {
        isAdmin: canAdmin,
        secureSendReady: dependencies.secureSendReady === true,
        sendCampaignMessage: dependencies.sendCampaignMessage,
        hasOtherActiveCampaign: () => {
          const legacy = commands.get(commandProfile.jareed.commandName);
          return Boolean(legacy && typeof legacy.hasActiveSchedules === 'function' && legacy.hasActiveSchedules());
        },
      })) return;
    } catch {
      console.error('[الث] تعذر معالجة أمر «جريدة»؛ لم يتم تمرير الإرسال إلى مسار آخر.');
      if (/^جريدة(?:\s|$)/u.test(body)) return;
    }
  }

  if (typeof dependencies.legacyJareedResumeHandler === 'function' &&
      await dependencies.legacyJareedResumeHandler(api, event, {
        ...dependencies,
        isAdmin: canAdmin,
        isCommandEnabled: commandEnabled,
        commandProfile,
        commands,
      })) return;

  // إدارة المشرفين بالأيدي قبل متابعة جريد، العداد، الردود والتفاعلات.
  if (adminCommands && typeof adminCommands.handle === 'function' &&
      await adminCommands.handle(api, event)) return;

  // A bare recipient ID belongs only to the same admin's pending private setup.
  const scheduledMessageCommand = commands.get(commandProfile.jareed.commandName);
  if (canAdmin(senderID) && commandEnabled(commandProfile.jareed.commandName) &&
      scheduledMessageCommand && typeof scheduledMessageCommand.handleRecipientFollowup === 'function') {
    if (await scheduledMessageCommand.handleRecipientFollowup(api, event)) return;
  }

  // ─── منح/سحب مشرف بالرد فقط (قبل العداد والردود والتفاعلات) ───
  const isGrantAdmin = body === 'ادمن';
  const isRevokeAdmin = body === 'سحب ادمن';
  if (isGrantAdmin || isRevokeAdmin) {
    if (!canAdmin(senderID)) return;
    const targetID = event.messageReply && event.messageReply.senderID;
    if (!targetID || !/^[1-9]\d*$/.test(String(targetID))) {
      if (api && typeof api.sendMessage === 'function') {
        await Promise.resolve(api.sendMessage('⚠️ يجب الرد على رسالة الشخص المستهدف.', threadID)).catch(() => {});
      }
      return;
    }
    const result = isGrantAdmin
      ? adminStore.add(String(targetID))
      : adminStore.remove(String(targetID));
    if (api && typeof api.sendMessage === 'function') {
      const message = result.ok
        ? (isGrantAdmin ? '✅ تمت إضافة المشرف.' : '✅ تم سحب المشرف.')
        : result.reason === 'last' ? '⚠️ لا يمكن سحب آخر مشرف.' : '❌ تعذر حفظ التغيير.';
      await Promise.resolve(api.sendMessage(message, threadID)).catch(() => {});
    }
    return;
  }

  // ─── قائمة الأوامر ───
  if (/^(?:اومر|أوامر)(?:\s|$)/u.test(body)) {
    const diagnosticContext = {
      chat: privateChatDiagnostics.chatKind(event.isGroup),
      type: privateChatDiagnostics.eventKind(event.type),
    };
    chatDiagnostics.emit('command_matched', diagnosticContext);
    const adminAllowed = canAdmin(senderID);
    chatDiagnostics.emit(adminAllowed ? 'admin_allowed' : 'admin_denied', diagnosticContext);
    if (!adminAllowed) return;
    if (!commandEnabled('اومر')) {
      chatDiagnostics.emit('command_disabled', diagnosticContext);
      return;
    }
    const cmd = commands.get('اومر');
    if (cmd && typeof cmd.execute === 'function') {
      Promise.resolve(cmd.execute(api, event, chatDiagnostics))
        .catch(() => console.error('[الث] تعذر عرض قائمة الأوامر.'));
    } else {
      chatDiagnostics.emit('handler_missing', diagnosticContext);
    }
    return;
  }

  // ─── عداد الرسائل ───
  // يتفاعل البوت عند الرسالة 568
  // وكل مضاعفاتها
  if (
    event.messageID &&
    event.isGroup !== false
  ) {
    const prev =
      msgCounters.get(threadID) || 0;

    const next = prev + 1;

    msgCounters.set(
      threadID,
      next
    );

    if (
      next % REACTION_MILESTONE === 0
    ) {
      const emoji =
        REACTION_EMOJIS[
          Math.floor(
            Math.random() *
            REACTION_EMOJIS.length
          )
        ];

      console.log('[الث] تم تنفيذ تفاعل الرسائل الدوري.');

      try {
        if (
          api &&
          typeof api.setMessageReaction === 'function'
        ) {
          await api.setMessageReaction(
            emoji,
            event.messageID
          );
        }

      } catch {
        console.error('[الث] تعذر تنفيذ تفاعل الرسالة.');
      }
    }
  }

  // ─── الرد التلقائي ───
  const replyCmd =
    commands.get('رد');

  if (
    commandEnabled('رد') &&
    replyCmd &&
    typeof replyCmd.checkAutoReply === 'function'
  ) {
    try {
      await replyCmd.checkAutoReply(
        api,
        event
      );
    } catch {
      console.error('[الث] تعذر فحص الرد التلقائي.');
    }
  }

  // ─── سحب رسالة البوت التي تم الرد عليها ───
  if (/^\/?mc$/iu.test(body)) {
    if (!canAdmin(senderID) || !commandEnabled('mc')) {
      return;
    }

    const cmd = commands.get('mc');
    if (cmd && typeof cmd.execute === 'function') {
      Promise.resolve(cmd.execute(api, event))
        .catch(() => console.error('[الث] تعذر تنفيذ أمر حذف الرسالة.'));
    }

    return;
  }

  // ─── أمر قفل اسم المجموعة ───
  if (new RegExp(`^/${commandProfile.nm.commandName}(?:\\s|$)`, 'iu').test(body)) {
    if (!commandEnabled(commandProfile.nm.commandName)) {
      return;
    }

    const cmd = commands.get(commandProfile.nm.commandName);
    if (cmd && typeof cmd.execute === 'function') {
      Promise.resolve(cmd.execute(api, event, { isAdmin: canAdmin }))
        .catch(() => console.error('[الث] تعذر تنفيذ أمر قفل اسم المجموعة.'));
    }

    return;
  }

  // ─── إيقاف حلقات تغيير الأسماء في المحادثة الحالية ───
  if (/^(?:إيقاف|ايقاف) الاسم$/u.test(body)) {
    if (!canAdmin(senderID)) {
      return;
    }

    const stopResult = cancelActiveNameLoops(threadID, commands, { details: true });
    const stopped = stopResult.cancelled > 0;
    const response = stopResult.persistenceFailures > 0
      ? '⚠️ أُوقفت الحمايات الحالية، لكن تعذر حفظ الإيقاف على التخزين الدائم؛ قد تعود بعد إعادة تشغيل الخدمة. تحقق من وحدة /data ثم أعد «إيقاف الاسم».'
      : stopped
        ? '⏹️ تم إيقاف عمليات تغيير الأسماء والكنيات وحماياتها ومؤقتاتها في هذه المحادثة.'
        : 'ℹ️ لا توجد عمليات تغيير أسماء نشطة في هذه المحادثة.';

    if (api && typeof api.sendMessage === 'function') {
      Promise.resolve(api.sendMessage(response, threadID))
        .catch(() => console.error('[الث] تعذر إرسال تأكيد إيقاف الأسماء.'));
    }

    return;
  }

  // ─── أمر الكنية ومرادفه ───
  if (/^(?:هويه|هوية)(?:\s+|$)/u.test(body)) {
    if (!canAdmin(senderID)) {
      return;
    }

    if (!commandEnabled('هويه')) {
      return;
    }

    const cmd = commands.get('هويه');
    if (cmd && typeof cmd.execute === 'function') {
      Promise.resolve(cmd.execute(api, event))
        .catch(() => console.error('[الث] تعذر تنفيذ أمر الكنية.'));
    }

    return;
  }

  // ─── أمر ويس ───
  if (
    body === 'ويس' ||
    body === 'ويس ايقاف' ||
    body === 'ويس إيقاف'
  ) {
    if (!canAdmin(senderID)) {
      return;
    }

    if (!isCommandEnabled('ويس')) {
      return;
    }

    const cmd =
      commands.get('ويس');

    if (
      cmd &&
      typeof cmd.execute === 'function'
    ) {
      Promise.resolve(
        cmd.execute(api, event)
      ).catch(() => console.error('[الث] تعذر تنفيذ الأمر.'));
    }

    return;
  }

  // ─── أمر جدولة الرسائل بحسب ملف الخدمة ───
  const jareedNames = [commandProfile.jareed.commandName, ...commandProfile.jareed.aliases]
    .sort((left, right) => right.length - left.length);
  const matchedJareedName = jareedNames.find(name => body === name || body.startsWith(`${name} `));
  if (matchedJareedName) {
    if (!canAdmin(senderID)) {
      return;
    }

    if (!commandEnabled(commandProfile.jareed.commandName)) {
      return;
    }

    const cmd = commands.get(commandProfile.jareed.commandName);

    if (
      cmd &&
      typeof cmd.execute === 'function'
    ) {
    const commandEvent = matchedJareedName === commandProfile.jareed.commandName
      ? event
      : { ...event, body: `${commandProfile.jareed.commandName}${body.slice(matchedJareedName.length)}` };
      const isManualStop = new RegExp(`^${commandProfile.jareed.commandName}\\s+(?:ايقاف|إيقاف)$`, 'u').test(String(commandEvent.body || '').trim());
      if (commandProfile.id === 'second' && process.env.BOT2_E2EE_ENABLED === 'true' &&
          remoteJareed.hasActiveCampaigns() && !isManualStop) {
        await Promise.resolve(api.sendMessage('⚠️ توجد حملة «جريدة» أخرى نشطة؛ أوقفها أولًا قبل بدء حملة أخرى.', threadID)).catch(() => {});
        return;
      }
      Promise.resolve(
        cmd.execute(api, commandEvent)
      ).catch(() => console.error('[الث] تعذر تنفيذ أمر الجدولة.'));
    }

    return;
  }

  // ─── أمر كاتش / مجموعة / جروب ───
  if (
    body.startsWith('كاتش ') ||
    body.startsWith('مجموعة ') ||
    body.startsWith('جروب ')
  ) {
    if (!canAdmin(senderID)) {
      return;
    }

    if (!isCommandEnabled('كاتش')) {
      return;
    }

    const cmd =
      commands.get('كاتش');

    if (
      cmd &&
      typeof cmd.execute === 'function'
    ) {
      Promise.resolve(
        cmd.execute(api, event)
      ).catch(() => console.error('[الث] تعذر تنفيذ الأمر.'));
    }

    return;
  }

  // ─── أمر رد ───
  if (
    body.startsWith('رد ') ||
    body === 'رد قائمة'
  ) {
    if (!canAdmin(senderID)) {
      return;
    }

    if (!isCommandEnabled('رد')) {
      return;
    }

    const cmd =
      commands.get('رد');

    if (
      cmd &&
      typeof cmd.execute === 'function'
    ) {
      Promise.resolve(
        cmd.execute(api, event)
      ).catch(() => console.error('[الث] تعذر تنفيذ الأمر.'));
    }

    return;
  }

  // ─── أمر يوت ───
  if (
    body.startsWith('يوت ')
  ) {
    if (!isCommandEnabled('يوت')) {
      return;
    }

    const cmd =
      commands.get('يوت');

    if (
      cmd &&
      typeof cmd.execute === 'function'
    ) {
      Promise.resolve(
        cmd.execute(api, event)
      ).catch(() => console.error('[الث] تعذر تنفيذ الأمر.'));
    }

    return;
  }

  // ─── أمر Files / ملفات ───
  if (
    /^(?:files|ملفات)(?:\s|$)/iu.test(body)
  ) {
    if (!canAdmin(senderID)) {
      return;
    }

    if (!isCommandEnabled('Files')) {
      return;
    }

    const cmd =
      commands.get('Files');

    if (
      cmd &&
      typeof cmd.execute === 'function'
    ) {
      Promise.resolve(
        cmd.execute(api, event)
      ).catch(() => console.error('[الث] تعذر تنفيذ الأمر.'));
    }

    return;
  }
}

function cancelActiveNameLoops(threadID, commandMap = commandRegistry, options = {}) {
  const isThreadScoped = threadID !== undefined && threadID !== null;
  const targetThread = isThreadScoped ? String(threadID) : undefined;
  let cancelled = 0;
  let persistenceFailures = 0;

  for (const name of ['هويه', 'قروب', 'كاتش']) {
    const command = commandMap.get(name);
    if (!command) continue;

    try {
      const result = isThreadScoped
        ? typeof command.cancel === 'function' && command.cancel(targetThread)
        : typeof command.cancelAll === 'function' && command.cancelAll();

      if (typeof result === 'number') {
        cancelled += result;
      } else if (result) {
        cancelled += 1;
      }
    } catch (error) {
      if (error && error.code === 'COMMAND_STATE_WRITE_FAILED') {
        persistenceFailures++;
        if (error.cancelled) cancelled++;
      }
      // التنظيف يجب ألا يمنع إعادة الاتصال أو إيقاف أمر آخر.
    }
  }

  return options.details ? { cancelled, persistenceFailures } : cancelled;
}

function pausePersistentCommands(commandMap = commandRegistry, options = {}) {
  let paused = 0;
  let failures = 0;
  for (const name of ['ويس', serviceCommandProfile.jareed.commandName, 'هويه', 'قروب', 'كاتش']) {
    const command = commandMap.get(name);
    if (!command || typeof command.pauseAll !== 'function') continue;
    try {
      const result = command.pauseAll();
      if (typeof result === 'number') paused += result;
      else if (result) paused++;
    } catch {
      failures++;
      console.error('[الث] تعذر تعليق إحدى المهام المحفوظة مؤقتًا.');
    }
  }
  try { paused += remoteJareed.pauseAll(); }
  catch {
    failures++;
    console.error('[الث] تعذر تعليق حملة «جريدة» مؤقتًا.');
  }
  if (options.throwOnError && failures > 0) throw new Error('PAUSE_TASKS_FAILED');
  return paused;
}

async function pauseCampaignsForE2eeCycle() {
  const wis = commandRegistry.get('ويس');
  if (wis && typeof wis.pauseAll === 'function') wis.pauseAll();
  const legacyJareed = commandRegistry.get(serviceCommandProfile.jareed.commandName);
  const pending = [Promise.resolve().then(() => remoteJareed.pauseForE2eeCycle())];
  if (legacyJareed && typeof legacyJareed.pauseForE2eeCycle === 'function') {
    pending.push(Promise.resolve().then(() => legacyJareed.pauseForE2eeCycle()));
  }
  const results = await Promise.allSettled(pending);
  if (results.some(result => result.status === 'rejected')) throw new Error('PAUSE_CAMPAIGNS_FOR_E2EE_FAILED');
}

function finishCampaignCycle(ready) {
  let result = true;
  try { remoteJareed.finishE2eeCycle(ready); } catch { result = false; }
  const legacyJareed = commandRegistry.get(serviceCommandProfile.jareed.commandName);
  try {
    if (legacyJareed && typeof legacyJareed.finishE2eeCycle === 'function') {
      if (legacyJareed.finishE2eeCycle(ready) === false && ready === true) result = false;
    }
  } catch { result = false; }
  return result;
}

function resumePersistentCommands(api, commandMap = commandRegistry, options = {}) {
  let resumed = 0;
  let failures = 0;
  for (const name of ['ويس', serviceCommandProfile.jareed.commandName, 'هويه', 'قروب', 'كاتش']) {
    if (options.skipSavedSends === true && ['ويس', serviceCommandProfile.jareed.commandName].includes(name)) continue;
    if (name === serviceCommandProfile.jareed.commandName && serviceCommandProfile.id === 'second' &&
        process.env.BOT2_E2EE_ENABLED === 'true') continue;
    const command = commandMap.get(name);
    if (!command || typeof command.resumeAll !== 'function') continue;
    try {
      const result = command.resumeAll(api, { strict: options.throwOnError === true });
      if (typeof result === 'number') resumed += result;
    } catch {
      failures++;
      console.error('[الث] تعذر استئناف إحدى المهام المحفوظة.');
    }
  }
  if (options.throwOnError && failures > 0) throw new Error('RESUME_TASKS_FAILED');
  return resumed;
}

function startNmCommand(api) {
  return nmCommand.start(api);
}

function stopNmCommand() {
  return nmCommand.stop();
}

// ─── معالجة الأحداث العامة ───
function handleEvent(api, event, dependencies = {}) {
  if (typeof dependencies.isBotPaused === 'function' && dependencies.isBotPaused() === true) return;
  const command = commandRegistry.get('كاتش');
  if (!command || !event) return;
  try {
    if (typeof command.handleNicknameEvent === 'function') {
      command.handleNicknameEvent(api, event);
    }
    if (typeof command.handleGroupNameEvent === 'function') {
      command.handleGroupNameEvent(api, event);
    }
  } catch {
    console.error('[الث] تعذر تطبيق حماية حدث المجموعة.');
  }
}

// ─── تصدير الدوال إلى index.js ───
module.exports = {
  loadAdmins,
  loadCommands,
  commands: commandRegistry,
  handleMessage,
  handleEvent,
  configurePrivateAdminControl,
  setBotAccountID,
  registerBotIdentityAsAdmin,
  isBotControlPaused,
  cancelActiveNameLoops,
  pausePersistentCommands,
  pauseCampaignsForE2eeCycle,
  finishCampaignCycle,
  resumePersistentCommands,
  handleLegacyJareedResume,
  startNmCommand,
  stopNmCommand
};
