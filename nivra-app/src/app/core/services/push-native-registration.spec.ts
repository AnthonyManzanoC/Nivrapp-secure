import { computed, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Capacitor } from '@capacitor/core';
import { ToastController } from '@ionic/angular/standalone';
import { of, Subject } from 'rxjs';
import { AuthService } from './auth.service';
import { CallsService } from './calls.service';
import { ContactSyncService } from './contact-sync.service';
import { CryptoService } from './crypto.service';
import { DeviceWipeService } from './device-wipe.service';
import { DesktopInactivePushService } from './desktop-inactive-push.service';
import { NativeDeviceService } from './native-device.service';
import { NivraApiService } from './nivra-api.service';
import { PushService } from './push.service';
import { SignalrService } from './signalr.service';
import { PrivateChatLockService } from './private-chat-lock.service';

describe('saved account push registration and routing', () => {
  let service: PushService; let session: ReturnType<typeof signal<any>>;
  let credentials: ReturnType<typeof signal<any[]>>; let generation: ReturnType<typeof signal<number>>;
  let native: jasmine.SpyObj<NativeDeviceService>; let switchAccount: jasmine.Spy;
  let api: { baseUrl: string; get: jasmine.Spy; post: jasmine.Spy };
  let calls: { activeCall: jasmine.Spy; resumableCall: jasmine.Spy; handleNotificationCallAction: jasmine.Spy };
  let protectedChats: ReturnType<typeof signal<Record<string, readonly string[]>>>;
  let nativePermissions: { check: jasmine.Spy; request: jasmine.Spy };
  const account = (id = 'alice', refreshToken = 'refresh-a') => ({
    user: { id, alias: id }, device: { id: `phone-${id}` }, tokens: { accessToken: 'access', refreshToken },
  });
  const flush = async () => { TestBed.flushEffects(); await (service as any).scopeSync; };

  beforeEach(() => {
    spyOn(Capacitor, 'isNativePlatform').and.returnValue(true);
    session = signal<any>(null); credentials = signal<any[]>([]); generation = signal(0);
    protectedChats = signal<Record<string, readonly string[]>>({});
    native = jasmine.createSpyObj<NativeDeviceService>('NativeDeviceService', [
      'syncPushRegistrations', 'clearPushRegistration', 'pendingPushIntent', 'clearPendingPushIntent', 'addPushIntentListener', 'clearIncomingCall', 'notificationStatus',
    ]);
    native.syncPushRegistrations.and.resolveTo(); native.clearPushRegistration.and.resolveTo();
    native.pendingPushIntent.and.resolveTo(null); native.clearPendingPushIntent.and.resolveTo(); native.addPushIntentListener.and.resolveTo(null);
    native.clearIncomingCall.and.resolveTo();
    native.notificationStatus.and.resolveTo({});
    api = { baseUrl: 'https://api.example.test', get: jasmine.createSpy().and.returnValue(of({ serverReady: true, fcmReady: false })), post: jasmine.createSpy() };
    switchAccount = jasmine.createSpy('switchToStoredAccount').and.callFake(async (userId, deviceId) => {
      const saved = credentials().find(item => item.user.id === userId && item.device.id === deviceId);
      if (!saved) return false;
      session.set(saved); generation.update(value => value + 1); return true;
    });
    calls = { activeCall: jasmine.createSpy().and.returnValue(null), resumableCall: jasmine.createSpy().and.returnValue(null), handleNotificationCallAction: jasmine.createSpy().and.resolveTo() };
    TestBed.configureTestingModule({ providers: [
      PushService, { provide: AuthService, useValue: { session, sessionGeneration: generation,
        savedAccounts: computed(() => credentials().map(item => ({ id: item.user.id }))),
        storedSessionCredentials: async () => structuredClone(credentials()), switchToStoredAccount: switchAccount,
        isAuthenticated: () => !!session(), ensureFreshSession: async () => !!session() } },
      { provide: NativeDeviceService, useValue: native }, { provide: NivraApiService, useValue: api },
      { provide: ContactSyncService, useValue: {} }, { provide: CryptoService, useValue: {} },
      { provide: CallsService, useValue: calls },
      { provide: PrivateChatLockService, useValue: { protectedIdsForUser: (id: string) => protectedChats()[id] ?? [] } },
      { provide: DesktopInactivePushService, useValue: { events$: new Subject<Record<string, string>>(), enable: jasmine.createSpy('desktopEnable') } },
      { provide: DeviceWipeService, useValue: { processPendingAccountWipes: async () => undefined, wipeAccount: jasmine.createSpy().and.resolveTo() } },
      { provide: SignalrService, useValue: { connected: () => true } }, { provide: ToastController, useValue: {} },
    ] });
    service = TestBed.inject(PushService);
    nativePermissions = { check: jasmine.createSpy('checkPermissions').and.resolveTo({ receive: 'prompt' }),
      request: jasmine.createSpy('requestPermissions').and.resolveTo({ receive: 'granted' }) };
    Object.assign(service, { nativePermissions });
  });
  afterEach(() => TestBed.resetTestingModule());

  it('preserves the cold-start credential before the protected registry restores', async () => {
    await flush(); expect(native.syncPushRegistrations).not.toHaveBeenCalled(); expect(native.clearPushRegistration).not.toHaveBeenCalled();
  });

  it('syncs both saved credentials and rotated tokens while keeping the active scope separate', async () => {
    credentials.set([account(), account('bob', 'refresh-bob')]); session.set(account()); await flush();
    let [accounts, active] = native.syncPushRegistrations.calls.mostRecent().args;
    expect(accounts.map(item => item.userId)).toEqual(['alice', 'bob']); expect(active).toEqual({ userId: 'alice', deviceId: 'phone-alice' });
    credentials.set([account('alice', 'rotated-a'), account('bob', 'refresh-bob')]); await flush();
    accounts = native.syncPushRegistrations.calls.mostRecent().args[0];
    expect(accounts[0].refreshToken).toBe('rotated-a'); expect(accounts[1].refreshToken).toBe('refresh-bob');
  });

  it('removing A publishes B membership without clearing the whole native registry', async () => {
    credentials.set([account(), account('bob')]); session.set(account()); await flush();
    credentials.set([account('bob')]); session.set(account('bob')); await flush();
    expect(native.syncPushRegistrations.calls.mostRecent().args[0].map(item => item.userId)).toEqual(['bob']);
    expect(native.clearPushRegistration).not.toHaveBeenCalled();
  });

  it('updates both accounts local protected-chat metadata without rotating or uploading credentials', async () => {
    credentials.set([account(), account('bob')]); session.set(account()); await flush();
    protectedChats.set({alice:['private-a'],bob:['private-b']});await flush();
    const accounts=native.syncPushRegistrations.calls.mostRecent().args[0];
    expect(accounts[0].protectedConversationIds).toEqual(['private-a']);expect(accounts[1].protectedConversationIds).toEqual(['private-b']);
    expect(accounts[0].refreshToken).toBe('refresh-a');expect(api.post).not.toHaveBeenCalled();
  });

  it('does not decrypt a protected chat preview while leaving other chat previews available', async () => {
    session.set(account());protectedChats.set({alice:['private-chat']});
    const decrypt=spyOn<any>(service,'decryptPreviewIfPresent').and.resolveTo({title:'Ruth',body:'private fixture text'});
    const data={type:'message',conversationId:'private-chat',recipientUserId:'alice',recipientDeviceId:'phone-alice'};
    const hidden=await (service as any).visualForData(data);
    expect(hidden.title).toBe('Nivra');expect(hidden.body).not.toContain('private fixture text');expect(decrypt).not.toHaveBeenCalled();
    const normal=await (service as any).visualForData({...data,conversationId:'normal-chat'});
    expect(normal.title).toBe('Ruth');expect(normal.body).toBe('private fixture text');expect(decrypt).toHaveBeenCalledTimes(1);
  });

  it('drops a decrypted preview if protection was enabled while decrypting', async () => {
    session.set(account());let release!:(value:{title:string;body:string})=>void;
    const decrypt=spyOn<any>(service,'decryptPreviewIfPresent').and.returnValue(new Promise(resolve=>release=resolve));
    const pending=(service as any).visualForData({type:'incoming_call',conversationId:'private-chat',recipientUserId:'alice',recipientDeviceId:'phone-alice'});
    expect(decrypt).toHaveBeenCalledTimes(1);protectedChats.set({alice:['private-chat']});release({title:'Ruth',body:'private fixture text'});
    const hidden=await pending;expect(hidden.title).toBe('Nivra');expect(hidden.body).not.toContain('private fixture text');
  });

  it('fails closed for unreadable local policy and unknown chat routing without losing a call alert', async () => {
    session.set(account());protectedChats.set({alice:['*']});
    const decrypt=spyOn<any>(service,'decryptPreviewIfPresent').and.resolveTo({title:'private sender',body:'private text'});
    const hidden=await (service as any).visualForData({type:'incoming_call',conversationId:'normal-chat',recipientUserId:'alice',recipientDeviceId:'phone-alice'});
    expect(hidden.title).toBe('Nivra');expect(hidden.requireInteraction).toBeTrue();expect(decrypt).not.toHaveBeenCalled();
    protectedChats.set({alice:['private-chat']});
    await (service as any).visualForData({type:'message',recipientUserId:'alice',recipientDeviceId:'phone-alice'});
    expect(decrypt).not.toHaveBeenCalled();
  });

  it('closes only previous browser previews newly protected in their exact account',()=>{
    const notice=(id:string,user='alice')=>({data:{conversationId:id,recipientUserId:user,recipientDeviceId:`phone-${user}`},close:jasmine.createSpy(`close-${user}-${id}`)});
    const newlyProtected=notice('private-chat'),normal=notice('normal-chat'),alreadyProtected=notice('already-private'),other=notice('private-chat','bob');
    for(const item of [newlyProtected,normal,alreadyProtected,other])(service as any).browserNotifications.add(item);
    (service as any).closeProtectedBrowserNotifications([
      {userId:'alice',deviceId:'phone-alice',hideNotificationContent:false,protectedConversationIds:['private-chat','already-private']},
      {userId:'bob',deviceId:'phone-bob',hideNotificationContent:false,protectedConversationIds:[]},
    ],[{userId:'alice',deviceId:'phone-alice',hideNotificationContent:false,protectedConversationIds:['already-private']}]);
    expect(newlyProtected.close).toHaveBeenCalledTimes(1);expect(normal.close).not.toHaveBeenCalled();expect(alreadyProtected.close).not.toHaveBeenCalled();expect(other.close).not.toHaveBeenCalled();
    (service as any).browserNotifications.clear();
  });

  it('does not mistake web push readiness for Android FCM readiness', async () => {
    session.set(account()); await service.refreshStatus(); expect(service.serverReady()).toBeFalse();
  });

  it('repairs the active account while a previous account is still checking permission', async () => {
    spyOnProperty(document, 'visibilityState').and.returnValue('visible');
    session.set(account());
    let finishPermission!: () => void;
    const refresh = spyOn(service, 'refreshPermission').and.returnValues(
      new Promise(resolve => { finishPermission = () => resolve('granted'); }),
      Promise.resolve('granted'),
    );
    service.permission.set('granted');
    const initialize = spyOn(service, 'initialize').and.resolveTo(true);
    const old = service.resumeNativeRegistration();
    session.set(account('bob'));
    generation.update(value => value + 1);
    expect(await service.resumeNativeRegistration()).toBeTrue();
    finishPermission();
    expect(await old).toBeFalse();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(initialize).toHaveBeenCalledTimes(1);
  });

  it('keeps the first Android runtime request available when the system reports notifications disabled before authorization', async () => {
    session.set(account()); await flush();
    nativePermissions.check.and.resolveTo({ receive: 'prompt' });
    native.notificationStatus.and.resolveTo({ notificationsEnabled: false, messageChannelEnabled: true });
    expect(await service.refreshPermission()).toBe('default');
    expect(service.settingsBlocked()).toBeNull();
  });

  it('opens the system authorization independently of a temporarily unavailable push API', async () => {
    session.set(account()); await flush();
    nativePermissions.check.and.resolveTo({ receive: 'prompt' });
    const permission = nativePermissions.request.and.resolveTo({ receive: 'granted' });
    const status = spyOn(service, 'refreshStatus').and.resolveTo(false);
    spyOn<any>(service, 'initializeNativeFirebase').and.rejectWith(new Error('offline'));
    expect(await service.requestPermissionAndRegister()).toBeFalse();
    expect(status).not.toHaveBeenCalled();
    expect(permission).toHaveBeenCalledTimes(1);
    expect(service.permission()).toBe('granted');
    expect(service.nativeBackgroundReady()).toBeFalse();
  });

  it('schedules recovery after an offline registration even with an old token on file', async () => {
    session.set(account()); credentials.set([account()]); await flush();
    spyOnProperty(document, 'visibilityState').and.returnValue('visible');
    nativePermissions.check.and.resolveTo({ receive: 'granted' });
    service.tokenId.set('previous'); service.registeredOnServer.set(true); service.serverReady.set(true);
    native.syncPushRegistrations.and.rejectWith(new Error('bridge restarting'));
    expect(await service.initialize()).toBeFalse();
    expect(service.permission()).toBe('granted');
    expect(service.nativeBackgroundReady()).toBeFalse();
    expect((service as any).nativeRepairTimer).not.toBeNull();
    expect(api.get).not.toHaveBeenCalled();
  });

  it('coalesces diagnostics from the guide and resume for the same active registration', async () => {
    session.set(account()); await flush();
    const status = new Subject<any>();
    api.get.and.returnValue(status);
    const first = service.refreshStatus();
    expect(service.refreshStatus()).toBe(first);
    for (let i = 0; i < 15 && !api.get.calls.any(); i++) await Promise.resolve();
    expect(api.get).toHaveBeenCalledTimes(1);
    status.next({ hasRegistration: true, fcmReady: true });
    expect(await first).toBeTrue();
    expect(service.registeredOnServer()).toBeTrue();
  });

  it('retries a missing browser registration once per interval and cancels on account change', async () => {
    session.set(account()); await flush();
    (Capacitor.isNativePlatform as jasmine.Spy).and.returnValue(false);
    spyOnProperty(document, 'visibilityState').and.returnValue('visible');
    spyOnProperty(Notification, 'permission').and.returnValue('granted');
    api.get.and.returnValue(of({ hasRegistration: false, serverReady: true }));
    await service.refreshStatus();
    const timer = (service as any).webRepairTimer;
    expect(timer).not.toBeNull();
    await service.refreshStatus();
    expect((service as any).webRepairTimer).toBe(timer);
    session.set(account('bob')); await flush();
    expect((service as any).webRepairTimer).toBeNull();
  });

  it('ignores an older OS permission check that resolves after the current one', async () => {
    session.set(account()); await flush();
    let finish!: (value: any) => void;
    nativePermissions.check.and.returnValues(new Promise(resolve => finish = resolve), Promise.resolve({ receive: 'granted' }));
    const old = service.refreshPermission();
    expect(await service.refreshPermission()).toBe('granted');
    finish({ receive: 'denied' });
    expect(await old).toBe('granted');
    expect(service.permission()).toBe('granted');
  });

  it('keeps a fresh registration when an older diagnostic finishes late', async () => {
    session.set(account()); await flush();
    const status = new Subject<any>();
    api.get.and.returnValue(status);
    api.post.and.returnValue(of({ id: 'fresh', fcmReady: true }));
    const check = service.refreshStatus();
    await (service as any).registerServerToken('token');
    status.next({ hasRegistration: false, fcmReady: false }); status.complete();
    expect(await check).toBeTrue();
    expect(service.registeredOnServer()).toBeTrue();
    expect(service.serverReady()).toBeTrue();
  });

  it('alerts for distinct messages in one chat while coalescing socket and push delivery', async () => {
    credentials.set([account()]); session.set(account()); await flush();
    const toast = spyOn<any>(service, 'showForegroundToast').and.resolveTo();
    spyOn<any>(service, 'isAppInteractive').and.returnValue(true);
    const data = { type: 'message', recipientUserId: 'alice', recipientDeviceId: 'phone-alice',
      conversationId: 'chat', tag: 'chat', messageId: 'first' };
    await (service as any).handlePushData(data, 'web-fcm');
    await (service as any).handlePushData(data, 'realtime');
    await (service as any).handlePushData({ ...data, messageId: 'second' }, 'web-fcm');
    expect(toast).toHaveBeenCalledTimes(2);
  });

  it('detects app-level and message-channel settings without confusing them with FCM registration', async () => {
    session.set(account()); await flush();
    nativePermissions.check.and.resolveTo({ receive: 'granted' });
    native.notificationStatus.and.resolveTo({ notificationsEnabled: false, messageChannelEnabled: true });
    expect(await service.refreshPermission()).toBe('denied');
    expect(service.settingsBlocked()).toBe('app');
    native.notificationStatus.and.resolveTo({ notificationsEnabled: true, messageChannelEnabled: false });
    expect(await service.refreshPermission()).toBe('granted');
    service.serverReady.set(true); service.registeredOnServer.set(true); service.tokenId.set('current-token');
    expect(service.settingsBlocked()).toBe('messages');
    expect(service.nativeBackgroundReady()).toBeFalse();
  });

  it('coalesces foreground repair hints and rechecks the permission after returning from settings', async () => {
    session.set(account()); await flush();
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    spyOn(service, 'refreshPermission').and.callFake(async () => { service.permission.set('granted'); return 'granted'; });
    let finish!: (value: boolean) => void;
    const initialize = spyOn(service, 'initialize').and.returnValue(new Promise<boolean>(resolve => finish = resolve));
    const first = service.resumeNativeRegistration();
    const second = service.resumeNativeRegistration();
    expect(first).toBe(second);
    await Promise.resolve(); await Promise.resolve();
    expect(initialize).toHaveBeenCalledTimes(1);
    finish(false); await first;
    service.permission.set('denied');
    await service.resumeNativeRegistration();
    expect(service.refreshPermission).toHaveBeenCalledTimes(2);
  });

  it('repairs the shared native token when only messages are muted and caches a successful repair', async () => {
    session.set(account()); await flush();
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    nativePermissions.check.and.resolveTo({ receive: 'granted' });
    native.notificationStatus.and.resolveTo({ notificationsEnabled: true, messageChannelEnabled: false, incomingCallChannelEnabled: true });
    const register = spyOn<any>(service, 'initializeNativeFirebase').and.callFake(async () => {
      service.tokenId.set('registration-id'); service.registeredOnServer.set(true); service.serverReady.set(true);
      return service.nativeBackgroundReady();
    });
    await service.resumeNativeRegistration();
    await service.resumeNativeRegistration();
    expect(service.callChannelEnabled()).toBeTrue();
    expect(register).toHaveBeenCalledTimes(1);
    expect(service.nativeBackgroundReady()).toBeFalse();
    expect((service as any).nativeRepairTimer).toBeNull();
  });

  it('reads disabled call settings even if the API session check is temporarily offline', async () => {
    session.set(account()); await flush();
    nativePermissions.check.and.resolveTo({ receive: 'granted' });
    native.notificationStatus.and.resolveTo({ notificationsEnabled: true, messageChannelEnabled: true, incomingCallChannelEnabled: false });
    spyOn(TestBed.inject(AuthService), 'ensureFreshSession').and.resolveTo(false);
    expect(await service.refreshStatus()).toBeFalse();
    expect(service.permission()).toBe('granted');
    expect(service.callChannelEnabled()).toBeFalse();
    expect(api.get).not.toHaveBeenCalled();
  });

  it('discards a late token response after A to B to A even if the same tuple is active again', async () => {
    const response = new Subject<any>(); api.post.and.returnValue(response); session.set(account());
    const registration = (service as any).registerServerToken('token'); await Promise.resolve(); await Promise.resolve();
    session.set(account('bob')); generation.update(value => value + 1); session.set(account()); generation.update(value => value + 1);
    response.next({ id: 'obsolete', serverReady: true, fcmReady: true }); response.complete(); await registration;
    expect(service.tokenId()).toBeNull();
  });

  it('shows an inactive account generic receipt without switching or emitting route intent', async () => {
    credentials.set([account(), account('bob')]); session.set(account('bob'));
    const toast = spyOn<any>(service, 'showForegroundToast').and.resolveTo();
    spyOn<any>(service, 'isAppInteractive').and.returnValue(true);
    await (service as any).handlePushData({ type: 'incoming_call', recipientUserId: 'alice', recipientDeviceId: 'phone-alice', nivraRouteIntent: 'tap', action: 'accept' }, 'native-fcm');
    expect(switchAccount).not.toHaveBeenCalled(); expect(service.lastMessage()).toBeNull(); expect(toast).toHaveBeenCalled();
    const visual = await (service as any).visualForData(toast.calls.first().args[0]);
    expect(visual.title).toBe('Nivra'); expect(visual.body).toBe('Llamada en tu otra cuenta');
  });

  it('adopts the exact callee and native registry before preserving its explicit answer action', async () => {
    credentials.set([account(), account('bob')]); session.set(account('bob'));
    const order: string[] = [];
    native.syncPushRegistrations.and.callFake(async (_accounts, scope) => { if (scope?.userId === 'alice') order.push('native-alice'); });
    calls.handleNotificationCallAction.and.callFake(async () => { order.push('answer'); });
    await (service as any).handlePushData({ type: 'incoming_call', callId: 'incoming-alice', recipientUserId: 'alice', recipientDeviceId: 'phone-alice', nivraRouteIntent: 'tap', action: 'accept' }, 'native-action');
    expect(switchAccount).toHaveBeenCalledOnceWith('alice', 'phone-alice');
    expect(service.lastMessage()?.data?.['nivraRouteIntent']).toBe('tap'); expect(service.lastMessage()?.data?.['action']).toBe('accept');
    expect(calls.handleNotificationCallAction).toHaveBeenCalledOnceWith(jasmine.objectContaining({ action: 'answer', callId: 'incoming-alice', recipientUserId: 'alice', recipientDeviceId: 'phone-alice' }));
    expect(order.indexOf('native-alice')).toBeLessThan(order.indexOf('answer'));
  });

  it('keeps Ruth as caller when the callee account is also saved on that phone', async () => {
    credentials.set([account('ruth'), account('anthony')]); session.set(account('ruth'));
    calls.activeCall.and.returnValue({id:'ruth-to-anthony',initiatorUserId:'ruth'});
    await (service as any).handlePushData({type:'incoming_call',callId:'ruth-to-anthony',recipientUserId:'anthony',recipientDeviceId:'phone-anthony',action:'accept'},'native-action');
    expect(switchAccount).not.toHaveBeenCalled();expect(calls.handleNotificationCallAction).not.toHaveBeenCalled();
    expect(session().user.id).toBe('ruth');expect(service.lastMessage()).toBeNull();
  });

  it('silences only the losing device of the addressed account and ignores a late duplicate ring', async () => {
    credentials.set([account('ruth'),account('anthony')]);session.set(account('ruth'));
    const toast=spyOn<any>(service,'showForegroundToast').and.resolveTo();
    spyOn<any>(service,'isAppInteractive').and.returnValue(true);
    const recipient={recipientUserId:'anthony',recipientDeviceId:'phone-anthony',callId:'same-call'};
    await (service as any).handlePushData({...recipient,type:'call_answered_elsewhere',answeredByDeviceId:'phone-anthony'},'native-fcm');
    expect(native.clearIncomingCall).not.toHaveBeenCalled();
    await (service as any).handlePushData({...recipient,type:'call_answered_elsewhere',answeredByDeviceId:'desktop-anthony'},'native-fcm');
    expect(native.clearIncomingCall).toHaveBeenCalledOnceWith('same-call',{userId:'anthony',deviceId:'phone-anthony'});
    await (service as any).handlePushData({...recipient,type:'incoming_call',callerUserId:'ruth'},'native-fcm');
    expect(toast).not.toHaveBeenCalled();expect(switchAccount).not.toHaveBeenCalled();
    expect(service.lastMessage()).toBeNull();expect(session().user.id).toBe('ruth');
  });

  it('preserves a Vault invitation tap for the exact saved recipient', async () => {
    credentials.set([account('ruth'),account('anthony')]);session.set(account('ruth'));
    await (service as any).handlePushData({type:'vault_invited',roomId:'private-room',recipientUserId:'anthony',recipientDeviceId:'phone-anthony'},'native-action');
    expect(switchAccount).toHaveBeenCalledOnceWith('anthony','phone-anthony');
    expect(service.lastMessage()?.data?.['roomId']).toBe('private-room');
    expect(calls.handleNotificationCallAction).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent live and durable native deliveries of the same explicit action', async () => {
    credentials.set([account(), account('bob')]); session.set(account('bob'));
    const tap = { type: 'incoming_call', callId: 'call-alice', recipientUserId: 'alice', recipientDeviceId: 'phone-alice', action: 'accept', nivraIntentId: 'native-intent-one' };
    await Promise.all([(service as any).handlePushData(tap, 'native-action'), (service as any).handlePushData(tap, 'native-action')]);
    expect(switchAccount).toHaveBeenCalledTimes(1); expect(calls.handleNotificationCallAction).toHaveBeenCalledTimes(1);
  });

  it('allows the same notification tap to retry after session refresh was temporarily unavailable', async () => {
    credentials.set([account()]); session.set(account());
    const fresh = spyOn(TestBed.inject(AuthService), 'ensureFreshSession').and.resolveTo(false);
    const tap = { type: 'incoming_call', callId: 'call-alice', recipientUserId: 'alice', recipientDeviceId: 'phone-alice', action: 'accept', nivraIntentId: 'retry-this-intent' };
    await (service as any).handlePushData(tap, 'native-action'); expect(calls.handleNotificationCallAction).not.toHaveBeenCalled();
    fresh.and.resolveTo(true);
    await (service as any).handlePushData(tap, 'native-action'); expect(calls.handleNotificationCallAction).toHaveBeenCalledTimes(1);
  });

  it('does not mistake an outgoing mirror on the caller account for a second incoming call', async () => {
    credentials.set([account(), account('bob')]); session.set(account('bob'));
    const toast = spyOn<any>(service, 'showForegroundToast').and.resolveTo();
    await (service as any).handlePushData({ type: 'incoming_call', callId: 'call-one', callerUserId: 'alice', recipientUserId: 'alice', recipientDeviceId: 'phone-alice' }, 'native-fcm');
    await (service as any).handlePushData({ type: 'incoming_call', callId: 'call-one', callerUserId: 'alice', recipientUserId: 'alice', recipientDeviceId: 'phone-alice', action: 'accept' }, 'native-action');
    expect(toast).not.toHaveBeenCalled(); expect(switchAccount).not.toHaveBeenCalled(); expect(calls.handleNotificationCallAction).not.toHaveBeenCalled();
  });

  it('allows the callee account to answer when the caller account only has a recovery hint elsewhere', async () => {
    credentials.set([account(), account('bob')]); session.set(account('bob')); calls.resumableCall.and.returnValue({ id: 'outgoing-on-laptop' });
    await (service as any).handlePushData({ type: 'incoming_call', callId: 'incoming-alice', recipientUserId: 'alice', recipientDeviceId: 'phone-alice', action: 'decline' }, 'native-action');
    expect(switchAccount).toHaveBeenCalledOnceWith('alice', 'phone-alice');
    expect(calls.handleNotificationCallAction).toHaveBeenCalledOnceWith(jasmine.objectContaining({ action: 'reject', callId: 'incoming-alice' }));
  });

  it('discards a queued action if account generation changes while native adoption is pending', async () => {
    credentials.set([account(), account('bob')]); session.set(account());
    let release!: () => void; native.syncPushRegistrations.and.returnValue(new Promise<void>(resolve => release = resolve));
    const tap = (service as any).handlePushData({ type: 'incoming_call', callId: 'call-one', recipientUserId: 'alice', recipientDeviceId: 'phone-alice', action: 'accept' }, 'native-action');
    for (let i = 0; i < 20; i++) await Promise.resolve();
    session.set(account('bob')); generation.update(value => value + 1); release(); await tap;
    expect(calls.handleNotificationCallAction).not.toHaveBeenCalled(); expect(service.lastMessage()).toBeNull();
  });

  it('does not interrupt an existing call to open the inactive account', async () => {
    credentials.set([account(), account('bob')]); session.set(account('bob')); calls.activeCall.and.returnValue({ id: 'ongoing' });
    await (service as any).handlePushData({ type: 'message', recipientUserId: 'alice', recipientDeviceId: 'phone-alice', nivraRouteIntent: 'tap' }, 'native-action');
    expect(switchAccount).not.toHaveBeenCalled(); expect(service.lastMessage()).toBeNull();
  });

  it('rejects an unregistered device even when the same user is saved', async () => {
    credentials.set([account(), account('bob')]); session.set(account('bob'));
    await (service as any).handlePushData({ type: 'message', recipientUserId: 'alice', recipientDeviceId: 'old-phone', nivraRouteIntent: 'tap' }, 'native-action');
    expect(switchAccount).not.toHaveBeenCalled(); expect(service.lastMessage()).toBeNull();
  });

  it('cancels an inactive terminal call using its own recipient scope', async () => {
    credentials.set([account(), account('bob')]); session.set(account('bob'));
    spyOn<any>(service, 'showForegroundToast').and.resolveTo(); spyOn<any>(service, 'isAppInteractive').and.returnValue(true);
    await (service as any).handlePushData({ type: 'end_call', callId: 'same-call-id', recipientUserId: 'alice', recipientDeviceId: 'phone-alice' }, 'native-fcm');
    expect(native.clearIncomingCall).toHaveBeenCalledOnceWith('same-call-id', { userId: 'alice', deviceId: 'phone-alice' });
    expect(session().user.id).toBe('bob'); expect(service.lastMessage()).toBeNull();
  });

  it('keeps late calls silent after hangup and rejects expired message deliveries', async () => {
    credentials.set([account()]); session.set(account()); await flush();
    const toast = spyOn<any>(service, 'showForegroundToast').and.resolveTo();
    spyOn<any>(service, 'isAppInteractive').and.returnValue(true);
    const recipient = { recipientUserId: 'alice', recipientDeviceId: 'phone-alice' };
    await (service as any).handlePushData({ ...recipient, type: 'end_call', callId: 'old' }, 'native-fcm');
    await (service as any).handlePushData({ ...recipient, type: 'incoming_call', callId: 'old' }, 'realtime');
    await (service as any).handlePushData({ ...recipient, type: 'message', messageId: 'expired',
      expiresAt: String(Date.now() - 1) }, 'native-fcm');
    expect(toast).not.toHaveBeenCalled();
    await (service as any).handlePushData({ ...recipient, type: 'incoming_call', callId: 'new' }, 'realtime');
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it('refreshes web push configuration after an offline fallback and shares simultaneous lookups', async () => {
    const load = spyOn<any>(service, 'loadWebFirebaseConfig').and.returnValues(
      Promise.resolve(null), Promise.resolve({ webPushPublicKey: 'current' }));
    const config = () => (service as any).resolveWebFirebaseConfig();
    expect(await Promise.all([config(), config()])).toEqual([null, null]);
    expect((await config()).webPushPublicKey).toBe('current');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('shows a generic desktop notice and switches the exact saved account only after its actual click', async () => {
    (Capacitor.isNativePlatform as jasmine.Spy).and.returnValue(false);
    credentials.set([account(), account('bob')]); session.set(account('bob'));
    const original = window.Notification; const notices: any[] = [];
    const FakeNotification = class {
      static permission = 'granted'; onclick: (() => void) | undefined; onclose: (() => void) | undefined;
      close = jasmine.createSpy('close');
      constructor(readonly title: string, readonly options: NotificationOptions) { notices.push(this); }
    };
    Object.defineProperty(window, 'Notification', { value: FakeNotification, configurable: true, writable: true });
    spyOn(window, 'focus');
    const delivery = spyOn<any>(service, 'handlePushData').and.callThrough();
    try {
      await (service as any).handlePushData({ type: 'message', messageId: 'm-a', recipientUserId: 'alice', recipientDeviceId: 'phone-alice', conversationId: 'chat-a' }, 'desktop-inactive');
      expect(notices.length).toBe(1); expect(notices[0].title).toBe('Nivra'); expect(notices[0].options.body).toBe('Nueva actividad en tu otra cuenta');
      expect(notices[0].options.renotify).toBeTrue();
      expect(switchAccount).not.toHaveBeenCalled(); expect(service.lastMessage()).toBeNull();
      notices[0].onclick(); await delivery.calls.mostRecent().returnValue;
      expect(switchAccount).toHaveBeenCalledOnceWith('alice', 'phone-alice'); expect(service.lastMessage()?.data?.['nivraRouteIntent']).toBe('tap');
    } finally { Object.defineProperty(window, 'Notification', { value: original, configurable: true, writable: true }); }
  });

  it('discards a decrypted preview when generation or privacy changes during the await', async () => {
    session.set(account());
    let finish!: (value: { title: string; body: string }) => void;
    spyOn<any>(service, 'decryptPreviewIfPresent').and.returnValue(new Promise(resolve => finish = resolve));
    const pending = (service as any).visualForData({ type: 'message', recipientUserId: 'alice', recipientDeviceId: 'phone-alice' });
    session.set(account('bob')); generation.update(value => value + 1);
    session.set({ ...account(), user: { id: 'alice', alias: 'alice', privacySettings: { hideNotificationContent: true } } }); generation.update(value => value + 1);
    finish({ title: 'Secret Name', body: 'Secret Preview' });
    const visual = await pending; expect(visual.title).toBe('Nivra'); expect(visual.body).toBe('Nueva actividad privada');
  });
});
