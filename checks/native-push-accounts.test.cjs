const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const native = path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'nivra', 'app');
const read = name => fs.readFileSync(path.join(native, `${name}.java`), 'utf8');

test('native account revocation retires a scope and persists a pending cleanup instead of destroying shared vaults', () => {
  const messaging = read('NivraMessagingService');
  assert.match(messaging, /retireForWipe\(this, data\)/);
  assert.doesNotMatch(messaging, /clearAllSecureSecrets|cancelAll\(/);
  const registry = read('NivraNativePushRegistration');
  const retirement = registry.slice(registry.indexOf('static synchronized void retireForWipe'), registry.indexOf('static synchronized JSONArray pendingWipes'));
  assert.match(retirement, /pending\.put\(new JSONObject\(\)\.put\("userId", user\)\.put\("deviceId", device\)\)/);
  assert.ok(retirement.indexOf('write(context, root)') < retirement.indexOf('clearNotifications(context, user, device)'));
  assert.doesNotMatch(retirement, /\.clear\(|deleteEntry|clearSecureSecret/);
  assert.match(registry, /indexOf\(root\.optJSONArray\("pendingWipes"\), user, device\) >= 0\) return null/);
});

test('renewal enumerates both encrypted accounts and checks each account generation independently', () => {
  const worker = read('NivraPushRegistrationWorker');
  assert.match(worker, /for \(JSONObject session : NivraNativePushRegistration\.readAll\(context\)\)/);
  assert.match(worker, /session\.optString\("pendingToken"\)/);
  assert.match(worker, /retry \|= renewAccount\(context, session, token\)/);
  const registry = read('NivraNativePushRegistration');
  assert.match(registry, /requested\.length\(\) > 2/);
  assert.match(registry, /Cipher\.getInstance\("AES\/GCM\/NoPadding"\)/);
  assert.match(registry, /find\(root\.optJSONArray\("accounts"\), snapshot\.optString\("userId"\), snapshot\.optString\("deviceId"\)\)/);
  assert.match(registry, /NivraPushScopePolicy\.currentSnapshot/);
  assert.match(registry, /enqueueRegistration\(context, ExistingWorkPolicy\.REPLACE\)/);
});

test('inactive delivery stays in Android while the focused active account can use a live listener', () => {
  const messaging = read('NivraMessagingService');
  assert.match(messaging, /if \(active && NivraNativePlugin\.deliverForegroundPush\(this, data\)\) return/);
  assert.match(messaging, /if \(incoming && active\) NivraNativePlugin\.showIncomingCallNotification\(this, data\);\s*else showNotification/);
  assert.match(messaging, /retireForWipe\(this, data\);\s*super\.onMessageReceived\(remoteMessage\)/);
  assert.equal(messaging.match(/super\.onMessageReceived\(remoteMessage\)/g)?.length, 1);
  assert.match(messaging, /NivraOngoingCallService\.stopScopeCall/);
  assert.match(messaging, /openIntent\(remoteMessage, data, "accept", id\)/);
  assert.match(messaging, /openIntent\(remoteMessage, data, "decline", id\)/);
  const plugin = read('NivraNativePlugin');
  const foreground = plugin.slice(plugin.indexOf('private static boolean publishForegroundPush'), plugin.indexOf('private boolean raiseTalkEnabled'));
  assert.match(foreground, /isNivraWindowFocused\(\)/);
  assert.match(foreground, /power\.isInteractive\(\)/);
  assert.match(foreground, /keyguard\.isKeyguardLocked\(\)/);
  assert.match(foreground, /plugin\.hasListeners\(event\)/);
  assert.match(foreground, /plugin\.notifyListeners\(event, payload\)/);
  const handler = plugin.slice(plugin.indexOf('public static boolean handleCallIntent(Context'), plugin.indexOf('public static boolean handleShareIntent'));
  assert.doesNotMatch(handler, /mappedAction = "open";\s*JSObject route/);
  assert.doesNotMatch(handler, /notifyListeners\("nativeCallAction"/);
  assert.match(handler, /"answer"\.equals\(mappedAction\) \? "accept"/);
  assert.match(read('NivraIncomingCallActivity'), /else finish\(\); \/\/ A full-screen reception must never switch accounts/);
});

test('message, call and action identities include the recipient account scope', () => {
  const messaging = read('NivraMessagingService');
  assert.match(messaging, /\.notify\(scopeTag\(data\), id, builder\.build\(\)\)/);
  assert.match(messaging, /intent\.setData\(Uri\.parse\("nivra:\/\/push\/" \+ Uri\.encode\(scopeTag\(data\)\)/);
  assert.match(read('NivraNativePlugin'), /\.notify\(NivraPushScopePolicy\.notificationTag\(data\.get\("recipientUserId"\), data\.get\("recipientDeviceId"\)\)/);
  assert.match(read('NivraCallPushPolicy'), /NivraPushScopePolicy\.callKey\(data\.get\("recipientUserId"\), data\.get\("recipientDeviceId"\), callId\)/);
});

test('cold and live push taps use a durable recipient-scoped metadata-only record', () => {
  const plugin = read('NivraNativePlugin');
  const route = plugin.slice(plugin.indexOf('JSObject route = new JSObject()'), plugin.indexOf('public static boolean handleShareIntent'));
  assert.match(route, /"recipientUserId", "recipientDeviceId"/);
  assert.doesNotMatch(route, /"callerName"|"body"|"message"|"title"/);
  assert.match(route, /savePendingIntent\(context, route\)/);
  assert.match(route, /route\.put\("nivraIntentId", intentId\)/);
  assert.match(route, /notifyListeners\("nativePushIntent", event, true\)/);
  assert.match(read('MainActivity'), /handleCallIntent\(this, getIntent\(\)\)/);
  const push = fs.readFileSync(path.join(__dirname, '..', 'nivra-app', 'src', 'app', 'core', 'services', 'push.service.ts'), 'utf8');
  assert.match(push, /nativeDevice\.addPushIntentListener\(/);
  assert.match(push, /if \(Capacitor\.getPlatform\(\) !== 'android'\) \{\s*await FirebaseMessaging\.addListener\('notificationActionPerformed'/);
  for (const method of ['syncPushRegistrations', 'getPendingPushAccountWipes', 'acknowledgePushAccountWipe', 'getPendingPushIntent', 'clearPendingPushIntent']) {
    assert.match(plugin, new RegExp(`public void ${method}\\(PluginCall call\\)`));
  }
});

test('exported call entry points require a private exact-command marker before dispatching actions', () => {
  const registry = read('NivraNativePushRegistration');
  assert.match(registry, /UUID\.randomUUID\(\)\.toString\(\)/);
  assert.match(registry, /callIntentMarkers/);
  assert.match(registry, /account\.optString\("notificationEpoch", account\.optString\("epoch"\)\)\.equals\(marker\.optString\("epoch"\)\)/);
  assert.match(registry, /prior == null \? UUID\.randomUUID\(\)\.toString\(\) : prior\.optString\("notificationEpoch", prior\.optString\("epoch"\)\)/);
  assert.match(read('NivraNotificationIntentPolicy'), /MessageDigest\.isEqual/);
  const plugin = read('NivraNativePlugin');
  const handler = plugin.slice(plugin.indexOf('public static boolean handleCallIntent(Context'), plugin.indexOf('public static boolean handleShareIntent'));
  assert.ok(handler.indexOf('acceptsCallIntent(context, intent)') < handler.indexOf('savePendingIntent(context, route)'));
  assert.doesNotMatch(handler, /route\.put\("nivraCallIntentMarker"/);
  assert.match(plugin, /signCallIntent\(context, intent\)/);
  assert.match(read('NivraMessagingService'), /signCallIntent\(this, intent\)/);
});

test('both native FCM and foreground call UI suppress caller-account echoes without dropping the callee account', () => {
  assert.match(read('NivraMessagingService'), /NivraNotificationIntentPolicy\.callerEcho\(data\.get\("recipientUserId"\)/);
  assert.match(read('NivraNativePlugin'), /NivraNotificationIntentPolicy\.callerEcho\(data\.get\("recipientUserId"\)/);
});

test('ongoing call notification opens through its own signed account-scoped capability', () => {
  const service = read('NivraOngoingCallService');
  assert.match(service, /Intent open = openCallIntent\(this, requestedCallId, requestedUserId, requestedDeviceId\)/);
  assert.match(service, /open == null \? null : PendingIntent\.getActivity/);
  const factory = service.slice(service.indexOf('static Intent openCallIntent'), service.indexOf('public void onDestroy'));
  assert.match(factory, /\.putExtra\("type", "ongoing-call"\)/);
  assert.match(factory, /\.putExtra\("action", "open-ongoing-call"\)/);
  assert.match(factory, /NivraNativePushRegistration\.signCallIntent\(context, open\) \? open : null/);
});

test('native protected chat metadata stays local and redacts ringing UI before building intents',()=>{
  const registry=read('NivraNativePushRegistration');
  const sameCredentials=registry.slice(registry.indexOf('if (prior != null && api.equals'),registry.indexOf('JSONObject value = new JSONObject().put("apiBaseUrl"'));
  assert.match(sameCredentials,/copyNotificationPrivacy\(prior, options, prior\)/);
  assert.match(registry,/NivraNotificationPrivacyPolicy\.hide\(account\.optBoolean\("hideNotificationContent"/);
  assert.match(registry,/find\(registry\(context\)\.optJSONArray\("accounts"\), data\.get\("recipientUserId"\), data\.get\("recipientDeviceId"\)\)/);
  const plugin=read('NivraNativePlugin');const incoming=plugin.slice(plugin.indexOf('public static void showIncomingCallNotification'),plugin.indexOf('private static long remainingIncomingRingTime'));
  assert.ok(incoming.indexOf('hideNotificationContent(context, data)')<incoming.indexOf('activityIntent(context, ACTION_CALL_OPEN'));
  assert.match(incoming,/data\.put\("callerName", "Nivra"\)/);
  assert.match(read('NivraIncomingCallActivity'),/hideNotificationContent\(this, scope\)\) callerName = "Nivra"/);
  assert.doesNotMatch(read('NivraPushRegistrationWorker'),/protectedConversationIds/);
});

test('new native protection removes prior scoped previews without terminating the ongoing call or its actions',()=>{
  const registry=read('NivraNativePushRegistration');
  const cleanup=registry.slice(registry.indexOf('private static void clearNewlyProtectedNotifications'),registry.indexOf('/** Returns only the active account'));
  assert.match(cleanup,/FLAG_FOREGROUND_SERVICE/);assert.match(cleanup,/notification\.extras\.getString\("nivraConversationId"/);
  assert.match(cleanup,/tag\.equals\(active\.getTag\(\)\)/);assert.match(cleanup,/!previousPrivacyHid/);
  assert.doesNotMatch(cleanup,/stopScope|discardPendingCallActions|ACTION_CALL_DISMISS/);
  assert.match(read('NivraNativePlugin'),/privacyRoute\.putString\("nivraConversationId"/);
  assert.match(read('NivraMessagingService'),/privacyRoute\.putString\("nivraConversationId"/);
  const activity=read('NivraIncomingCallActivity');
  assert.match(activity,/ACTION_PRIVACY_CHANGED[\s\S]*?if \(sameScope\)[\s\S]*?bindIntent\(getIntent\(\)\)/);
  assert.match(activity,/hideNotificationContent\(this, scope\)\) callerName = "Nivra"/);
  assert.match(activity,/callerView\.setText\(callerName\)/);
  assert.match(activity,/avatarView\.setText\(initials\(callerName\)\)/);
});
