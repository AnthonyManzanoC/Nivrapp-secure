self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
  event.waitUntil(closeExpiredRings().catch(() => undefined));
});

self.addEventListener('pushsubscriptionchange', event => {
  // Registration belongs to an authenticated window. Never send push keys
  // or credentials through a broadcast or open a window without a tap.
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(windows => {
    for (const client of windows) {
      try { client.postMessage({ type: 'nivra.push.subscriptionChanged' }); }
      catch { /* A closing tab must not prevent the next tab from repairing. */ }
    }
  }));
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'nivra.push.resumed') {
    event.waitUntil(closeExpiredRings().catch(() => undefined));
    return;
  }
  if (event.data?.type !== 'nivra.push.privacyChanged') return;
  // The current policy is read locally; prior routing metadata avoids canceling unchanged call alerts.
  event.waitUntil(closeProtectedNotifications(event.data.previousScopes).catch(() => undefined));
});

function expiredRing(data) {
  return normalizeType(data?.type) === 'incoming-call' && Number(data.expiresAt) > 0 && Number(data.expiresAt) <= Date.now();
}

// requireInteraction can outlive the worker and the call. A sleeping browser
// cannot rely on a timer or on a terminal push arriving before its TTL.
async function closeExpiredRings() {
  for (const notification of await self.registration.getNotifications()) {
    const data = notification.data;
    if (data?.recipientUserId && data.recipientDeviceId && data.callId && expiredRing(data)) notification.close();
  }
}

async function closeProtectedNotifications(previousScopes) {
  const state = await readPushState();
  const notifications = await self.registration.getNotifications();
  for (const notification of notifications) {
    const data = normalizeData(notification.data || {});
    const scope = state?.scopes?.find(item => item.userId === data.recipientUserId && item.deviceId === data.recipientDeviceId);
    const prior = Array.isArray(previousScopes) ? previousScopes.find(item => item?.userId === data.recipientUserId && item?.deviceId === data.recipientDeviceId) : null;
    if ((!scope && prior) || (scope && protectedPreview(scope, data) && (!prior || !protectedPreview(prior, data)))) notification.close();
  }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = normalizeData(event.notification.data || {});
  data.nivraRouteIntent = 'tap';
  delete data.action;
  if (event.action && !expiredRing(data)) data.action = event.action;
  event.waitUntil((async () => {
    const state = await readPushState();
    if (!registeredScope(state, data)) return;
    await writePushState('pendingClick', data);
    const clientsList = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = clientsList.find((client) => 'focus' in client);
    if (existing) {
      await existing.focus();
      existing.postMessage({ type: 'nivra.push', intent: 'click', data });
      return;
    }
    // Protected registry adoption must finish before a recipient-specific route.
    await clients.openWindow('/app/chats?pushIntent=1');
  })());
});

let firebaseBackgroundBound = false;
self.addEventListener('push', (event) => {
  event.waitUntil(closeExpiredRings().catch(() => undefined));
  const payload = readStandardWebPushPayload(event);
  const data = normalizeData(payload?.data || payload || {});
  // Continue to handle data-only deliveries when a cold worker cannot load
  // the Firebase scripts. Never interpret a fallback payload as an account action.
  const fallback = !firebaseBackgroundBound && payload?.data && !payload.notification
    && (payload.from || payload.fcmMessageId || payload.message_id)
    && ['message', 'incoming-call', 'missed-call', 'call-answered-elsewhere', 'end-call',
      'call-ended', 'call-rejected', 'call-timeout', 'call-failed'].includes(normalizeType(data.type));
  if (data.nivraWebPush !== '1' && !fallback) return;
  event.waitUntil(showNivraNotification(data).catch(() => undefined));
});

self.window = self;

try {
  importScripts('/native-config.js');
} catch {
  // The foreground app can still pass a service worker registration explicitly.
}

