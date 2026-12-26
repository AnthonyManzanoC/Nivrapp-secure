import { PushService } from './push.service';

describe('Web Push receipt and notification click', () => {
  let service: any;
  let handled: jasmine.Spy;
  const message = { type: 'message', conversationId: 'private-chat', recipientUserId: 'alice', recipientDeviceId: 'browser-alice' };
  const normalizedMessage = { ...message, tag: 'private-chat' };

  beforeEach(() => {
    service = Object.create(PushService.prototype);
    handled = spyOn(service, 'handlePushData').and.resolveTo();
  });

  it('delivers a visible-window receipt without a navigation intent', () => {
    service.handleServiceWorkerMessage({ type: 'nivra.push.received', intent: 'receive', data: message });
    expect(handled).toHaveBeenCalledOnceWith(normalizedMessage, 'web-fcm');
    expect(handled.calls.first().args[0]['nivraRouteIntent']).toBeUndefined();
  });

  it('discards stale routing markers on explicit reception rather than opening another chat', () => {
    service.handleServiceWorkerMessage({ type: 'nivra.push.received', intent: 'receive', data: { ...message, nivraRouteIntent: 'tap' } });
    expect(handled).toHaveBeenCalledOnceWith(normalizedMessage, 'web-fcm');
  });

  it('preserves navigation only for an actual worker notification click', () => {
    service.handleServiceWorkerMessage({ type: 'nivra.push', intent: 'click', data: message });
    expect(handled).toHaveBeenCalledOnceWith({ ...normalizedMessage, nivraRouteIntent: 'tap' }, 'service-worker-click');
  });

  it('keeps real clicks from the previous worker working while upgrading', () => {
    service.handleServiceWorkerMessage({ type: 'nivra.push', data: { ...message, nivraRouteIntent: 'tap' } });
    expect(handled).toHaveBeenCalledOnceWith({ ...normalizedMessage, nivraRouteIntent: 'tap' }, 'service-worker-click');
  });

  it('treats an unmarked message from the previous worker as receipt', () => {
    service.handleServiceWorkerMessage({ type: 'nivra.push', data: message });
    expect(handled).toHaveBeenCalledOnceWith(normalizedMessage, 'web-fcm');
  });

  it('cannot promote a receipt event to navigation through payload markers', () => {
    service.handleServiceWorkerMessage({ type: 'nivra.push.received', intent: 'click', data: { ...message, nivraRouteIntent: 'tap' } });
    expect(handled).toHaveBeenCalledOnceWith(normalizedMessage, 'web-fcm');
  });

  it('repairs subscription changes only for an eligible session without routing a chat', async () => {
    const repair = spyOn(service, 'initialize').and.resolveTo(true);
    const eligible = spyOn(service, 'canRepairWeb').and.returnValue(false);
    service.lastWebSuccessAt = Date.now();
    service.handleServiceWorkerMessage({ type: 'nivra.push.subscriptionChanged' });
    expect(service.lastWebSuccessAt).toBe(0);
    expect(repair).not.toHaveBeenCalled();
    eligible.and.returnValue(true);
    service.handleServiceWorkerMessage({ type: 'nivra.push.subscriptionChanged' });
    expect(repair).toHaveBeenCalledTimes(1);
    expect(handled).not.toHaveBeenCalled();
  });

  for (const outcome of ['visible', 'hidden', 'account changed']) {
    it(`handles rotation during an in-flight web registration when ${outcome}`, async () => {
      let scope = 'alice';
      Object.assign(service, {
        auth: { isAuthenticated: () => true },
        destroyRef: { destroyed: false },
        registering: { set: jasmine.createSpy() },
        registeredOnServer: () => true,
        webRepairTimer: null,
      });
      spyOn(service, 'pushScope').and.callFake(() => scope);
      spyOn(service, 'canRepairWeb').and.returnValue(outcome !== 'hidden');
      let finish!: () => void;
      const pending = new Promise<void>(resolve => finish = resolve);
      const register = spyOn(service, 'initializeForScope').and.callFake(async () => {
        await pending;
        service.lastWebSuccessAt = Date.now();
        return true;
      });
      const first = service.initialize();
      service.handleServiceWorkerMessage({ type: 'nivra.push.subscriptionChanged' });
      service.handleServiceWorkerMessage({ type: 'nivra.push.subscriptionChanged' });
      expect(register).toHaveBeenCalledTimes(1);
      if (outcome === 'account changed') scope = 'bob';
      finish();
      await first;
      await service.registration?.promise;
      expect(register).toHaveBeenCalledTimes(outcome === 'visible' ? 2 : 1);
      if (outcome === 'hidden') expect(service.lastWebSuccessAt).toBe(0);
      expect(handled).not.toHaveBeenCalled();
    });
  }

  it('replaces a subscription that expired during sleep while preserving a live one', async () => {
    const existing = { expirationTime: Date.now() - 1000, unsubscribe: jasmine.createSpy().and.resolveTo(true) };
    const renewed = { expirationTime: null };
    const manager = { getSubscription: jasmine.createSpy().and.resolveTo(existing), subscribe: jasmine.createSpy().and.resolveTo(renewed) };
    spyOn(service, 'storedStandardWebPushPublicKey').and.returnValue('');
    spyOn(service, 'storeStandardWebPushPublicKey');
    spyOn(service, 'serializePushSubscription').and.callFake((sub:unknown) => sub === renewed ? 'fresh' : 'existing');
    const register = () => service.getStandardWebPushRegistration({active:{},pushManager:manager}, 'YWJj');
    expect((await register()).token).toBe('fresh');
    existing.expirationTime = Date.now() + 60000;
    expect((await register()).token).toBe('existing');
    expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
    expect(manager.subscribe).toHaveBeenCalledTimes(1);
  });

  it('ignores unrelated worker messages', () => {
    service.handleServiceWorkerMessage(null);
    service.handleServiceWorkerMessage({ type: 'other', intent: 'click', data: message });
    expect(handled).not.toHaveBeenCalled();
  });
});

