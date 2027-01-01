import { signal } from '@angular/core';
import { fakeAsync, tick } from '@angular/core/testing';
import { of, Subject, throwError } from 'rxjs';
import { AccountHistoryEnvelope, AccountHistoryUnsupportedMessage, openAccountHistory, sealAccountHistory } from '../utils/account-history-sync';
import { createAccountIdentity } from '../utils/account-identity';
import { AccountHistorySyncService } from './account-history-sync.service';
import { HistoryArchiveService, ImportedChatHistory } from './history-archive.service';

describe('automatic account history recovery boundaries',()=>{
  let service:any,session:any,generation:any,lockCycle:any,history:any,identity:any,archive:any,api:any;
  const message:any={id:'msg_history',clientMessageId:'client_history',conversationId:'con_history',senderUserId:'alice',senderDeviceId:'apk1',at:'2026-11-15T10:00:00.000Z',mine:true,payload:{type:'text',text:'Privado'}};
  beforeEach(()=>{
    session=signal({user:{id:'alice'},device:{id:'web'}});generation=signal(1);lockCycle=signal(0);
    history={messageWriteGuard:()=>()=>true,readRatchetState:jasmine.createSpy().and.resolveTo(null),commitRatchetState:jasmine.createSpy().and.resolveTo(1),accountKeysForUser:async()=>[],conversations:jasmine.createSpy().and.resolveTo([]),conversationMessagesPage:jasmine.createSpy().and.resolveTo([])};
    identity={historyRoot:async()=>'root',openHistory:jasmine.createSpy().and.resolveTo(message),sealHistory:jasmine.createSpy().and.resolveTo({messageId:message.id})};
    archive={importMessages:jasmine.createSpy().and.resolveTo()};
    api={get:jasmine.createSpy().and.returnValue(of({messages:[{messageId:message.id}],next:'9007199254740993',hasMore:false})),post:jasmine.createSpy().and.returnValue(of({accepted:[message.id]}))};
    service=Object.assign(Object.create(AccountHistorySyncService.prototype),{auth:{session,sessionGeneration:generation},lock:{isContentLocked:()=>false,lockCycle},identity,archive,history,api,network:{readTimeoutMs:()=>30_000},
      running:null,scope:'alice-web',scans:[],scanPrepared:true,scanAt:Date.now(),queued:new Map(),unconfirmedUploads:new Map(),uploaded:new Set(),retryAt:0,nextRestoreAt:0,restoreComplete:false,remoteRestoreRequested:false,recentRemoteIds:new Set<string>(),retriedRemoteIds:new Set<string>(),lastMissingLookup:new Map(),remoteRestoreTimer:null,lastRestoreAt:0,state:signal('idle')});
  });
  it('queues new readable rows after a completed scan, without echoing receipts or leaking across sessions', async () => {
    const wake = spyOn(service, 'pump').and.resolveTo();
    service.syncScope();
    service.scanPrepared = true;
    service.scans = [{ account:'alice', conversation: message.conversationId, complete:true }];
    const read = { ...message, receipts: [{ userId:'alice', deviceId:'phone', readAt:message.at }] };
    const store = (row: any, accountKey = 'alice') => service.onMessagesStored({ accountKey, messages:[row] });
    store(message, 'alice2:phone');
    store({ ...message, decryptError: true });
    store({ ...message, payload: { type: 'system', text: 'Paquete no disponible' } });
    store({ ...message, deleteAfterRead: true });
    expect(wake).not.toHaveBeenCalled();
    store(message);
    store(read);
    expect(wake).toHaveBeenCalledTimes(1);
    await service.capture();
    expect(identity.sealHistory).toHaveBeenCalledOnceWith(message);
    store(read);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(service.queued.size).toBe(0);
    generation.set(2);
    session.set({user:{id:'bob'}, device:{id:'phone'}});
    store(message);
    expect(wake).toHaveBeenCalledTimes(1);
    const bob = {...message, senderUserId:'bob'};
    store(bob, 'bob:phone');
    expect(wake).toHaveBeenCalledTimes(2);
    expect([...service.queued.values()]).toEqual([bob]);
  });

  it('recovers a missing copy behind the saved cursor without another device online or replaying the whole archive', async () => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    service.syncScope();
    service.scanPrepared = true;
    service.restoreLatestOnWake = false; // ordinary targeted lookup while connected
    service.scanAt = Date.now();
    history.readRatchetState.and.resolveTo({ revision: 3, state: { v:1, root:'root', cursor:'801' } });
    api.get.and.returnValue(of({messages:[], recent:[{messageId:message.id}], next:'801',hasMore:false}));
    service.requestMissingCopy('other','web','private');
    service.requestMissingCopy('alice','phone','elsewhere');
    service.requestMissingCopy('alice','web',message.id);
    service.requestMissingCopy('alice','web',message.id);
    await service.pump();
    expect(api.get).toHaveBeenCalledOnceWith('/account/history-sync?after=801&recent=msg_history');
    expect(archive.importMessages).toHaveBeenCalledOnceWith([message]);
    expect(history.commitRatchetState).not.toHaveBeenCalled();
    service.requestMissingCopy('alice','web',message.id);
    expect(service.recentRemoteIds.size).toBe(0);
  });

  it('also fetches the recent window when a targeted wake lands at the last checkpoint', async () => {
    service.syncScope();
    service.prioritizeCopy('older');
    history.readRatchetState.and.resolveTo({revision: 2, state: {v:1, root:'root', cursor:'801'}});
    api.get.and.returnValues(
      of({messages: [], recent:[{messageId:'older'}], next:'801', hasMore:false}),
      of({messages: [], recent:[{messageId:'missed_photo'}], next:'801', hasMore:false}),
    );
    identity.openHistory.and.callFake(async (row: AccountHistoryEnvelope) => ({ ...message, id:row.messageId }));
    expect(await service.restore('root', service.owner(), true)).toBeTrue();
    expect(api.get.calls.allArgs().map(([path]:string[]) => path)).toEqual([
      '/account/history-sync?after=801&recent=older', '/account/history-sync?after=801&latest=true',
    ]);
    expect([...service.uploaded]).toEqual(['older', 'missed_photo']);
    expect(history.commitRatchetState).not.toHaveBeenCalled();
  });

  it('keeps a foreground wake while an older request is still running', () => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    service.syncScope();
    service.running = { scope: service.scope };
    service.lastRestoreAt = Date.now() - 90_000;
    service.restoreLatestOnWake = false;
    service.resume();
    expect(service.remoteRestoreRequested).toBeTrue();
    expect(service.restoreLatestOnWake).toBeTrue();
    expect(api.get).not.toHaveBeenCalled();
  });

  it('lets a manual retry refresh only the selected ID after five seconds and still honors HTTP backoff', fakeAsync(() => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    service.syncScope();
    service.lastMissingLookup.set(message.id, Date.now());
    service.lastMissingLookup.set('other', Date.now());
    service.retryAt = Date.now() + 60_000;
    spyOn(service, 'pump').and.resolveTo();
    tick(4999);
    service.requestMissingCopy('alice', 'web', message.id, true);
    expect(service.recentRemoteIds.size).toBe(0);
    tick(1);
    service.requestMissingCopy('alice', 'web', 'other');
    service.requestMissingCopy('alice', 'web', message.id, true);
    service.requestMissingCopy('alice', 'web', message.id, true);
    expect([...service.recentRemoteIds]).toEqual([message.id]);
    tick(54_999);
    expect(service.pump).not.toHaveBeenCalled();
    tick(1);
    expect(service.pump).toHaveBeenCalledTimes(1);
  }));

  it('restores the latest missed messages during a targeted lookup on the first long archive scan', async () => {
    service.syncScope();
    service.prioritizeCopy('pending');
    api.get.and.returnValues(
      of({ messages:[{ messageId:'first' }], recent:[], next:'8', hasMore:true }),
      of({ messages:[{ messageId:'second' }], recent:[{ messageId:'new_photo' }], next:'16', hasMore:true }),
      of({ messages:[{ messageId:'third' }], recent:[], next:'24', hasMore:true }),
    );
    identity.openHistory.and.callFake(async (row: AccountHistoryEnvelope) => ({ ...message, id: row.messageId }));
    expect(await service.restore('root', service.owner(), true)).toBeFalse();
    expect(api.get.calls.allArgs().map(([path]:string[]) => path)).toEqual([
      '/account/history-sync?after=0&recent=pending',
      '/account/history-sync?after=8&latest=true',
      '/account/history-sync?after=16',
    ]);
    expect([...service.uploaded]).toEqual(['first','new_photo','second','third']);
    expect(service.recentRemoteIds.has('pending')).toBeTrue();
    expect(history.commitRatchetState.calls.mostRecent().args[3].cursor).toBe('24');
  });

  it('rechecks an empty lookup once on a later turn, even with three contiguous pages', async () => {
    service.syncScope();
    service.prioritizeCopy(message.id);
    let next = 0;
    api.get.and.callFake(() => of({ messages:[], recent:[], next:String(++next), hasMore:next < 3 }));
    await service.restore('root');
    expect(api.get.calls.allArgs().map(([path]: string[]) => path)).toEqual([
      '/account/history-sync?after=0&recent=msg_history', '/account/history-sync?after=1', '/account/history-sync?after=2'
    ]);
    expect(service.recentRemoteIds.has(message.id)).toBeTrue();
    await service.restore('root');
    expect(service.recentRemoteIds.size).toBe(0);
    expect(service.retriedRemoteIds.size).toBe(0);
    expect(archive.importMessages).not.toHaveBeenCalled();
  });

  it('keeps a sibling upload hint that arrives during the last empty response behind the cursor', async () => {
    service.syncScope();
    service.prioritizeCopy(message.id);
    history.readRatchetState.and.resolveTo({revision:1, state:{v:1, root:'root', cursor:'501'}});
    const empty = { messages:[], recent:[], next:'501', hasMore:false };
    api.get.and.returnValue(of(empty));
    await service.restore('root');
    const delayed = new Subject<any>();
    api.get.and.returnValue(delayed);
    const running = service.restore('root');
    await Promise.resolve();
    expect(api.get).toHaveBeenCalledTimes(2);
    spyOn(service, 'scheduleRemoteRestore');
    service.requestRemoteRestore({userId:'alice', sourceDeviceId:'apk1', messageIds:[message.id]});
    delayed.next(empty);
    delayed.complete();
    await running;
    api.get.and.returnValue(of({...empty, recent:[{messageId:message.id}]}));
    await service.restore('root');
    expect(api.get.calls.mostRecent().args[0]).toBe('/account/history-sync?after=501&recent=msg_history');
    expect(archive.importMessages).toHaveBeenCalledOnceWith([message]);
    expect(history.commitRatchetState).not.toHaveBeenCalled();
    expect(service.recentRemoteIds.size).toBe(0);
    expect(service.retriedRemoteIds.size).toBe(0);
  });

  it('covers two offline chat pages before repeating a missing ID, and drops outstanding retries on account change', async () => {
    const online = spyOnProperty(navigator, 'onLine', 'get').and.returnValue(false);
    const ids = Array.from({ length: 60 }, (_, i) => 'msg_' + i);
    for (const id of ids) service.requestMissingCopy('alice', 'web', id);
    expect(service.remoteRestoreTimer).toBeNull();
    expect(api.get).not.toHaveBeenCalled();
    online.and.returnValue(true);
    const requested: string[] = [];
    api.get.and.callFake((path:string) => {
      const batch = new URL(path, 'https://fixture.test').searchParams.get('recent')!.split(',');
      expect(batch.length).toBeLessThanOrEqual(8);
      requested.push(...batch);
      return of({ messages:[], next:'0', recent:[], hasMore:false });
    });
    for (let i = 0; i < 8; i++) await service.restore('root');
    expect(new Set(requested.slice(0, ids.length))).toEqual(new Set(ids));
    expect(service.retriedRemoteIds.size).toBeGreaterThan(0);
    session.set({user:{id:'bob'}, device:{id:'another'}});
    service.syncScope();
    expect(service.recentRemoteIds.size).toBe(0);
    expect(service.retriedRemoteIds.size).toBe(0);
    expect(service.lastMissingLookup.size).toBe(0);
  });

  it('archives readable messages saved offline even if an older download cannot be verified', async () => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    api.get.and.returnValue(of({messages:[{messageId:'damaged'}], next:'34', hasMore:false}));
    identity.openHistory.and.rejectWith(Error('invalid signature'));
    history.conversations.and.resolveTo([{id:message.conversationId}]);
    history.conversationMessagesPage.and.returnValues(Promise.resolve([message]), Promise.resolve([]), Promise.resolve([]), Promise.resolve([]));
    await service.pump();
    expect(identity.sealHistory).toHaveBeenCalledOnceWith(message);
    expect(api.post).toHaveBeenCalledOnceWith('/account/history-sync', {messages:[{messageId:message.id}]});
    expect(history.commitRatchetState).not.toHaveBeenCalled();
    expect(archive.importMessages).not.toHaveBeenCalled();
    expect(service.state()).toBe('unavailable');
  });

  it('coalesces replacement hub events into one follow-up scan even when the prior snapshot is still running', fakeAsync(() => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    const scope = service.syncScope();
    service.lastRestoreAt = Date.now();
    service.running = { scope };
    service.nextRestoreAt = Date.now() + 60_000;
    spyOn(service, 'pump').and.resolveTo();
    service.onRealtimeConnected();
    service.onRealtimeConnected();
    expect(service.remoteRestoreRequested).toBeTrue();
    expect(service.remoteRestoreTimer).toBeNull();
    service.running = null;
    service.pump.calls.reset();
    service.scheduleRemoteRestore();
    tick(2499);
    expect(service.pump).not.toHaveBeenCalled();
    tick(1);
    expect(service.pump).toHaveBeenCalledTimes(1);
    expect(service.nextRestoreAt).toBe(0);
  }));

  it('archives a sibling-bound photo saved during a background read in that same turn, once', async () => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    service.syncScope();
    service.scanPrepared = true;
    service.scanAt = Date.now();
    const photo = { ...message, payload: { type:'file', fileId:'test_id', fileMime:'image/png', text:'Foto' } };
    const page = new Subject<any>();
    api.get.and.returnValue(page);
    const running = service.pump();
    for (let turn = 0; turn < 30 && !api.get.calls.any(); turn++) await new Promise(done => setTimeout(done, 5));
    expect(api.get).toHaveBeenCalledTimes(1);
    service.queued.set(photo.id, photo);
    await service.pump();
    expect(api.post).not.toHaveBeenCalled();
    page.next({ messages: [], next: '0', hasMore: false }); page.complete();
    await running;
    await service.pump();
    expect(identity.sealHistory).toHaveBeenCalledOnceWith(photo);
    expect(api.post).toHaveBeenCalledOnceWith('/account/history-sync', { messages: [{ messageId: photo.id }] });
    expect(service.queued.size).toBe(0);
    expect(service.uploaded.has(photo.id)).toBeTrue();
    expect(service.state()).toBe('ready');
  });

  it('merges repeated hints from trusted sibling sessions and waits for the bounded restore interval', fakeAsync(() => {
    service.syncScope();
    service.nextRestoreAt = Date.now() + 60_000;
    service.lastRestoreAt = Date.now();
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    spyOn(service, 'pump').and.resolveTo();
    service.requestRemoteRestore({ userId: 'bob', sourceDeviceId: 'other', messageIds: ['foreign'] });
    service.requestRemoteRestore({ userId: 'alice', sourceDeviceId: 'web', messageIds: ['local'] });
    expect(service.remoteRestoreTimer).toBeNull();
    service.requestRemoteRestore({ userId: 'alice', sourceDeviceId: 'apk1', messageIds: ['photo', '?invalid'] });
    service.requestRemoteRestore({ userId: 'alice', sourceDeviceId: 'apk2', messageIds: ['text', 'photo'] });
    expect([...service.recentRemoteIds]).toEqual(['photo', 'text']);
    tick(2499);
    expect(service.pump).not.toHaveBeenCalled();
    tick(1);
    expect(service.pump).toHaveBeenCalledTimes(1);
    expect(service.nextRestoreAt).toBe(0);
  }));

  it('discards a scheduled restore hint after the signed-in account changes', fakeAsync(() => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    spyOn(service, 'pump').and.resolveTo();
    service.requestRemoteRestore({ userId: 'alice', sourceDeviceId: 'apk1' });
    session.set({ user: { id: 'bob' }, device: { id: 'other-web' } });
    tick(750);
    expect(service.pump).not.toHaveBeenCalled();
  }));

  it('does not restore or scan history on a fresh registration until another device provides real work', async () => {
    service.auth.isFirstUseOfNewAccount = () => true;
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    await service.pump();
    expect(api.get).not.toHaveBeenCalled();
    expect(history.conversations).not.toHaveBeenCalled();
    expect(service.state()).toBe('idle');
    service.remoteRestoreRequested = true;
    await service.pump();
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(archive.importMessages).toHaveBeenCalledWith([message]);
  });

  it('reconciles a missed sibling hint on reconnect after a first upload, without scanning an empty catalogue', async () => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    service.auth.isFirstUseOfNewAccount = () => true;
    service.syncScope();
    service.queued.set(message.id, message);
    await service.pump();
    expect(api.get).not.toHaveBeenCalled();
    const resume = spyOn(service, 'resume');
    service.onRealtimeConnected();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(service.remoteRestoreRequested).toBeTrue();
    api.get.and.returnValue(of({messages:[{ messageId:'sibling_message' }], next:'2', hasMore:false}));
    identity.openHistory.and.resolveTo({ ...message, id:'sibling_message' });
    await service.pump();
    expect(api.get).toHaveBeenCalledOnceWith('/account/history-sync?after=0&latest=true');
    expect(service.uploaded.has('sibling_message')).toBeTrue();
    expect(history.conversations).not.toHaveBeenCalled();
  });

  it('uploads a first message without scanning nonexistent older history, then enables catch-up normally', async () => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    service.auth.isFirstUseOfNewAccount = () => true;
    service.syncScope();
    service.queued.set(message.id, message);
    await service.pump();
    expect(api.post).toHaveBeenCalledOnceWith('/account/history-sync', { messages: [{ messageId: message.id }] });
    expect(api.get).not.toHaveBeenCalled();
    expect(history.conversations).not.toHaveBeenCalled();
    expect(history.conversationMessagesPage).not.toHaveBeenCalled();
    expect(service.state()).toBe('ready');
    service.auth.isFirstUseOfNewAccount = () => false;
    await service.pump();
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(history.conversations).toHaveBeenCalledOnceWith('alice');
  });

  it('recovers valid siblings of a damaged signed row and uploads live work without skipping the damaged row', async () => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    const root = await createAccountIdentity('alice');
    const good = { ...message, id: 'other_device', payload: { type: 'text', text: 'Desde la otra sesión' } };
    const older = await sealAccountHistory(root, { ...message, id: 'older' });
    const current = await sealAccountHistory(root, good);
    const damaged = { ...older, signature: current.signature };
    identity.historyRoot = async () => root.rootKey;
    identity.openHistory.and.callFake((row: AccountHistoryEnvelope) => openAccountHistory(root, row));
    api.get.and.returnValue(of({ messages: [damaged, current], next: '2', hasMore: false }));
    service.syncScope();
    service.queued.set(message.id, message);
    await service.pump();
    expect(archive.importMessages).toHaveBeenCalledOnceWith([jasmine.objectContaining({ id: good.id, payload: good.payload })]);
    expect(history.commitRatchetState).not.toHaveBeenCalled();
    expect(service.uploaded.has(older.messageId)).toBeFalse();
    expect(service.state()).toBe('unavailable');
    expect(api.post).toHaveBeenCalledOnceWith('/account/history-sync', { messages: [{ messageId: message.id }] });
    expect(history.conversations).not.toHaveBeenCalled();
    api.get.and.returnValue(of({ messages: [older, current], next: '2', hasMore: false }));
    service.retryAt = 0;
    await service.pump();
    expect(service.uploaded.has(older.messageId)).toBeTrue();
    expect(history.commitRatchetState.calls.mostRecent().args[3].cursor).toBe('2');
    expect(service.state()).toBe('ready');
  });

  it('keeps later pages moving across bounded turns without checkpointing over a bad signature', async () => {
    let repaired = false;
    const requested: number[] = [];
    api.get.and.callFake((path: string) => {
      const after = Number(new URL(path, 'https://fixture.test').searchParams.get('after'));
      requested.push(after);
      return of({ messages: [{ messageId: 'msg_' + after }], next: String(after + 1), hasMore: after < 4 });
    });
    identity.openHistory.and.callFake(async (row: AccountHistoryEnvelope) => {
      if (!repaired && row.messageId === 'msg_0') throw Error('invalid signature');
      return { ...message, id: row.messageId };
    });
    await expectAsync(service.restore('root')).toBeRejected();
    await expectAsync(service.restore('root')).toBeRejected();
    expect(requested).toEqual([0, 1, 2, 0, 3, 4]);
    expect([...service.uploaded]).toEqual(['msg_1', 'msg_2', 'msg_3', 'msg_4']);
    expect(history.commitRatchetState).not.toHaveBeenCalled();
    repaired = true;
    expect(await service.restore('root')).toBeFalse();
    expect(requested.slice(-3)).toEqual([0, 1, 2]);
    expect(history.commitRatchetState.calls.allArgs().map((args: any[]) => args[3].cursor)).toEqual(['1', '2', '3']);
    expect(service.lookAhead).toBeUndefined();
  });

  it('aborts both import and upload if the active account changes while opening a row', async () => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    service.syncScope();
    service.queued.set(message.id, message);
    identity.openHistory.and.callFake(async () => {
      generation.set(2);
      throw Error('La cuenta cambió');
    });
    await service.pump();
    expect(archive.importMessages).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
    expect(history.commitRatchetState).not.toHaveBeenCalled();
  });

  it('commits a lossless cursor only after verified decryption and authoritative guarded hydration',async()=>{
    const order:string[]=[];
    identity.openHistory.and.callFake(async()=>{order.push('decrypt');return message;});archive.importMessages.and.callFake(async()=>{order.push('import');return [];});
    history.commitRatchetState.and.callFake(async()=>{order.push('checkpoint');return 1;});
    expect(await service.restore('root')).toBeTrue();expect(order).toEqual(['decrypt','import','checkpoint']);
    expect(history.commitRatchetState.calls.mostRecent().args).toEqual(['alice','account-history-sync:web',0,{v:1,root:'root',cursor:'9007199254740993'}]);
  });
  it('keeps the checkpoint before a verified row that is still unreadable after the local merge', async () => {
    const other = { ...message, id:'already_readable' };
    api.get.and.returnValue(of({ messages:[{messageId:message.id}, {messageId:other.id}], next:'18', hasMore:false }));
    identity.openHistory.and.callFake(async (row:AccountHistoryEnvelope) => row.messageId === message.id ? message : other);
    archive.importMessages.and.callFake(async () => {
      service.queued.set(message.id, message);
      return [message.id];
    });
    service.prioritizeCopy(message.id);
    await expectAsync(service.restore('root')).toBeRejected();
    expect(history.commitRatchetState).not.toHaveBeenCalled();
    expect([...service.uploaded]).toEqual([other.id]);
    expect(service.queued.has(message.id)).toBeFalse();
    expect(service.recentRemoteIds.has(message.id)).toBeTrue();
    archive.importMessages.and.resolveTo([]);
    expect(await service.restore('root')).toBeTrue();
    expect(service.uploaded.has(message.id)).toBeTrue();
    expect(service.recentRemoteIds.size).toBe(0);
    expect(history.commitRatchetState.calls.mostRecent().args[3].cursor).toBe('18');
  });
  it('opens a newly synced photo and text before a stalled historical page without advancing its cursor', async () => {
    const root = await createAccountIdentity('alice');
    const older = { ...message, id: 'older', senderUserId: 'distant-peer', mine: false };
    const recentText = { ...message, id: 'recent_text', payload: { type: 'text', text: 'Saludo de otra sesión' } };
    const recentPhoto = { ...message, id: 'recent_photo',
      payload: { type: 'file', mime: 'image/png', fileId: 'fixture_file', fileKey: 'fixture_key', fileIv: 'fixture_iv', text: 'Foto de otra sesión' } };
    const [olderEnvelope, textEnvelope, photoEnvelope] = await Promise.all(
      [older, recentText, recentPhoto].map(row => sealAccountHistory(root, row)));
    service.recentRemoteIds.add(recentText.id);
    service.recentRemoteIds.add(recentPhoto.id);
    api.get.and.returnValue(of({ messages: [olderEnvelope], recent: [textEnvelope, photoEnvelope], next: '2', hasMore: false }));
    let release!: () => void;
    let reachedOlderPage!: () => void;
    const openingOlder = new Promise<void>(resolve => reachedOlderPage = resolve);
    identity.openHistory.and.callFake(async (row: AccountHistoryEnvelope) => {
      if (row.messageId === older.id) {
        reachedOlderPage();
        await new Promise<void>(resolve => release = resolve);
      }
      return openAccountHistory(root, row);
    });
    const operation = service.restore(root.rootKey);
    await openingOlder;
    expect(archive.importMessages).toHaveBeenCalledOnceWith([
      jasmine.objectContaining({ id: recentText.id, payload: recentText.payload, mine: true }),
      jasmine.objectContaining({ id: recentPhoto.id, payload: recentPhoto.payload, mine: true }),
    ]);
    expect(history.commitRatchetState).not.toHaveBeenCalled();
    expect(api.get.calls.mostRecent().args[0]).toContain('recent=recent_text%2Crecent_photo');
    release();
    expect(await operation).toBeTrue();
    expect(history.commitRatchetState.calls.mostRecent().args[3].cursor).toBe('2');
  });

  it('rotates unreadable priority pages so a chat behind the cursor can recover without dropping failed copies', async () => {
    const ids = Array.from({ length: 17 }, (_, n) => 'copy_' + n);
    service.syncScope();
    for (const id of ids) service.prioritizeCopy(id);
    history.readRatchetState.and.resolveTo({ revision:1, state:{v:1, root:'root', cursor:'700'} });
    const requested = new Set<string>();
    api.get.and.callFake((path: string) => {
      const params = new URL(path, 'https://fixture.test').searchParams;
      expect(params.get('after')).toBe('700');
      const batch = params.get('recent')!.split(',');
      batch.forEach(id => requested.add(id));
      return of({messages:[], recent:batch.map(messageId => ({messageId})), next:'700', hasMore:false});
    });
    identity.openHistory.and.callFake(async (row:AccountHistoryEnvelope) => {
      if (row.messageId !== ids[0]) throw Error('signature mismatch');
      return { ...message, id:row.messageId };
    });
    for (let turn = 0; turn < 3; turn++) await expectAsync(service.restore('root')).toBeRejected();
    expect(requested.size).toBe(17);
    expect([...service.uploaded]).toEqual([ids[0]]);
    expect(service.recentRemoteIds.size).toBe(16);
    expect(history.commitRatchetState).not.toHaveBeenCalled();
    expect(archive.importMessages).toHaveBeenCalledTimes(1);
  });

  it('rejects a priority row the active account did not request before decrypting or moving the cursor', async () => {
    service.recentRemoteIds.add('allowed');
    api.get.and.returnValue(of({ messages: [], recent: [{ messageId: 'unexpected' }], next: '2', hasMore: false }));
    await expectAsync(service.restore('root')).toBeRejected();
    expect(identity.openHistory).not.toHaveBeenCalled();
    expect(history.commitRatchetState).not.toHaveBeenCalled();
  });

  it('never hydrates or advances past a failed signature/decryption',async()=>{
    identity.openHistory.and.rejectWith(Error('invalid signature'));
    await expectAsync(service.restore('root')).toBeRejected();expect(archive.importMessages).not.toHaveBeenCalled();expect(history.commitRatchetState).not.toHaveBeenCalled();
  });
  it('does not hydrate a page that arrives after the synchronization service is destroyed',async()=>{
    const page=new Subject<any>();api.get.and.returnValue(page);
    const operation=service.restore('root');await Promise.resolve();
    service.destroyed=true;page.next({messages:[{messageId:message.id}],next:'1',hasMore:false});page.complete();
    await expectAsync(operation).toBeRejected();
    expect(archive.importMessages).not.toHaveBeenCalled();expect(history.commitRatchetState).not.toHaveBeenCalled();
  });
  it('discards a delayed page after account or generation changes',async()=>{
    const page=new Subject<any>();api.get.and.returnValue(page);
    const pending=service.restore('root');await Promise.resolve();await Promise.resolve();
    generation.set(2);session.set({user:{id:'bob'},device:{id:'bob-phone'}});
    page.next({messages:[{messageId:message.id}],next:'1',hasMore:false});page.complete();
    await expectAsync(pending).toBeRejected();expect(identity.openHistory).not.toHaveBeenCalled();expect(history.commitRatchetState).not.toHaveBeenCalled();
  });
  it('discards a delayed page even if Safe Mode was already unlocked again',async()=>{
    const page=new Subject<any>();api.get.and.returnValue(page);
    const pending=service.restore('root');await Promise.resolve();
    lockCycle.set(2);
    page.next({messages:[{messageId:message.id}],next:'1',hasMore:false});page.complete();
    await expectAsync(pending).toBeRejected();
    expect(identity.openHistory).not.toHaveBeenCalled();
    expect(history.commitRatchetState).not.toHaveBeenCalled();
  });
  it('keeps synchronizing when its bounded three-page turn still has more history',async()=>{
    let next=0;api.get.and.callFake(()=>of({messages:[],next:String(++next),hasMore:true}));
    expect(await service.restore('root')).toBeFalse();expect(api.get).toHaveBeenCalledTimes(3);expect(history.commitRatchetState.calls.mostRecent().args[3].cursor).toBe('3');
  });
  it('publishes recent texts and photos before opening older catalogues and bounds the next batch', async () => {
    service.syncScope();
    for (let i = 0; i < 25; i++) {
      const row = { ...message, id: 'msg_' + i, payload: i % 2 ? message.payload : { type: 'file', fileId: 'photo_' + i } };
      service.queued.set(row.id, row);
    }
    identity.sealHistory.and.callFake(async (row: any) => ({ messageId: row.id }));
    api.post.and.callFake((_url: string, body: any) => of({ accepted: body.messages.map((m: any) => m.messageId) }));
    await service.capture();
    expect(history.conversations).not.toHaveBeenCalled();
    expect(api.post).toHaveBeenCalledTimes(3);
    expect([...service.queued.keys()]).toEqual(['msg_24']);
    await service.capture();
    expect(service.queued.size).toBe(0);
    expect(service.uploaded.size).toBe(25);
    expect(identity.sealHistory).toHaveBeenCalledTimes(25);
  });

  it('resumes outstanding uploads promptly without forcing another download or crossing session boundaries', fakeAsync(() => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    const scope = service.syncScope();
    const deadline = service.nextRestoreAt = Date.now() + 60_000;
    service.queued.set(message.id, message);
    spyOn(service, 'pump').and.resolveTo();
    service.scheduleCaptureContinuation(scope);
    service.scheduleCaptureContinuation(scope);
    tick(749); expect(service.pump).not.toHaveBeenCalled();
    tick(1); expect(service.pump).toHaveBeenCalledTimes(1);
    expect(service.nextRestoreAt).toBe(deadline);
    service.scheduleCaptureContinuation(scope);
    generation.set(2);
    tick(750); expect(service.pump).toHaveBeenCalledTimes(1);
  }));

  it('does not override a rate limit while draining recent uploads', fakeAsync(() => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    const scope = service.syncScope();
    service.queued.set(message.id, message);
    service.retryAt = Date.now() + 60_000;
    spyOn(service, 'pump').and.resolveTo();
    service.scheduleCaptureContinuation(scope);
    tick(59_999); expect(service.pump).not.toHaveBeenCalled();
    tick(1); expect(service.pump).toHaveBeenCalledTimes(1);
  }));

  it('recovers missing legacy metadata only for an authorized matching row before signing the copy', async () => {
    const rows = ['legacy','once','deleted','mismatch','removed','unknown','expired'].map(id =>
      ({ ...message, id, clientMessageId: undefined, senderDeviceId: undefined }));
    rows.forEach(row => service.queued.set(row.id, row));
    history.messageWriteGuard = (_: string, __: string, id: string) => () => id !== 'removed';
    api.post.and.callFake((path: string, body: any) => {
      if (path === '/messages/history-recovery') return of({
        messages: rows.filter(row => row.id !== 'unknown').map(row => ({
          id: row.id, conversationId: row.conversationId, clientMessageId: 'web-' + row.id,
          senderUserId: row.id === 'mismatch' ? 'someone' : message.senderUserId,
          senderDeviceId: 'apk1', serverReceivedAt: row.at, deleteAfterRead: row.id === 'once',
          expiresAt: row.id === 'expired' ? '2020-01-01T00:00:00Z' : null,
        })), deletedMessages: [{ messageId: 'deleted' }],
      });
      return of({ accepted: body.messages.map((row: any) => row.messageId) });
    });
    identity.sealHistory.and.callFake(async (row: any) => ({ messageId: row.id }));
    await service.capture();
    expect(identity.sealHistory).toHaveBeenCalledOnceWith({ ...message, id:'legacy', clientMessageId:'web-legacy' });
    expect([...service.uploaded]).toEqual(['legacy']);
    expect(rows[0].clientMessageId).toBeUndefined();
  });

  it('keeps the original legacy copy queued when authorization times out', async () => {
    const row = { ...message, clientMessageId: undefined };
    service.queued.set(row.id, row);
    history.messageWriteGuard = () => () => true;
    api.post.and.returnValue(throwError(() => ({status:503})));
    await expectAsync(service.capture()).toBeRejected();
    expect(service.queued.get(row.id)).toBe(row);
    expect(identity.sealHistory).not.toHaveBeenCalled();
  });

  it('rechecks only unacknowledged copies after a partial upload without blocking new sends', async () => {
    let now = Date.now();
    spyOn(Date, 'now').and.callFake(() => now);
    history.messageWriteGuard = () => () => true;
    identity.sealHistory.and.callFake(async (row:any) => ({messageId:row.id}));
    const first = { ...message, id:'first' };
    const fresh = { ...message, id:'fresh' };
    service.queued.set(first.id, first);
    service.queued.set(message.id, message);
    api.post.and.returnValues(of({accepted:[first.id]}), of({accepted:[fresh.id]}),
      of({messages:[{...message, serverReceivedAt:message.at}]}), of({accepted:[message.id]}));
    await service.capture();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect([...service.queued.values()]).toEqual([message]);
    service.queued.set(fresh.id, fresh);
    now += 1999;
    await service.capture();
    expect([...service.uploaded]).toEqual([first.id, fresh.id]);
    now++;
    await service.capture();
    expect(api.post.calls.allArgs().slice(2)).toEqual([
      ['/messages/history-recovery', {messageIds:[message.id]}],
      ['/account/history-sync', {messages:[{messageId:message.id}]}]
    ]);
    expect(service.queued.size).toBe(0);
    expect(service.unconfirmedUploads.size).toBe(0);
    expect(service.uploaded.has(message.id)).toBeTrue();
  });

  it('retains the original local deletion fence while an unconfirmed upload waits', async () => {
    let now = Date.now(), localRevision = 0;
    spyOn(Date, 'now').and.callFake(() => now);
    history.messageWriteGuard = () => {
      const revision = localRevision;
      return () => revision === localRevision;
    };
    api.post.and.returnValue(of({accepted:[]}));
    service.queued.set(message.id, message);
    await service.capture();
    localRevision++;
    now += 2000;
    await service.capture();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(identity.sealHistory).toHaveBeenCalledTimes(1);
    expect(service.unconfirmedUploads.size).toBe(0);
    expect(service.queued.size).toBe(0);
  });

  it('stops retrying missing permissions and never resurrects deleted copies', async () => {
    let now = Date.now();
    spyOn(Date, 'now').and.callFake(() => now);
    history.messageWriteGuard = () => () => true;
    identity.sealHistory.and.callFake(async (row:any) => ({messageId:row.id}));
    service.queued.set(message.id, message);
    service.queued.set('deleted', {...message, id:'deleted'});
    api.post.and.callFake((path:string) => path === '/account/history-sync'
      ? of({accepted:[]}) : of({messages:[], deletedMessages:[{messageId:'deleted'}]}));
    await service.capture();
    for (const wait of [2000, 6000, 15000, 60000]) {
      now += wait;
      await service.capture();
    }
    expect(api.post).toHaveBeenCalledTimes(4);
    expect(identity.sealHistory).toHaveBeenCalledTimes(2);
    expect(service.uploaded.size).toBe(0);
    expect(service.queued.size).toBe(0);
    expect(service.unconfirmedUploads.size).toBe(0);
  });

  it('retains the exact queued message across a failed archive upload',async()=>{
    service.queued.set(message.id,message);api.post.and.returnValue(throwError(()=>({status:503})));
    await expectAsync(service.capture()).toBeRejected();expect(service.queued.get(message.id)).toBe(message);expect(service.uploaded.size).toBe(0);
    api.post.and.returnValue(of({accepted:[message.id]}));await service.capture();expect(service.queued.size).toBe(0);expect(service.uploaded.has(message.id)).toBeTrue();
  });
  it('retries transient local encryption errors without losing scanned messages',async()=>{
    service.queued.set(message.id,message);
    identity.sealHistory.and.rejectWith(Error('storage unavailable'));
    await expectAsync(service.capture()).toBeRejected();
    expect(service.queued.get(message.id)).toBe(message);
    expect(api.post).not.toHaveBeenCalled();
    identity.sealHistory.and.resolveTo({messageId:message.id});
    await service.capture();
    expect(service.uploaded.has(message.id)).toBeTrue();
  });
  it('archives the rest of a batch when a single row cannot be copied',async()=>{
    const unsupported={...message,id:'oversized'};
    service.queued.set(unsupported.id,unsupported);service.queued.set(message.id,message);
    identity.sealHistory.and.callFake(async (candidate:any)=>{
      if(candidate.id===unsupported.id)throw new AccountHistoryUnsupportedMessage('oversized');
      return {messageId:candidate.id};
    });
    await service.capture();
    expect(api.post.calls.mostRecent().args[1].messages).toEqual([{messageId:message.id}]);
    expect(service.queued.size).toBe(0);
    expect(service.uploaded.has(message.id)).toBeTrue();
  });
  it('keeps bounded deduplication and does not treat unsupported old APIs as recovered history',async()=>{
    for(let index=0;index<10001;index++)service.remember('msg_'+index);expect(service.uploaded.size).toBe(10000);
    api.get.and.returnValue(throwError(()=>({status:404})));await service.pump();
    expect(service.state()).toBe('unavailable');expect(archive.importMessages).not.toHaveBeenCalled();expect(history.commitRatchetState).not.toHaveBeenCalled();
  });
  it('polls a settled account at most once a minute and waits a minute after rate limiting',async()=>{
    let now=Date.now();spyOn(Date,'now').and.callFake(()=>now);
    api.get.and.returnValue(of({messages:[],next:'0',hasMore:false}));
    await service.pump();expect(service.state()).toBe('ready');
    now+=59_999;await service.pump();expect(api.get).toHaveBeenCalledTimes(1);
    now++;api.get.and.returnValue(throwError(()=>({status:429})));
    await service.pump();expect(service.state()).toBe('unavailable');
    now+=59_999;await service.pump();expect(api.get).toHaveBeenCalledTimes(2);
    now++;api.get.and.returnValue(of({messages:[],next:'0',hasMore:false}));
    await service.pump();expect(api.get).toHaveBeenCalledTimes(3);expect(service.state()).toBe('ready');
  });
  it('allows a new account to finish synchronization before the previous account request returns',async()=>{
    const previous=new Subject<any>();
    api.get.and.returnValues(previous,of({messages:[],next:'0',hasMore:false}));
    const started=service.pump();
    for(let turn=0;turn<30&&!api.get.calls.any();turn++)await new Promise(done=>setTimeout(done,5));
    expect(api.get).toHaveBeenCalledTimes(1);
    generation.set(2);session.set({user:{id:'bob'},device:{id:'bob-phone'}});
    await service.pump();expect(api.get).toHaveBeenCalledTimes(2);expect(service.state()).toBe('ready');
    previous.next({messages:[{messageId:message.id}],next:'1',hasMore:false});previous.complete();
    await started;expect(service.state()).toBe('ready');expect(identity.openHistory).not.toHaveBeenCalled();
  });
  it('only scans missing pairs when refreshing a catalogue of completed chats',async()=>{
    service.scans=[{account:'alice',conversation:'old',complete:true}];
    service.scanAt=Date.now()-301_000;
    history.conversations.and.resolveTo([{id:'old'},{id:'new'}]);
    await service.capture();
    expect(history.conversationMessagesPage.calls.allArgs().map((args:any[])=>args[1])).toEqual(['new','ratchet-receipt:new']);
    expect(service.scans.every((scan:any)=>scan.complete)).toBeTrue();
  });
  it('rejects malformed or nonadvancing cursors before unsealing a message',async()=>{
    for(const next of ['0','-1','00','9223372036854775808','9'.repeat(10000)]){
      api.get.and.returnValue(of({messages:[{messageId:message.id}],next,hasMore:false}));
      await expectAsync(service.restore('root')).toBeRejected();
    }
    expect(identity.openHistory).not.toHaveBeenCalled();
    expect(history.commitRatchetState).not.toHaveBeenCalled();
  });
  it('does not archive pending or scheduled local drafts before server acceptance',()=>{
    expect(service.normalized({...message,status:'sending'})).toBeNull();
    expect(service.normalized({...message,id:'local-unpublished'})).toBeNull();
    expect(service.normalized({...message,payload:{...message.payload,__nivraOutbox:'local queue ownership'}})).toBeNull();
    expect(service.normalized({...message,status:'sent'})).toEqual({...message,status:'sent'});
  });
});

