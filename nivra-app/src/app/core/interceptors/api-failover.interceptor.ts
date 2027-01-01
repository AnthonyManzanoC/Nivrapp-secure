import { HttpErrorResponse, HttpHandlerFn, HttpRequest, HttpResponse } from '@angular/common/http';
import { inject } from '@angular/core';
import { catchError, EMPTY, finalize, from, switchMap, takeUntil, tap, throwError, timeout, TimeoutError, timer } from 'rxjs';
import { ApiEndpointPool } from '../services/api-endpoint-pool.service';
import { AuthService } from '../services/auth.service';
import { NetworkPolicyService } from '../services/network-policy.service';

// Each of these POST endpoints only reads data. Exclude writes such as
// claiming a one-time prekey, marking a message read or sending ciphertext.
const chatQueries = new Set([
  '/keys/batch', '/ratchet/olm/directory', '/messages/sent-status',
  '/messages/history-recovery', '/messages/sync/read-state',
]);

export function apiFailoverInterceptor(req: HttpRequest<unknown>, next: HttpHandlerFn) {
  const pool = inject(ApiEndpointPool);
  if (!pool.isConfiguredUrl(req.url)) return next(req);
  const auth = inject(AuthService);
  const network = inject(NetworkPolicyService);
  const session = auth.session();
  const generation = auth.sessionGeneration?.();
  const path = new URL(req.url).pathname;
  const hybridWrite = req.method === 'POST' && (path.endsWith('/messages/ratchet') || path.endsWith('/messages/group-history/ratchet'));
  const messageBody = req.body && typeof req.body === 'object' ? req.body as { clientMessageId?: unknown } : null;
  const idempotentMessage = req.method === 'POST' && /^\/conversations\/[^/]+\/messages(?:\/(?:group-history\/)?ratchet)?$/.test(path)
    && typeof messageBody?.clientMessageId === 'string' && messageBody.clientMessageId.length > 0 && messageBody.clientMessageId.length <= 128;
  const sameSession = () => auth.sessionGeneration?.() === generation
    && auth.session()?.user.id === session?.user.id && auth.session()?.device.id === session?.device.id;
  // Resolution verifies an identifier without creating or rotating a session.
  const resolvingLogin = req.method === 'POST' && path === '/auth/login'
    && (req.body as { resolveOnly?: unknown } | null)?.resolveOnly === true;
  const chatRead = req.method === 'POST' && chatQueries.has(path);
  const safe = resolvingLogin || req.method === 'GET' || req.method === 'HEAD' || chatRead
    || (req.method === 'POST' && path === '/auth/credential') || idempotentMessage;
  // Downloads and uploads keep their own progress/limits; small read requests cannot hang forever.
  let smallBody = req.body == null;
  if (!smallBody && !(req.body instanceof Blob || req.body instanceof ArrayBuffer || req.body instanceof FormData)) {
    try { smallBody = JSON.stringify(req.body).length <= 1024 * 1024; } catch { /* Unsupported bodies retain their own lifecycle. */ }
  }
  const limited = smallBody && req.responseType !== 'arraybuffer' && !req.reportProgress;
  const send = (url: string) => {
    if (!sameSession()) return throwError(() => new Error('Session changed'));
    const startedAt = Date.now();
    const response = next(req.clone({ url })).pipe(tap(event => {
      if (event instanceof HttpResponse) {
        network.recordResponse(Date.now() - startedAt);
        if (event.ok) pool.reportSuccess(url);
      }
    }));
    return limited ? response.pipe(timeout({ each: network.requestTimeoutMs(req.method, path) })) : response;
  };
  const claimingCall = req.method === 'POST' && /^\/calls\/(?:start|[^/]+\/claim)$/.test(path);
  return from(pool.prepareForRequest(claimingCall || (req.method === 'POST' && path.startsWith('/auth/')))).pipe(switchMap(() => {
    const target = pool.rewrite(req.url);
    const standbySelected = Symbol('verified standby');
    let pending = true;
    const initial = send(target);
    const response = chatRead && limited ? initial.pipe(
      takeUntil(timer(network.probeTimeoutMs()).pipe(
        switchMap(() => from(pool.checkSlowRead(target, () => pending && sameSession()))),
        switchMap(changed => changed ? throwError(() => standbySelected) : EMPTY),
      )),
      finalize(() => { pending = false; }),
    ) : initial;
    return response.pipe(catchError(error => {
      if (error === standbySelected) {
        return sameSession() ? send(pool.rewrite(req.url)) : throwError(() => new Error('Session changed'));
      }
      if (error instanceof TimeoutError) network.recordTimeout();
      const oldHybridNode = hybridWrite && error instanceof HttpErrorResponse && error.status === 404 && !error.error?.code;
      if (!sameSession() || !(oldHybridNode || error instanceof TimeoutError || (error instanceof HttpErrorResponse
        && ([0, 502, 503, 504].includes(error.status) || idempotentMessage && error.status === 500)))) {
        return throwError(() => error);
      }
      return from(pool.recover(target)).pipe(switchMap(changed =>
        changed && safe && sameSession() ? send(pool.rewrite(req.url)) : throwError(() => error)));
    }));
  }));
}
