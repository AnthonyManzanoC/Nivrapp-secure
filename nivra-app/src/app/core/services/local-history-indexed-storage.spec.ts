import { TestBed } from '@angular/core/testing';
import { Capacitor } from '@capacitor/core';
import { IDBPDatabase, deleteDB, openDB } from 'idb';
import { ChatMessageVm } from '../models/nivra.models';
import { LocalHistoryService } from './local-history.service';
import { NativeSecureVaultService } from './native-secure-vault.service';

describe('encrypted browser history transaction boundaries', () => {
  let service: LocalHistoryService;
  let db: IDBPDatabase;
  let databaseName: string;
  let secret: string;
  let getSecret: jasmine.Spy;
  const message = (id: string, text: string): ChatMessageVm => ({
    id, conversationId: 'conversation', senderUserId: 'sender', mine: false,
    at: `2026-10-21T12:00:0${id}Z`, payload: { type: 'text', text },
  });

  beforeEach(async () => {
    spyOn(Capacitor, 'isNativePlatform').and.returnValue(false);
    secret = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    // A native key protector is asynchronous and may resume on another task.
    getSecret = jasmine.createSpy().and.callFake(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
      return secret;
    });
    TestBed.configureTestingModule({ providers: [LocalHistoryService, {
      provide: NativeSecureVaultService,
      useValue: { getOrCreateSecret: getSecret, requiresProtection: () => true },
    }] });
    service = TestBed.inject(LocalHistoryService);
    databaseName = `nivra-history-regression-${crypto.randomUUID()}`;
    db = await openDB(databaseName, 1, { upgrade(database) {
      const store = database.createObjectStore('messages', { keyPath: 'key' });
      store.createIndex('byConversationAt', ['accountKey', 'conversationId', 'at']);
      store.createIndex('byAccount', 'accountKey');
      database.createObjectStore('localVaultKeys', { keyPath: 'accountKey' });
    } });
    spyOn<any>(service, 'open').and.resolveTo(db);
  // IndexedDB setup depends on OS storage scheduling on loaded build hosts.
  // Keep the tested operations' normal timeout; allow setup/cleanup more time.
  }, 15_000);

  afterEach(async () => {
    try {
      db?.close();
      if (databaseName) await deleteDB(databaseName);
    } finally { TestBed.resetTestingModule(); }
  }, 15_000);

  it('persists a first encrypted batch after real asynchronous key protection without an inactive transaction', async () => {
    const messages = [message('1', 'first protected text'), message('2', 'second protected text')];
    await service.putMessages('account', messages);
    const stored = await db.getAll('messages');
    expect(stored.length).toBe(2);
    expect(JSON.stringify(stored)).not.toContain('protected text');
    expect(stored.every(record => record.payloadEnvelope?.alg === 'A256GCM' && !record.payload)).toBeTrue();
    const keyRecord = await db.get('localVaultKeys', 'account');
    expect(keyRecord.key).toBeUndefined();
    expect(keyRecord.keyEnvelope.alg).toBe('NIVRA-SECURE-VAULT-A256GCM');
    const restored = await service.conversationMessagesPage('account', 'conversation');
    expect(restored.map(item => item.payload.text)).toEqual(messages.map(item => item.payload.text));
    expect(restored.some(item => item.decryptError)).toBeFalse();
  });

  it('signals the live archive only after a readable single-row recovery commits', async () => {
    const recovered = { ...message('7', 'recuperado'), senderDeviceId:'phone' };
    const event = jasmine.createSpy('stored');
    const subscription = service.messagesStored$.subscribe(event);
    try {
      await service.putMessage('account', { ...recovered, decryptError:true });
      expect(event).not.toHaveBeenCalled();
      await service.putMessage('account', recovered);
      expect(event).toHaveBeenCalledOnceWith({ accountKey:'account', messages:[recovered] });
      expect((await service.messageById('account', recovered.conversationId, recovered.id))?.payload).toEqual(recovered.payload);
    } finally { subscription.unsubscribe(); }
  });

  it('keeps concurrent first batches readable under one retained account key', async () => {
    await Promise.all([
      service.putMessages('account', [message('1', 'batch one')]),
      service.putMessages('account', [message('2', 'batch two')]),
    ]);
    expect((await db.getAll('localVaultKeys')).length).toBe(1);
    const restored = await service.conversationMessagesPage('account', 'conversation');
    expect(restored.map(item => item.payload.text)).toEqual(['batch one', 'batch two']);
    expect(restored.some(item => item.decryptError)).toBeFalse();
  });

  it('merges late archive pages without replacing a live message or authenticated receipt', async () => {
    const live=message('2','live message'), old=message('1','older message');
    const receipt={...live,conversationId:'ratchet-receipt:conversation',payload:{type:'ratchet-delivery',envelopeHash:'live-authenticated'}};
    await Promise.all([
      service.putMessages('account',[live,receipt]),
      service.mergeArchiveMessages('account',[old,{...live,payload:{type:'text',text:'stale message'}},
        {...receipt,payload:{type:'ratchet-archive-delivery',envelopeHash:'archive'}}],()=>true),
    ]);
    await service.mergeArchiveMessages('account',[old,{...live,payload:{type:'text',text:'late stale page'}}],()=>true);
    expect((await service.conversationMessagesPage('account','conversation')).map(item=>[item.id,item.payload.text]))
      .toEqual([['1','older message'],['2','live message']]);
    expect((await service.messageById('account',receipt.conversationId,live.id))?.payload['envelopeHash']).toBe('live-authenticated');
  });

  it('keeps the readable copy in both write orders, including a late single-row retry and mixed batches', async () => {
    const live = message('5', 'Recovered on desktop');
    const pending = {...message('5', 'pending'), decryptError: true};
    await service.putMessage('account', pending);
    await service.mergeArchiveMessages('account', [live], () => true);
    await service.putMessage('account', pending);
    await service.putMessages('account', [pending]);
    await service.removeProtectedPlaceholder('account', live.conversationId, live.id);
    expect((await service.messageById('account', live.conversationId, live.id))?.payload.text).toBe(live.payload.text);
    await service.putMessages('other', [pending, live]);
    expect((await service.messageById('other', live.conversationId, live.id))?.payload.text).toBe(live.payload.text);
  });

  it('removes only an unresolved control marker and leaves the encrypted receipt and other account intact', async () => {
    const pending = {...message('6', 'pending'), decryptError: true};
    const receipt = {...message('6', 'receipt'), conversationId: 'ratchet-receipt:conversation'};
    await service.putMessages('account', [pending, receipt]);
    await service.putMessage('other', pending);
    await service.removeProtectedPlaceholder('account', pending.conversationId, pending.id);
    expect(await service.messageById('account', pending.conversationId, pending.id)).toBeNull();
    expect((await service.messageById('account', receipt.conversationId, receipt.id))?.payload.text).toBe('receipt');
    expect((await service.messageById('other', pending.conversationId, pending.id))?.decryptError).toBeTrue();
  });

  it('never falls back to plaintext persistence when a required protector is unavailable', async () => {
    getSecret.and.resolveTo(null);
    await expectAsync(service.putMessages('account', [message('1', 'must stay private')])).toBeRejectedWithError(/protector seguro/);
    expect(await db.getAll('messages')).toEqual([]);
    expect(await db.getAll('localVaultKeys')).toEqual([]);
  });
  it('verifies an encrypted cancellation after expiry without exposing the message in ordinary history', async () => {
    const scope = 'alice:text-outbox:v1:phone';
    const expired = { ...message('1', 'retained until cleanup'), expiresAt: new Date(Date.now() - 10_000).toISOString(), abandoning: true };
    await service.putMessages(scope, [expired]);
    expect(await service.messageById(scope, 'conversation', expired.id)).toBeNull();
    expect(await service.outboxMessageById(scope, 'conversation', expired.id)).toEqual(jasmine.objectContaining(expired));
    expect(await service.outboxMessageById('bob:text-outbox:v1:phone', 'conversation', expired.id)).toBeNull();
    await expectAsync(service.outboxMessageById('alice', 'conversation', expired.id)).toBeRejected();
    expect(JSON.stringify(await db.getAll('messages'))).not.toContain('retained until cleanup');
  });

  it('does not migrate a pending OE into history or let a stale copy hide either intentional send', async () => {
    const scope = 'alice:text-outbox:v1:phone';
    const sent = { ...message('1', 'OE'), mine: true, senderUserId: 'alice', senderDeviceId: 'phone',
      clientMessageId: 'web-1', status: 'enviado' };
    const second = { ...sent, id: '2', clientMessageId: 'web-2', at: message('2','').at };
    const pending = { ...sent, id: 'local-web-1', status: 'sending', at: message('3','').at };
    await service.putMessage(scope, pending);
    await service.putMessages('alice', [sent, second, pending]);
    expect(await service.accountKeysForUser('alice')).toEqual(['alice']);
    expect(await service.conversationMessagesPage(scope, 'conversation')).toEqual([]);
    expect((await service.conversationMessagesPage('alice','conversation', 1)).map(row => row.id)).toEqual(['2']);
    expect((await service.conversationMessagesPage('alice','conversation')).map(row => row.id)).toEqual(['1','2']);
    expect((await service.outboxMessages(scope)).map(row => row.id)).toEqual([pending.id]);
  });

  it('restores only the requested encrypted outbox scope without exposing queued text in IndexedDB', async () => {
    const scope = 'alice:text-outbox:v1:phone';
    const other = 'bob:text-outbox:v1:phone';
    await service.putMessages(scope, [message('1', 'private queued text')]);
    await service.putMessages(other, [message('2', 'other account queued text')]);
    const stored = JSON.stringify(await db.getAll('messages'));
    expect(stored).not.toContain('private queued text'); expect(stored).not.toContain('other account queued text');
    expect((await service.outboxMessages(scope)).map(row => row.payload.text)).toEqual(['private queued text']);
    await expectAsync(service.outboxMessages('alice')).toBeRejected();
  });
});
