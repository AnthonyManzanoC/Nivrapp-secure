import { HttpContextToken, HttpErrorResponse, HttpEvent, HttpHandlerFn, HttpRequest } from '@angular/common/http';
import { inject } from '@angular/core';
import { Observable, catchError, from, of, switchMap, throwError } from 'rxjs';
import { AuthService } from '../services/auth.service';
import { DeviceWipeService } from '../services/device-wipe.service';
import { NivraApiService, SKIP_AUTH } from '../services/nivra-api.service';
import { ClientCompatibilityService } from '../services/client-compatibility.service';
import { NIVRA_CALL_PROTOCOL, NIVRA_VERSION } from '../release';

const AUTH_RETRIED = new HttpContextToken<boolean>(() => false);

export function authInterceptor(req: HttpRequest<unknown>, next: HttpHandlerFn) {
  const auth = inject(AuthService);
  const api = inject(NivraApiService);
  const wipe = inject(DeviceWipeService);
  const compatibility = inject(ClientCompatibilityService);
  const trustedApi = api.isTrustedUrl(req.url);
  if (trustedApi) {
    req = req.clone({ setHeaders: { 'X-Nivra-Call-Protocol': String(NIVRA_CALL_PROTOCOL), 'X-Nivra-Client-Version': NIVRA_VERSION } });
  }
  const shouldAuthenticate = !req.context.get(SKIP_AUTH) && trustedApi;
  const token = auth.accessToken();
  const requestSession = auth.session();
  const requestGeneration = auth.sessionGeneration();
  const deviceId = requestSession?.device.id || '';
  const sameSession = () => auth.sessionGeneration() === requestGeneration
    && auth.session()?.user?.id === requestSession?.user?.id && auth.session()?.device.id === requestSession?.device.id;
  const guardResponse = (events: Observable<HttpEvent<unknown>>) => events.pipe(switchMap(event =>
    shouldAuthenticate && !sameSession() ? throwError(() => new Error('ACCOUNT_SESSION_CHANGED')) : of(event)));
  const authHeaders = () => ({
    ...(auth.accessToken() ? { Authorization: `Bearer ${auth.accessToken()}` } : {}),
    ...(deviceId ? { 'X-Nivra-Device-Id': deviceId } : {}),
  });
  // An unavailable renewal service must not permanently reject an encrypted
  // outbox item. No credentials or request body are included in this error.
  const renewalPending = () => throwError(() => new HttpErrorResponse({
    status: 503, statusText: 'Session renewal pending', url: req.url,
    error: { code: 'SESSION_RENEWAL_PENDING' },
  }));
  const handleError = (error: unknown): Observable<HttpEvent<unknown>> => {
    // A redirect does not transfer API authority to its final response origin.
    if (error instanceof HttpErrorResponse && error.url && !api.isTrustedUrl(error.url)) {
      return throwError(() => error);
    }
    if (trustedApi && sameSession() && error instanceof HttpErrorResponse && error.status === 426) {
      compatibility.requireUpdate();
    }
    if (shouldAuthenticate && requestSession && sameSession() && isForceWipeError(error)) {
      void wipe.nukeDevice();
      return throwError(() => error);
    }

    if (
      error instanceof HttpErrorResponse &&
      error.status === 401 &&
      shouldAuthenticate &&
      // A background request made while adding an account has no session to
      // renew or expire. Its 401 must never cancel the sign-in form.
      requestSession && token &&
      sameSession() &&
      !req.context.get(AUTH_RETRIED)
    ) {
      return from(auth.refreshToken()).pipe(
        switchMap((refreshed) => {
          if (!sameSession()) return throwError(() => error);
          if (!refreshed) {
            if (auth.lastRefreshFailedPermanently()) {
              void auth.logout(true);
              return throwError(() => error);
            }
            return renewalPending();
          }
          const retry = req.clone({
            context: req.context.set(AUTH_RETRIED, true),
            setHeaders: authHeaders(),
          });
          return guardResponse(next(retry)).pipe(catchError(handleError));
        }),
      );
    }

    return throwError(() => error);
  };
  if (shouldAuthenticate && token && !auth.hasFreshAccessToken()) {
    return from(auth.ensureFreshSession()).pipe(
      switchMap((refreshed) => {
        if (!sameSession()) return throwError(() => new Error('Session changed'));
        if (!refreshed) {
          if (auth.lastRefreshFailedPermanently()) {
            void auth.logout(true);
            return throwError(() => new HttpErrorResponse({
              status: 401,
              statusText: 'Unauthorized',
              url: req.url,
              error: { code: 'SESSION_EXPIRED' },
            }));
          }
          if (!auth.hasFreshAccessToken(0)) return renewalPending();
        }
        // Only transport failures may enter the refresh-on-401 handler. A rejected
        // local session must not send the pending body or start another renewal.
        return guardResponse(next(req.clone({ setHeaders: authHeaders() }))).pipe(catchError(handleError));
      }),
    );
  }

  const authedReq = shouldAuthenticate && (token || deviceId)
    ? req.clone({ setHeaders: authHeaders() })
    : req;

  return guardResponse(next(authedReq)).pipe(catchError(handleError));
}

function isForceWipeError(error: unknown): boolean {
  if (!(error instanceof HttpErrorResponse)) {
    return false;
  }

  const actionHeader = error.headers?.get('X-Nivra-Action');
  const body = typeof error.error === 'object' && error.error !== null
    ? error.error as { code?: unknown }
    : null;
  return actionHeader === 'FORCE_WIPE' || body?.code === 'FORCE_WIPE';
}