describe('Visible chat notifications', () => {
  const message = { type: 'message', conversationId: 'chat-a', recipientUserId: 'alice', recipientDeviceId: 'phone-a' };

  function setup() {
    const service = Object.create(PushService.prototype);
    const nativeClear = jasmine.createSpy('nativeClear').and.resolveTo();
    const toast = {
      present: jasmine.createSpy('present').and.resolveTo(),
      dismiss: jasmine.createSpy('dismiss').and.resolveTo(),
      onDidDismiss: () => new Promise<void>(() => undefined),
    };
    Object.assign(service, {
      auth: { session: () => ({ user: { id: 'alice' }, device: { id: 'phone-a' } }) },
      privateChats: { isLocked: () => false },
      nativeDevice: { clearConversationNotifications: nativeClear },
      foregroundToasts: new Map(),
      browserNotifications: new Set(),
      destroyRef: { destroyed: false },
      toastController: { create: jasmine.createSpy('create').and.resolveTo(toast) },
    });
    spyOn(service, 'isAppInteractive').and.returnValue(true);
    spyOn(service, 'visualForData').and.resolveTo({ title: 'Nivra', body: 'Mensaje privado' });
    return { service, toast, nativeClear };
  }

  it('enables the dismiss gesture and removes the chat toast when the conversation opens', async () => {
    const { service, toast, nativeClear } = setup();
    await service.showForegroundToast(message);
    expect(service.toastController.create).toHaveBeenCalledWith(jasmine.objectContaining({ swipeGesture: 'vertical' }));
    expect(toast.present).toHaveBeenCalledTimes(1);

    service.setVisibleConversation('chat-a');
    expect(toast.dismiss).toHaveBeenCalledWith(undefined, 'conversation-open');
    expect(nativeClear).toHaveBeenCalledOnceWith({ conversationId: 'chat-a', userId: 'alice', deviceId: 'phone-a' });
    await service.showForegroundToast(message);
    expect(toast.present).toHaveBeenCalledTimes(1);
  });

  it('keeps alerts for another account, another conversation and a call', () => {
    const { service } = setup();
    const dismiss = jasmine.createSpy().and.resolveTo();
    service.foregroundToasts.set({ dismiss }, { ...message, recipientUserId: 'other' });
    service.foregroundToasts.set({ dismiss }, { ...message, conversationId: 'chat-b' });
    service.foregroundToasts.set({ dismiss }, { ...message, type: 'incoming-call', callId: 'call-a' });
    service.setVisibleConversation('chat-a');
    expect(dismiss).not.toHaveBeenCalled();
  });
});
