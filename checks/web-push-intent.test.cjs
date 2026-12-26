const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { MessageChannel } = require('node:worker_threads');

function workerHarness({ visible = true, existing = true, acknowledge = true, active = 'alice', scopes, records = [], existingNotifications=[] } = {}) {
  const handlers = new Map(); const posted = []; const shown = []; const opened = []; const saved = new Map();
  let focused = 0;
  const windowClient = {
    focused: visible, visibilityState: visible ? 'visible' : 'hidden',
    focus: async () => { focused++; },
    postMessage: (message, ports) => {
      posted.push(JSON.parse(JSON.stringify(message)));
      if (acknowledge && ports?.[0]) { ports[0].postMessage({ handled: true }); ports[0].close(); }
      else ports?.[0]?.close();
    },
  };
  const clients = {
    matchAll: async () => existing ? [windowClient] : [], claim: async () => undefined,
    openWindow: async route => opened.push(route),
  };
  const self = {
    clients, addEventListener: (name, handler) => handlers.set(name, handler), skipWaiting: async () => undefined,
    registration: { showNotification: async (title, options) => shown.push({ title, ...JSON.parse(JSON.stringify(options)) }),getNotifications:async()=>existingNotifications },
  };
  const state = { scopes: scopes || ['alice', 'bob'].map(userId => ({ userId, deviceId: `browser-${userId}` })), activeUserId: active, activeDeviceId: `browser-${active}` };
  const context = vm.createContext({ self, clients, state, saved, records,
    importScripts: () => { throw new Error('Offline worker fixture'); },
    console, TextEncoder, TextDecoder, Uint8Array, atob, MessageChannel, queueMicrotask, setTimeout, clearTimeout,
  });
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../nivra-app/src/firebase-messaging-sw.js'), 'utf8'), context);
  vm.runInContext(`readPushState = async () => state;
    writePushState = async (key, value) => saved.set(key, JSON.parse(JSON.stringify(value)));
    markPendingWipe = async data => saved.set('pendingWipes', [{userId:data.recipientUserId,deviceId:data.recipientDeviceId}]);
    idbOpen = async () => ({
      close(){},
      transaction(){
        const tx={objectStore:()=>({
          get(key){const req={result:saved.get(key)};queueMicrotask(()=>req.onsuccess());return req;},
          put(value,key){saved.set(key,JSON.parse(JSON.stringify(value)));queueMicrotask(()=>tx.oncomplete());}
        })};
        return tx;
      }
    });
    pushStateDb = idbOpen;
    idbGet = async (_db,store,key) => store === 'state' ? saved.get(key) : undefined;
    idbGetAll = async () => records;`, context);
  async function dispatch(name, data) {
    const pending = [];
    handlers.get(name)({ ...data, waitUntil: promise => pending.push(promise) });
    await Promise.all(pending);
  }
  return { posted, shown, opened, saved, focused: () => focused, dispatch, context };
}
const privateMessage = { type: 'message', nivraWebPush: '1', conversationId: 'private-chat', recipientUserId: 'alice', recipientDeviceId: 'browser-alice' };
const receive = data => ({ data: { json: () => ({ data }) } });

test('waking after days removes only expired incoming rings, even without a terminal push', async () => {
  const old = { ...privateMessage, type: 'incoming_call', callId: 'expired', expiresAt: String(Date.now() - 3 * 86400000) };
  for (const [event, payload] of [['activate', {}], ['message', { data: { type: 'nivra.push.resumed' } }], ['push', receive(privateMessage)]]) {
    const closed = [];
    const notices = [old, { ...old, callId: 'live', expiresAt: String(Date.now() + 60000) },
      { ...old, callId: 'other', recipientUserId: 'bob', recipientDeviceId: 'browser-bob', expiresAt: undefined },
      { ...old, type: 'missed_call' }, { ...old, type: 'message' }, { ...old, recipientDeviceId: '' }];
    const worker = workerHarness({ existing: false, existingNotifications: notices.map(data => ({ data, close: () => closed.push(data) })) });
    await worker.dispatch(event, payload);
    assert.deepEqual(closed, [old]);
    assert.equal(worker.shown.length, event === 'push' ? 1 : 0);
  }
});

