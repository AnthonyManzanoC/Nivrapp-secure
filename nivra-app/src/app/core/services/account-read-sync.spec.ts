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
      messagesByConversation: signal({ chat: messages }),
      pendingHistoryEnvelopes: new Map(),
      readReceiptSentIds: new Set(),
      accountReadEvidence: new Map(),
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

  it('persists and clears the green dot immediately on an unreadable row read on a sibling device', () => {
    const { service } = harness([{ ...message, decryptError: true }]);
    expect(service.hasUnreadConversation(conversation)).toBeTrue();
    service.applyReadSync(event);
    expect(service.hasUnreadConversation(conversation)).toBeFalse();
    expect(service.messagesByConversation().chat[0].decryptError).toBeTrue();
    expect(service.persistLocalMessage).toHaveBeenCalledTimes(1);
  });

  it('applies read evidence arriving first so a delayed cached message does not revive the dot', () => {
    const { service } = harness();
    service.applyReadSync(event);
    service.upsertMessage(message, { persist: false });
    expect(service.messagesByConversation().chat[0].receipts[0].readAt).toBe(at);
    expect(service.hasUnreadConversation(conversation)).toBeFalse();
    expect(service.persistLocalMessage).toHaveBeenCalledTimes(1);
  });

  it('does not confuse other accounts, conversations, unread messages, or unread one-view content', () => {
    const { service } = harness([message, { ...message, id: 'one-view', deleteAfterRead: true }]);
    service.applyReadSync({ ...event, userId: 'stranger' });
    service.applyReadSync({ ...event, conversationId: 'other' });
    service.applyReadSync({ ...event, messageIds: ['one-view'] });
    expect(service.messagesByConversation().chat.every((row: ChatMessageVm) => service.isUnreadMessage(row))).toBeTrue();
    expect(service.persistLocalMessage).not.toHaveBeenCalled();
  });

  it('reconciles a read that happened offline against the server by exact cached message id', async () => {
    const { service } = harness([message, { ...message, id: 'other-unread' }]);
    await service.refreshAccountReadState();
    expect(service.api.post).toHaveBeenCalledOnceWith('/messages/sync/read-state', { messageIds: ['first', 'other-unread'] });
    expect(service.isUnreadMessage(service.messagesByConversation().chat[0])).toBeFalse();
    expect(service.isUnreadMessage(service.messagesByConversation().chat[1])).toBeTrue();
  });

  it('reads only the displayed message and syncs it within the account while public read receipts are off', async () => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    const { service } = harness([message, { ...message, id: 'offscreen' }, { ...message, id: 'unreadable', decryptError: true }]);
    await service.markConversationRead('chat', new Set(['first', 'unreadable']));
    expect(service.signalr.syncReadReceipts).toHaveBeenCalledOnceWith('chat', ['first'], { openedMessageIds: [] });
    expect(service.sendReceipt).not.toHaveBeenCalled();
    expect(service.isUnreadMessage(service.messagesByConversation().chat[0])).toBeFalse();
    expect(service.isUnreadMessage(service.messagesByConversation().chat[1])).toBeTrue();
    expect(service.isUnreadMessage(service.messagesByConversation().chat[2])).toBeTrue();
  });
});