const FIREBASE_SDK_VERSION = self.NIVRA_FIREBASE_SDK_VERSION || '12.19.0';
const FIREBASE_CONFIG = self.NIVRA_FIREBASE_CONFIG || {
  apiKey: 'AIzaSyC4TZyBBy6Hj_2vgAngbuN8QD6ND48GEyg',
  authDomain: 'nivra-af67e.firebaseapp.com',
  projectId: 'nivra-af67e',
  storageBucket: 'nivra-af67e.firebasestorage.app',
  messagingSenderId: '1052459577646',
  appId: '1:1052459577646:web:104a77188d9e03b0b10abf',
  vapidKey: 'BI-QXrOQJ14bj9GWZ5_ZniwQ63HxBW1E2n0qOLCe-fHME72yyuXQz2nRdEjSqstpw7IQNOE9U8fx8l9tGrbYHBY'
};
FIREBASE_CONFIG.vapidKey = String(self.NIVRA_FIREBASE_VAPID_KEY || FIREBASE_CONFIG.vapidKey || '').trim();

try {
  importScripts(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-app-compat.js`);
  importScripts(`https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-messaging-compat.js`);

  firebase.initializeApp(FIREBASE_CONFIG);

  const messaging = firebase.messaging();

  messaging.onBackgroundMessage((payload) => {
    const data = normalizeData(payload.data || {});
    if (data.nivraWebPush === '1') return;
    return showNivraNotification(data).catch(() => undefined);
  });
  firebaseBackgroundBound = true;
} catch {
  // Standard Web Push must keep working even if Firebase's worker runtime is unavailable.
}

async function showNivraNotification(data) {
  delete data.nivraRouteIntent;
  delete data.action;
  const state = await readPushState();
  if (!registeredScope(state, data)) return;
  const clientsList = await clients.matchAll({ type: 'window', includeUncontrolled: true });
  const type = normalizeType(data.type);
  const incoming = type === 'incoming-call';
  const expired = () => (incoming || type === 'message') && Number(data.expiresAt) > 0 && Number(data.expiresAt) <= Date.now();
  if (expired() || (incoming && (data.callerUserId || data.initiatorUserId) === data.recipientUserId)) return;
  const answered = type === 'call-answered-elsewhere';
  if (answered && (!data.callId || !data.answeredByDeviceId || data.answeredByDeviceId === data.recipientDeviceId)) return;
  if (data.callId && (answered || ['end-call', 'call-ended', 'call-rejected', 'call-timeout', 'call-failed', 'missed-call'].includes(type))) {
    await rememberSilencedRing(data);
    for (const notification of await self.registration.getNotifications()) {
      const previous = normalizeData(notification.data || {});
      if (normalizeType(previous.type) === 'incoming-call' && ringKey(previous) === ringKey(data)) notification.close();
    }
    if (type !== 'missed-call') {
      notifyClients(clientsList, data);
      return;
    }
  }
  if (incoming && await isSilencedRing(data)) return;
  if (normalizeType(data.type) === 'force-wipe' && data.code === 'FORCE_WIPE') {
    await markPendingWipe(data);
    notifyClients(clientsList, data);
    return;
  }
  const visible = clientsList.filter(client => client.focused || client.visibilityState === 'visible');
  // B's visible tab cannot suppress A's notice. Require exact-scope acknowledgement.
  const acknowledged = await Promise.all(visible.map(client => deliverReceipt(client, data)));
  if (acknowledged.some(Boolean)) return;
  if (type === 'message' && data.messageId) {
    const shown = await self.registration.getNotifications().catch(() => []);
    if (shown.some(({ data: prior }) => prior?.messageId === data.messageId &&
      prior.conversationId === data.conversationId && prior.recipientUserId === data.recipientUserId &&
      prior.recipientDeviceId === data.recipientDeviceId)) return;
  }
  const visual = await visualForData(data, state);
  if (incoming && await isSilencedRing(data)) return;
  const latest = await readPushState();
  if (!registeredScope(latest, data) || expired()) return;
  const active = activeScope(latest, data);
  const scope = latest.scopes.find(item => item.userId === data.recipientUserId && item.deviceId === data.recipientDeviceId);
  if (!active || protectedPreview(scope, data)) {
    visual.title = 'Nivra';
    visual.body = genericBody(type);
  }
  await self.registration.showNotification(visual.title, {
    body: visual.body, tag: visual.tag, data,
    icon: '/assets/icon/favicon.png', badge: '/assets/icon/favicon.png',
    requireInteraction: visual.requireInteraction,
    renotify: visual.requireInteraction || (type === 'message' && !!data.messageId),
    actions: visual.type === 'incoming-call' && active
      ? [{ action: 'accept', title: 'Contestar' }, { action: 'decline', title: 'Rechazar' }] : []
  });
}

function ringKey(data) { return JSON.stringify([data.recipientUserId, data.recipientDeviceId, data.callId]); }

async function isSilencedRing(data) {
  const db = await pushStateDb();
  try { const rows = await idbGet(db, 'state', 'silencedRings'); return (rows?.[ringKey(data)] || 0) > Date.now(); }
  finally { db.close(); }
}

async function rememberSilencedRing(data) {
  const db = await pushStateDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('state', 'readwrite'); const store = tx.objectStore('state');
      const request = store.get('silencedRings');
      request.onsuccess = () => {
        const now = Date.now();
        const rows = Object.entries(request.result || {}).filter(([, expires]) => expires > now).slice(-99);
        store.put({ ...Object.fromEntries(rows), [ringKey(data)]: now + 120_000 }, 'silencedRings');
      };
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

function notifyClients(windows, data) {
  for (const client of windows) {
    try { client.postMessage({ type: 'nivra.push.received', intent: 'receive', data }); }
    catch { /* A tab can close after matchAll. */ }
  }
}

function deliverReceipt(client, data) {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => { channel.port1.close(); resolve(false); }, 350);
    channel.port1.onmessage = event => {
      if (event.data?.handled !== true) return;
      clearTimeout(timer); channel.port1.close(); resolve(true);
    };
    try { client.postMessage({ type: 'nivra.push.received', intent: 'receive', data }, [channel.port2]); }
    catch {
      clearTimeout(timer); channel.port1.close(); channel.port2.close(); resolve(false);
    }
  });
}

function registeredScope(state, data) {
  return Boolean(data.recipientUserId && data.recipientDeviceId && state?.scopes?.some(scope =>
    scope.userId === data.recipientUserId && scope.deviceId === data.recipientDeviceId));
}

function activeScope(state, data) {
  return state?.activeUserId === data.recipientUserId && state?.activeDeviceId === data.recipientDeviceId;
}

async function readPushState() {
  const db = await pushStateDb();
  try { return await idbGet(db, 'state', 'saved'); } finally { db.close(); }
}

async function writePushState(key, value) {
  const db = await pushStateDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('state', 'readwrite');
      tx.objectStore('state').put(value, key);
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

async function markPendingWipe(data) {
  const db = await pushStateDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('state', 'readwrite'); const store = tx.objectStore('state');
      const request = store.get('pendingWipes');
      request.onsuccess = () => {
        const pending = Array.isArray(request.result) ? request.result : [];
        if (!pending.some(scope => scope.userId === data.recipientUserId && scope.deviceId === data.recipientDeviceId))
          pending.push({ userId: data.recipientUserId, deviceId: data.recipientDeviceId });
        store.put(pending, 'pendingWipes');
        const scopes = store.get('saved');
        scopes.onsuccess = () => {
          const state = scopes.result;
          if (!state) return;
          state.scopes = (state.scopes || []).filter(scope => scope.userId !== data.recipientUserId || scope.deviceId !== data.recipientDeviceId);
          if (activeScope(state, data)) { state.activeUserId = ''; state.activeDeviceId = ''; }
          store.put(state, 'saved');
        };
      };
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

function pushStateDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('NivraPushScopes', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('state');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function idbGet(db, storeName, key) {
  return new Promise((resolve, reject) => {
    const request = db.transaction(storeName, 'readonly').objectStore(storeName).get(key);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
}

async function visualForData(data, state) {
  const type = normalizeType(data.type);
  const tag = `${data.recipientUserId}:${data.recipientDeviceId}:${data.tag || data.callId || data.messageId || data.conversationId || 'nivra-event'}`;
  const scope = state.scopes.find(item => item.userId === data.recipientUserId && item.deviceId === data.recipientDeviceId);
  const hidden = protectedPreview(scope, data);
  const preview = activeScope(state, data) && !hidden
    ? await decryptPreviewIfPresent(data).catch(() => null) : null;
  // Protection can change while the worker awaits a preview decryption.
  const latest = preview ? await readPushState().catch(() => null) : null;
  const latestScope = latest?.scopes?.find(item => item.userId === data.recipientUserId && item.deviceId === data.recipientDeviceId);
  if (preview && latestScope && activeScope(latest, data) && !protectedPreview(latestScope, data)) {
    return {
      title: preview.title || 'Nivra',
      body: preview.body || genericBody(type),
      tag,
      type,
      requireInteraction: type === 'incoming-call'
    };
  }
  return {
    title: 'Nivra',
    body: genericBody(type),
    tag,
    type,
    requireInteraction: type === 'incoming-call'
  };
}

function protectedPreview(scope, data) {
  if (!scope || scope.hideNotificationContent === true) return true;
  const ids = scope.protectedConversationIds;
  if (ids === undefined) return false; // Compatible with registries written before private chats existed.
  if (!Array.isArray(ids) || ids.length > 4096 || ids.some(id => typeof id !== 'string' || !id || id.length > 128)) return true;
  return ids.includes('*') || (data.conversationId ? ids.includes(data.conversationId) : ids.length > 0);
}

function genericBody(type) {
  if (type === 'incoming-call') {
    return 'Llamada entrante';
  }
  if (type === 'missed-call') {
    return 'Llamada perdida';
  }
  if (type.includes('call')) {
    return 'Actualizacion de llamada';
  }
  if (type === 'message') {
    return 'Nuevo mensaje privado';
  }
  if (type === 'contact-joined') {
    return 'Un contacto de tu agenda se ha unido a Nivra.';
  }
  return 'Nueva actividad privada';
}

async function decryptPreviewIfPresent(data) {
  const header = data.previewHeader || data.notificationHeader || data.encryptedHeader;
  const ciphertext = data.previewCiphertext || data.notificationCiphertext || data.encryptedPreview;
  if (!header || !ciphertext) {
    return null;
  }
  const own = await recipientDeviceKey(data);
  if (!own?.privateJwk) {
    return null;
  }
  const meta = JSON.parse(header);
  if (!meta.senderPublicKey || !meta.iv) {
    return null;
  }
  const privateKey = await crypto.subtle.importKey(
    'jwk',
    own.privateJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveKey']
  );
  const senderPublic = await crypto.subtle.importKey(
    'jwk',
    meta.senderPublicKey,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const key = await crypto.subtle.deriveKey(
    { name: 'ECDH', public: senderPublic },
    privateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64bytes(meta.iv) },
    key,
    b64bytes(ciphertext)
  );
  const value = JSON.parse(new TextDecoder().decode(plain));
  return typeof value === 'object' && value ? value : null;
}

async function recipientDeviceKey(data) {
  const db = await idbOpen('NivraDB');
  const records = await idbGetAll(db, 'deviceKeys').catch(() => []);
  db.close();
  return records
    .filter((record) => record && record.userId === data.recipientUserId && record.deviceId === data.recipientDeviceId && record.privateJwk && record.publicJwk)
    .sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')))[0] || null;
}

function idbOpen(name) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function idbGetAll(db, storeName) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const request = tx.objectStore(storeName).getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error);
  });
}

function normalizeData(raw) {
  return Object.entries(raw || {}).reduce((data, entry) => {
    const key = entry[0];
    const value = entry[1];
    if (value !== undefined && value !== null) {
      data[key] = String(value);
    }
    return data;
  }, {});
}

function readStandardWebPushPayload(event) {
  if (!event.data) {
    return {};
  }
  try {
    return event.data.json();
  } catch {
    try {
      return JSON.parse(event.data.text());
    } catch {
      return {};
    }
  }
}

function normalizeType(type) {
  const value = String(type || '').replace(/_/g, '-').toLowerCase();
  return value === 'incomingcall' ? 'incoming-call' : value;
}

function b64bytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