test('a late ring tap can open the app but cannot answer or reject an expired invitation', async () => {
  const worker = workerHarness({ existing: false });
  for (const action of ['accept', 'decline']) {
    const data = { ...privateMessage, type: 'incoming_call', callId: 'expired', expiresAt: String(Date.now() - 1), action };
    await worker.dispatch('notificationclick', { notification: { data, close() {} }, action });
    assert.equal(worker.saved.get('pendingClick').action, undefined);
    assert.equal(worker.saved.get('pendingClick').nivraRouteIntent, 'tap');
    data.expiresAt = String(Date.now() + 60000);
    await worker.dispatch('notificationclick', { notification: { data, close() {} }, action });
    assert.equal(worker.saved.get('pendingClick').action, action);
  }
});

test('subscription rotation wakes a sleeping tab without passing keys or opening a window', async () => {
  for (const existing of [true, false]) {
    const worker = workerHarness({ visible: false, existing });
    await worker.dispatch('pushsubscriptionchange', { newSubscription: { endpoint: 'private' } });
    assert.deepEqual(worker.posted, existing ? [{ type: 'nivra.push.subscriptionChanged' }] : []);
    assert.deepEqual(worker.opened, []);
  }
});

test('cold worker accepts routed data messages without the SDK, never fallback wipe commands', async () => {
  const worker = workerHarness({ existing: false });
  const payload = type => ({ data: { json: () => ({ from: 'fixture', data: {
    ...privateMessage, nivraWebPush: '', type, code: 'FORCE_WIPE' } }) } });
  await worker.dispatch('push', payload('message'));
  await worker.dispatch('push', payload('force-wipe'));
  assert.equal(worker.shown.length, 1);
  assert.equal(worker.shown[0].body, 'Nuevo mensaje privado');
  assert.equal(worker.saved.has('pendingWipes'), false);
  vm.runInContext('firebaseBackgroundBound = true', worker.context);
  await worker.dispatch('push', payload('message'));
  assert.equal(worker.shown.length, 1);
});

test('a closing tab cannot swallow the next message, while a repeated delivery stays quiet', async () => {
  const previous = { ...privateMessage, tag: 'chat', messageId: '1' };
  const worker = workerHarness({ existingNotifications: [{ data: previous }] });
  worker.context.clients.matchAll = async () => [{ focused: true, postMessage() { throw Error('closed'); } }];
  await worker.dispatch('push', receive(previous));
  await worker.dispatch('push', receive({ ...previous, messageId: '2' }));
  assert.equal(worker.shown.length, 1);
  assert.equal(worker.shown[0].data.messageId, '2');
  assert.equal(worker.shown[0].renotify, true);
});

test('late deliveries cannot ring after hangup, expiry or sign-out during preview loading', async () => {
  const worker = workerHarness({ existing: false });
  const ring = { ...privateMessage, type: 'incoming_call', callId: 'one' };
  await worker.dispatch('push', receive({ ...ring, type: 'call_ended' }));
  await worker.dispatch('push', receive(ring));
  await worker.dispatch('push', receive({ ...ring, callId: 'two', expiresAt: String(Date.now() - 1) }));
  vm.runInContext('decryptPreviewIfPresent = async () => { state.scopes = []; return { body: "old" }; }', worker.context);
  await worker.dispatch('push', receive(privateMessage));
  assert.equal(worker.shown.length, 0);
});

test('matching visible tab acknowledgement suppresses only its own OS notice', async () => {
  const worker = workerHarness();
  await worker.dispatch('push', receive(privateMessage));
  assert.deepEqual(worker.posted, [{ type: 'nivra.push.received', intent: 'receive', data: privateMessage }]);
  assert.equal(worker.focused(), 0); assert.deepEqual(worker.opened, []); assert.deepEqual(worker.shown, []);
});

test('a visible tab for the other account cannot swallow its background notice', async () => {
  const worker = workerHarness({ active: 'bob', acknowledge: false });
  await worker.dispatch('push', receive({ ...privateMessage, type: 'incoming_call' }));
  assert.equal(worker.shown.length, 1);
  assert.equal(worker.shown[0].body, 'Llamada entrante');
  assert.deepEqual(worker.shown[0].actions, []);
  assert.equal(worker.shown[0].data.recipientUserId, 'alice');
  assert.equal(worker.focused(), 0);
});

