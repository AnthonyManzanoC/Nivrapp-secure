import { signal } from '@angular/core';
import { fakeAsync, tick, flushMicrotasks } from '@angular/core/testing';
import { ChatDetailPage } from './chat-detail.page';
import { ChatService } from '../../core/services/chat.service';
import { TextOutboxService } from '../../core/services/text-outbox.service';
import { threadHistoryForDevice } from './chat-thread.helpers';

describe('Nonblocking durable text composer', () => {
  function harness() {
    const page: any = Object.create(ChatDetailPage.prototype);
    const session = signal<any>({ user: { id: 'a' }, device: { id: 'phone-a' } });
    const confirmed = signal<any[]>([]), pending = signal<any[]>([]), locked = signal(false);
    const enqueue = jasmine.createSpy().and.callFake(async (conversation: any, text: string) => {
      const clientMessageId = crypto.randomUUID();
      const row = { id: 'local-' + clientMessageId, clientMessageId, conversationId: conversation.id,
        senderUserId: session().user.id, senderDeviceId: session().device.id, mine: true, status: 'sending',
        at: new Date().toISOString(), payload: { type: 'text', text: text.trim() } };
      pending.update(rows => [...rows, row]); return row;
    });
    Object.assign(page, { auth: { session }, conversation: () => ({ id: 'chat', participants: [] }),
      chat: { selectedMessages: confirmed, sendTyping: jasmine.createSpy().and.resolveTo() },
      threadHistory: () => threadHistoryForDevice(confirmed(), session().device.createdAt),
      textOutbox: { enqueue, forConversation: () => pending(), retry: jasmine.createSpy().and.resolveTo(), discard: jasmine.createSpy().and.resolveTo(),
        isRetiring: TextOutboxService.prototype.isRetiring, failureMessage: () => 'Caducado' },
      privateChatLocked: locked, composerGeneration: 0, destroyed: false, sending: false, textSaving: false, textQueueError: '', draft: ' Hola ', attachmentError: '',
      recoveringTextIds: new Set<string>(),
      canSendMessages: () => true, isBlocked: () => false, currentPolicy: () => ({ ttlSeconds: null }),
      scrollBottom: jasmine.createSpy(), tr: (_key: string, fallback: string) => fallback,
    });
    return { page, session, confirmed, pending, locked, enqueue };
  }
  it('accepts a second message while the first remains pending on the network', async () => {
    const h = harness(); await h.page.send();
    expect(h.page.draft).toBe(''); expect(h.page.sending).toBeFalse();
    h.page.draft = 'Dos'; await h.page.send();
    expect(h.page.displayedMessages().map((row: any) => row.payload.text)).toEqual(['Hola', 'Dos']);
    expect(h.enqueue).toHaveBeenCalledTimes(2);
    for (const row of h.pending()) expect(h.page.deliveryState(row)).toBe('pending');
  });
  it('preserves the draft if durable storage fails', async () => {
    const h = harness(); h.enqueue.and.rejectWith(new Error('Storage unavailable'));
    await h.page.send(); expect(h.page.draft).toBe(' Hola '); expect(h.page.sending).toBeFalse();
    expect(h.page.textQueueError).toBe('Storage unavailable');
  });
  it('applies a one-message override and returns to the saved account duration after enqueue', async () => {
    const h = harness();
    delete h.page.currentPolicy;
    h.session.update(session => ({ ...session, user: { ...session.user, privacySettings: { defaultMessageTtlSeconds: 86400 } } }));
    h.page.ttlSeconds = 0;
    h.page.deleteAfterRead = true;
    h.page.policyPanelOpen = true;
    h.enqueue.and.rejectWith(new Error('Storage unavailable'));
    await h.page.send();
    expect(h.page.deleteAfterRead).toBeTrue();
    expect(h.page.ttlSeconds).toBe(0);
    h.enqueue.and.resolveTo(undefined);
    await h.page.send();
    expect(h.enqueue.calls.mostRecent().args.at(2)).toEqual(jasmine.objectContaining({ ttlSeconds: null, deleteAfterRead: true }));
    expect(h.page.policyPanelOpen).toBeFalse();
    h.page.draft = 'Siguiente';
    await h.page.send();
    expect(h.enqueue.calls.mostRecent().args.at(2)).toEqual(jasmine.objectContaining({ ttlSeconds: 86400, deleteAfterRead: false }));
  });
  it('rejects a single-view document before uploading it or opening an identity session', async () => {
    const service = Object.create(ChatService.prototype) as ChatService;
    await expectAsync(service.sendFile({ id: 'chat' } as any, new File(['doc'], 'notes.pdf', { type: 'application/pdf' }),
      { policy: { deleteAfterRead: true } })).toBeRejectedWithError(/Ver una vez/);
  });
  it('does not overwrite a newly typed draft when local storage finishes', async () => {
    const h = harness(); let done!: () => void;
    h.enqueue.and.returnValue(new Promise<void>(resolve => done = resolve));
    const sending = h.page.send(); h.page.draft = 'Nuevo texto'; done(); await sending;
    expect(h.page.draft).toBe('Nuevo texto');
  });
  it('allows durable text sends during an attachment upload without changing its busy or error state', async () => {
    const h = harness(); h.page.sending = true; h.page.attachmentError = 'Attachment status';
    await h.page.send();
    expect(h.enqueue).toHaveBeenCalledTimes(1); expect(h.page.sending).toBeTrue();
    expect(h.page.attachmentError).toBe('Attachment status'); expect(h.page.textSaving).toBeFalse();
  });
  it('deduplicates realtime confirmation and hides another account or locked previews', async () => {
    const h = harness(); await h.page.send(); const row = h.pending()[0];
    h.confirmed.set([{ ...row, id: 'server', status: 'enviado' }]);
    expect(h.page.displayedMessages().map((value: any) => value.id)).toEqual(['server']);
    h.confirmed.set([]); h.locked.set(true); expect(h.page.displayedMessages()).toEqual([]);
    h.locked.set(false); h.session.set({ user: { id: 'b' }, device: { id: 'phone-b' } });
    expect(h.page.displayedMessages()).toEqual([]);
  });
  it('retains failed messages for retry without preventing another durable send', async () => {
    const h = harness(); await h.page.send(); h.pending.update(rows => rows.map(row => ({ ...row, blocked: true })));
    expect(h.page.failedTextAttempt()?.text).toBe('Hola');
    h.page.draft = 'Siguiente'; await h.page.send(); expect(h.enqueue).toHaveBeenCalledTimes(2);
    await h.page.retryFailedText(); expect(h.page.textOutbox.retry).toHaveBeenCalledWith(h.pending()[0].id);
  });
  it('serializes retry and discard for one message without freezing new sends', async () => {
    const h = harness(); await h.page.send();
    h.pending.update(rows => rows.map(row => ({ ...row, blocked: true })));
    let finish!: () => void;
    h.page.textOutbox.retry.and.returnValue(new Promise<void>(resolve => finish = resolve));
    const retry = h.page.retryFailedText();
    await h.page.retryFailedText(); await h.page.discardFailedText();
    expect(h.page.textOutbox.retry).toHaveBeenCalledTimes(1);
    expect(h.page.textOutbox.discard).not.toHaveBeenCalled();
    h.page.draft = 'Siguiente'; await h.page.send();
    expect(h.enqueue).toHaveBeenCalledTimes(2);
    finish(); await retry;
    expect(h.page.recoveringTextIds.size).toBe(0);
  });
  it('ignores a late discard failure after switching accounts and releases the recovery guard', async () => {
    const h = harness(); await h.page.send();
    h.pending.update(rows => rows.map(row => ({ ...row, blocked: true })));
    let fail!: (error: Error) => void;
    h.page.textOutbox.discard.and.returnValue(new Promise<void>((_, reject) => fail = reject));
    const discard = h.page.discardFailedText();
    await h.page.retryFailedText();
    expect(h.page.textOutbox.retry).not.toHaveBeenCalled();
    h.session.set({ user: { id: 'b' }, device: { id: 'phone-b' } });
    h.page.textQueueError = 'Otro aviso';
    fail(new Error('Error anterior')); await discard;
    expect(h.page.textQueueError).toBe('Otro aviso');
    expect(h.page.recoveringTextIds.size).toBe(0);
  });
  it('hides expired text and its resend actions while keeping the draft available', async () => {
    const h = harness(); await h.page.send();
    h.pending.update(rows => rows.map(row => ({ ...row, blocked: true, expiresAt: new Date(Date.now() - 1000).toISOString() })));
    h.page.draft = 'Siguiente';
    expect(h.page.displayedMessages()).toEqual([]);
    expect(h.page.failedTextAttempt()).toBeNull();
    expect(h.page.pendingTextStatus()).toBe('Caducado');
    await h.page.retryFailedText();
    expect(h.page.textOutbox.retry).not.toHaveBeenCalled();
    expect(h.page.draft).toBe('Siguiente');
  });
  it('closes the chat view through the menu without deleting chat data or pending sends', async () => {
    const h = harness(); h.page.chatMenuOpen = true;
    h.page.router = { navigateByUrl: jasmine.createSpy().and.resolveTo(true) };
    h.page.cancelSelection = jasmine.createSpy();
    await h.page.closeConversationView();
    expect(h.page.chatMenuOpen).toBeFalse();
    expect(h.page.router.navigateByUrl).toHaveBeenCalledWith('/app/chats');
    expect(h.page.textOutbox.discard).not.toHaveBeenCalled();
  });
  it('uses the slow-network deadline for queued identity preparation and never posts after its late completion', fakeAsync(() => {
    const service: any = Object.create(ChatService.prototype);
    let finish!: (value: unknown) => void; let error: Error | null = null;
    service.auth = { session: () => ({ user: { id: 'a' }, device: { id: 'phone' } }),
      ensureDeviceIdentity: () => new Promise(resolve => finish = resolve) };
    service.assertPrivateChatUnlocked = () => undefined;
    service.network = { readTimeoutMs: () => 60000 };
    service.api = { post: jasmine.createSpy() };
    void service.sendPayload({ id: 'chat' }, { type: 'text', text: 'Queued' }, 'Text', null, { queueManaged: true })
      .catch((failure: Error) => error = failure);
    tick(30001); flushMicrotasks(); expect(error).toBeNull();
    tick(30000); flushMicrotasks(); expect((error as Error | null)?.name).toBe('TimeoutError');
    finish({ userId: 'a', deviceId: 'phone' }); flushMicrotasks();
    expect(service.api.post).not.toHaveBeenCalled();
  }));
});

describe('chat menu disposal',()=>{
 it('waits until the actual menu has left the screen before navigating',async()=>{
  const page:any=Object.create(ChatDetailPage.prototype);let finish!:(value:boolean)=>void;
  page.chatOptions={dismiss:()=>new Promise<boolean>(resolve=>finish=resolve)};page.chatMenuOpen=true;
  page.cancelSelection=jasmine.createSpy();page.router={navigateByUrl:jasmine.createSpy().and.resolveTo(true)};
  const closing=page.closeConversationView();expect(page.router.navigateByUrl).not.toHaveBeenCalled();
  finish(true);await closing;expect(page.router.navigateByUrl).toHaveBeenCalledOnceWith('/app/chats');
 });
});
