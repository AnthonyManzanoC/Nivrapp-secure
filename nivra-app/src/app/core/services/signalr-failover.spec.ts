import { signal } from '@angular/core';
import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { HubConnection, HubConnectionBuilder, HubConnectionState } from '@microsoft/signalr';
import { Subject } from 'rxjs';
import { ApiEndpointPool } from './api-endpoint-pool.service';
import { AuthService } from './auth.service';
import { NivraApiService } from './nivra-api.service';
import { SignalrService } from './signalr.service';
import { NETWORK_POLICY_RUNTIME } from './network-policy.service';

describe('realtime failover and authenticated event scope', () => {
  let service: SignalrService, pool: { prepareForRequest: jasmine.Spy; reportSuccess: jasmine.Spy; recover: jasmine.Spy; changes$: Subject<string> }, auth: any;
  let handlers: Map<string, (payload: unknown) => void>, session: ReturnType<typeof signal<any>>, connection: any;
  let selected: string, build: jasmine.Spy;
  beforeEach(() => {
    selected = 'https://primary.test';
    session = signal<any>({ user: { id: 'alice' }, device: { id: 'phone' } }); handlers = new Map();
    pool = { prepareForRequest: jasmine.createSpy('prepare').and.resolveTo(), reportSuccess: jasmine.createSpy('success'), recover: jasmine.createSpy('recover').and.resolveTo(false), changes$: new Subject() };
    auth = { session, sessionGeneration: signal(0), accessToken: () => session() ? 'synthetic-token' : '', ensureFreshSession: async () => Boolean(session()), refreshToken: jasmine.createSpy('refresh').and.resolveTo(false) };
    connection = { state: HubConnectionState.Disconnected,
      on: (name: string, handler: (value: unknown) => void) => handlers.set(name, handler), off: (name: string) => handlers.delete(name),
      onreconnecting: jasmine.createSpy().and.callFake(handler => handlers.set('reconnecting', handler)), onreconnected: jasmine.createSpy(), onclose: jasmine.createSpy(),
      start: jasmine.createSpy('start').and.callFake(async () => { connection.state = HubConnectionState.Connected; }),
      invoke: jasmine.createSpy('invoke').and.resolveTo([]),
      stop: jasmine.createSpy('stop').and.resolveTo() };
    build = spyOn(HubConnectionBuilder.prototype, 'build').and.returnValue(connection as HubConnection);
    TestBed.configureTestingModule({ providers: [
      { provide: AuthService, useValue: auth }, { provide: ApiEndpointPool, useValue: pool },
      { provide: NivraApiService, useValue: { url: (path: string) => selected + path } },
      { provide: NETWORK_POLICY_RUNTIME, useValue: { hints: () => ({}), onlineHint: () => true, now: () => Date.now(), random: () => .5 } },
    ] });
    service = TestBed.inject(SignalrService);
  });
  afterEach(async () => { service.ngOnDestroy(); await service.disconnect(); TestBed.resetTestingModule(); });
  it('recovers after the first refresh fails during wake without another browser event', fakeAsync(() => {
    auth.ensureFreshSession = jasmine.createSpy().and.returnValues(Promise.resolve(false), Promise.resolve(true));
    void service.connect(); flushMicrotasks();
    for (let i = 0; i < 20; i++) void service.connect();
    tick(2499);
    expect(build).not.toHaveBeenCalled();
    tick(1);
    expect(connection.start).toHaveBeenCalledTimes(1);
    expect(service.connected()).toBeTrue();
  }));
  it('confirms recovery of a reconnected hub only for the active session', async () => {
    await service.connect();
    const reconnected = connection.onreconnected.calls.mostRecent().args[0];
    pool.reportSuccess.calls.reset();
    reconnected();
    expect(pool.reportSuccess).toHaveBeenCalledOnceWith(selected + '/hubs/realtime');
    auth.sessionGeneration.set(1);
    reconnected();
    expect(pool.reportSuccess).toHaveBeenCalledTimes(1);
  });
  it('does not schedule authentication retries for revoked sessions', fakeAsync(() => {
    auth.ensureFreshSession = jasmine.createSpy().and.resolveTo(false);
    auth.lastRefreshFailedPermanently = () => true;
    void service.connect(); tick(60000);
    expect(auth.ensureFreshSession).toHaveBeenCalledTimes(1);
    expect(build).not.toHaveBeenCalled();
  }));
  it('discards a failed refresh retry after the same device signs back in', fakeAsync(() => {
    auth.ensureFreshSession = jasmine.createSpy().and.resolveTo(false);
    void service.connect(); flushMicrotasks();
    auth.sessionGeneration.update((value: number) => value + 2);
    tick(60000);
    expect(auth.ensureFreshSession).toHaveBeenCalledTimes(1);
  }));
  it('rejects events from the previous login even if the account and device match', async () => {
    await service.connect();
    const listener = jasmine.createSpy('event'); service.events$.subscribe(listener);
    const previous = handlers.get('conversation.inboxState')!;
    auth.sessionGeneration.update((value: number) => value + 2);
    previous({ revision: 9 });
    expect(listener).not.toHaveBeenCalled();
    await service.connect();
    expect(build).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledOnceWith({ type: 'connected', payload: null });
    listener.calls.reset();
    handlers.get('conversation.inboxState')!({ revision: 10 });
    expect(listener).toHaveBeenCalledOnceWith({ type: 'conversation.inboxState', payload: { revision: 10 } });
  });
  it('honors disconnect while an unsuccessful start is checking another server', fakeAsync(() => {
    let finish!: (value: boolean) => void;
    pool.recover.and.returnValue(new Promise<boolean>(resolve => finish = resolve));
    connection.start.and.rejectWith({ statusCode: 503 });
    void service.connect(); flushMicrotasks();
    expect(pool.recover).toHaveBeenCalledTimes(1);
    void service.disconnect(); finish(true); tick(60000);
    expect(build).toHaveBeenCalledTimes(1);
    expect(service.connected()).toBeFalse();
  }));
  it('does not switch origin or rotate credentials for permissions, throttles or protocol errors', async () => {
    for (const statusCode of [403, 429, 426]) {
      connection.start.and.rejectWith({ statusCode }); await service.connect(); await service.disconnect();
    }
    expect(pool.recover).not.toHaveBeenCalled(); expect(auth.refreshToken).not.toHaveBeenCalled();
  });
  it('checks a healthy shared backup for an infrastructure error while keeping the session', async () => {
    connection.start.and.rejectWith({ statusCode: 503 }); await service.connect();
    expect(pool.recover).toHaveBeenCalledOnceWith('https://primary.test/hubs/realtime');
    expect(auth.refreshToken).not.toHaveBeenCalled(); expect(session().user.id).toBe('alice');
  });
  it('suppresses stale hub messages and wipe instructions after a different account enters', async () => {
    await service.connect(); const message = handlers.get('message.received')!, wipe = handlers.get('FORCE_WIPE')!;
    const listener = jasmine.createSpy('event'); service.events$.subscribe(listener);
    session.set({ user: { id: 'bob' }, device: { id: 'different' } });
    message({ text: 'old ciphertext' }); wipe({ code: 'FORCE_WIPE' }); expect(listener).not.toHaveBeenCalled();
  });
  it('checks a replacement promptly when an established connection loses its server', async () => {
    await service.connect();
    const reconnect = handlers.get('reconnecting')!;
    reconnect({ statusCode: 503 }); await Promise.resolve();
    expect(pool.recover).toHaveBeenCalledOnceWith('https://primary.test/hubs/realtime');
    pool.recover.calls.reset(); reconnect({ statusCode: 429 });
    expect(pool.recover).not.toHaveBeenCalled();
    session.set({ user: { id: 'bob' }, device: { id: 'other' } }); reconnect({ statusCode: 503 });
    expect(pool.recover).not.toHaveBeenCalled();
  });
  it('cannot publish connected state from a handshake that finishes after account switching', fakeAsync(() => {
    let finish!: () => void;
    connection.start.and.returnValue(new Promise<void>(resolve => { finish = resolve; }));
    const listener = jasmine.createSpy('event'); service.events$.subscribe(listener);
    void service.connect(); flushMicrotasks();
    session.set({ user: { id: 'bob' }, device: { id: 'other' } }); finish(); flushMicrotasks();
    expect(listener).not.toHaveBeenCalled(); expect(connection.stop).toHaveBeenCalled();
  }));
  it('opens the replacement hub after an old pending handshake releases its start promise', fakeAsync(() => {
    let rejectStart!: (error: unknown) => void;
    connection.start.and.returnValue(new Promise<void>((_resolve, reject) => { rejectStart = reject; }));
    const replacement: any = {
      state: HubConnectionState.Disconnected, on: () => undefined, off: () => undefined,
      onreconnecting: () => undefined, onreconnected: () => undefined, onclose: () => undefined,
      start: jasmine.createSpy('replacement.start').and.callFake(async () => { replacement.state = HubConnectionState.Connected; }),
      stop: jasmine.createSpy('replacement.stop').and.resolveTo(),
    };
    build.and.returnValues(connection as HubConnection, replacement as HubConnection);
    const urls = spyOn(HubConnectionBuilder.prototype, 'withUrl').and.callThrough();
    const listener = jasmine.createSpy('event'); service.events$.subscribe(listener);
    void service.connect(); flushMicrotasks();
    selected = 'https://backup.test'; pool.changes$.next(selected); flushMicrotasks();
    tick(0); flushMicrotasks();
    expect(build).toHaveBeenCalledTimes(1);
    rejectStart({ statusCode: 503 }); flushMicrotasks(); tick(0); flushMicrotasks();
    expect(build).toHaveBeenCalledTimes(2);
    expect(urls.calls.mostRecent().args[0]).toBe('https://backup.test/hubs/realtime');
    expect(replacement.start).toHaveBeenCalledTimes(1);
    expect(service.connected()).toBeTrue();
    expect(listener).toHaveBeenCalledOnceWith({ type: 'connected', payload: null });
  }));
  it('selects the prepared backup before opening its first hub', async () => {
    pool.prepareForRequest.and.callFake(async () => { selected = 'https://backup.test'; });
    const urls = spyOn(HubConnectionBuilder.prototype, 'withUrl').and.callThrough();
    await service.connect();
    expect(pool.prepareForRequest).toHaveBeenCalledTimes(1);
    expect(urls).toHaveBeenCalledOnceWith('https://backup.test/hubs/realtime', jasmine.any(Object));
    expect(urls.calls.first().args[1]).toEqual(jasmine.objectContaining({ timeout: 30000, withCredentials: false }));
  });
  it('does not open a hub for an owner that changed during endpoint preparation', async () => {
    pool.prepareForRequest.and.callFake(async () => { session.set({ user: { id: 'bob' }, device: { id: 'other' } }); });
    await service.connect();
    expect(build).not.toHaveBeenCalled();
  });
  it('cancels a deferred endpoint restart when the user logs out during the old handshake', fakeAsync(() => {
    let rejectStart!: (error: unknown) => void;
    connection.start.and.returnValue(new Promise<void>((_resolve, reject) => { rejectStart = reject; }));
    const listener = jasmine.createSpy('event'); service.events$.subscribe(listener);
    void service.connect(); flushMicrotasks();
    selected = 'https://backup.test'; pool.changes$.next(selected); flushMicrotasks();
    session.set(null); void service.disconnect(); flushMicrotasks();
    rejectStart({ statusCode: 503 }); flushMicrotasks(); tick(0); flushMicrotasks();
    expect(build).toHaveBeenCalledTimes(1);
    expect(service.connectionState()).toBe(HubConnectionState.Disconnected);
    expect(listener).not.toHaveBeenCalled();
  }));
  it('preserves a newer connected state when an old stop finishes late', async () => {
    await service.connect();
    let finishStop!: () => void;
    connection.stop.and.returnValue(new Promise<void>(resolve => { finishStop = resolve; }));
    const stopping = service.disconnect();
    const replacement: any = {
      state: HubConnectionState.Disconnected, on: () => undefined, off: () => undefined,
      onreconnecting: () => undefined, onreconnected: () => undefined, onclose: () => undefined,
      start: jasmine.createSpy('replacement.start').and.callFake(async () => { replacement.state = HubConnectionState.Connected; }),
      stop: jasmine.createSpy('replacement.stop').and.resolveTo(),
    };
    build.and.returnValue(replacement as HubConnection);
    await service.connect();
    expect(service.connected()).toBeTrue();
    finishStop(); await stopping;
    expect(service.connected()).toBeTrue();
  });
  it('coalesces concurrent starts before authentication or endpoint preparation finishes', async () => {
    let finishAuth!: (value: boolean) => void;
    auth.ensureFreshSession = jasmine.createSpy('fresh').and.returnValue(new Promise<boolean>(resolve => finishAuth = resolve));
    const starts = Array.from({ length: 40 }, () => service.connect());
    expect(starts.every(value => value === starts[0])).toBeTrue();
    expect(auth.ensureFreshSession).toHaveBeenCalledTimes(1);
    finishAuth(true); await Promise.all(starts);
    expect(connection.start).toHaveBeenCalledTimes(1);
    expect(pool.prepareForRequest).toHaveBeenCalledTimes(1);
  });
  it('cancels an initial authentication wait when explicitly disconnected', async () => {
    let finishAuth!: (value: boolean) => void;
    auth.ensureFreshSession = jasmine.createSpy().and.returnValue(new Promise<boolean>(resolve => finishAuth = resolve));
    const pending = service.connect(); await service.disconnect();
    finishAuth(true); await pending;
    expect(build).not.toHaveBeenCalled();
  });
  it('cannot reopen a hub after an explicit disconnect while the previous stop is pending', fakeAsync(() => {
    void service.connect(); flushMicrotasks();
    connection.state = HubConnectionState.Disconnected;
    let finishStop!: () => void;
    connection.stop.and.returnValue(new Promise<void>(resolve => finishStop = resolve));
    void service.connect(); flushMicrotasks();
    expect(connection.stop).toHaveBeenCalledTimes(1);
    void service.disconnect(); flushMicrotasks();
    finishStop(); flushMicrotasks();
    expect(build).toHaveBeenCalledTimes(1);
    expect(service.connectionState()).toBe(HubConnectionState.Disconnected);
  }));
  it('does not adopt another account when an old connection stop finishes late', fakeAsync(() => {
    void service.connect(); flushMicrotasks();
    connection.state = HubConnectionState.Disconnected;
    let finishStop!: () => void;
    connection.stop.and.returnValue(new Promise<void>(resolve => finishStop = resolve));
    void service.connect(); flushMicrotasks();
    session.set({ user: { id: 'bob' }, device: { id: 'other' } });
    finishStop(); flushMicrotasks();
    expect(build).toHaveBeenCalledTimes(1);
    expect(service.connectionState()).toBe(HubConnectionState.Disconnected);
  }));
  it('does not reuse an old connection attempt when the same account is activated again', fakeAsync(() => {
    void service.connect(); flushMicrotasks();
    connection.state = HubConnectionState.Disconnected;
    let finishStop!: () => void;
    connection.stop.and.returnValue(new Promise<void>(resolve => finishStop = resolve));
    void service.connect(); flushMicrotasks();
    auth.sessionGeneration.update((generation: number) => generation + 2);
    finishStop(); flushMicrotasks();
    expect(build).toHaveBeenCalledTimes(1);
    expect(service.connectionState()).toBe(HubConnectionState.Disconnected);
  }));
  it('spaces repeated failures and ignores incidental connect calls during backoff', fakeAsync(() => {
    connection.start.and.rejectWith({ statusCode: 503 });
    void service.connect(); flushMicrotasks();
    expect(connection.start).toHaveBeenCalledTimes(1);
    for (let index = 0; index < 40; index++) void service.connect();
    flushMicrotasks();
    expect(connection.start).toHaveBeenCalledTimes(1);
    tick(2500); flushMicrotasks();
    expect(connection.start).toHaveBeenCalledTimes(2);
    tick(4999); flushMicrotasks();
    expect(connection.start).toHaveBeenCalledTimes(2);
    tick(1); flushMicrotasks();
    expect(connection.start).toHaveBeenCalledTimes(3);
  }));
  it('coalesces online and resume events into one connection and clears its event listeners on destroy', fakeAsync(() => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    for (let index = 0; index < 10; index++) {
      window.dispatchEvent(new Event('online')); document.dispatchEvent(new Event('visibilitychange'));
    }
    tick(401); flushMicrotasks();
    expect(connection.start).toHaveBeenCalledTimes(1);
    service.ngOnDestroy(); flushMicrotasks();
    tick(2000); window.dispatchEvent(new Event('online')); tick(401); flushMicrotasks();
    expect(connection.start).toHaveBeenCalledTimes(1);
  }));
  it('checks a restored tab and retains a fast second wake after the first probe was cancelled', fakeAsync(() => {
    const visible = spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    connection.invoke.and.returnValues(new Promise(() => undefined), Promise.resolve([]));
    void service.connect(); flushMicrotasks();
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
    tick(401);
    expect(connection.invoke).not.toHaveBeenCalled();
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    tick(400);
    expect(connection.invoke).toHaveBeenCalledTimes(1);
    visible.and.returnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    visible.and.returnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    tick(1999);
    expect(connection.invoke).toHaveBeenCalledTimes(1);
    tick(1);
    expect(connection.invoke).toHaveBeenCalledTimes(2);
    tick(10001);
    expect(connection.stop).not.toHaveBeenCalled();
  }));

  it('never probes the previous account after a queued second wake', fakeAsync(() => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    void service.connect(); flushMicrotasks();
    window.dispatchEvent(new Event('online')); tick(400);
    window.dispatchEvent(new Event('online'));
    session.set({ user: { id: 'bob' }, device: { id: 'other' } });
    tick(2500);
    expect(connection.invoke).toHaveBeenCalledTimes(1);
    expect(connection.start).toHaveBeenCalledTimes(1);
  }));

  it('replaces a silent socket after wake without waiting for the full SignalR idle timeout', fakeAsync(() => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    connection.invoke.and.returnValue(new Promise(() => undefined));
    void service.connect(); flushMicrotasks();
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
    tick(400);
    expect(connection.invoke).toHaveBeenCalledOnceWith('Presence', []);
    tick(9999);
    expect(connection.stop).not.toHaveBeenCalled();
    tick(2);
    expect(connection.stop).toHaveBeenCalledTimes(1);
    expect(connection.start).toHaveBeenCalledTimes(2);
    expect(service.connected()).toBeTrue();
  }));
  it('keeps a live connection when a real event confirms activity before the wake probe returns', fakeAsync(() => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    connection.invoke.and.returnValue(new Promise(() => undefined));
    void service.connect(); flushMicrotasks();
    window.dispatchEvent(new Event('online')); tick(400);
    handlers.get('message.received')!({ id: 'fresh' });
    tick(20000);
    expect(connection.invoke).toHaveBeenCalledTimes(1);
    expect(connection.stop).not.toHaveBeenCalled();
    expect(connection.start).toHaveBeenCalledTimes(1);
  }));
  it('never carries a pending wake or a stalled probe across an explicit disconnect', fakeAsync(() => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    void service.connect(); flushMicrotasks();
    window.dispatchEvent(new Event('online'));
    void service.disconnect(); flushMicrotasks(); tick(500);
    expect(connection.start).toHaveBeenCalledTimes(1);
    connection.invoke.and.returnValue(new Promise(() => undefined));
    void service.connect(); flushMicrotasks();
    window.dispatchEvent(new Event('online')); tick(400);
    expect(connection.invoke).toHaveBeenCalledTimes(1);
    void service.disconnect(); flushMicrotasks(); tick(20000);
    expect(connection.start).toHaveBeenCalledTimes(2);
  }));
  it('forwards account app lock revisions only in the authenticated connection scope', async () => {
    await service.connect();
    const listener = jasmine.createSpy('revision'); service.events$.subscribe(listener);
    handlers.get('account.app-lock.updated')!({ revision: 2 });
    expect(listener).toHaveBeenCalledWith({ type: 'account.app-lock.updated', payload: { revision: 2 } });
    session.set({ user: { id: 'bob' }, device: { id: 'other' } });
    handlers.get('account.app-lock.updated')!({ revision: 3 });
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
