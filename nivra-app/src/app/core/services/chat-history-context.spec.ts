import { signal } from '@angular/core';
import { fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { ChatService } from './chat.service';

describe('history ingestion stays bound to the requesting session', () => {
  const session = (userId = 'alice', deviceId = 'new-browser') => ({ user: { id: userId, alias: userId }, device: { id: deviceId } });
  function harness() {
    const auth = { session: signal<any>(session()) };
    const service: any = Object.assign(Object.create(ChatService.prototype), {
      auth, pendingHistoryEnvelopes: new Map(), readReceiptSentIds: new Set(),
      deviceHistory: { requestHistory: jasmine.createSpy('requestHistory') },
      decryptOwnRecipientPayload: jasmine.createSpy('decrypt').and.resolveTo(null), cachedReadableMessage: async () => null,
      stripMessagePadding: (payload: any) => payload, viewOnceOpenedReceipt: () => null,
      upsertMessage: jasmine.createSpy('upsert'), conversationPaging: signal({}),
      refreshConversationPageState: jasmine.createSpy('refresh'),
    });
    return { service, auth };
  }
  const message = (id = 'old') => ({ id, conversationId: 'conversation', senderUserId: 'peer', senderDeviceId: 'peer-device', serverReceivedAt: '2026-01-01T00:00:00Z', recipients: [{ userId: 'alice', deviceId: 'previous-device', header: 'encrypted-header', ciphertext: 'opaque-ciphertext' }], receipts: [] });

  it('keeps a new realtime conversation when an older bootstrap completes without reviving a removed group', () => {
    const { service } = harness();
    service.remoteIndexRevision = 5;
    service.liveIndexChanges = new Map();
    service.conversations = signal([{id:'first-contact'}, {id:'renamed',name:'Updated'}]);
    service.recordLiveIndexChange('first-contact', false);
    service.recordLiveIndexChange('renamed', false);
    service.recordLiveIndexChange('removed', true);
    const snapshot = [{id:'existing'}, {id:'renamed',name:'Old'}, {id:'removed'}];
    expect(service.mergeLiveIndex(snapshot,5)).toEqual([{id:'existing'}, {id:'renamed',name:'Updated'}, {id:'first-contact'}]);
    expect(service.mergeLiveIndex(snapshot,8)).toBe(snapshot);
  });

  it('keeps an old encrypted envelope visible and requests authorized history instead of silently omitting it', async () => {
    const { service } = harness(); const old = message();
    expect(await service.ingestMessage(old, false)).toBeFalse();
    expect(service.pendingHistoryEnvelopes.get(old.id)).toBe(old);
    expect(service.deviceHistory.requestHistory).toHaveBeenCalledTimes(1);
    const vm = service.upsertMessage.calls.first().args[0];
    expect(vm.decryptError).toBeTrue(); expect(vm.payload.title).toBe('Historial protegido');
  });

  it('retries a temporary local failure once, never reading or transferring a one-view message', fakeAsync(() => {
    const { service } = harness();
    const row = { ...message('direct'), recipients:[{ ...message().recipients[0], deviceId:'new-browser' }], deleteAfterRead:true };
    service.ratchet = {isEnvelope: () => true};
    service.pendingDeviceRetries = new Set();
    service.accountArchive = {requestMissingCopy:jasmine.createSpy()};
    service.ingestMessageBatch = jasmine.createSpy().and.resolveTo(true);
    void service.ingestMessage(row,false); flushMicrotasks();
    void service.ingestMessage(row,false); flushMicrotasks();
    tick(1800);
    expect(service.ingestMessageBatch).toHaveBeenCalledOnceWith([row],false,jasmine.objectContaining({userId:'alice',deviceId:'new-browser'}));
    expect(service.accountArchive.requestMissingCopy).not.toHaveBeenCalled();
    tick(10000);
    expect(service.ingestMessageBatch).toHaveBeenCalledTimes(1);
  }));

  it('does not ingest another message from an old batch after account switches during decryption', async () => {
    const { service, auth } = harness();
    service.decryptOwnRecipientPayload.and.callFake(async () => { auth.session.set(session('bob', 'other-browser')); return null; });
    expect(await service.ingestMessageBatch([message('one'), message('two')], false)).toBeFalse();
    expect(service.decryptOwnRecipientPayload).toHaveBeenCalledTimes(1);
    expect(service.upsertMessage).not.toHaveBeenCalled(); expect(service.deviceHistory.requestHistory).not.toHaveBeenCalled();
  });

  it('discards a remote page whose response arrives after logout or account switch', async () => {
    const { service, auth } = harness(); const response = new Subject<any[]>();
    service.api = { get: () => response }; service.ingestMessageBatch = jasmine.createSpy('batch').and.resolveTo(true);
    const pending = service.loadRemoteMessagesPage('conversation'); auth.session.set(session('bob', 'other-browser'));
    response.next([message()]); response.complete();
    expect(await pending).toEqual([]); expect(service.ingestMessageBatch).not.toHaveBeenCalled(); expect(service.refreshConversationPageState).not.toHaveBeenCalled();
  });

  it('keeps older history available when an empty cache and the remote page fail', async () => {
    const { service } = harness();
    const initial = { id: 'current', at: '2026-09-01T00:00:00Z' };
    service.messagesByConversation = signal({ conversation: [initial] });
    service.loadCachedMessages = jasmine.createSpy().and.resolveTo([]);
    service.loadRemoteMessagesPage = jasmine.createSpy().and.rejectWith(Error('Network unavailable'));
    await expectAsync(service.loadOlderMessages('conversation')).toBeRejectedWithError('Network unavailable');
    expect(service.hasOlderMessages('conversation')).toBeTrue();
    service.loadRemoteMessagesPage.and.resolveTo([message()]);
    expect(await service.loadOlderMessages('conversation')).toBeTrue();
    expect(service.loadRemoteMessagesPage.calls.mostRecent().args[1]).toEqual({ before: initial.at, beforeId: initial.id });
    expect(service.hasOlderMessages('conversation')).toBeFalse();
  });

  it('retries the original remote boundary after showing older cached messages offline', async () => {
    const { service } = harness();
    const initial = { id: 'current', at: '2026-09-01T00:00:00Z' };
    const cached = { id: 'cached', at: '2026-02-01T00:00:00Z' };
    service.messagesByConversation = signal({ conversation: [initial] });
    service.loadCachedMessages = jasmine.createSpy().and.callFake(async () => {
      service.messagesByConversation.set({ conversation: [cached, initial] });
      return [cached];
    });
    service.loadRemoteMessagesPage = jasmine.createSpy().and.rejectWith(Error('Offline'));
    expect(await service.loadOlderMessages('conversation')).toBeTrue();
    expect(service.hasOlderMessages('conversation')).toBeTrue();
    service.loadCachedMessages.and.resolveTo([]);
    service.loadRemoteMessagesPage.and.resolveTo([message()]);
    await service.loadOlderMessages('conversation');
    expect(service.loadCachedMessages.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({ beforeId: cached.id }));
    expect(service.loadRemoteMessagesPage.calls.mostRecent().args[1]).toEqual({ before: initial.at, beforeId: initial.id });
  });

  it('never adds metadata from an envelope belonging exclusively to a different account', async () => {
    const { service } = harness(); const foreign = { ...message(), recipients: [{ userId: 'bob', deviceId: 'other', ciphertext: 'foreign' }] };
    expect(await service.ingestMessage(foreign, false)).toBeFalse();
    expect(service.decryptOwnRecipientPayload).not.toHaveBeenCalled(); expect(service.upsertMessage).not.toHaveBeenCalled();
  });
});
