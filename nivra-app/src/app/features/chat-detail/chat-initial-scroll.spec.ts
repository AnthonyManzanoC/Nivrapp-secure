import { fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { ChatDetailPage } from './chat-detail.page';

describe('opening a conversation at its newest messages',()=>{
  function page(){
    const instance=Object.create(ChatDetailPage.prototype) as any;
    Object.assign(instance,{destroyed:false,initialScrollTimers:[],initialScrollDoneForConversation:'',conversation:()=>({id:'current'}),chat:{initialScrollMessageId:()=> 'first-unread'},content:{scrollToBottom:jasmine.createSpy().and.resolveTo()}});
    return instance;
  }
  it('opens at the bottom while preserving the unread divider for reading older messages',fakeAsync(()=>{
    const p=page();p.scheduleInitialScroll('current');tick(1000);
    expect(p.content.scrollToBottom).toHaveBeenCalledWith(0);expect(p.initialUnreadMessageId).toBe('first-unread');expect(p.openingLatest).toBeFalse();
  }));
  it('stops repositioning immediately when the user starts reading older messages',fakeAsync(()=>{
    const p=page();p.scheduleInitialScroll('current');tick(0);const count=p.content.scrollToBottom.calls.count();
    p.stopInitialScroll();tick(1500);expect(p.content.scrollToBottom.calls.count()).toBe(count);expect(p.openingLatest).toBeFalse();
  }));
  it('does not scroll another conversation after a late render callback',fakeAsync(()=>{
    const p=page();p.scheduleInitialScroll('old');tick(1500);expect(p.content.scrollToBottom).not.toHaveBeenCalled();
  }));
  it('does not paginate older messages while positioning the initial view',async()=>{
    const p=page();p.openingLatest=true;p.chat.loadOlderMessages=jasmine.createSpy();
    const complete=jasmine.createSpy().and.resolveTo();await p.loadOlderMessages({target:{complete}});
    expect(p.chat.loadOlderMessages).not.toHaveBeenCalled();expect(complete).toHaveBeenCalled();
  });
});

describe('conversation position during layout changes', () => {
  function fixture() {
    let conversationId = 'current';
    const scrollElement = { scrollHeight: 1200, scrollTop: 800, clientHeight: 400 };
    const scrollToBottom = jasmine.createSpy('scrollToBottom').and.resolveTo();
    const loadOlderMessages = jasmine.createSpy('loadOlderMessages').and.resolveTo(false);
    const page = Object.create(ChatDetailPage.prototype) as any;
    Object.assign(page, {
      chat: { loadOlderMessages },
      content: { scrollToBottom, getScrollElement: async () => scrollElement },
      conversation: () => ({ id: conversationId }),
      followingLatest: true,
      initialScrollRequestId: 1,
      initialScrollTimers: [],
      messageScrollRequest: 0,
      openingLatest: false,
      threadFollowFrame: null,
      threadViewActive: true,
    });
    return { page, scrollElement, scrollToBottom, loadOlderMessages, switchChat: () => { conversationId = 'other'; } };
  }

  it('confirms only rows actually visible in an active chat', fakeAsync(() => {
    const { page, scrollElement } = fixture();
    const focus = spyOn(document, 'hasFocus').and.returnValue(false);
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    const timeline = document.createElement('div');
    for (const [id, top] of [['older', -40], ['current', 100]] as const) {
      const row = document.createElement('article');
      row.dataset['messageId'] = id;
      spyOn(row, 'getBoundingClientRect').and.returnValue(new DOMRect(0, top, 200, 50));
      timeline.append(row);
    }
    Object.assign(scrollElement, { getBoundingClientRect: () => new DOMRect(0, 80, 300, 400) });
    const markRead = jasmine.createSpy('markConversationRead').and.resolveTo();
    const clearUnread = jasmine.createSpy('clearConversationUnreadReminder').and.resolveTo();
    Object.assign(page, { threadReadFrame: null, threadTimelineElement: timeline,
      privateChats: { isLocked: () => false, appLock: { isContentLocked: () => false } },
      messages: () => [{ id: 'older' }, { id: 'current' }],
      chat: { isUnreadMessage: () => true, markConversationRead: markRead, clearConversationUnreadReminder: clearUnread } });
    page.scheduleVisibleRead();
    tick(17);
    expect(markRead).not.toHaveBeenCalled();
    expect(clearUnread).not.toHaveBeenCalled();
    focus.and.returnValue(true);
    page.scheduleVisibleRead();
    tick(17);
    expect(markRead).toHaveBeenCalledOnceWith('current', new Set(['current']));
    expect(clearUnread).toHaveBeenCalledOnceWith('current');
    page.scheduleVisibleRead();
    tick(17);
    expect(clearUnread).toHaveBeenCalledTimes(1);
  }));

  it('keeps the latest message visible when new rows or a smaller viewport change the layout', fakeAsync(() => {
    const { page, scrollElement, scrollToBottom } = fixture();
    scrollElement.scrollHeight += 100;
    scrollElement.clientHeight -= 100;
    page.followLatestAfterLayout();
    page.followLatestAfterLayout();
    tick(17);
    expect(scrollToBottom).toHaveBeenCalledOnceWith(0);
  }));

  it('leaves the reading position alone after scrolling back into the history', fakeAsync(() => {
    const { page, scrollElement, scrollToBottom } = fixture();
    scrollElement.scrollTop = 420;
    page.onThreadScroll();
    flushMicrotasks();
    page.followLatestAfterLayout();
    tick(17);
    expect(page.showScrollToLatest).toBeTrue();
    expect(scrollToBottom).not.toHaveBeenCalled();
  }));

  it('discards a layout callback when the user opens another chat', fakeAsync(() => {
    const { page, scrollToBottom, switchChat } = fixture();
    page.followLatestAfterLayout();
    switchChat();
    tick(17);
    expect(scrollToBottom).not.toHaveBeenCalled();
  }));

  it('lets the user retry history after a network failure', async () => {
    const { page, loadOlderMessages } = fixture();
    loadOlderMessages.and.rejectWith(new Error('offline'));
    await page.loadOlderMessages();
    expect(page.olderHistoryError).toBeTrue();
    expect(page.loadingOlderHistory).toBeFalse();
    loadOlderMessages.and.resolveTo(false);
    await page.loadOlderMessages();
    expect(page.olderHistoryError).toBeFalse();
    expect(loadOlderMessages).toHaveBeenCalledTimes(2);
  });
});
