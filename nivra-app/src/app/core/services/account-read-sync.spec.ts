import { signal } from '@angular/core';
import { of } from 'rxjs';
import { ChatMessageVm } from '../models/nivra.models';
import { ChatService } from './chat.service';

describe('account read synchronization', () => {
  const at = '2026-12-14T10:00:00Z';
  const message: ChatMessageVm = {
    id: 'first', conversationId: 'chat', at, mine: false, senderUserId: 'peer',
    payload: { type: 'text', text: 'Hola' }, receipts: [],
  };
  const conversation = { id: 'chat' };
  const event = { conversationId: 'chat', userId: 'alice', sourceDeviceId: 'phone', messageIds: ['first'], at };

  function harness(messages: ChatMessageVm[] = []) {
    const service: any = Object.create(ChatService.prototype);
    const session = signal({ user: { id: 'alice', privacySettings: { readReceipts: false } }, device: { id: 'desktop' } });
    Object.assign(service, {
      auth: { session, sessionGeneration: () => 1 },
      privateChats: { isLocked: () => false },
      conversations: signal([conversation]),
      localAccountKey: () => null,
      messagesByConversation: signal({ chat: messages }),
      pendingHistoryEnvelopes: new Map(),
      readReceiptSentIds: new Set(),
      accountReadEvidence: new Map(),
      pendingPublicReceipts: new Map(),
      persistLocalMessage: jasmine.createSpy('persistLocalMessage'),
      touchConversationFromMessage: jasmine.createSpy('touchConversation'),
      scheduleMessageExpiry: jasmine.createSpy('scheduleMessageExpiry'),
      applyPendingReactions: (item: ChatMessageVm) => item,
      signalr: { syncReadReceipts: jasmine.createSpy('syncReadReceipts').and.resolveTo() },
      sendReceipt: jasmine.createSpy('sendReceipt').and.resolveTo(),
      api: { post: jasmine.createSpy('post').and.returnValue(of([{ messageId: 'first', conversationId: 'chat', readAt: at }])) },
      captureSendContext: () => ({}),
      isSendContextCurrent: () => true,
      chatReadTimeoutMs: () => 10_000,
    });
    return { service, session };
  }

  it('keeps a read revision received before a new conversation is listed and ignores older reminders', () => {
    const { service } = harness();
    service.conversations.set([]);
    service.readConversationFlag = () => new Set();
    const cleared = { markedUnread: false, revision: 4 };
    service.applyConversationInboxEvent({ ...event, state: cleared });
    service.applyConversationInboxEvent({ ...event, state: { markedUnread: true, revision: 3 } });
    const [row] = service.applyLocalConversationState([{ ...conversation, type: 'Direct', participants: [],
      inboxState: { markedUnread: true, revision: 2 } }]);
    expect(row.inboxState).toEqual(cleared);
    expect(service.pendingInboxStates.size).toBe(0);
  });
  it('does not carry early inbox reminders into another account', () => {
    const { service, session } = harness();
    service.conversations.set([]);
    service.readConversationFlag = () => new Set();
    service.applyConversationInboxEvent({ ...event, state: { markedUnread: true, revision: 4 } });
    session.set({ ...session(), user: { ...session().user, id: 'other' } });
    const [row] = service.applyLocalConversationState([{ ...conversation, type: 'Direct', participants: [] }]);
    expect(row.inboxState).toBeUndefined();
  });

  it('applies a late mark-read event by exact ID before decrypt without undoing a newer reminder', () => {
    const { service } = harness();
    const newer = { markedUnread: true, revision: 3 };
    const earlier = { ...event, state: { markedUnread: false, revision: 2 }, markedRead: true,
      read: { messageIds: ['first'], at } };
    service.applyConversationInboxEvent({ ...event, state: newer });
    service.applyConversationInboxEvent({ ...earlier, userId: 'stranger' });
    expect(service.accountReadEvidence.size).toBe(0);
    service.applyConversationInboxEvent(earlier);
    service.upsertMessage(message);
    service.upsertMessage({ ...message, id: 'concurrent' });
    const rows: ChatMessageVm[] = service.messagesByConversation().chat;
    expect(service.isUnreadMessage(rows.find(row => row.id === 'first'))).toBeFalse();
    expect(service.isUnreadMessage(rows.find(row => row.id === 'concurrent'))).toBeTrue();
    expect(service.conversations()[0].inboxState).toEqual(newer);
    expect(service.api.post).not.toHaveBeenCalled();
  });

  it('reconciles older servers even after the chat index already applied the same inbox revision', async () => {
    const { service } = harness([message]);
    const state = { markedUnread: false, revision: 6 };
    service.applyConversationInboxState('chat', state);
    service.applyConversationInboxEvent({ ...event, state, markedRead: true });
    await Promise.resolve();
    expect(service.api.post).toHaveBeenCalledOnceWith('/messages/sync/read-state', { messageIds: ['first'] });
    expect(service.hasUnreadConversation(service.conversations()[0])).toBeFalse();
  });

  it('uses private evidence from the HTTP reply immediately and never persists it as reminder metadata', async () => {
    const { service } = harness([{ ...message, deleteAfterRead: true }]);
    const state = { revision: 1, markedUnread: false };
    service.api.put = jasmine.createSpy().and.returnValue(of({ ...state, read: { messageIds: ['first'], at } }));
    await service.setConversationUnread('chat', false);
    expect(service.hasUnreadConversation(service.conversations()[0])).toBeFalse();
    expect(service.conversations()[0].inboxState).toEqual(state);
    expect(service.isViewOnceOpened(service.messagesByConversation().chat[0])).toBeFalse();
    expect(service.api.post).not.toHaveBeenCalled();
    expect(service.sendReceipt).not.toHaveBeenCalled();
  });

  it('keeps pending history out of the unread badge and preserves the sibling receipt through recovery', () => {
    const { service } = harness([{ ...message, decryptError: true }]);
    expect(service.hasUnreadConversation(conversation)).toBeFalse();
    service.applyReadSync(event);
    expect(service.messagesByConversation().chat[0].decryptError).toBeTrue();
    expect(service.persistLocalMessage).toHaveBeenCalledTimes(1);
    service.upsertMessage(message);
    expect(service.messagesByConversation().chat[0].payload).toBe(message.payload);
    expect(service.hasUnreadConversation(conversation)).toBeFalse();
  });

  it('keeps public Visto when the receipt arrives before the sender message and a delivery event arrives later', () => {
    const { service } = harness();
    const receipt = { messageId: message.id, userId: 'peer', deviceId: 'peer-phone', at };
    service.applyReceipt({ ...receipt, kind: 'Read' });
    service.upsertMessage({ ...message, mine: true, senderUserId: 'alice', status: 'enviado' }, { persist: false });
    service.applyReceipt({ ...receipt, kind: 'Delivered', at: '2026-12-14T10:05:00Z' });
    expect(service.messagesByConversation().chat[0].status).toBe('visto');
    expect(service.messagesByConversation().chat[0].receipts[0].readAt).toBe(at);
    expect(service.pendingPublicReceipts.size).toBe(0);
  });
  it('accepts newer receipt evidence from another device without restoring a stale body or losing Visto on a late send', () => {
    const mine = { ...message, mine: true, senderUserId: 'alice', status: 'enviado' };
    const { service } = harness([mine]);
    const peer = { userId: 'peer', deviceId: 'phone', readAt: at };
    service.upsertMessage({ ...mine, payload: { type: 'text', text: 'Copia antigua' }, receipts: [peer] }, { persist: false });
    expect(service.messagesByConversation().chat[0].payload).toBe(mine.payload);
    expect(service.messagesByConversation().chat[0].status).toBe('visto');
    expect(service.persistLocalMessage).toHaveBeenCalledTimes(1);
    service.upsertMessage({ ...mine, receipts: [{ userId: 'peer', deviceId: 'phone', deliveredAt: at }] });
    expect(service.messagesByConversation().chat[0].status).toBe('visto');
    expect(service.messagesByConversation().chat[0].receipts[0].readAt).toBe(at);
  });

  it('never restores a consumed one-view payload when a late network response brings new receipts', () => {
    const opened = { ...message, status: 'abierto', mine: true, senderUserId: 'alice', payload: { type: 'view-once-opened' } };
    const { service } = harness([opened]);
    service.upsertMessage({ ...message, mine: true, senderUserId: 'alice', deleteAfterRead: true,
      receipts: [{ userId: 'peer', deviceId: 'phone', deliveredAt: at }] });
    expect(service.messagesByConversation().chat[0].payload).toBe(opened.payload);
    expect(service.messagesByConversation().chat[0].status).toBe('abierto');
  });

  it('keeps an edit and ignores self-device read receipts as proof of delivery to a contact', () => {
    const mine = { ...message, mine: true, senderUserId: 'alice', status: 'enviado' };
    const { service } = harness();
    service.upsertMessage({ ...mine, receipts: [{ userId: 'alice', deviceId: 'other', readAt: at }] });
    expect(service.messagesByConversation().chat[0].status).toBe('enviado');
    service.upsertMessage({ ...mine, status: 'editado', payload: { type: 'text', text: 'Editado' } });
    service.upsertMessage(mine);
    expect(service.messagesByConversation().chat[0].payload.text).toBe('Editado');
  });

  it('applies read evidence arriving first so a delayed cached message does not revive the dot', () => {
    const { service } = harness();
    service.applyReadSync(event);
    service.upsertMessage(message, { persist: false });
    expect(service.messagesByConversation().chat[0].receipts[0].readAt).toBe(at);
    expect(service.hasUnreadConversation(conversation)).toBeFalse();
    expect(service.persistLocalMessage).toHaveBeenCalledTimes(1);
  });

  it('updates only the exact message on the same account and leaves a seen one-view card unopened', () => {
    const oneView = { ...message, id: 'one-view', deleteAfterRead: true };
    const { service } = harness([message, oneView]);
    service.applyReadSync({ ...event, userId: 'stranger' });
    service.applyReadSync({ ...event, conversationId: 'other' });
    expect(service.persistLocalMessage).not.toHaveBeenCalled();
    service.applyReadSync({ ...event, messageIds: ['one-view'] });
    const [first, seenCard] = service.messagesByConversation().chat;
    expect(service.isUnreadMessage(first)).toBeTrue();
    expect(service.isUnreadMessage(seenCard)).toBeFalse();
    expect(service.isViewOnceOpened(seenCard)).toBeFalse();
    expect(seenCard.payload).toBe(oneView.payload);
  });

  it('publishes visible one-view card evidence only within the account even with public read receipts on', async () => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    const oneView = { ...message, id: 'one-view', deleteAfterRead: true };
    const { service, session } = harness([message, oneView]);
    session.update(current => ({ ...current, user: { ...current.user, privacySettings: { readReceipts: true } } }));
    await service.markConversationRead('chat', new Set([oneView.id]));
    expect(service.signalr.syncReadReceipts).toHaveBeenCalledOnceWith('chat', [oneView.id], { openedMessageIds: [] });
    expect(service.sendReceipt).not.toHaveBeenCalled();
    expect(service.isViewOnceOpened(service.messagesByConversation().chat[1])).toBeFalse();
    expect(service.isUnreadMessage(service.messagesByConversation().chat[1])).toBeFalse();
  });

  it('reconciles a read that happened offline against the server by exact cached message id', async () => {
    const { service } = harness([message, { ...message, id: 'other-unread' }]);
    await service.refreshAccountReadState();
    expect(service.api.post).toHaveBeenCalledOnceWith('/messages/sync/read-state', { messageIds: ['first', 'other-unread'] });
    expect(service.isUnreadMessage(service.messagesByConversation().chat[0])).toBeFalse();
    expect(service.isUnreadMessage(service.messagesByConversation().chat[1])).toBeTrue();
  });

  it('includes pending history in a scoped receipt reconciliation even while its badge is hidden', async () => {
    const { service } = harness([{ ...message, decryptError: true }]);
    service.messagesByConversation.update((timeline: Record<string, ChatMessageVm[]>) =>
      ({ ...timeline, other: [{ ...message, id: 'other-unread', conversationId: 'other' }] }));
    await service.refreshAccountReadState('chat');
    expect(service.api.post).toHaveBeenCalledOnceWith('/messages/sync/read-state', { messageIds: ['first'] });
    expect(service.isUnreadMessage(service.messagesByConversation().other[0])).toBeTrue();
    expect(service.isUnreadMessage(service.messagesByConversation().chat[0])).toBeFalse();
    expect(service.messagesByConversation().chat[0].receipts[0].readAt).toBe(at);
    expect(service.messagesByConversation().chat[0].receipts[0].deliveredAt).toBeNull();
  });

  it('reads only the displayed message and syncs it within the account while public read receipts are off', async () => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    const { service } = harness([message, { ...message, id: 'offscreen' }, { ...message, id: 'unreadable', decryptError: true }]);
    await service.markConversationRead('chat', new Set(['first', 'unreadable']));
    expect(service.signalr.syncReadReceipts).toHaveBeenCalledOnceWith('chat', ['first'], { openedMessageIds: [] });
    expect(service.sendReceipt).not.toHaveBeenCalled();
    expect(service.isUnreadMessage(service.messagesByConversation().chat[0])).toBeFalse();
    expect(service.isUnreadMessage(service.messagesByConversation().chat[1])).toBeTrue();
    expect(service.isUnreadMessage(service.messagesByConversation().chat[2])).toBeFalse();
    expect(service.messagesByConversation().chat[2].receipts).toEqual([]);
  });
});
