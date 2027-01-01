import { signal } from '@angular/core';
import { of, Subject, throwError } from 'rxjs';
import { fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { ChatService } from './chat.service';

describe('chat history recovery and loading continuity', () => {
  const recoveryControllers: any[] = [];
  afterEach(() => recoveryControllers.splice(0).forEach(controller => controller.reset()));
  const session = (id = 'alice') => ({ user: { id, alias: id }, device: { id: `${id}-browser` } });
  const message = (id = 'old', conversationId = 'chat') => ({ id, conversationId,
    at: '2026-10-01T12:00:00Z', payload: { type: 'text', text: 'Recovered text' }, decryptError: false });
  function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    const promise = new Promise<T>(done => resolve = done);
    return { promise, resolve };
  }
  function harness() {
    const service: any = Object.assign(Object.create(ChatService.prototype), {
      auth: { session: signal<any>(session()) }, loading: signal(false),
      messageLoadGeneration: 0, messageLoadCounts: signal({}), historyRecoveryRevision: 0,
      historyRecoveryInFlight: null, historyRecoveryScope: null, bootstrapInFlight: null,
      localHistoryCheckState: signal('idle'), historyRecoveryAutomaticAttempts: 0, lastHistoryRecoveryError: null,
      selectedConversationId: signal<string | null>('chat'), selectedConversationLoadId: 0,
      messagesByConversation: signal<any>({}), pendingHistoryEnvelopes: new Map(), removedHistoryMessageIds: new Set(),
      conversationHistoryGenerations: new Map(), recoveredControlIds: new Set(), expiryTimers: new Map(),
      conversations: signal<any[]>([]), conversationPaging: signal({}),
      deviceHistory: { markHistoryReadable: jasmine.createSpy('readable'),
        markHistoryRecoveryIncomplete: jasmine.createSpy('incomplete'), requestHistory: jasmine.createSpy('requestHistory'), state: () => 'idle' },
      api: { post: jasmine.createSpy('post').and.returnValue(of({ messages: [], deletedMessages: [] })) },
      bootstrap: jasmine.createSpy('bootstrap').and.resolveTo(),
      loadMessages: jasmine.createSpy('loadMessages').and.resolveTo(),
      ingestMessageBatch: jasmine.createSpy('ingest').and.callFake(async () => service.pendingHistoryEnvelopes.clear()),
      applyPendingReactions: (value: unknown) => value,
      persistLocalMessage: jasmine.createSpy('persist'), touchConversationFromMessage: jasmine.createSpy('touch'),
      scheduleMessageExpiry: jasmine.createSpy('expiry'),
    });
    return service;
  }
  const envelope = (id: string, conversationId = 'chat', header = 'approved') => ({ id, conversationId,
    senderUserId: 'peer', senderDeviceId: 'peer-phone', serverReceivedAt: '2026-09-01T12:00:00Z', receipts: [],
    recipients: [{ userId: 'alice', deviceId: 'alice-browser', header, ciphertext: `Recovered ${id}` }] });
  function useRealIngestion(service: any) {
    service.ingestMessageBatch = (ChatService.prototype as any).ingestMessageBatch.bind(service);
    service.decryptOwnRecipientPayload = async (_user: string, _alias: string, _device: string, recipients: any[]) => ({ type: 'text', text: recipients[0].ciphertext });
    service.cachedReadableMessage = async () => null;
    service.stripMessagePadding = (payload: unknown) => payload;
    service.viewOnceOpenedReceipt = () => null;
    service.yieldToMainThread = async () => undefined;
  }

  function enableAutomaticRecovery(service: any, online = () => true) {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    service.auth.isAuthenticated = () => !!service.auth.session();
    service.network = { onlineHint: online, readTimeoutMs: () => 0, retryDelayMs: (attempt: number, base: number, maximum: number) => Math.min(base * 2 ** attempt, maximum) };
    service.historyRecoveryNetwork = service.createHistoryRecoveryNetwork();
    recoveryControllers.push(service.historyRecoveryNetwork);
  }

  function linkedHarness() {
    const service = harness();
    useRealIngestion(service);
    service.linkedMessageHints = new Map();
    service.accountReadEvidence = new Map();
    service.privateChats = { isLocked: () => false };
    service.conversations.set([{ id: 'chat' }]);
    service.ackDelivered = jasmine.createSpy('ack').and.resolveTo();
    service.chatReadTimeoutMs = () => 10000;
    return service;
  }

  it('opens a direct privately once per account without adding the person to contacts or sharing the pending result', async () => {
    const service = harness();
    const original = new Subject<any>();
    const direct = (user: string) => ({ id: user + '_chat', type: 'Direct',
      participants: [{ userId: user }, { userId: 'peer' }] });
    service.directConversationInFlight = new Map();
    service.rememberProfiles = service.rememberConversationParticipants = service.recordLiveIndexChange = () => undefined;
    service.profileSummary = (person: any) => person;
    service.applyLocalConversationState = (rows: any[]) => rows;
    service.selectConversation = jasmine.createSpy().and.resolveTo();
    service.api.post.and.returnValues(original, of(direct('bob')));
    const person = { id: 'peer', alias: 'peer' };
    const alice = service.createDirectConversation(person);
    const otherTap = service.createDirectConversation(person);
    await Promise.resolve();
    expect(service.api.post).toHaveBeenCalledTimes(1);
    service.auth.session.set(session('bob'));
    expect(await service.createDirectConversation(person)).toEqual(direct('bob'));
    original.next(direct('alice'));
    await expectAsync(alice).toBeRejected();
    await expectAsync(otherTap).toBeRejected();
    expect(service.api.post.calls.allArgs().map(([url]: string[]) => url)).toEqual(['/conversations', '/conversations']);
    expect(service.conversations()).toEqual([direct('bob')]);
    expect(service.selectConversation).toHaveBeenCalledOnceWith('bob_chat');
  });

  it('confirms only readable messages belonging to this device, and confirms the gap after repair', async () => {
    const service = linkedHarness();
    service.ackDelivered = (ChatService.prototype as any).ackDelivered.bind(service);
    const incoming = envelope('gap');
    const sibling = envelope('sibling');
    sibling.recipients[0].deviceId = 'alice-other';
    const delivered = { ...envelope('done'), receipts: [{ userId: 'alice', deviceId: 'alice-browser', deliveredAt: '2026-10-01T12:00:00Z' }] };
    const decrypt = service.decryptOwnRecipientPayload;
    service.decryptOwnRecipientPayload = async (...args: any[]) => args[4].id === 'gap' ? null : decrypt(...args);
    service.sendReceipt = jasmine.createSpy().and.resolveTo();
    await service.ingestMessageBatch([incoming, sibling, delivered], true);
    expect(service.sendReceipt).not.toHaveBeenCalled();
    expect(service.pendingHistoryEnvelopes.has('gap')).toBeTrue();
    await service.ingestMessageBatch([incoming, envelope('ok'), sibling, delivered], false);
    expect(service.api.post.calls.allArgs()).toEqual([['/messages/sync/ack', { messageIds: ['ok'] }]]);
    service.decryptOwnRecipientPayload = decrypt;
    await service.ingestMessageBatch([incoming], false);
    expect(service.api.post.calls.mostRecent().args).toEqual(['/messages/sync/ack', { messageIds: ['gap'] }]);
    const rows = service.messagesByConversation().chat.filter((row: any) => row.id === 'gap');
    expect(rows.length).toBe(1);
    expect(rows[0].decryptError).toBeFalse();
  });

  it('splits long delivery confirmations and stops at an account switch', async () => {
    const service = harness();
    const rows = Array.from({ length: 501 }, (_, index) => envelope('replay-' + index));
    await service.ackDelivered([...rows, rows[0]]);
    expect(service.api.post.calls.allArgs().map((args: any[]) => args[1].messageIds.length)).toEqual([500, 1]);
    expect(service.api.post.calls.mostRecent().args[1].messageIds).toEqual(['replay-500']);
    service.api.post.calls.reset();
    service.api.post.and.callFake(() => { service.auth.session.set(session('bob')); return of({}); });
    await service.ackDelivered(rows);
    expect(service.api.post).toHaveBeenCalledTimes(1);
  });

  it('revisits original envelopes when no archive has been uploaded for the selected chat', fakeAsync(() => {
    const service = linkedHarness();
    service.accountArchive = { revisitConversation: jasmine.createSpy() };
    service.network = { onlineHint: () => true };
    service.selectedMessages = () => service.messagesByConversation().chat;
    service.messagesByConversation.set({ chat: [{ ...message('missing'), decryptError: true }, message('present')] });
    service.api.post.and.returnValue(of({ messages: [envelope('missing')], deletedMessages: [] }));
    service.revisitHistory('other');
    service.revisitHistory('chat');
    service.revisitHistory('chat');
    tick(350); flushMicrotasks();
    expect(service.api.post).toHaveBeenCalledOnceWith('/messages/history-recovery', { messageIds: ['missing'] });
    expect(service.selectedMessages().find((item: any) => item.id === 'missing').decryptError).toBeFalse();
  }));

  it('repairs a read-before-delivery gap by ID without reading the next message', fakeAsync(() => {
    const service = linkedHarness();
    service.api.post.and.returnValue(of({ messages: [envelope('read'), envelope('new'), envelope('other', 'private')], deletedMessages: [] }));
    service.applyReadSync({ userId: 'alice', sourceDeviceId: 'phone', conversationId: 'chat', messageIds: ['read'], at: '2026-10-02T12:00:00Z' });
    service.queueLinkedMessages('chat', ['read', 'new', 'other']);
    tick(350); flushMicrotasks();
    expect(service.api.post).toHaveBeenCalledOnceWith('/messages/history-recovery', { messageIds: ['read', 'new', 'other'] });
    const timeline = service.messagesByConversation();
    expect(timeline.private).toBeUndefined();
    expect(timeline.chat.map((m: any) => [m.id, service.isUnreadMessage(m)])).toEqual([['read', false], ['new', true]]);
    expect(service.ackDelivered).toHaveBeenCalledTimes(1);
  }));

  it('recovers a missed first delivery after a timeout and partial results without repeating known messages', fakeAsync(() => {
    const service = linkedHarness();
    service.networkRecovery = { wake: jasmine.createSpy() };
    service.api.post.and.returnValues(
      throwError(() => new HttpErrorResponse({ status: 503 })),
      of({ messages: [envelope('a')], deletedMessages: [] }),
      of({ messages: [envelope('live')], deletedMessages: [] }),
      of({ messages: [envelope('b')], deletedMessages: [] }),
    );
    service.queueLinkedMessages('chat', ['a', 'b']);
    tick(350);
    expect(service.networkRecovery.wake).toHaveBeenCalledTimes(1);
    tick(1500);
    expect(service.messagesByConversation().chat.map((item: any) => item.id)).toEqual(['a']);
    service.queueLinkedMessages('chat', ['live']);
    tick(350);
    expect(service.api.post.calls.mostRecent().args[1].messageIds).toEqual(['live']);
    tick(2650);
    expect(service.api.post.calls.mostRecent().args[1].messageIds).toEqual(['b']);
    expect(service.messagesByConversation().chat.map((item: any) => item.id).sort()).toEqual(['a', 'b', 'live']);
    expect(service.linkedMessageHints.size).toBe(0);
    expect(service.ackDelivered).toHaveBeenCalledTimes(3);
  }));

  it('bounds absent-ID retries and stops immediately after a chat clear or permission error', fakeAsync(() => {
    const service = linkedHarness();
    service.networkRecovery = { wake: jasmine.createSpy() };
    service.queueLinkedMessages('chat', ['gone']);
    tick(20_000);
    expect(service.api.post).toHaveBeenCalledTimes(4);
    service.queueLinkedMessages('chat', ['clear']);
    tick(350);
    service.conversationHistoryGenerations.set('chat', 1);
    tick(5_000);
    expect(service.api.post).toHaveBeenCalledTimes(5);
    service.api.post.and.returnValue(throwError(() => new HttpErrorResponse({ status: 403 })));
    service.queueLinkedMessages('chat', ['private']);
    tick(10_000);
    expect(service.api.post).toHaveBeenCalledTimes(6);
    expect(service.ackDelivered).not.toHaveBeenCalled();
  }));

  it('avoids a second fetch for a live body and ignores deleted, opened and locked rows', fakeAsync(() => {
    const service = linkedHarness();
    service.removedHistoryMessageIds.add('deleted');
    service.privateChats.isLocked = (id: string) => id === 'locked';
    service.queueLinkedMessages('chat', ['live', 'deleted']);
    service.queueLinkedMessages('locked', ['hidden']);
    service.applyReadSync({ userId: 'alice', sourceDeviceId: 'phone', conversationId: 'chat',
      messageIds: ['once'], openedMessageIds: ['once'] });
    service.messagesByConversation.set({ chat: [message('live')] });
    tick(350); flushMicrotasks();
    expect(service.api.post).not.toHaveBeenCalled();
  }));

  it('drops linked responses after account changes and ignores chats cleared while waiting', fakeAsync(() => {
    const service = linkedHarness();
    const late = new Subject<any>();
    service.api.post.and.returnValue(late);
    service.queueLinkedMessages('chat', ['cleared']);
    service.conversationHistoryGenerations.set('chat', 1);
    tick(350); flushMicrotasks();
    expect(service.api.post).not.toHaveBeenCalled();
    service.queueLinkedMessages('chat', ['late']);
    tick(350); service.auth.session.set(session('bob'));
    late.next({ messages: [envelope('late')], deletedMessages: [] }); flushMicrotasks();
    expect(service.messagesByConversation()).toEqual({});
    expect(service.ackDelivered).not.toHaveBeenCalled();
  }));

  it('keeps an incomplete sibling packet recoverable until an authorized copy arrives', async () => {
    const service = linkedHarness();
    const packet = envelope('sibling');
    packet.recipients[0].ciphertext = '';
    service.accountArchive = { requestMissingCopy: jasmine.createSpy() };
    await service.ingestMessage(packet, false);
    expect(service.messagesByConversation().chat[0].decryptError).toBeTrue();
    expect(service.accountArchive.requestMissingCopy).toHaveBeenCalledWith('alice', 'alice-browser', 'sibling');
    service.applyImportedChatHistory({ userId: 'alice', deviceId: 'alice-browser', messages: [message('sibling')] });
    expect(service.messagesByConversation().chat[0].payload.text).toBe('Recovered text');
  });

  it('immediately adds archived sibling-device text and photos without reopening or overwriting a live edit', () => {
    const service = harness();
    service.conversations.set([{ id: 'chat' }]);
    const live = { ...message('edited'), payload: { type: 'text', text: 'Texto editado' } };
    const text = { ...message('text'), mine: true, senderUserId: 'alice', senderDeviceId: 'alice-web' };
    const photo = { ...message('photo'), mine: true, senderUserId: 'alice', senderDeviceId: 'alice-web',
      payload: { type: 'file', text: 'Foto', mime: 'image/png', fileId: 'photo_file', fileKey: 'test', fileIv: 'test' } };
    service.messagesByConversation.set({ chat: [live] });
    service.removedHistoryMessageIds.add('deleted');
    service.applyImportedChatHistory({ userId: 'alice', deviceId: 'alice-browser', messages: [
      text, photo, message('edited'), message('deleted'), { ...message('once'), deleteAfterRead: true },
    ] });
    expect(service.messagesByConversation().chat).toEqual([live, text, photo]);
    service.applyImportedChatHistory({ userId: 'alice', deviceId: 'other-device', messages: [message('wrong')] });
    service.applyImportedChatHistory({ userId: 'bob', deviceId: 'alice-browser', messages: [message('foreign')] });
    expect(service.messagesByConversation().chat).toEqual([live, text, photo]);
    expect(service.loadMessages).not.toHaveBeenCalled();
    expect(service.persistLocalMessage).not.toHaveBeenCalled();
  });

  it('keeps the readable copy across account and legacy device caches in either order', () => {
    const service = harness();
    const readable = message(), protectedRow = { ...readable, decryptError: true, payload: { type: 'system' } };
    expect(service.uniqueMessages([readable, protectedRow])).toEqual([readable]);
    expect(service.uniqueMessages([protectedRow, readable])).toEqual([readable]);
  });

  it('asks for a cache-only copy even when HTTP omits its envelope, forcing only the selected eligible row', async () => {
    const service = harness();
    const lookup = jasmine.createSpy('lookup');
    service.accountArchive = { requestMissingCopy: lookup };
    const protectedRow = { ...message(), decryptError: true };
    service.messagesByConversation.set({
      chat: [protectedRow, message('readable'), { ...protectedRow, id: 'once', deleteAfterRead: true },
        { ...protectedRow, id: 'expired', expiresAt: '2000-01-01T00:00:00Z' }, { ...protectedRow, id: 'deleted' }],
      other: [{ ...message('elsewhere', 'other'), decryptError: true }],
    });
    service.removedHistoryMessageIds.add('deleted');
    await service.checkLocalHistory('old');
    expect(lookup).toHaveBeenCalledWith('alice', 'alice-browser', 'old', true);
    expect(lookup).toHaveBeenCalledWith('alice', 'alice-browser', 'elsewhere');
    for (const id of ['elsewhere', 'once', 'expired', 'deleted', 'readable']) await service.checkLocalHistory(id);
    expect(lookup.calls.allArgs().filter(args => args[3])).toEqual([['alice', 'alice-browser', 'old', true]]);
    expect(lookup.calls.allArgs().every(args => ['old', 'elsewhere'].includes(args[2]))).toBeTrue();
    expect(service.localHistoryCheckState()).toBe('unavailable');
  });

  it('rechecks an omitted row on socket reconnect and coalesces simultaneous wakes', fakeAsync(() => {
    const service = harness(); useRealIngestion(service); enableAutomaticRecovery(service);
    service.messagesByConversation.set({ chat: [{ ...message(), decryptError: true }] });
    service.invalidateKeyDirectories = jasmine.createSpy();
    service.textOutbox = { resumeNetwork: jasmine.createSpy() };
    service.resumeSoftSync = jasmine.createSpy().and.resolveTo();
    void service.retryRecoveredHistory(); flushMicrotasks();
    expect(service.localHistoryCheckState()).toBe('unavailable');
    service.api.post.and.returnValue(of({ messages: [envelope('old')], deletedMessages: [] }));
    void service.handleRealtimeConnected(); void service.handleRealtimeConnected(); tick(400); flushMicrotasks();
    const expected = [
      ['/messages/history-recovery', { messageIds: ['old'] }],
      ['/messages/history-recovery', { messageIds: ['old'] }],
      ['/messages/sync/ack', { messageIds: ['old'] }],
    ];
    expect(service.textOutbox.resumeNetwork).toHaveBeenCalled();
    expect(service.api.post.calls.allArgs()).toEqual(expected);
    expect(service.messagesByConversation().chat[0].payload.text).toBe('Recovered old');
    expect(service.localHistoryCheckState()).toBe('idle');
    void service.handleRealtimeConnected(); tick(400); flushMicrotasks();
    expect(service.api.post.calls.allArgs()).toEqual(expected);
  }));

  it('removes the protected bubble when a recovered envelope proves to be an edit, retaining the delivery', async () => {
    const service = harness(); useRealIngestion(service);
    const placeholder = { ...message('edit'), decryptError: true };
    service.messagesByConversation.set({ chat: [{ ...message('target'), senderUserId: 'peer' }, placeholder] });
    service.pendingHistoryEnvelopes.set('edit', envelope('edit'));
    service.decryptOwnRecipientPayload = async () => ({ type: 'edit', targetMessageId: 'target', newText: 'Revised' });
    service.history = { accountKeysForUser: async () => ['alice'], removeProtectedPlaceholder: jasmine.createSpy().and.resolveTo(),
      removeMessage: jasmine.createSpy() };
    await service.retryRecoveredHistory();
    expect(service.history.removeProtectedPlaceholder).toHaveBeenCalledWith('alice', 'chat', 'edit');
    expect(service.history.removeMessage).not.toHaveBeenCalled();
    service.upsertMessage(placeholder, { persist: false });
    expect(service.messagesByConversation().chat.map((row: any) => row.payload.text)).toEqual(['Revised']);
    expect(service.hasUnreadableHistory()).toBeFalse();
    expect(service.api.post).toHaveBeenCalledOnceWith('/messages/sync/ack', { messageIds: ['edit'] });
    expect(service.deviceHistory.markHistoryReadable).toHaveBeenCalledTimes(1);
  });

  it('automatically recovers cache-only history after an HTTP failure with no transfer or other device', fakeAsync(() => {
    const service = harness(); useRealIngestion(service); enableAutomaticRecovery(service);
    service.messagesByConversation.set({ chat: [{ ...message('old'), decryptError: true }] });
    service.api.post.and.returnValues(throwError(() => new HttpErrorResponse({ status: 503 })),
      of({ messages: [envelope('old')], deletedMessages: [] }));
    void service.retryRecoveredHistory(); flushMicrotasks();
    expect(service.localHistoryCheckState()).toBe('retryable');
    tick(2500); flushMicrotasks();
    expect(service.api.post.calls.allArgs().map((args: any[]) => args[0])).toEqual([
      '/messages/history-recovery', '/messages/history-recovery', '/messages/sync/ack',
    ]);
    expect(service.deviceHistory.requestHistory).not.toHaveBeenCalled();
    expect(service.messagesByConversation().chat[0].decryptError).toBeFalse();
    expect(service.localHistoryCheckState()).toBe('idle');
  }));

  it('resumes cache-only recovery when connection returns, even without history evidence or a new key', fakeAsync(() => {
    const service = harness(); useRealIngestion(service); let online = false; enableAutomaticRecovery(service, () => online);
    service.messagesByConversation.set({ chat: [{ ...message('old'), decryptError: true }] });
    service.api.post.and.returnValues(throwError(() => new HttpErrorResponse({ status: 0 })), of({ messages: [envelope('old')], deletedMessages: [] }));
    void service.retryRecoveredHistory(); flushMicrotasks(); tick(30_000);
    expect(service.api.post).toHaveBeenCalledTimes(1);
    online = true; service.wakeHistoryRecovery(); tick(400); flushMicrotasks();
    expect(service.api.post.calls.allArgs().map((args: any[]) => args[0])).toEqual([
      '/messages/history-recovery', '/messages/history-recovery', '/messages/sync/ack',
    ]);
    expect(service.localHistoryCheckState()).toBe('idle');
  }));

  it('limits automatic HTTP attempts and does not repeatedly decrypt when an original key is missing', fakeAsync(() => {
    const service = harness(); enableAutomaticRecovery(service);
    service.messagesByConversation.set({ chat: [{ ...message('old'), decryptError: true }] });
    service.api.post.and.returnValue(throwError(() => new HttpErrorResponse({ status: 503 })));
    void service.retryRecoveredHistory(); flushMicrotasks(); tick(2500); flushMicrotasks(); tick(5000); flushMicrotasks(); tick(10_000); flushMicrotasks(); tick(60_000);
    expect(service.api.post).toHaveBeenCalledTimes(4);
    expect(service.localHistoryCheckState()).toBe('retryable');
    service.api.post.and.returnValue(of({ messages: [], deletedMessages: [] }));
    void service.checkLocalHistory(); flushMicrotasks(); tick(60_000);
    expect(service.api.post).toHaveBeenCalledTimes(5);
    expect(service.localHistoryCheckState()).toBe('unavailable');
    expect(service.deviceHistory.markHistoryReadable).not.toHaveBeenCalled();
  }));

  it('never executes a queued history retry for a different account', fakeAsync(() => {
    const service = harness(); enableAutomaticRecovery(service);
    service.messagesByConversation.set({ chat: [{ ...message('old'), decryptError: true }] });
    service.api.post.and.returnValue(throwError(() => new HttpErrorResponse({ status: 503 })));
    void service.retryRecoveredHistory(); flushMicrotasks();
    service.auth.session.set(session('bob')); tick(30_000); flushMicrotasks();
    expect(service.api.post).toHaveBeenCalledTimes(1);
  }));

  it('does not automatically retry an authorization rejection', fakeAsync(() => {
    const service = harness(); enableAutomaticRecovery(service);
    service.messagesByConversation.set({ chat: [{ ...message('old'), decryptError: true }] });
    service.api.post.and.returnValue(throwError(() => new HttpErrorResponse({ status: 403 })));
    void service.retryRecoveredHistory(); flushMicrotasks(); service.wakeHistoryRecovery(true); tick(60_000);
    expect(service.api.post).toHaveBeenCalledTimes(1); expect(service.localHistoryCheckState()).toBe('retryable');
  }));

  it('never replaces a readable message with a delayed failed decryption', () => {
    const service = harness(); const readable = message();
    service.messagesByConversation.set({ chat: [readable] });
    service.pendingHistoryEnvelopes.set(readable.id, {});
    service.upsertMessage({ ...readable, decryptError: true, payload: { type: 'system', text: 'Pending' } });
    expect(service.messagesByConversation().chat[0]).toBe(readable);
    expect(service.pendingHistoryEnvelopes.size).toBe(0);
    expect(service.persistLocalMessage).not.toHaveBeenCalled();
  });

  it('retains the readable body when a delayed failed decrypt advances receipt evidence', () => {
    const service = harness(); const readable = message();
    const receipts = [{ userId: 'alice', deviceId: 'phone', readAt: '2026-10-01T12:30:00Z' }];
    service.messagesByConversation.set({ chat: [readable] });
    service.upsertMessage({ ...readable, decryptError: true, payload: { type: 'system', text: 'Pending' }, receipts });
    expect(service.messagesByConversation().chat[0].payload).toBe(readable.payload);
    expect(service.messagesByConversation().chat[0].receipts[0].readAt).toBe(receipts[0].readAt);
    expect(service.persistLocalMessage).toHaveBeenCalledTimes(1);
  });

  it('does not let an old cache read undo a current message edit', () => {
    const service = harness(); const current = message();
    service.messagesByConversation.set({ chat: [current] });
    service.upsertMessage({ ...current, payload: { type: 'text', text: 'Older cached text' } }, { persist: false });
    expect(service.messagesByConversation().chat[0]).toBe(current);
    service.upsertMessage(message('other'), { persist: false });
    expect(service.messagesByConversation().chat.length).toBe(2);
  });

  it('accepts a now-readable local copy after the local vault recovers', () => {
    const service = harness(); const readable = message();
    service.messagesByConversation.set({ chat: [{ ...readable, decryptError: true,
      payload: { type: 'system', text: 'Local history pending' } }] });
    service.pendingHistoryEnvelopes.set(readable.id, envelope(readable.id));
    service.upsertMessage(readable, { persist: false });
    expect(service.messagesByConversation().chat[0]).toBe(readable);
    expect(service.persistLocalMessage).not.toHaveBeenCalled();
    expect(service.pendingHistoryEnvelopes.has(readable.id)).toBeFalse();
    expect(service.hasUnreadableHistory()).toBeFalse();
  });

  it('replays known envelopes immediately while an unrelated older bootstrap is stalled', async () => {
    const service = harness(); const initial = deferred();
    service.bootstrapInFlight = initial.promise;
    service.pendingHistoryEnvelopes.set('one', { id: 'one', conversationId: 'first' });
    const recovery = service.retryRecoveredHistory();
    await recovery;
    expect(service.ingestMessageBatch.calls.first().args[0].map((item: any) => item.id)).toEqual(['one']);
    expect(service.bootstrap).not.toHaveBeenCalled();
    expect(service.loadMessages).not.toHaveBeenCalled();
    expect(service.deviceHistory.markHistoryReadable).toHaveBeenCalledTimes(1);
    initial.resolve();
  });

  it('keeps history pending when retrieving an exact protected ID fails', async () => {
    const service = harness(); service.messagesByConversation.set({ chat: [{ ...message(), decryptError: true }] });
    service.api.post.and.returnValue(throwError(() => new Error('Offline')));
    await expectAsync(service.retryRecoveredHistory()).toBeResolved();
    expect(service.deviceHistory.markHistoryReadable).not.toHaveBeenCalled();
    expect(service.deviceHistory.markHistoryRecoveryIncomplete).toHaveBeenCalledTimes(1);
    expect(service.deviceHistory.markHistoryRecoveryIncomplete).toHaveBeenCalledWith({ retryable: true });
  });

  it('does not acknowledge a readable global bootstrap while another cached conversation is still protected', async () => {
    const service = harness();
    service.messagesByConversation.set({ older: [{ ...message('old', 'older'), decryptError: true }] });
    await service.retryRecoveredHistory();
    expect(service.api.post).toHaveBeenCalledWith('/messages/history-recovery', { messageIds: ['old'] });
    expect(service.deviceHistory.markHistoryReadable).not.toHaveBeenCalled();
    expect(service.deviceHistory.markHistoryRecoveryIncomplete).toHaveBeenCalled();
  });

  it('recovers an old cache-only placeholder by its exact ID after recent pages no longer contain its envelope', async () => {
    const service = harness(); useRealIngestion(service);
    const recent = message('recent');
    service.messagesByConversation.set({ chat: [{ ...message('old-cache'), decryptError: true }, recent] });
    service.api.post.and.returnValue(of({ messages: [envelope('old-cache'), envelope('not-requested')], deletedMessages: [] }));
    await service.retryRecoveredHistory();
    expect(service.api.post.calls.allArgs()).toEqual([
      ['/messages/history-recovery', { messageIds: ['old-cache'] }],
      ['/messages/sync/ack', { messageIds: ['old-cache'] }],
    ]);
    const recovered = service.messagesByConversation().chat.find((item: any) => item.id === 'old-cache');
    expect(recovered.decryptError).toBeFalse(); expect(recovered.payload.text).toBe('Recovered old-cache');
    expect(service.messagesByConversation().chat).toContain(recent);
    expect(service.messagesByConversation().chat.some((item: any) => item.id === 'not-requested')).toBeFalse();
    expect(service.deviceHistory.markHistoryReadable).toHaveBeenCalledTimes(1);
  });

  it('finishes pending history when a normal HTTP batch resolves the final protected row after reopening', async () => {
    const service = harness(); useRealIngestion(service);
    service.messagesByConversation.set({ chat: [{ ...message('old'), decryptError: true }] });
    service.pendingHistoryEnvelopes.set('old', envelope('old'));
    await service.ingestMessageBatch([envelope('old')], false);
    expect(service.messagesByConversation().chat[0].decryptError).toBeFalse();
    expect(service.pendingHistoryEnvelopes.size).toBe(0);
    expect(service.deviceHistory.markHistoryReadable).toHaveBeenCalledTimes(1);
  });

  it('does not declare completion when a normal batch recovers one conversation while another stays protected', async () => {
    const service = harness(); useRealIngestion(service);
    service.messagesByConversation.set({ chat: [{ ...message('old'), decryptError: true }],
      other: [{ ...message('missing', 'other'), decryptError: true }] });
    await service.ingestMessageBatch([envelope('old')], false);
    expect(service.messagesByConversation().chat[0].decryptError).toBeFalse();
    expect(service.messagesByConversation().other[0].decryptError).toBeTrue();
    expect(service.deviceHistory.markHistoryReadable).not.toHaveBeenCalled();
  });

  it('releases an exact-ID recovery on timeout and permits a later retry to complete', fakeAsync(() => {
    const service = harness(); useRealIngestion(service);
    service.network = { readTimeoutMs: () => 90_000 };
    service.messagesByConversation.set({ chat: [{ ...message('old'), decryptError: true }] });
    const stalled = new Subject<any>(); service.api.post.and.returnValue(stalled);
    void service.retryRecoveredHistory(); flushMicrotasks();
    expect(service.historyRecoveryInFlight).not.toBeNull();
    tick(45_000); flushMicrotasks();
    expect(service.historyRecoveryInFlight).not.toBeNull(); // Preserve the slow-link policy's budget.
    tick(45_000); flushMicrotasks();
    expect(service.historyRecoveryInFlight).toBeNull();
    expect(service.deviceHistory.markHistoryReadable).not.toHaveBeenCalled();
    expect(service.deviceHistory.markHistoryRecoveryIncomplete).toHaveBeenCalledWith({ retryable: true });
    expect(stalled.observers.length).toBe(0);
    service.api.post.and.returnValue(of({ messages: [envelope('old')], deletedMessages: [] }));
    void service.retryRecoveredHistory(); flushMicrotasks();
    expect(service.historyRecoveryInFlight).toBeNull();
    expect(service.messagesByConversation().chat[0].decryptError).toBeFalse();
    expect(service.deviceHistory.markHistoryReadable).toHaveBeenCalledTimes(1);
  }));

  it('releases selected-page loading after a stalled read rather than keeping message skeletons forever', fakeAsync(() => {
    const service = harness(); const stalled = new Subject<any>();
    service.api.get = jasmine.createSpy('get').and.returnValue(stalled);
    service.loadMessages = ChatService.prototype.loadMessages.bind(service);
    let failed = false;
    void service.loadMessages('chat').catch(() => failed = true);
    expect(service.messageLoadCounts().chat).toBe(1);
    tick(45_000); flushMicrotasks();
    expect(failed).toBeTrue(); expect(stalled.observers.length).toBe(0);
    expect(service.messageLoadCounts()).toEqual({});
    service.api.get.and.returnValue(of([]));
    void service.loadMessages('chat'); flushMicrotasks();
    expect(service.messageLoadCounts()).toEqual({});
  }));

  it('recovers cached placeholders in chunks of at most 100 without losing any requested ID', async () => {
    const service = harness(); useRealIngestion(service);
    service.messagesByConversation.set({ chat: Array.from({ length: 201 }, (_value, index) => ({ ...message(`old-${index}`), decryptError: true })) });
    service.api.post.and.callFake((_url: string, body: { messageIds: string[] }) => of({ messages: body.messageIds.map(id => envelope(id)), deletedMessages: [] }));
    await service.retryRecoveredHistory();
    const batches = (path: string) => service.api.post.calls.allArgs().filter((args: any[]) => args[0] === path)
      .map((args: any[]) => args[1].messageIds as string[]);
    const requests = batches('/messages/history-recovery');
    expect(batches('/messages/sync/ack')).toEqual(requests);
    expect(requests.map((ids: string[]) => ids.length)).toEqual([100, 100, 1]);
    expect(new Set(requests.flat()).size).toBe(201);
    expect(service.messagesByConversation().chat.every((item: any) => !item.decryptError)).toBeTrue();
    expect(service.deviceHistory.markHistoryReadable).toHaveBeenCalledTimes(1);
  });

  it('includes unresolved live envelopes and cache-only IDs after replaying the newly approved keyring', async () => {
    const service = harness(); useRealIngestion(service);
    service.decryptOwnRecipientPayload = async (_user: string, _alias: string, _device: string, recipients: any[]) => recipients[0].header === 'approved'
      ? { type: 'text', text: recipients[0].ciphertext } : null;
    service.pendingHistoryEnvelopes.set('live-pending', envelope('live-pending', 'chat', 'old-envelope'));
    service.messagesByConversation.set({ chat: [{ ...message('cache-only'), decryptError: true }] });
    service.api.post.and.callFake((_url: string, body: { messageIds: string[] }) => of({ messages: body.messageIds.map(id => envelope(id)), deletedMessages: [] }));
    await service.retryRecoveredHistory();
    expect(service.api.post.calls.first().args[1].messageIds.sort()).toEqual(['cache-only', 'live-pending']);
    expect(service.pendingHistoryEnvelopes.size).toBe(0);
    expect(service.deviceHistory.markHistoryReadable).toHaveBeenCalledTimes(1);
  });

  it('applies confirmed deletion tombstones but keeps unknown or omitted history IDs pending', async () => {
    const service = harness(); useRealIngestion(service); service.localAccountKey = () => null;
    service.messagesByConversation.set({ chat: [{ ...message('deleted'), decryptError: true }, { ...message('unknown'), decryptError: true }] });
    service.api.post.and.returnValue(of({ messages: [], deletedMessages: [
      { messageId: 'deleted', conversationId: 'chat' },
      { messageId: 'unknown', conversationId: 'foreign-conversation' },
      { messageId: 'not-requested', conversationId: 'chat' },
    ] }));
    await service.retryRecoveredHistory();
    expect(service.messagesByConversation().chat.map((item: any) => item.id)).toEqual(['unknown']);
    expect(service.removedHistoryMessageIds.has('unknown')).toBeFalse();
    expect(service.removedHistoryMessageIds.has('not-requested')).toBeFalse();
    expect(service.deviceHistory.markHistoryReadable).not.toHaveBeenCalled();
    expect(service.deviceHistory.markHistoryRecoveryIncomplete).toHaveBeenCalled();
  });

  it('discards a targeted recovery response after the authenticated account changes', async () => {
    const service = harness(); useRealIngestion(service);
    service.messagesByConversation.set({ chat: [{ ...message('old'), decryptError: true }] });
    const response = new Subject<any>(); service.api.post.and.returnValue(response);
    const recovery = service.retryRecoveredHistory();
    for (let index = 0; index < 20 && !service.api.post.calls.count(); index++) await Promise.resolve();
    expect(service.api.post).toHaveBeenCalledTimes(1);
    service.auth.session.set(session('bob'));
    response.next({ messages: [envelope('old')], deletedMessages: [] }); response.complete(); await recovery;
    expect(service.messagesByConversation().chat[0].decryptError).toBeTrue();
    expect(service.deviceHistory.markHistoryReadable).not.toHaveBeenCalled();
    expect(service.deviceHistory.markHistoryRecoveryIncomplete).not.toHaveBeenCalled();
  });

  it('cannot reinsert targeted envelopes when a conversation was cleared while the request was in flight', async () => {
    const service = harness(); useRealIngestion(service); service.localAccountKey = () => null;
    service.messagesByConversation.set({ chat: [{ ...message('old'), decryptError: true }] });
    const response = new Subject<any>(); service.api.post.and.returnValue(response);
    const recovery = service.retryRecoveredHistory();
    for (let index = 0; index < 20 && !service.api.post.calls.count(); index++) await Promise.resolve();
    service.applyChatCleared({ conversationId: 'chat' });
    response.next({ messages: [envelope('old')], deletedMessages: [] }); response.complete(); await recovery;
    expect(service.messagesByConversation().chat).toEqual([]);
    expect(service.pendingHistoryEnvelopes.size).toBe(0);
  });

  it('queues another imported keyring during recovery and acknowledges only the final pass', async () => {
    const service = harness(); const first = deferred();
    service.ingestMessageBatch.and.returnValues(first.promise, Promise.resolve());
    const recovery = service.retryRecoveredHistory();
    for (let index = 0; index < 5; index++) await Promise.resolve();
    expect(service.retryRecoveredHistory()).toBe(recovery);
    first.resolve(); await recovery;
    expect(service.ingestMessageBatch).toHaveBeenCalledTimes(2);
    expect(service.deviceHistory.markHistoryReadable).toHaveBeenCalledTimes(1);
  });

  it('does not let an older failed refresh override the next approved keyring recovery', async () => {
    const service = harness();
    let reject!: (reason?: unknown) => void;
    service.ingestMessageBatch.and.returnValues(new Promise<void>((_resolve, fail) => reject = fail), Promise.resolve());
    const recovery = service.retryRecoveredHistory();
    for (let index = 0; index < 5; index++) await Promise.resolve();
    service.retryRecoveredHistory();
    reject(new Error('An older refresh failed')); await recovery;
    expect(service.ingestMessageBatch).toHaveBeenCalledTimes(2);
    expect(service.deviceHistory.markHistoryReadable).toHaveBeenCalledTimes(1);
    expect(service.deviceHistory.markHistoryRecoveryIncomplete).not.toHaveBeenCalled();
  });

  it('forgets a deleted protected message and rejects a recovery snapshot taken before deletion', async () => {
    const service = harness(); const protectedMessage = { ...message(), decryptError: true };
    service.messagesByConversation.set({ chat: [protectedMessage] });
    const envelope = { id: protectedMessage.id, conversationId: 'chat' };
    service.pendingHistoryEnvelopes.set(protectedMessage.id, envelope);
    service.localAccountKey = () => null;
    service.applyMessageDeleted({ messageId: protectedMessage.id, conversationId: 'chat' });
    expect(service.pendingHistoryEnvelopes.size).toBe(0);
    expect(service.messagesByConversation().chat).toEqual([]);
    expect(await service.ingestMessage(envelope, false)).toBeTrue();
    service.upsertMessage(protectedMessage, { persist: false });
    expect(service.messagesByConversation().chat).toEqual([]);
    await service.retryRecoveredHistory();
    expect(service.deviceHistory.markHistoryReadable).toHaveBeenCalled();
  });

  it('discards a protected message that expires while its decryption is in progress', async () => {
    const service = harness(); const decrypting = deferred<any>();
    const envelope = { id: 'expiring', conversationId: 'chat', expiresAt: new Date(Date.now() + 30_000).toISOString(),
      senderUserId: 'peer', recipients: [{ userId: 'alice', deviceId: 'alice-browser', ciphertext: 'opaque' }] };
    service.decryptOwnRecipientPayload = () => decrypting.promise;
    service.pendingHistoryEnvelopes.set(envelope.id, envelope);
    const ingest = service.ingestMessage(envelope, false);
    envelope.expiresAt = new Date(0).toISOString();
    decrypting.resolve({ type: 'text', text: 'Expired while decrypting' });
    expect(await ingest).toBeTrue();
    expect(service.pendingHistoryEnvelopes.size).toBe(0);
    expect(service.messagesByConversation()).toEqual({});
  });

  it('forgets pending envelopes when a conversation is cleared without affecting another conversation', () => {
    const service = harness(); service.localAccountKey = () => null;
    const first = { id: 'one', conversationId: 'chat' }; const other = { id: 'two', conversationId: 'other' };
    service.pendingHistoryEnvelopes.set(first.id, first); service.pendingHistoryEnvelopes.set(other.id, other);
    service.messagesByConversation.set({ chat: [{ ...message(first.id), decryptError: true }] });
    service.applyChatCleared({ conversationId: 'chat' });
    expect([...service.pendingHistoryEnvelopes.keys()]).toEqual(['two']);
    expect(service.discardHistoryEnvelope(first)).toBeTrue();
    expect(service.discardHistoryEnvelope(other)).toBeFalse();
  });

  for (const action of ['clearConversation', 'deleteConversation']) {
    it(`forgets protected envelopes after ${action} succeeds over HTTP without any realtime event`, async () => {
      const service = harness(); service.localAccountKey = () => null;
      service.selectedConversationId.set(null);
      service.api = { post: () => of(null), delete: () => of(null) };
      service.conversations.set([{ id: 'chat' }, { id: 'other' }]);
      service.pendingHistoryEnvelopes.set('one', { id: 'one', conversationId: 'chat' });
      service.pendingHistoryEnvelopes.set('two', { id: 'two', conversationId: 'other' });
      await service[action]({ id: 'chat' }, 'me');
      expect([...service.pendingHistoryEnvelopes.keys()]).toEqual(['two']);
      expect(service.historyGeneration('chat')).toBe(1);
    });
  }

  it('opens a cached older page after bootstrap and requests only the unresolved, eligible copy', async () => {
    const service = harness();
    service.conversations.set([{ id: 'chat' }]);
    service.localAccountKeys = async () => ['alice'];
    service.localAccountKey = () => 'alice';
    service.purgeExpiredLocalMessages = async () => undefined;
    service.localHistoryCheckState.set('idle');
    service.messagesByConversation.set({ chat: [message('already')] });
    const pending = (id: string) => ({ ...message(id), decryptError: true, payload: { type: 'text' } });
    service.history = {
      conversationMessagesPage: async () => [
        pending('missing'), pending('already'), message('readable'),
        { ...pending('expired'), expiresAt: new Date(0).toISOString() },
        { ...pending('once'), deleteAfterRead: true }, pending('removed'),
      ],
      mergeArchiveMessages: async () => undefined,
    };
    service.removedHistoryMessageIds.add('removed');
    const lookup = jasmine.createSpy();
    service.accountArchive = { requestMissingCopy: lookup };
    await service.loadCachedMessages('chat', { before: '2026-10-02T00:00:00Z' });
    expect(lookup).toHaveBeenCalledOnceWith('alice', 'alice-browser', 'missing');
    service.applyImportedChatHistory({ userId: 'alice', deviceId: 'alice-browser', messages: [message('missing')] });
    expect(service.messagesByConversation().chat.find((row: any) => row.id === 'missing').decryptError).toBeFalse();
    service.privateChats = { isLocked: () => true };
    service.messagesByConversation.set({});
    await service.loadCachedMessages('chat');
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('does not return or persist a tombstoned message from a late cache read', async () => {
    const service = harness(); const deleted = message('deleted'); const readable = message('current');
    const cache = deferred<any[]>();
    service.localAccountKeys = async () => ['alice']; service.localAccountKey = () => 'alice';
    service.history = { conversationMessagesPage: () => cache.promise, mergeArchiveMessages: jasmine.createSpy('mergeArchiveMessages').and.resolveTo() };
    service.purgeExpiredLocalMessages = async () => undefined;
    const loading = service.loadCachedMessages('chat');
    for (let index = 0; index < 3; index++) await Promise.resolve();
    service.forgetHistoryMessage(deleted.id);
    cache.resolve([deleted, readable]);
    expect(await loading).toEqual([readable]);
    expect(service.history.mergeArchiveMessages).toHaveBeenCalledWith('alice', [readable], jasmine.any(Function));
    expect(service.messagesByConversation().chat).toEqual([readable]);
  });

  for (const action of ['applyChatCleared', 'removeConversationLocally']) {
    it(`rejects unknown IDs from a decrypting batch when ${action} removes its conversation`, async () => {
      const service = harness(); const decrypting = deferred<any>();
      const envelope = (id: string) => ({ id, conversationId: 'chat', senderUserId: 'peer',
        recipients: [{ userId: 'alice', deviceId: 'alice-browser', ciphertext: 'opaque' }] });
      service.localAccountKey = () => null; service.selectedConversationId.set(null);
      service.decryptOwnRecipientPayload = jasmine.createSpy('decrypt').and.returnValue(decrypting.promise);
      service.ingestMessageBatch = ChatService.prototype['ingestMessageBatch'].bind(service);
      const batch = service.ingestMessageBatch([envelope('one'), envelope('two')], false);
      expect(service.pendingHistoryEnvelopes.size).toBe(0);
      if (action === 'applyChatCleared') service.applyChatCleared({ conversationId: 'chat' });
      else await service.removeConversationLocally('chat');
      decrypting.resolve({ type: 'text', text: 'Obsolete payload' });
      expect(await batch).toBeTrue();
      expect(service.decryptOwnRecipientPayload).toHaveBeenCalledTimes(1);
      expect(service.pendingHistoryEnvelopes.size).toBe(0);
      expect(service.messagesByConversation().chat ?? []).toEqual([]);
    });
  }

  it('does not persist a conversation cache page that completes after that conversation was cleared', async () => {
    const service = harness(); const cache = deferred<any[]>();
    service.localAccountKeys = async () => ['alice']; service.localAccountKey = () => 'alice';
    service.history = { conversationMessagesPage: () => cache.promise, mergeArchiveMessages: jasmine.createSpy('mergeArchiveMessages').and.resolveTo(),
      removeConversationMessages: async () => undefined };
    const loading = service.loadCachedMessages('chat');
    for (let index = 0; index < 3; index++) await Promise.resolve();
    service.applyChatCleared({ conversationId: 'chat' });
    cache.resolve([message('previously-unknown')]);
    expect(await loading).toEqual([]);
    expect(service.history.mergeArchiveMessages).not.toHaveBeenCalled();
    expect(service.messagesByConversation().chat).toEqual([]);
  });

  it('does not keep an expired protected cache placeholder pending after the active history is readable', async () => {
    const service = harness();
    service.messagesByConversation.set({ older: [{ ...message(), decryptError: true, expiresAt: new Date(0).toISOString() }] });
    await service.retryRecoveredHistory();
    expect(service.deviceHistory.markHistoryReadable).toHaveBeenCalled();
    expect(service.deviceHistory.markHistoryRecoveryIncomplete).not.toHaveBeenCalled();
  });

  it('cannot acknowledge or load pages for an account switched during recovery', async () => {
    const service = harness(); const initial = deferred();
    service.ingestMessageBatch.and.returnValue(initial.promise);
    const recovery = service.retryRecoveredHistory();
    service.auth.session.set(session('bob'));
    initial.resolve(); await recovery;
    expect(service.ingestMessageBatch).toHaveBeenCalledTimes(1);
    expect(service.loadMessages).not.toHaveBeenCalled();
    expect(service.deviceHistory.markHistoryReadable).not.toHaveBeenCalled();
    expect(service.deviceHistory.markHistoryRecoveryIncomplete).not.toHaveBeenCalled();
  });

  it('keeps overlapping loads busy until both finish, including failure cleanup', async () => {
    const service = harness(); const first = deferred(); const second = deferred();
    const one = service.withMessageLoading('chat', () => first.promise);
    const two = service.withMessageLoading('chat', () => second.promise);
    expect(service.messageLoadCounts().chat).toBe(2);
    first.resolve(); await one;
    expect(service.messageLoadCounts().chat).toBe(1);
    second.resolve(); await two;
    expect(service.messageLoadCounts()).toEqual({});
    await expectAsync(service.withMessageLoading('chat', async () => { throw new Error('Offline'); })).toBeRejected();
    expect(service.messageLoadCounts()).toEqual({});
  });

  it('cannot clear a new session loading indicator when an old session operation finishes', async () => {
    const service = harness(); const old = deferred(); const fresh = deferred();
    const one = service.withMessageLoading('chat', () => old.promise);
    service.messageLoadGeneration += 1; service.messageLoadCounts.set({});
    const two = service.withMessageLoading('chat', () => fresh.promise);
    old.resolve(); await one;
    expect(service.messageLoadCounts().chat).toBe(1);
    fresh.resolve(); await two;
    expect(service.messageLoadCounts()).toEqual({});
  });

  it('opens cached and remote messages even while realtime connection is stalled', async () => {
    const service = harness(); const remote = deferred<any[]>();
    service.signalr = { joinConversation: () => new Promise<void>(() => {}) };
    service.persistSelectedConversationId = () => undefined;
    service.loadCachedMessages = jasmine.createSpy('cache').and.resolveTo([]);
    service.markConversationRead = async () => undefined;
    service.loadRemoteMessagesPage = jasmine.createSpy('remote').and.returnValue(remote.promise);
    service.loadMessages = ChatService.prototype.loadMessages.bind(service);
    service.rememberOpenScrollAnchor = () => undefined;
    service.refreshPresenceForConversations = async () => undefined;
    const selecting = service.selectConversation('chat');
    for (let index = 0; index < 5; index++) await Promise.resolve();
    expect(service.loadCachedMessages).toHaveBeenCalledWith('chat');
    expect(service.loadRemoteMessagesPage).toHaveBeenCalledWith('chat');
    expect(service.messageLoadCounts().chat).toBeGreaterThan(0);
    remote.resolve([]); await selecting;
    expect(service.messageLoadCounts()).toEqual({});
  });

  it('does not mark protected unreadable messages as read while the history is pending', async () => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    const service = harness();
    service.readReceiptSentIds = new Set();
    service.messagesByConversation.set({ chat: [
      { ...message('protected'), mine: false, decryptError: true, receipts: [] },
      { ...message('readable'), mine: false, receipts: [] },
    ] });
    service.signalr = { syncReadReceipts: jasmine.createSpy('readSync').and.resolveTo() };
    service.applyOptimisticReadState = jasmine.createSpy('optimistic');
    service.sendReceipt = jasmine.createSpy('receipt').and.resolveTo();
    await service.markConversationRead('chat');
    expect(service.signalr.syncReadReceipts.calls.first().args[1]).toEqual(['readable']);
    expect(service.sendReceipt).toHaveBeenCalledOnceWith('readable', 'Read');
  });
});
