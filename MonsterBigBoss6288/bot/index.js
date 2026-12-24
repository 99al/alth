const fs = require('fs');
const path = require('path');
const security = require('./security.cjs');
const { loginPromiseApi } = require('./fca-login.cjs');
const { installDelayedSendMessage } = require('./delayed-send-message.cjs');
const { createMqttSendRecovery, stopMqttListener } = require('./mqtt-recovery.cjs');
const privateChatDiagnostics = require('./private-chat-diagnostics.cjs');
const { createE2eeIntegration, createInboundMessageDeduper } = require('./e2ee-integration.cjs');
const { createE2eeCycleGuard } = require('./e2ee-cycle-guard.cjs');
const { createE2eeCycleRunner } = require('./e2ee-cycle-runner.cjs');
const { createOutboundSendGate } = require('./e2ee-send-gate.cjs');
const { shouldBlockOutboundUntilE2eeReady, startE2eeCycleIfExplicitlyEnabled } = require('./e2ee-startup-policy.cjs');
const { createPostCycleAuthorization } = require('./e2ee-post-cycle-auth.cjs');
const adminStore = require('./admin-store.cjs');

function prepareFcaRuntimeConfig() {
  const configPath = path.join(process.cwd(), 'fca-config.json');
  let config;
  let configExists = true;

  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      config = {};
      configExists = false;
    } else {
      throw new Error('Unable to safely read FCA runtime configuration');
    }
  }

  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Invalid FCA runtime configuration');
  }

  const checkUpdate =
    config.checkUpdate && typeof config.checkUpdate === 'object' && !Array.isArray(config.checkUpdate)
      ? config.checkUpdate
      : {};
  const requiresWrite =
    !configExists ||
    config.autoLogin !== false ||
    config.autoUpdate !== false ||
    checkUpdate.enabled !== false ||
    checkUpdate.install !== false;

  config.autoLogin = false;
  config.autoUpdate = false;
  config.checkUpdate = {
    ...checkUpdate,
    enabled: false,
    install: false,
  };

  if (requiresWrite) {
    try {
      security.writeJsonAtomicPrivate(configPath, config);
    } catch {
      throw new Error('Unable to persist safe FCA runtime settings');
    }
  }
}

prepareFcaRuntimeConfig();

const express = require('express');
const login = require('@vangbanlanhat/fca-unofficial');
const {
  loadCommands,
  handleMessage,
  handleEvent,
  pausePersistentCommands,
  pauseCampaignsForE2eeCycle,
  finishCampaignCycle: finishCampaignsForE2eeCycle,
  resumePersistentCommands,
  handleLegacyJareedResume,
  startNmCommand,
  stopNmCommand,
  configurePrivateAdminControl,
  setBotAccountID,
  registerBotIdentityAsAdmin,
  isBotControlPaused
} = require('./main');

function stopNmTimers() {
  try {
    if (typeof stopNmCommand !== 'function') return false;
    return stopNmCommand() !== false;
  } catch {
    console.error('[الث] تعذر إيقاف مؤقتات قفل الاسم.');
    return false;
  }
}

function verifyFcaRuntime() {
  if (typeof login !== 'function') {
    throw new Error('Incompatible @vangbanlanhat/fca-unofficial CommonJS API');
  }
}

verifyFcaRuntime();

const PORT = process.env.PORT || 3000;
const app = express();

const authRateLimiter = security.createLoginRateLimiter({
  windowMs: 15 * 60 * 1000,
  globalMaxAttempts: 20,
});

const LOGIN_PAGE_HTML = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>دخول لوحة البوت</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 28rem; margin: 12vh auto; padding: 0 1rem; }
    input, button { box-sizing: border-box; width: 100%; padding: .75rem; margin-top: .75rem; }
    #message { min-height: 1.5em; }
  </style>