test('answering on a different device closes only the losing ring and blocks its delayed duplicate',async()=>{
  const losing={...privateMessage,type:'incoming_call',callId:'call-one'};
  const other={...losing,recipientUserId:'bob',recipientDeviceId:'browser-bob'};
  let closed=0, otherClosed=0;
  const worker=workerHarness({existing:false,existingNotifications:[
    {data:losing,close:()=>closed++},{data:other,close:()=>otherClosed++},
  ]});
  await worker.dispatch('push',receive({...losing,type:'call_answered_elsewhere',answeredByDeviceId:'phone-alice'}));
  await worker.dispatch('push',receive(losing));
  assert.equal(closed,1);assert.equal(otherClosed,0);assert.equal(worker.shown.length,0);
  await worker.dispatch('push',receive({...other,type:'call_answered_elsewhere',answeredByDeviceId:'browser-bob'}));
  await worker.dispatch('push',receive(other));
  assert.equal(worker.shown.length,1);assert.equal(worker.shown[0].data.recipientUserId,'bob');
});

test('unregistered or incomplete scopes are rejected without forwarding or displaying', async () => {
  const worker = workerHarness({ scopes: [{ userId: 'bob', deviceId: 'browser-bob' }] });
  await worker.dispatch('push', receive(privateMessage));
  await worker.dispatch('push', receive({ ...privateMessage, recipientDeviceId: '' }));
  assert.deepEqual(worker.posted, []); assert.deepEqual(worker.shown, []);
});

test('network payload cannot supply routing or call actions', async () => {
  const worker = workerHarness();
  await worker.dispatch('push', receive({ ...privateMessage, nivraRouteIntent: 'tap', action: 'accept' }));
  assert.equal(worker.posted[0].intent, 'receive');
  assert.equal(worker.posted[0].data.nivraRouteIntent, undefined);
  assert.equal(worker.posted[0].data.action, undefined);
  assert.equal(worker.focused(), 0);
});

test('notification click durably preserves recipient before focusing an existing window', async () => {
  const worker = workerHarness(); let closed = false;
  await worker.dispatch('notificationclick', { notification: { data: privateMessage, close: () => { closed = true; } } });
  assert.equal(closed, true); assert.equal(worker.focused(), 1);
  const clicked = { ...privateMessage, nivraRouteIntent: 'tap' };
  assert.deepEqual(JSON.parse(JSON.stringify(worker.saved.get('pendingClick'))), clicked);
  assert.deepEqual(worker.posted, [{ type: 'nivra.push', intent: 'click', data: clicked }]);
});

test('cold notification click retains recipient and enters a neutral route for account adoption', async () => {
  const worker = workerHarness({ existing: false, visible: false });
  await worker.dispatch('push', receive(privateMessage));
  assert.equal(worker.shown.length, 1); assert.deepEqual(worker.opened, []);
  await worker.dispatch('notificationclick', { notification: { data: worker.shown[0].data, close() {} } });
  assert.deepEqual(worker.opened, ['/app/chats?pushIntent=1']);
  assert.equal(worker.saved.get('pendingClick').recipientDeviceId, 'browser-alice');
});

test('FORCE_WIPE persists exact pending owner and stays silent', async () => {
  const worker = workerHarness({ existing: false });
  await worker.dispatch('push', receive({ ...privateMessage, type: 'force_wipe', code: 'FORCE_WIPE' }));
  assert.deepEqual(JSON.parse(JSON.stringify(worker.saved.get('pendingWipes'))), [{ userId: 'alice', deviceId: 'browser-alice' }]);
  assert.deepEqual(worker.shown, []);
});

test('preview selection uses both verified owner and device, never latest global or ownerless alias', async () => {
  const exact = { userId: 'alice', deviceId: 'browser-alice', privateJwk: { d: 'a' }, publicJwk: {}, updatedAt: '2020' };
  const worker = workerHarness({ records: [exact,
    { userId: 'bob', deviceId: 'browser-bob', privateJwk: { d: 'b' }, publicJwk: {}, updatedAt: '2026' },
    { alias: 'alice', deviceId: 'browser-alice', privateJwk: { d: 'legacy' }, publicJwk: {}, updatedAt: '2027' }] });
  worker.context.fixtureData = privateMessage;
  const selected = await vm.runInContext('recipientDeviceKey(fixtureData)', worker.context);
  assert.equal(selected.privateJwk.d, 'a');
});

test('protected conversation skips preview decryption without disabling another conversation preview', async () => {
  const worker=workerHarness({existing:false,scopes:[{userId:'alice',deviceId:'browser-alice',protectedConversationIds:['private-chat']}]});
  vm.runInContext(`previewReads=0;decryptPreviewIfPresent=async()=>{previewReads++;return {title:'Ruth',body:'private fixture text'};};`,worker.context);
  await worker.dispatch('push',receive(privateMessage));
  assert.equal(worker.context.previewReads,0);assert.equal(worker.shown[0].title,'Nivra');assert.equal(worker.shown[0].body,'Nuevo mensaje privado');
  await worker.dispatch('push',receive({...privateMessage,conversationId:'normal-chat'}));
  assert.equal(worker.context.previewReads,1);assert.equal(worker.shown[1].title,'Ruth');assert.equal(worker.shown[1].body,'private fixture text');
});

