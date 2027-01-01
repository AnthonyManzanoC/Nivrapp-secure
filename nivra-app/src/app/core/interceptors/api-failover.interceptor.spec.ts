import { HttpErrorResponse, HttpEventType, HttpHandlerFn, HttpRequest, HttpResponse, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed, fakeAsync, tick, flushMicrotasks } from '@angular/core/testing';
import { concat, firstValueFrom, lastValueFrom, NEVER, of, Subject, throwError } from 'rxjs';
import { API_POOL_RUNTIME, ApiEndpointPool } from '../services/api-endpoint-pool.service';
import { AuthService } from '../services/auth.service';
import { ClientCompatibilityService } from '../services/client-compatibility.service';
import { DeviceWipeService } from '../services/device-wipe.service';
import { NivraApiService } from '../services/nivra-api.service';
import { authInterceptor } from './auth.interceptor';
import { apiFailoverInterceptor } from './api-failover.interceptor';
import { NETWORK_POLICY_RUNTIME } from '../services/network-policy.service';

describe('transport failover request semantics', () => {
  const primary = 'https://primary.test', backup = 'https://backup.test';
  let selected: string, session: any, generation: number, recover: jasmine.Spy;
  it('replays only the read-only login step after a suspended node, never session creation', async () => {
    const attempts: string[] = [];
    const handler: HttpHandlerFn = req => {
      attempts.push(req.url);
      return req.url.startsWith(primary) ? throwError(() => new HttpErrorResponse({status: 503})) : of(new HttpResponse({status: 200}));
    };
    await run(new HttpRequest('POST', primary + '/auth/login', {resolveOnly:true}), handler);
    expect(attempts).toEqual([primary + '/auth/login', backup + '/auth/login']);
    selected = primary;
    await expectAsync(run(new HttpRequest('POST', primary + '/auth/login', {resolveOnly:false}), handler)).toBeRejected();
    expect(attempts.length).toBe(3);
  });

  const request = (method = 'GET', path = '/messages') => new HttpRequest(method, primary + path, null);
  const run = (req: HttpRequest<unknown>, handler: HttpHandlerFn) => TestBed.runInInjectionContext(() => firstValueFrom(apiFailoverInterceptor(req, handler)));
  beforeEach(() => {
    selected = primary; session = { user: { id: 'alice' }, device: { id: 'phone' } }; generation = 1;
    recover = jasmine.createSpy('recover').and.callFake(async () => { selected = backup; return true; });
    TestBed.configureTestingModule({ providers: [
      { provide: ApiEndpointPool, useValue: { prepareForRequest: async () => undefined, reportSuccess: () => undefined, isConfiguredUrl: (url: string) => new URL(url).origin === primary,
        rewrite: (url: string) => selected + new URL(url).pathname, recover } },
      { provide: AuthService, useValue: { session: () => session, sessionGeneration: () => generation } },
      { provide: NETWORK_POLICY_RUNTIME, useValue: { hints: () => ({}), onlineHint: () => true, now: () => Date.now(), random: () => .5 } },
    ] });
  });
  afterEach(() => TestBed.resetTestingModule());
  it('retries a read once after provider suspension', async () => {
    const next = jasmine.createSpy('next').and.callFake((req: HttpRequest<unknown>) => req.url.startsWith(primary)
      ? throwError(() => new HttpErrorResponse({ status: 503 })) : of(new HttpResponse({ body: { ok: true } })));
    await run(request(), next); expect(next).toHaveBeenCalledTimes(2);
    expect(next.calls.mostRecent().args[0].url).toBe(backup + '/messages');
  });
  it('recovers ICE from a verified standby before the call watchdog without replaying a start', fakeAsync(() => {
    const next = jasmine.createSpy('next').and.callFake((req: HttpRequest<unknown>) => req.url.startsWith(primary)
      ? NEVER : of(new HttpResponse({ body: { relayOnly: false } })));
    let result: unknown;
    void run(request('GET', '/calls/ice-config'), next).then(value => result = value);
    tick(7999);
    expect(next).toHaveBeenCalledTimes(1);
    tick(1);
    expect(next).toHaveBeenCalledTimes(2);
    expect(next.calls.mostRecent().args[0].url).toBe(backup + '/calls/ice-config');
    expect(result).toBeInstanceOf(HttpResponse);
  }));
  it('selects a backup for future traffic without duplicating uncertain message sends', async () => {
    const error = new HttpErrorResponse({ status: 0 });
    const next = jasmine.createSpy('next').and.returnValue(throwError(() => error));
    await expectAsync(run(request('POST', '/messages'), next)).toBeRejectedWith(error);
    expect(recover).toHaveBeenCalledTimes(1); expect(next).toHaveBeenCalledTimes(1);
  });
  it('replays an identified encrypted message once on the verified backup using the identical body', async () => {
    const body={clientMessageId:'stable-message',recipients:[{ciphertext:'persisted-ciphertext'}]};
    for(const status of [0,500,503]){
      selected=primary;recover.calls.reset();
      const next=jasmine.createSpy('next').and.callFake((req:HttpRequest<unknown>)=>req.url.startsWith(primary)
        ?throwError(()=>new HttpErrorResponse({status})):of(new HttpResponse({body:{id:'one-server-message'}})));
      const result=await run(new HttpRequest('POST',primary+'/conversations/chat/messages/ratchet',body),next);
      expect(result).toBeInstanceOf(HttpResponse);expect(next).toHaveBeenCalledTimes(2);
      expect(next.calls.allArgs().every(args=>args[0].body===body)).toBeTrue();
      expect(next.calls.mostRecent().args[0].url).toBe(backup+'/conversations/chat/messages/ratchet');
      expect(recover).toHaveBeenCalledTimes(1);
    }
  });
  it('replays only read-only key, history and receipt lookups after a failed host', async () => {
    const lookups = ['/messages/sent-status','/messages/history-recovery','/messages/sync/read-state','/ratchet/olm/directory','/keys/batch'];
    for (const path of [...lookups, '/messages/sync/read', '/ratchet/olm/devices/phone/prekey']) {
      selected = primary;
      const body = { clientMessageId:'stable', deviceIds:['phone'] };
      const handler = jasmine.createSpy('next').and.callFake((req:HttpRequest<unknown>) => req.url.startsWith(primary)
        ? throwError(() => new HttpErrorResponse({ status:503 })) : of(new HttpResponse({body:[]})));
      const result = run(new HttpRequest('POST',primary + path,body),handler);
      if (lookups.includes(path)) {
        expect(await result).toBeInstanceOf(HttpResponse);
        expect(handler).toHaveBeenCalledTimes(2);
        expect(handler.calls.mostRecent().args[0].body).toBe(body);
      } else {
        await expectAsync(result).toBeRejected();
        expect(handler).toHaveBeenCalledTimes(1);
      }
    }
  });

  it('checks a stalled receipt lookup early, never a pending message send or a consumed prekey', fakeAsync(() => {
    const check = jasmine.createSpy('check').and.callFake(async () => {selected=backup; return true;});
    (TestBed.inject(ApiEndpointPool) as any).checkSlowRead = check;
    const handler = jasmine.createSpy('next').and.callFake((req:HttpRequest<unknown>) => req.url.startsWith(primary)
      ? NEVER : of(new HttpResponse({body:{messageId:'id'}})));
    const send = (path:string) => TestBed.runInInjectionContext(() => apiFailoverInterceptor(
      new HttpRequest('POST',primary + path,{clientMessageId:'stable'}),handler).subscribe());
    const pending = send('/conversations/id/messages/ratchet');
    const claim = send('/ratchet/olm/devices/phone/prekey');
    const read = send('/messages/sent-status');
    tick(4999); expect(check).not.toHaveBeenCalled();
    tick(1); expect(check).toHaveBeenCalledTimes(1);
    expect(read.closed).toBeTrue();
    expect(handler.calls.allArgs().map(([arg])=>arg.url).filter(url=>url.startsWith(backup))).toEqual([backup+'/messages/sent-status']);
    expect(pending.closed).toBeFalse();
    expect(claim.closed).toBeFalse();
    pending.unsubscribe(); claim.unsubscribe();
  }));

  it('retains the original read on a slow single node when no standby is ready', fakeAsync(() => {
    (TestBed.inject(ApiEndpointPool) as any).checkSlowRead = async () => false;
    const body = new Subject<HttpResponse<unknown>>();
    let result: unknown;
    void run(request('POST','/messages/history-recovery'),()=>body).then(value=>result=value);
    tick(10000);
    body.next(new HttpResponse({body:[]})); flushMicrotasks();
    expect(result).toBeInstanceOf(HttpResponse);
    expect(recover).not.toHaveBeenCalled();
  }));

  it('does not replay an identified message when recovery crosses an account transition', async () => {
    recover.and.callFake(async()=>{generation++;selected=backup;return true;});
    const body={clientMessageId:'stable-message',recipients:[]};
    const next=jasmine.createSpy('next').and.returnValue(throwError(()=>new HttpErrorResponse({status:503})));
    await expectAsync(run(new HttpRequest('POST',primary+'/conversations/chat/messages/ratchet',body),next)).toBeRejected();
    expect(next).toHaveBeenCalledTimes(1);
  });
  it('keeps auth errors and user throttles on the same server', async () => {
    for (const status of [401, 403, 429]) await expectAsync(run(request(), () => throwError(() => new HttpErrorResponse({ status })))).toBeRejected();
    expect(recover).not.toHaveBeenCalled();
  });
  it('stops a delayed read retry when the user changes account during recovery', async () => {
    recover.and.callFake(async () => { session = { user: { id: 'bob' }, device: { id: 'other' } }; selected = backup; return true; });
    const next = jasmine.createSpy('next').and.returnValue(throwError(() => new HttpErrorResponse({ status: 0 })));
    await expectAsync(run(request(), next)).toBeRejected(); expect(next).toHaveBeenCalledTimes(1);
  });
  it('discards a retry after signing back into the original account and device', async () => {
    recover.and.callFake(async () => { generation += 2; selected = backup; return true; });
    const next = jasmine.createSpy('next').and.returnValue(throwError(() => new HttpErrorResponse({ status: 503 })));
    await expectAsync(run(request(), next)).toBeRejected();
    expect(next).toHaveBeenCalledTimes(1);
  });
  it('recovers away from an old node missing the hybrid write route without replaying the mutation', async () => {
    const next = jasmine.createSpy('next').and.returnValue(throwError(() => new HttpErrorResponse({ status: 404 })));
    await expectAsync(run(request('POST', '/conversations/chat/messages/ratchet'), next)).toBeRejected();
    expect(recover).toHaveBeenCalledWith(primary + '/conversations/chat/messages/ratchet'); expect(next).toHaveBeenCalledTimes(1);
  });
  it('does not interpret an authorized chat rejection as a server missing hybrid support', async () => {
    await expectAsync(run(request('POST', '/conversations/chat/messages/ratchet'), () => throwError(() => new HttpErrorResponse({ status: 404, error: { code: 'not_found' } })))).toBeRejected();
    expect(recover).not.toHaveBeenCalled();
  });
  it('times out a stalled read even after the HTTP Sent event and recovers once', fakeAsync(() => {
    const next = jasmine.createSpy('next').and.callFake((req: HttpRequest<unknown>) => req.url.startsWith(primary)
      ? concat(of({ type: HttpEventType.Sent }), NEVER) : of(new HttpResponse({ body: { ok: true } })));
    let response: unknown;
    TestBed.runInInjectionContext(() => { void lastValueFrom(apiFailoverInterceptor(request(), next)).then(value => { response = value; }); });
    tick(30001); flushMicrotasks();
    expect(recover).toHaveBeenCalledTimes(1); expect(next).toHaveBeenCalledTimes(2); expect(response).toBeInstanceOf(HttpResponse);
  }));
  it('lets a cold registration finish without sending a duplicate account request', fakeAsync(() => {
    const response = new Subject<HttpResponse<unknown>>();
    const next = jasmine.createSpy('next').and.returnValue(response);
    let registered = false;
    void run(request('POST', '/auth/register'), next).then(() => registered = true);
    tick(55000);
    expect(recover).not.toHaveBeenCalled();
    response.next(new HttpResponse({ body: {} })); flushMicrotasks();
    expect(registered).toBeTrue();
    expect(next).toHaveBeenCalledTimes(1);
  }));
  it('releases a stalled small mutation without replaying its body', fakeAsync(() => {
    const next = jasmine.createSpy('next').and.returnValue(concat(of({ type: HttpEventType.Sent }), NEVER));
    let failed = false;
    TestBed.runInInjectionContext(() => { void lastValueFrom(apiFailoverInterceptor(request('POST'), next)).catch(() => { failed = true; }); });
    tick(30001); flushMicrotasks();
    expect(failed).toBeTrue(); expect(recover).toHaveBeenCalledTimes(1); expect(next).toHaveBeenCalledTimes(1);
  }));
  it('lets a slow2G read complete after the old15second deadline without failover', fakeAsync(() => {
    TestBed.overrideProvider(NETWORK_POLICY_RUNTIME, { useValue: { hints: () => ({ effectiveType: '2g' }), onlineHint: () => true, now: () => Date.now(), random: () => .5 } });
    const body = new Subject<HttpResponse<unknown>>();
    let result: unknown;
    const next = jasmine.createSpy('next').and.returnValue(concat(of({ type: HttpEventType.Sent }), body));
    TestBed.runInInjectionContext(() => { void lastValueFrom(apiFailoverInterceptor(request(), next)).then(value => result = value); });
    tick(45000);
    expect(recover).not.toHaveBeenCalled();
    body.next(new HttpResponse({ body: { recovered: true } })); body.complete(); flushMicrotasks();
    expect(result).toBeInstanceOf(HttpResponse);
    expect(next).toHaveBeenCalledTimes(1);
  }));
});

