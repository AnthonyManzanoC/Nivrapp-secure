import { signal } from '@angular/core';
import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { AuthService } from '../../core/services/auth.service';
import { TranslateService } from '../../core/services/translate.service';
import { AuthPage } from './auth.page';

describe('AuthPage access safeguards', () => {
  let page: AuthPage;
  let auth: {
    busy: ReturnType<typeof signal<boolean>>;
    qrState: ReturnType<typeof signal<string>>;
    stopQrLogin: jasmine.Spy;
    loginWithAlias: jasmine.Spy;
    createPrivateAccount: jasmine.Spy;
    accountsBusy: ReturnType<typeof signal<boolean>>;
    cancelAddAccount: jasmine.Spy;
  };

  beforeEach(() => {
    auth = {
      busy: signal(false),
      qrState: signal('idle'),
      accountsBusy: signal(false),
      cancelAddAccount: jasmine.createSpy('cancelAddAccount').and.resolveTo(),
      stopQrLogin: jasmine.createSpy('stopQrLogin').and.resolveTo(),
      loginWithAlias: jasmine.createSpy('loginWithAlias').and.resolveTo(),
      createPrivateAccount: jasmine.createSpy('createPrivateAccount').and.resolveTo(),
    };
    TestBed.configureTestingModule({ providers: [
      { provide: AuthService, useValue: auth },
      { provide: TranslateService, useValue: {
        currentLanguage: signal('es'),
        instant: (_key: string, fallback: string) => fallback,
      } },
    ] });
    page = TestBed.runInInjectionContext(() => new AuthPage());
  });

  afterEach(() => page.ngOnDestroy());

  it('requests the encrypted history on the first QR and honors an explicit opt-out on the next code', async () => {
    const start = jasmine.createSpy().and.resolveTo({ qrData: 'nivra-test-device', expiresAt: new Date(Date.now() + 60000).toISOString() });
    Object.assign(auth, { startQrLogin: start });
    await Promise.all([page.openQr(), page.openQr()]);
    await page.openQr();
    expect(page.mode).toBe('qr');
    expect(start).toHaveBeenCalledOnceWith(true);
    await page.startQr(false);
    expect(page.qrIncludeHistory).toBeFalse();
    expect(start.calls.mostRecent().args).toEqual([false]);
    expect(page.qrDataUrl).toContain('data:image/png');
  });

  it('locks the selected QR history preference while the previous device is authorizing', async () => {
    const start = jasmine.createSpy();
    Object.assign(auth, { startQrLogin: start });
    page.mode = 'qr';
    auth.qrState.set('authorizing');
    await page.startQr(false);
    page.setMode('alias');
    await page.cancelAddingAccount();
    expect(page.mode).toBe('qr');
    expect(page.qrIncludeHistory).toBeTrue();
    expect(start).not.toHaveBeenCalled();
    expect(auth.stopQrLogin).not.toHaveBeenCalled();
    expect(auth.cancelAddAccount).not.toHaveBeenCalled();
  });

  it('drops the QR when leaving the tab and does not reuse stale form submissions', async () => {
    const start = jasmine.createSpy().and.resolveTo({ qrData: 'fixture', expiresAt: new Date(Date.now() + 60000).toISOString() });
    Object.assign(auth, { startQrLogin: start });
    page.alias = 'my.alias';
    page.password = 'my password';
    await page.openQr();
    await page.submitAlias();
    expect(auth.loginWithAlias).not.toHaveBeenCalled();
    expect(page.qrSecondsRemaining()).toBeGreaterThan(0);
    page.setMode('alias');
    expect(page.qrChallenge).toBeNull();
    expect(page.qrDataUrl).toBe('');
    expect(auth.stopQrLogin).toHaveBeenCalledTimes(1);
    await page.startQr(false);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('does not replace a pending return to the saved account with another login', async () => {
    auth.accountsBusy.set(true);
    page.alias = 'another.alias';
    page.password = 'another password';
    await page.submitAlias();
    await page.openQr();
    page.setAliasMode('private');
    expect(page.mode).toBe('alias');
    expect(page.aliasMode).toBe('login');
    expect(auth.loginWithAlias).not.toHaveBeenCalled();
  });

  it('never carries a previous password between sign-in and account creation', async () => {
    page.password = 'existing password';
    page.alias = 'saved.alias';
    page.setAliasMode('private');
    await page.submitAlias();
    expect(page.password).toBe('');
    expect(auth.createPrivateAccount).not.toHaveBeenCalled();
    page.setAliasMode('register');
    page.password = 'new password';
    page.alias = 'new.alias';
    page.displayName = 'Test';
    page.setAliasMode('login');
    expect(page.alias).toBe('');
    expect(page.password).toBe('');
    expect(page.displayName).toBe('');
  });

  it('explains a slow sign-in without sending another request and clears the hint on completion', fakeAsync(() => {
    let finish!: () => void;
    auth.loginWithAlias.and.returnValue(new Promise<void>(resolve => finish = resolve));
    page.alias = 'rio.azul57';
    page.password = 'valid password';
    void page.submitAlias();
    tick(4999);
    expect(page.slowAccess()).toBeFalse();
    tick(1);
    expect(page.slowAccess()).toBeTrue();
    void page.submitAlias();
    expect(auth.loginWithAlias).toHaveBeenCalledTimes(1);
    finish();
    flushMicrotasks();
    expect(page.slowAccess()).toBeFalse();
    expect(page.submitting).toBeFalse();
  }));

  it('preserves drafts between the two signup modes and only submits the chosen identity', async () => {
    page.setAliasMode('register');
    page.alias = ' @Rio.Azul57 ';
    page.displayName = '  Sol  ';
    page.password = 'valid password';
    page.setAliasMode('private');
    page.setAliasMode('register');
    await page.submitAlias();
    expect(auth.loginWithAlias).toHaveBeenCalledOnceWith('rio.azul57', 'valid password', 'register', 'Sol');
    expect(auth.createPrivateAccount).not.toHaveBeenCalled();
    page.setAliasMode('private');
    await page.submitAlias();
    expect(auth.createPrivateAccount).toHaveBeenCalledOnceWith('valid password');
  });

  it('suggests different valid words and rejects whitespace passwords before creating an account', async () => {
    page.setAliasMode('register');
    page.inspireAlias();
    const first = page.alias;
    page.inspireAlias();
    expect(page.alias.split('.')[0]).not.toBe(first.split('.')[0]);
    expect(page.validIdentifier()).toBeTrue();
    page.password = '          ';
    await page.submitAlias();
    page.setAliasMode('private');
    await page.submitAlias();
    expect(auth.loginWithAlias).not.toHaveBeenCalled();
    expect(auth.createPrivateAccount).not.toHaveBeenCalled();
  });

  it('hides a revealed password when another access method is selected', () => {
    page.password = 'a password kept for editing';
    page.passwordVisible = true;
    page.capsLockOn = true;
    page.setMode('qr');
    expect(page.passwordVisible).toBeFalse();
    expect(page.capsLockOn).toBeFalse();
    expect(page.password).toBe('a password kept for editing');
    page.passwordVisible = true;
    page.setAliasMode('private');
    expect(page.passwordVisible).toBeFalse();
  });

  it('clears unsent credentials before returning to the saved account', async () => {
    page.password = 'unsent private password'; page.code = '123456'; page.passwordVisible = true;
    await page.cancelAddingAccount();
    expect(auth.cancelAddAccount).toHaveBeenCalledTimes(1);
    expect(page.password).toBe(''); expect(page.code).toBe(''); expect(page.passwordVisible).toBeFalse();
  });

  it('conceals passwords when the app is hidden and clears the value on leaving access', () => {
    spyOnProperty(document, 'hidden', 'get').and.returnValue(true);
    page.password = 'private value';
    page.passwordVisible = true;
    page.onVisibilityChange();
    expect(page.passwordVisible).toBeFalse();
    expect(page.password).toBe('private value');
    page.ngOnDestroy();
    expect(page.password).toBe('');
  });

  it('reads Caps Lock state without changing the entered password', () => {
    page.password = 'Unchanged';
    page.updateCapsLock({ getModifierState: (key: string) => key === 'CapsLock' } as unknown as KeyboardEvent);
    expect(page.capsLockOn).toBeTrue();
    page.updateCapsLock({ getModifierState: () => false } as unknown as KeyboardEvent);
    expect(page.capsLockOn).toBeFalse();
    expect(page.password).toBe('Unchanged');
  });

  it('keeps one request and its access mode stable while authentication is pending', async () => {
    let finish!: () => void;
    auth.loginWithAlias.and.returnValue(new Promise<void>(resolve => { finish = resolve; }));
    page.alias = 'private.alias';
    page.password = 'my password';
    const pending = page.submitAlias();
    await page.submitAlias();
    page.setMode('qr');
    page.setAliasMode('private');
    expect(auth.loginWithAlias).toHaveBeenCalledTimes(1);
    expect(page.mode).toBe('alias');
    expect(page.aliasMode).toBe('login');
    finish();
    await pending;
    page.setMode('qr');
    expect(page.mode).toBe('qr');
  });

  it('requires ten characters for a new account while preserving existing login compatibility', async () => {
    page.setAliasMode('private');
    page.password = 'short';
    await page.submitAlias();
    expect(auth.createPrivateAccount).not.toHaveBeenCalled();
    expect(page.error).toContain('10');
    page.password = 'long enough password';
    await page.submitAlias();
    expect(auth.createPrivateAccount).toHaveBeenCalledOnceWith('long enough password');
    page.setAliasMode('login');
    page.alias = '123 456 789';
    page.password = 'older';
    await page.submitAlias();
    expect(auth.loginWithAlias).toHaveBeenCalledOnceWith('123 456 789', 'older', 'login', '');
  });
});