test('unreadable policy and missing chat routing fail closed while preserving call actions',async()=>{
  for(const protectedConversationIds of [['*'],['private-chat'],'malformed']){
    const worker=workerHarness({existing:false,scopes:[{userId:'alice',deviceId:'browser-alice',protectedConversationIds}]});
    vm.runInContext(`previewReads=0;decryptPreviewIfPresent=async()=>{previewReads++;return {title:'private sender',body:'private text'};};`,worker.context);
    await worker.dispatch('push',receive({...privateMessage,type:'incoming_call',callId:'call-one',conversationId:''}));
    assert.equal(worker.context.previewReads,0);assert.equal(worker.shown[0].title,'Nivra');assert.equal(worker.shown[0].requireInteraction,true);
    assert.deepEqual(worker.shown[0].actions,[{action:'accept',title:'Contestar'},{action:'decline',title:'Rechazar'}]);
  }
});

test('new protection invalidates a preview already being decrypted in a sleeping worker',async()=>{
  const worker=workerHarness({existing:false,scopes:[{userId:'alice',deviceId:'browser-alice',protectedConversationIds:[]}]});
  vm.runInContext(`decryptPreviewIfPresent=async()=>{state.scopes[0].protectedConversationIds=['private-chat'];return {title:'private sender',body:'private text'};};`,worker.context);
  await worker.dispatch('push',receive(privateMessage));
  assert.equal(worker.shown[0].title,'Nivra');assert.equal(worker.shown[0].body,'Nuevo mensaje privado');
});

test('protection metadata is per recipient account and never exposes the inactive account caller',async()=>{
  const worker=workerHarness({existing:false,active:'bob',scopes:[
    {userId:'alice',deviceId:'browser-alice',protectedConversationIds:['private-chat']},
    {userId:'bob',deviceId:'browser-bob',protectedConversationIds:[]},
  ]});
  vm.runInContext(`previewReads=0;decryptPreviewIfPresent=async()=>{previewReads++;return {title:'Bob contact',body:'normal text'};};`,worker.context);
  await worker.dispatch('push',receive({...privateMessage,type:'incoming_call',callId:'call-one'}));
  assert.equal(worker.shown[0].title,'Nivra');assert.equal(worker.context.previewReads,0);assert.deepEqual(worker.shown[0].actions,[]);
  await worker.dispatch('push',receive({...privateMessage,recipientUserId:'bob',recipientDeviceId:'browser-bob'}));
  assert.equal(worker.shown[1].title,'Bob contact');assert.equal(worker.context.previewReads,1);
});

test('activating protection closes previous OS previews only for the newly protected recipient chat',async()=>{
  const closed=[];const notice=(id,user='alice')=>({data:{...privateMessage,conversationId:id,recipientUserId:user,recipientDeviceId:`browser-${user}`},close:()=>closed.push(`${user}:${id}`)});
  const worker=workerHarness({scopes:[
    {userId:'alice',deviceId:'browser-alice',protectedConversationIds:['private-chat','already-private']},
    {userId:'bob',deviceId:'browser-bob',protectedConversationIds:[]},
  ],existingNotifications:[notice('private-chat'),notice('normal-chat'),notice('already-private'),notice('private-chat','bob')]});
  await worker.dispatch('message',{data:{type:'nivra.push.privacyChanged',previousScopes:[
    {userId:'alice',deviceId:'browser-alice',protectedConversationIds:['already-private']},
    {userId:'bob',deviceId:'browser-bob',protectedConversationIds:[]},
  ]}});
  assert.deepEqual(closed,['alice:private-chat']);assert.deepEqual(worker.opened,[]);
});

test('privacy refresh never trusts a message-supplied current policy instead of the local registry',async()=>{
  let closed=0;
  const worker=workerHarness({scopes:[{userId:'alice',deviceId:'browser-alice',protectedConversationIds:[]}],existingNotifications:[{data:privateMessage,close:()=>closed++}]});
  await worker.dispatch('message',{data:{type:'nivra.push.privacyChanged',scopes:[{userId:'alice',deviceId:'browser-alice',protectedConversationIds:['*']}]}});
  assert.equal(closed,0);
});