describe('root archive shares the guarded history importer',()=>{
  const candidate:any={id:'msg_history',clientMessageId:'client_history',conversationId:'con_history',senderUserId:'alice',senderDeviceId:'apk1',at:'2026-11-15T10:00:00.000Z',mine:true,payload:{type:'text',text:'Privado'}};
  it('rechecks an incomplete permission response without losing siblings or inferring read state', async () => {
    const second = { ...candidate, id: 'msg_second', senderUserId:'bob', senderDeviceId:'bob_phone', mine:false };
    const rows = new Map<string, any>();
    const history = {
      messageWriteGuard: () => () => true,
      mergeArchiveMessages: async (_account: string, batch: any[]) => {
        for (const row of batch) rows.set(row.conversationId + row.id, row);
      },
      messageById: async (_account: string, conversation: string, id: string) => rows.get(conversation + id),
    };
    const server = (row: any) => ({ ...row, serverReceivedAt:row.at, deleteAfterRead:false, receipts:[] });
    const read = { userId:'alice', deviceId:'phone', readAt:candidate.at };
    const api = { post: jasmine.createSpy().and.returnValues(
      of({ messages:[server(candidate)], deletedMessages:[] }),
      of({ messages:[{ ...server(second), receipts:[read] }], deletedMessages:[] }),
      of({ messages:[], deletedMessages:[] }),
    ) };
    const importedMessages$ = new Subject<ImportedChatHistory>();
    const published = jasmine.createSpy('published');
    importedMessages$.subscribe(published);
    const service: HistoryArchiveService = Object.assign(Object.create(HistoryArchiveService.prototype), {
      auth:{ session:()=>({ user:{id:'alice'}, device:{id:'web'} }), sessionGeneration:()=>1 },
      lock:{ isContentLocked:()=>false }, history, api, importedMessages$, imported$:new Subject<void>(),
    });
    expect(await service.importMessages([candidate,second])).toEqual([second.id]);
    expect(rows.has(second.conversationId + second.id)).toBeFalse();
    expect(published.calls.mostRecent().args[0].messages.map((item:any)=>item.id)).toEqual([candidate.id]);
    expect(await service.importMessages([second])).toEqual([]);
    expect(published.calls.mostRecent().args[0].messages[0]).toEqual(jasmine.objectContaining({
      id:second.id, mine:false, receipts:[jasmine.objectContaining(read)],
    }));
    expect(await service.importMessages([second], 'device')).toEqual([]);
    expect(published).toHaveBeenCalledTimes(2);
  });

  it('fills absent legacy device metadata only for a matching approved transfer and avoids full replays per page', async () => {
    const vault = new Map<string, any>();
    const history = {
      messageWriteGuard: () => () => true,
      mergeArchiveMessages: async (_account: string, batch: any[]) => {
        for (const row of batch) vault.set(row.conversationId + row.id, row);
      },
      messageById: async (_account: string, conversation: string, id: string) => vault.get(conversation + id),
    };
    const rows = ['old', 'other_device', 'wrong_client', 'once', 'wrong_chat', 'wrong_time', 'expired', 'control']
      .map(id => ({ ...candidate, id, senderDeviceId: undefined, clientMessageId: id }));
    rows[1].senderDeviceId = 'different-device';
    rows[2].clientMessageId = 'different-client';
    rows[4].conversationId = 'other';
    rows[5].at = '2024-01-01T00:00:00.000Z';
    rows[7].payload = { type: 'reaction', targetMessageId: 'old', emoji: '👍' };
    const api = { post: () => of({ messages: rows.map(row => ({ ...candidate, id: row.id,
      serverReceivedAt: candidate.at, deleteAfterRead: row.id === 'once',
      expiresAt: row.id === 'expired' ? '2020-01-01T00:00:00Z' : null, receipts: [] })), deletedMessages: [] }) };
    const imported$ = new Subject<void>(), importedMessages$ = new Subject<ImportedChatHistory>();
    const replay = jasmine.createSpy('replay'), publish = jasmine.createSpy('publish');
    imported$.subscribe(replay); importedMessages$.subscribe(publish);
    const service: HistoryArchiveService = Object.assign(Object.create(HistoryArchiveService.prototype), {
      auth: { session: () => ({ user: { id:'alice' }, device: { id:'web' } }), sessionGeneration: () => 1 },
      lock: { isContentLocked: () => false }, history, api, importedMessages$, imported$,
    });
    expect(await service.importMessages([rows[0]], 'account')).toEqual(['old']);
    expect(vault.size).toBe(0);
    expect(await service.importMessages(rows.slice(0, 7), 'device')).toEqual([]);
    expect(vault.size).toBe(2);
    expect(publish.calls.mostRecent().args[0].messages).toEqual([jasmine.objectContaining({
      id: 'old', senderDeviceId: 'apk1', clientMessageId: candidate.clientMessageId,
    })]);
    expect(replay).not.toHaveBeenCalled();
    await service.importMessages([rows[7]], 'device');
    expect(replay).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('keeps malformed server expiry pending and excludes a device copy that expired in transit', async () => {
    const server = { ...candidate, serverReceivedAt: candidate.at, deleteAfterRead: false, receipts: [] };
    const history = { messageWriteGuard: () => () => true, mergeArchiveMessages: jasmine.createSpy('merge') };
    const api = { post: jasmine.createSpy('post').and.returnValues(
      of({ messages: [{ ...server, expiresAt: 'invalid' }], deletedMessages: [] }),
      of({ messages: [{ ...server, expiresAt: '' }], deletedMessages: [] }),
      of({ messages: [server], deletedMessages: [] }),
    ) };
    const importer: HistoryArchiveService = Object.assign(Object.create(HistoryArchiveService.prototype), {
      auth: { session: () => ({ user: { id: 'alice' }, device: { id: 'web' } }) },
      lock: { isContentLocked: () => false }, history, api,
    });
    expect(await importer.importMessages([candidate])).toEqual([candidate.id]);
    expect(await importer.importMessages([candidate])).toEqual([candidate.id]);
    expect(await importer.importMessages([{ ...candidate, expiresAt: '2020-01-01T00:00:00Z' }], 'device')).toEqual([]);
    expect(history.mergeArchiveMessages).not.toHaveBeenCalled();
  });

  it('cannot restore a server-deleted message or cross a local deletion fence',async()=>{
    const merge=jasmine.createSpy().and.resolveTo(),guard=jasmine.createSpy().and.returnValue(false);
    const history={messageWriteGuard:()=>guard,mergeArchiveMessages:merge,messageById:async()=>candidate};
    const api={post:jasmine.createSpy().and.returnValue(of({messages:[],deletedMessages:[{messageId:candidate.id}]}))};
    const service:any=Object.assign(Object.create(HistoryArchiveService.prototype),{auth:{session:()=>({user:{id:'alice'},device:{id:'web'}}),sessionGeneration:()=>1},lock:{isContentLocked:()=>false},history,api,imported$:new Subject<void>(),importedMessages$:new Subject<ImportedChatHistory>()});
    await service.importMessages([candidate]);expect(merge).not.toHaveBeenCalled();
    api.post.and.returnValue(of({messages:[{id:candidate.id,clientMessageId:candidate.clientMessageId,conversationId:candidate.conversationId,senderUserId:'alice',senderDeviceId:'apk1',serverReceivedAt:candidate.at,deleteAfterRead:false,receipts:[]}],deletedMessages:[]}));
    await service.importMessages([candidate]);expect(guard).toHaveBeenCalled();expect(merge).not.toHaveBeenCalled();
  });

  it('publishes the retained photo and text rows only after authoritative permission and encrypted storage', async () => {
    const photo = { ...candidate, id: 'photo_id', clientMessageId: 'photo_client',
      payload: { type: 'file', text: 'Foto', mime: 'image/png', fileId: 'foto', fileKey: 'test', fileIv: 'test' } };
    const denied = { ...candidate, id: 'revoked_id' };
    const previous = { ...candidate, payload: { type: 'text', text: 'Texto editado mientras llega la copia' } };
    const read = new Map<string, any>([[candidate.conversationId + candidate.id, previous]]);
    const mergeArchiveMessages = jasmine.createSpy().and.callFake(async (_owner, messages: any[]) => {
      for (const message of messages) {
        const key = message.conversationId + message.id;
        if (!read.has(key)) read.set(key, message);
      }
    });
    const history = { messageWriteGuard: () => () => true, mergeArchiveMessages,
      messageById: async (_owner: string, conversationId: string, id: string) => read.get(conversationId + id) };
    const response = (message: any) => ({ id: message.id, clientMessageId: message.clientMessageId,
      conversationId: message.conversationId, senderUserId: message.senderUserId, senderDeviceId: message.senderDeviceId,
      serverReceivedAt: message.at, deleteAfterRead: false, receipts: [] });
    const latestReceipt = { userId: 'bob', deviceId: 'phone', readAt: candidate.at };
    const api = { post: () => of({ messages: [{ ...response(candidate), receipts: [latestReceipt] }, response(photo)], deletedMessages: [{ messageId: denied.id }] }) };
    const importedMessages$ = new Subject<ImportedChatHistory>();
    const notified = jasmine.createSpy('publish'); importedMessages$.subscribe(notified);
    const service: HistoryArchiveService = Object.assign(Object.create(HistoryArchiveService.prototype), {
      auth: { session: () => ({ user: { id: 'alice' }, device: { id: 'web' } }), sessionGeneration: () => 1 },
      lock: { isContentLocked: () => false }, history, api, importedMessages$, imported$: new Subject<void>(),
    });
    expect(await service.importMessages([candidate, photo, denied])).toEqual([]);
    expect(mergeArchiveMessages).toHaveBeenCalledTimes(2);
    expect(notified).toHaveBeenCalledOnceWith({ userId: 'alice', deviceId: 'web',
      messages: [{ ...previous, receipts: [jasmine.objectContaining(latestReceipt)] }, jasmine.objectContaining({ id: photo.id, payload: photo.payload })] });
    read.set(candidate.conversationId + candidate.id, { ...previous, decryptError: true });
    notified.calls.reset();
    expect(await service.importMessages([candidate, photo])).toEqual([candidate.id]);
    expect(notified).toHaveBeenCalledOnceWith({ userId: 'alice', deviceId: 'web',
      messages: [jasmine.objectContaining({ id: photo.id, payload: photo.payload })] });
  });
});