describe('authenticated HTTP chain with a real endpoint pool', () => {
  const primary = 'https://primary.test', backup = 'https://backup.test', pin = 'a'.repeat(64);
  const ready = { status: 'ok', version: '12.0.9', failoverProtocol: 1, apiFailoverReady: true, multiInstanceReady: false, clusterFingerprint: pin,
    callProtocol: 2, minimumCallProtocol: 2, sharedStorageReady: true, realtimeSharedReady: true,
    durableSigningKeyReady: true, push: { fcm: false, webPush: true } };
  let api: NivraApiService, pool: ApiEndpointPool, http: HttpTestingController, probes: jasmine.Spy;
  beforeEach(() => {
    probes = jasmine.createSpy('readiness fetch').and.callFake(async () => new Response(JSON.stringify(ready)));
    TestBed.configureTestingModule({ providers: [
      provideHttpClient(withInterceptors([authInterceptor, apiFailoverInterceptor])), provideHttpClientTesting(),
      { provide: API_POOL_RUNTIME, useValue: { primary, origins: [primary, backup], expectedFingerprint: pin,
        fetch: probes, now: () => 100000, storage: { getItem: () => '', setItem: () => undefined } } },
      { provide: AuthService, useValue: { session: () => ({ user: { id: 'alice' }, device: { id: 'phone' } }),
        sessionGeneration: () => 0,
        accessToken: () => 'synthetic-access', hasFreshAccessToken: () => true,
        refreshToken: jasmine.createSpy('refresh').and.resolveTo(false), lastRefreshFailedPermanently: () => false } },
      { provide: DeviceWipeService, useValue: { nukeDevice: jasmine.createSpy('wipe') } },
      { provide: ClientCompatibilityService, useValue: { requireUpdate: jasmine.createSpy('requireUpdate') } },
    ] });
    api = TestBed.inject(NivraApiService); pool = TestBed.inject(ApiEndpointPool); http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => { http.verify(); TestBed.resetTestingModule(); });
  it('does not start a second call when the primary takes longer than the normal preparation window', async () => {
    let release!: (response: Response) => void;
    probes.and.callFake((url: string) => url.startsWith(primary)
      ? new Promise<Response>(resolve => release = resolve)
      : Promise.resolve(new Response(JSON.stringify(ready))));
    const result = firstValueFrom(api.post('/calls/start', { type: 'Voice' }));
    await new Promise(resolve => setTimeout(resolve, 1650));
    http.expectNone(primary + '/calls/start');
    release(new Response(null, { status: 503 }));
    await pool.prepare(); await Promise.resolve();
    const start = http.expectOne(backup + '/calls/start');
    expect(start.request.method).toBe('POST');
    start.flush({ id: 'only-once' });
    expect(await result).toEqual({ id: 'only-once' });
  });
  it('sends the first mutation only to the prepared backup with authentication and protocol headers', async () => {
    probes.and.callFake(async (url: string) => url.startsWith(primary)
      ? new Response('', { status: 503 }) : new Response(JSON.stringify(ready)));
    const result = firstValueFrom(api.post('/messages', { clientMessageId: 'synthetic-message' }));
    await pool.prepare(); await Promise.resolve();
    const sent = http.expectOne(backup + '/messages');
    expect(sent.request.headers.get('Authorization')).toBe('Bearer synthetic-access');
    expect(sent.request.headers.get('X-Nivra-Device-Id')).toBe('phone');
    expect(sent.request.headers.get('X-Nivra-Call-Protocol')).toBe('2');
    http.expectNone(primary + '/messages');
    for (const [, options] of probes.calls.allArgs()) {
      expect(options.credentials).toBe('omit'); expect(options.headers).toBeUndefined();
    }
    sent.flush({ ok: true }); expect(await result).toEqual({ ok: true });
  });
  it('retains the authenticated owner headers when a safe read is replayed on the verified backup', async () => {
    const result = firstValueFrom(api.get('/messages?before=synthetic'));
    await pool.prepare(); await Promise.resolve();
    const first = http.expectOne(primary + '/messages?before=synthetic');
    first.flush({}, { status: 503, statusText: 'Unavailable' });
    await pool.recover(primary + '/messages'); await Promise.resolve();
    const retried = http.expectOne(backup + '/messages?before=synthetic');
    expect(retried.request.headers.get('Authorization')).toBe('Bearer synthetic-access');
    expect(retried.request.headers.get('X-Nivra-Device-Id')).toBe('phone');
    expect(retried.request.headers.get('X-Nivra-Call-Protocol')).toBe('2');
    retried.flush({ ok: true }); expect(await result).toEqual({ ok: true });
  });
});