</head>
<body>
  <main>
    <h1>دخول لوحة البوت</h1>
    <form id="login-form">
      <label for="password">كلمة المرور</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required maxlength="512">
      <button type="submit">دخول</button>
      <p id="message" role="status" aria-live="polite"></p>
    </form>
  </main>
  <script>
    const form = document.getElementById('login-form');
    const message = document.getElementById('message');
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      message.textContent = 'جارٍ التحقق…';
      try {
        const response = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: form.elements.password.value })
        });
        if (response.ok) {
          window.location.reload();
          return;
        }
        message.textContent = response.status === 429
          ? 'محاولات كثيرة. حاول لاحقًا.'
          : response.status === 403
            ? 'تعذر التحقق من مصدر الطلب.'
            : 'تعذر تسجيل الدخول.';
      } catch {
        message.textContent = 'تعذر إكمال الطلب.';
      }
    });
  </script>
</body>
</html>`;

const AUTHENTICATED_STATUS_HTML = Object.freeze({
  running: '<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><title>حالة البوت</title><h1>حالة البوت</h1><p>البوت يعمل.</p></html>',
  reconnecting: '<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><title>حالة البوت</title><h1>حالة البوت</h1><p>البوت غير متصل حاليًا.</p></html>',
});

function setNoStore(res) {
  res.setHeader('Cache-Control', 'no-store');
}

function checkAuthAttemptLimit(res) {
  const attempt = authRateLimiter.attempt();
  if (attempt.allowed) return true;
  res.setHeader('Retry-After', String(attempt.retryAfterSeconds));
  res.status(429).json({ error: 'Too many authentication attempts.' });
  return false;
}

function checkLoginAttemptLimit(req, res, next) {
  if (!checkAuthAttemptLimit(res)) return;
  next();
}

function requireAllowedOrigin(req, res) {
  if (security.isAllowedOrigin(req.headers.origin)) return true;
  res.status(403).json({ error: 'Request origin is not allowed.' });
  return false;
}

function validateAuthMutation(req, res, next) {
  setNoStore(res);
  if (!requireAllowedOrigin(req, res)) return;
  next();
}

function respondWithSafeRequestError(err, req, res, next) {
  if (res.headersSent) return;
  setNoStore(res);
  res.status(400).json({ error: 'Invalid request.' });
}

app.get('/api/auth/session', (req, res) => {
  setNoStore(res);
  return res.json({
    authenticated: security.authIsConfigured() &&
      security.hasValidSessionCookie(req.headers.cookie),
  });
});

app.post('/api/auth/login', validateAuthMutation, checkLoginAttemptLimit, express.json({ limit: '2kb' }), (req, res) => {
  if (!security.authIsConfigured()) {
    return res.status(503).json({ error: 'Authentication unavailable.' });
  }
  if (!security.passwordMatches(req.body && req.body.password)) {
    return res.status(401).json({ error: 'Invalid credentials.' });
  }
  res.setHeader('Set-Cookie', security.createSessionCookieHeader());
  return res.json({ authenticated: true });
});

app.post('/api/auth/logout', validateAuthMutation, (req, res) => {
  res.setHeader('Set-Cookie', security.clearSessionCookieHeader());
  return res.json({ authenticated: false });
});



let botApi = null;
let msgEmitter = null;
let isRestarting = false;
let reconnectAttempts = 0;
let botUserID = null;
let botStartTime = Date.now();
let msgCount = 0;
let heartbeatInterval = null;
let appstateSaverInterval = null;
let memorySweeperInterval = null;
let listenerErrorCount = 0;
let lastReconnectRequest = 0;
let e2eeIntegration = null;
const inboundMessageDeduper = createInboundMessageDeduper();
const e2eeCycleGuard = createE2eeCycleGuard();
const outboundSendGate = createOutboundSendGate();
if (shouldBlockOutboundUntilE2eeReady()) outboundSendGate.block();
const postCycleAuthorization = createPostCycleAuthorization({
  sendGate: outboundSendGate,
  isAdmin: senderID => adminStore.isAdmin(senderID),
});

function sendRemoteCampaignMessage(message, recipientID) {
  const integration = e2eeIntegration;
  if (!integration || !integration.started || typeof integration.sendDirectMessage !== 'function') {
    return Promise.reject(new Error('E2EE_NOT_READY'));
  }
  return integration.sendDirectMessage(recipientID, message);
}

function startPersistentRuntimeTasks(api) {
  if (!api || api !== botApi || isRestarting || outboundSendGate.isBlocked) return false;
  if (typeof isBotControlPaused === 'function' && isBotControlPaused()) return false;

  let succeeded = true;
  try {
    if (typeof startNmCommand === 'function') startNmCommand(api);
  } catch {
    succeeded = false;
    console.error('[الث] تعذر استئناف قفل الاسم.');
  }
  try {
    resumePersistentCommands(api, undefined, { skipSavedSends: true });
  } catch {
    succeeded = false;
    console.error('[الث] تعذر استئناف بعض المهام الدورية.');
  }
  return succeeded;
}

function handleBlockedInbound(event, api) {
  if (outboundSendGate.isBlocked && (isRestarting || botApi !== api || !e2eeIntegration || !e2eeIntegration.started)) return true;
  return postCycleAuthorization.intercept(event, () => {
    console.log('[الث] فُتح الإرسال بتفويض إداري جديد؛ تبقى حملات الإرسال المحفوظة متوقفة.');
    startPersistentRuntimeTasks(api);
  });
}

const privateAdminControlHandler = typeof configurePrivateAdminControl === 'function' ? configurePrivateAdminControl({
  getStatus: () => ({
    connected: Boolean(botApi && !isRestarting),
    listening: Boolean(msgEmitter && !isRestarting),
    uptimeSeconds: process.uptime()
  }),
  onStop: () => {
    try {
      pausePersistentCommands(undefined, { throwOnError: true });
      if (!stopNmTimers()) throw new Error('STOP_NM_FAILED');
      return true;
    } catch {
      try {
        if (botApi && !isRestarting) {
          startPersistentRuntimeTasks(botApi);
        }
      } catch {}
      return false;
    }
  },
  onStart: () => {
    if (!botApi || isRestarting || outboundSendGate.isBlocked) return false;
    try {
      startNmCommand(botApi);
      resumePersistentCommands(botApi, undefined, { throwOnError: true, skipSavedSends: true });
      return true;
    } catch {
      try { pausePersistentCommands(); } catch {}
      stopNmTimers();
      return false;
    }
  },
  onRestart: () => scheduleRestart(1500)
}) : null;

const mqttSendRecovery = createMqttSendRecovery({
  threshold: 3,
  windowMs: 60_000,
  cooldownMs: 60_000,
  onRecovery: () => {
    console.error('[الث] تكررت أخطاء نقل MQTT؛ ستتم إعادة تهيئة المستمع دون إعادة إرسال الرسائل.');
    scheduleRestart(Math.min(5000 * (2 ** Math.min(reconnectAttempts, 5)), 120_000));
  }
});

function handleBotSendError(error) {
  const result = mqttSendRecovery.recordFailure(error);
  if (result.category === 'connection_refused') {
    console.error('[الث] فشل sendMessage بسبب رفض اتصال النقل.');
  } else if (result.category === 'connection_unavailable') {
    console.error('[الث] فشل sendMessage بسبب تعذر اتصال النقل أو انتهاء المهلة.');
  } else {
    console.error('[الث] فشل sendMessage؛ حُجبت التفاصيل ولم يُصنّف كتعطل نقل.');
  }
}

const e2eeCycleRunner = createE2eeCycleRunner({
  claimCycle: () => e2eeCycleGuard.claim(),
  pauseCampaigns: () => pauseCampaignsForE2eeCycle(),
  finishCampaignCycle: ready => finishCampaignsForE2eeCycle(ready),
  sendGate: outboundSendGate,
  createIntegration: api => {
    let integration;
    integration = createE2eeIntegration({
      api,
      sendGate: outboundSendGate,
      onDiagnostic(record) {
        console.error(`[الث] E2EE_DIAG ${JSON.stringify(record)}`);
      },
      onError(stage) {
        if (stage === 'start') {
          console.error('[الث] تعذر تشغيل قناة E2EE؛ يستمر مستمع FCA دون تغيير.');
        } else if (stage === 'message') {
          console.error('[الث] تعذر معالجة رسالة E2EE؛ يستمر مستمع FCA دون تغيير.');
        } else if (stage === 'client') {
          postCycleAuthorization.invalidate();
          pausePersistentCommands();
          stopNmTimers();
          console.error('[الث] خطأ في عميل E2EE؛ حُجب الإرسال وأُبطل التفويض الحالي.');
        } else {
          console.error('[الث] تعذر تنفيذ خطوة في قناة E2EE؛ يستمر مستمع FCA دون تغيير.');
        }
      },
      onMessage: async (event, secureApi) => {
        if (isRestarting || botApi !== api) return;
        if (handleBlockedInbound(event, api)) return;
        if (inboundMessageDeduper.isDuplicate(event.messageID, event.body)) return;
        await handleMessage(secureApi, event, {
          privateAdminControl: privateAdminControlHandler,
          botAccountID: botUserID,
          isBotPaused: isBotControlPaused,
          e2eeEnabled: process.env.BOT2_E2EE_ENABLED === 'true',
          legacyJareedResumeHandler: handleLegacyJareedResume,
          secureSendReady: Boolean(integration && integration.started),
          sendCampaignMessage: sendRemoteCampaignMessage
        });
      }
    });
    e2eeIntegration = integration;
    return integration;
  },
  onReady: async (api, _integration, client) => {
    if (!client || isRestarting || botApi !== api) return false;
    console.log('[الث] قناة رسائل E2EE جاهزة؛ تُعالج الرسائل النصية المشفرة فقط.');
    return true;
  },
  onFailure: reason => {
    if (reason === 'cycle_already_claimed') {
      console.error('[الث] تخطيت بدء E2EE لأن دورة التهيئة الوحيدة سبق حجزها.');
    } else {
      console.error('[الث] لم تكتمل دورة E2EE؛ لن تُعاد تلقائيًا وستبقى حملات «جريدة» متوقفة.');
    }
  },
});

function startE2eeForBot(api) {
  return startE2eeCycleIfExplicitlyEnabled(api, e2eeCycleRunner);
}

async function stopE2eeIntegration(integration) {
  if (!integration) return false;
  try {
    return await integration.stop();
  } catch {
    console.error('[الث] تعذر إيقاف قناة E2EE؛ تبقى تفاصيل الخطأ محجوبة.');
    return false;
  }
}

function requireDashboardAuth(req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  if (!security.authIsConfigured()) {
    return res.status(503).json({ error: 'Dashboard authentication is not configured.' });
  }
  if (!security.hasValidSessionCookie(req.headers.cookie)) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  if (!security.isAllowedOrigin(req.headers.origin)) {
    return res.status(403).json({ error: 'Request origin is not allowed.' });
  }
  next();
}

app.get('/', (req, res) => {
  setNoStore(res);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  const authenticated = security.authIsConfigured() &&
    security.hasValidSessionCookie(req.headers.cookie);
  if (!authenticated) return res.send(LOGIN_PAGE_HTML);
  return res.send(botApi ? AUTHENTICATED_STATUS_HTML.running : AUTHENTICATED_STATUS_HTML.reconnecting);
});

app.get('/ping', (req, res) => {
  res.send('pong - الث حي ويعمل 💀');
});

app.post('/reconnect', requireDashboardAuth, (req, res) => {
  const now = Date.now();

  if (now - lastReconnectRequest < 10000) {
    console.log('[الث] ⏸️ طلب إعادة اتصال مُجمّد');
    return res.json({
      success: true,
      message: 'طلب مُسجّل'
    });
  }

  lastReconnectRequest = now;

  console.log('[الث] 🔄 طلب إعادة اتصال وارد');

  res.json({
    success: true,
    message: 'جاري إعادة الاتصال...'
  });

  setTimeout(() => scheduleRestart(3000), 200);
});

app.get('/testsend', requireDashboardAuth, async (req, res) => {
  const threadID = req.query.thread;

  if (!threadID || !botApi) {
    return res.status(400).json({
      error: 'bot not ready'
    });
  }

  try {
    await botApi.sendMessage(
      '💀 تجربة إرسال',
      threadID
    );

    res.json({
      success: true
    });
  } catch {
    res.status(500).json({
      error: 'تعذر إرسال رسالة الاختبار.'
    });
  }
});

app.post('/updatecookies', requireDashboardAuth, express.json({ limit: '256kb' }), (req, res) => {
  if (!security.canWriteAppstate()) {
    return res.status(409).json({ error: security.appstateUpdateConflictMessage() });
  }

  try {
    const cookies = req.body;

    if (!Array.isArray(cookies) || cookies.length === 0) {
      return res.status(400).json({
        error: 'Invalid cookies format.'
      });
    }

    security.writeAppstate(cookies);

    console.log(
      '[الث] ✅ تم تحديث الكوكيز عبر HTTP'
    );

    res.json({
      success: true,
      message: 'Cookies updated. Reconnecting...'
    });

    scheduleRestart(3000);
  } catch {
    res.status(500).json({
      error: 'تعذر تحديث جلسة البوت.'
    });
  }
});
app.use(respondWithSafeRequestError);

app.listen(PORT, () => {
  console.log(
    `[الث] 🌐 خادم Uptime يعمل على المنفذ ${PORT}`
  );
});

function writeBotState(loggedIn, extra = {}) {
  try {
    const stateFile = path.join(
      __dirname,
      'bot-state.json'
    );

    const state = {
      loggedIn,
      userID: botUserID,
      userName: null,
      uptime: Math.floor(
        (Date.now() - botStartTime) / 1000
      ),
      reconnectAttempts,
      lastUpdated: new Date().toISOString(),
      status: loggedIn
        ? 'متصل'
        : 'غير متصل',
      ...extra
    };

    fs.writeFileSync(
      stateFile,
      JSON.stringify(state, null, 2)
    );
  } catch (e) {}
}

setInterval(() => {
  writeBotState(!!botApi);
}, 10000);

function startHeartbeat(api) {
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
  }

  heartbeatInterval = setInterval(() => {
    try {
      if (
        api &&
        typeof api.getCurrentUserID === 'function'
      ) {
        api.getCurrentUserID();
        console.log('[الث] 💓 Heartbeat');
      }
    } catch (e) {
      console.error(
        '[الث] ⚠️ Heartbeat failed (تفاصيل الخطأ محجوبة)'
      );
    }
  }, 30000);
}

function startMemorySweeper(api) {
  if (memorySweeperInterval) clearInterval(memorySweeperInterval);
  memorySweeperInterval = setInterval(() => {
    try {
      if (
        api &&
        api._msgQueue &&
        Array.isArray(api._msgQueue)
      ) {
        api._msgQueue = [];
      }

      if (api && api._messageCache) {
        const keys = Object.keys(
          api._messageCache
        );

        if (keys.length > 50) {
          keys
            .slice(0, keys.length - 50)
            .forEach(k => {
              delete api._messageCache[k];
            });
        }
      }

      if (api && api._threadCache) {
        const keys = Object.keys(
          api._threadCache
        );

        if (keys.length > 20) {
          keys
            .slice(0, keys.length - 20)
            .forEach(k => {
              delete api._threadCache[k];
            });
        }
      }

      if (typeof global.gc === 'function') {
        global.gc();
      }

      console.log('[SYSTEM] 🟢 تنظيف الذاكرة');
    } catch (e) {}
  }, 10 * 60 * 1000);
}

function saveAppstate(api, reason) {
  try {
    if (!security.canPersistAppstate()) return;

    if (
      !api ||
      typeof api.getAppState !== 'function'
    ) {
      return;
    }

    const state = api.getAppState();

    if (state && state.length > 0) {
      security.persistAppstate(state);

      if (reason) {
        console.log(
          `[الث] 💾 تم تجديد الجلسة (${reason})`
        );
      }
    }
  } catch (e) {
    console.error(
      '[الث] ⚠️ فشل حفظ appstate (تفاصيل الخطأ محجوبة)'
    );
  }
}

function startAppstateSaver(api) {
  if (!security.canPersistAppstate()) return;

  if (appstateSaverInterval) {
    clearInterval(appstateSaverInterval);
  }

  appstateSaverInterval = setInterval(() => {
    saveAppstate(api, 'دوري');
  }, 5 * 60 * 1000);

  console.log(
    '[الث] ⏱️ تجديد الجلسة كل 5 دقائق مفعّل'
  );
}

process.on('uncaughtException', () => {
  console.error(
    '[الث] 🔴 خطأ غير متوقع (تفاصيل الخطأ محجوبة)'
  );

  console.log(
    '[الث] 🟢 استمرار... إعادة الاتصال خلال 10 ثواني'
  );

  scheduleRestart(10000);
});

process.on('unhandledRejection', () => {
  console.error(
    '[الث] 🔴 وعد غير معالج (تفاصيل السبب محجوبة)'
  );

  scheduleRestart(15000);
});

async function shutdownForPlatformSignal(signal) {
  pausePersistentCommands();
  stopNmTimers();
  const listenerToStop = msgEmitter;
  const e2eeToStop = e2eeIntegration;
  msgEmitter = null;
  e2eeIntegration = null;
  if (heartbeatInterval) clearInterval(heartbeatInterval);
  if (appstateSaverInterval) clearInterval(appstateSaverInterval);
  if (memorySweeperInterval) clearInterval(memorySweeperInterval);
  try { if (botApi) saveAppstate(botApi, 'قبل الإيقاف'); } catch {}
  writeBotState(false, { status: 'إيقاف Railway لإعادة التشغيل' });
  console.log(`[الث] استلمت ${signal}؛ حُفظت المهام الدورية وسيُنهى الاتصال لإعادة تشغيل الخدمة.`);
  let cleanupTimeout;
  try {
    await Promise.race([
      Promise.all([
        stopMqttListener(listenerToStop),
        stopE2eeIntegration(e2eeToStop)
      ]),
      new Promise(resolve => { cleanupTimeout = setTimeout(resolve, 8000); })
    ]);
  } catch {
    console.error('[الث] تعذر تنظيف مستمع MQTT قبل إيقاف الحاوية.');
  } finally {
    if (cleanupTimeout) clearTimeout(cleanupTimeout);
  }
  process.exit(0);
}

process.on('SIGTERM', () => shutdownForPlatformSignal('SIGTERM'));
process.on('SIGHUP', () => {
  console.log('[الث] استلمت SIGHUP؛ سيتم تجديد اتصال المستمع مع حفظ المهام الدورية.');
  scheduleRestart(1000);
});
function startBot() {
  if (isRestarting) return;

  let appstate;

  try {
    appstate = security.loadAppstate().appstate;
  } catch (e) {
    console.error(
      '[الث] ❌ تعذر تحميل إعداد الجلسة (تفاصيل الخطأ محجوبة)'
    );

    setTimeout(startBot, 30000);
    return;
  }

  console.log(
    '[الث] 🚀 جاري تسجيل الدخول...'
  );

  const loginOptions = {
    listenEvents: true,
    selfListen: true,
    autoMarkRead: false,
    forceLogin: false,
    autoReconnect: true,
    online: true
  };

  const handleLogin = (err, api) => {
    if (!err && (!api || typeof api !== 'object')) {
      err = new Error('FCA login returned no API context');
    }

      if (err) {
        console.error(
          '[الث] ❌ فشل تسجيل الدخول (تفاصيل الخطأ محجوبة)'
        );

        const errMsg = String(
          err.message ||
          err.error ||
          err
        );

        if (
          errMsg.includes(
            'retrieving userID'
          ) ||
          errMsg.includes('blocked') ||
          errMsg.includes(
            'unknown location'
          ) ||
          errMsg.includes('checkpoint')
        ) {
          console.log(
            '[الث] 🔴 checkpoint أو حظر — إعادة بعد 5 دقائق'
          );

          isRestarting = false;

          setTimeout(
            startBot,
            5 * 60 * 1000
          );

          return;
        }

        reconnectAttempts++;

        const delay = Math.min(
          15000 * reconnectAttempts,
          120000
        );

        console.log(
          `[الث] ⏳ إعادة بعد ${delay / 1000}ث`
        );

        isRestarting = false;

        setTimeout(
          startBot,
          delay
        );

        return;
      }

      console.log(
        '[الث] ✅ تم تسجيل الدخول!'
      );

      isRestarting = false;
      reconnectAttempts = 0;
      botApi = api;
      mqttSendRecovery.recordSuccess();
      try {
        outboundSendGate.wrapApi(api);
      } catch {
        console.error('[الث] تعذر تركيب حارس الإرسال؛ لن يبدأ المستمع أو يستأنف أي جدول.');
        scheduleRestart(5000);
        return;
      }
      installDelayedSendMessage(api, {
        sendGate: outboundSendGate,
        onError: handleBotSendError,
        onSuccess: () => mqttSendRecovery.recordSuccess()
      });
      try {
        outboundSendGate.wrapApi(api);
      } catch {
        console.error('[الث] تعذر تركيب حارس طابور الإرسال؛ لن يبدأ المستمع.');
        scheduleRestart(5000);
        return;
      }

      try {
        if (
          typeof api.getCurrentUserID ===
          'function'
        ) {
          botUserID =
            api.getCurrentUserID();
        }
      } catch (e) {}

      if (typeof setBotAccountID === 'function') setBotAccountID(botUserID);
      if (typeof registerBotIdentityAsAdmin === 'function') {
        const selfAdminResult = registerBotIdentityAsAdmin(botUserID);
        if (!selfAdminResult.ok) {
          console.error('[الث] تعذر حفظ صلاحية حساب البوت الذاتية؛ تبقى صلاحيات المشرفين المحفوظة دون تغيير.');
        }
      }

      writeBotState(true, {
        status: 'متصل ويعمل'
      });

      if (security.canPersistAppstate()) try {
        if (
          typeof api.getAppState ===
          'function'
        ) {
          const state =
            api.getAppState();

          if (
            state &&
            state.length > 0
          ) {
            security.persistAppstate(state);
          }
        }

        console.log('[الث] 💾 تم تحديث نسخة الجلسة المحلية');
      } catch (e) {}

      loadCommands();

      const e2eeAttempt = startE2eeForBot(api);
      if (!e2eeAttempt && process.env.BOT2_E2EE_ENABLED === 'true') {
        console.log('[الث] دورة E2EE لم تُفعّل صراحةً؛ الإرسال محجوب حتى تهيئة آمنة.');
      }
      if (e2eeAttempt) {
        startListening(api);
        const resumeAfterE2ee = ready => {
          if (isRestarting || botApi !== api) return;
          if (ready !== true) return;
          try {
            const challenge = postCycleAuthorization.markReady();
            console.log(`[الث] E2EE جاهزة والإرسال محجوب؛ لتفعيل الإرسال من مشرف في مجموعة: تفعيل الإرسال ${challenge}`);
          } catch {
            console.error('[الث] تعذر تجهيز تفويض الإرسال؛ يبقى الإرسال محجوبًا.');
          }
          if (typeof isBotControlPaused === 'function' && isBotControlPaused()) {
            console.log('[الث] البوت متوقف مؤقتًا؛ مستمع الخاص جاهز لأوامر الإدارة فقط.');
          }
        };
        Promise.resolve(e2eeAttempt).then(resumeAfterE2ee, () => {});
      } else if (typeof isBotControlPaused === 'function' && isBotControlPaused()) {
        console.log('[الث] البوت متوقف مؤقتًا؛ مستمع الخاص جاهز لأوامر الإدارة فقط.');
        startListening(api);
      } else {
        startPersistentRuntimeTasks(api);
        startListening(api);
      }

      startHeartbeat(api);

      startMemorySweeper(api);

      startAppstateSaver(api);

      console.log(
        '[الث] 🤖 البوت "الث" يعمل — لا يتوقف أبداً 💀'
      );

      console.log(
        '[الث] ─────────────────────────────────'
      );

      console.log(
        '[الث] 📋 الأوامر المتاحة:'
      );

      console.log(
        '[الث]   • ويس / ويس ايقاف'
      );

      console.log(
        '[الث]   • هويه [الكنية]'
      );

      console.log(
        '[الث]   • ايقاف الاسم / إيقاف الاسم'
      );

      console.log(
        '[الث]   • قروب [اسم المجموعة]'
      );

      console.log(
        '[الث]   • جريد [من] [إلى] [رسالة] / جريد ايقاف'
      );

      console.log(
        '[الث]   • رد [كلمة]» [رد]'
      );

      console.log(
        '[الث]   • يوت [اسم المقطع]'
      );

      console.log(
        '[الث] ─────────────────────────────────'
      );
  };

  loginPromiseApi(login, { appState: appstate }, loginOptions)
    .then(api => handleLogin(null, api))
    .catch(err => handleLogin(err, null));
}

async function startListening(api) {
  try {

    const callback = (err, event) => {

      if (isRestarting) return;

      if (err) {
        console.error(
          '[الث] ⚠️ خطأ في الاستماع (تفاصيل الخطأ محجوبة)'
        );

        const errMsg = String(
          err.message ||
          err.error ||
          err
        );

        const requiresLongWait = /checkpoint|temporarily blocked|not logged in|appstate/i.test(errMsg);
        const backoffDelay = Math.min(5000 * (2 ** Math.min(listenerErrorCount, 5)), 120000);
        listenerErrorCount++;
        scheduleRestart(requiresLongWait ? 5 * 60 * 1000 : backoffDelay);

        return;
      }

      if (!event) return;
      listenerErrorCount = 0;
      if (handleBlockedInbound(event, api)) return;

      try {

        const type =
          event.type || 'unknown';
        privateChatDiagnostics.recordMessageEvent(event);

        if (
          type !== 'typ' &&
          type !== 'read_receipt'
        ) {
          console.log(
            '[الث] 📩 حدث وارد'
          );
        }

        if (
          type === 'message' ||
          type === 'message_reply'
        ) {
          if (!inboundMessageDeduper.isDuplicate(event.messageID, event.body)) {
            handleMessage(
              api,
              event,
              {
                privateAdminControl: privateAdminControlHandler,
                botAccountID: botUserID,
                isBotPaused: isBotControlPaused,
                secureSendReady: Boolean(e2eeIntegration && e2eeIntegration.started),
                sendCampaignMessage: sendRemoteCampaignMessage
              }
            );
          }
        } else {
          handleEvent(
            api,
            event,
            { isBotPaused: isBotControlPaused }
          );
        }

        msgCount++;

        if (
          msgCount % 10 === 0
        ) {
          saveAppstate(
            api,
            `بعد ${msgCount} رسالة`
          );
        }

      } catch (e) {

        console.error(
          '[الث] ⚠️ خطأ في معالجة الحدث (تفاصيل الخطأ محجوبة)'
        );
      }
    };

    const listener = await api.listenMqtt(callback);
    if (isRestarting) {
      await stopMqttListener(listener);
      return;
    }
    msgEmitter = listener;

    console.log(
      '[الث] 👂 البوت يستمع...'
    );

  } catch (e) {
    console.error(
      '[الث] ❌ استثناء في startListening (تفاصيل الخطأ محجوبة)'
    );

    const backoffDelay = Math.min(5000 * (2 ** Math.min(listenerErrorCount, 5)), 120000);
    listenerErrorCount++;
    scheduleRestart(backoffDelay);
  }
}

function scheduleRestart(delay) {

  if (isRestarting) return false;

  isRestarting = true;
  if (shouldBlockOutboundUntilE2eeReady()) postCycleAuthorization.invalidate();

  pausePersistentCommands();
  stopNmTimers();

  try {
    if (heartbeatInterval) {
      clearInterval(
        heartbeatInterval
      );

      heartbeatInterval = null;
    }
  } catch (e) {}

  try {
    if (appstateSaverInterval) {
      clearInterval(
        appstateSaverInterval
      );

      appstateSaverInterval = null;
    }
  } catch (e) {}

  try {
    if (memorySweeperInterval) {
      clearInterval(memorySweeperInterval);
      memorySweeperInterval = null;
    }
  } catch (e) {}

  const listenerToStop = msgEmitter;
  const e2eeToStop = e2eeIntegration;
  msgEmitter = null;
  e2eeIntegration = null;
  botApi = null;

  writeBotState(false);

  const actualDelay =
    Math.min(
      Math.max(
        Number(delay) || 0,
        1000
      ),
      5 * 60 * 1000
    );

  reconnectAttempts++;

  console.log(
    `[الث] ⏳ إعادة الاتصال بعد ${actualDelay / 1000}ث (محاولة ${reconnectAttempts})`
  );

  return Promise.all([
    stopMqttListener(listenerToStop),
    stopE2eeIntegration(e2eeToStop)
  ]).then(() => {
    setTimeout(() => {
      isRestarting = false;
      startBot();
    }, actualDelay);
    return true;
  }).catch(() => {
    console.error('[الث] تعذر تنظيف مستمع MQTT؛ أُوقفت إعادة الدخول لتجنب مستمعين متداخلين.');
    return false;
  });
}

startBot();
