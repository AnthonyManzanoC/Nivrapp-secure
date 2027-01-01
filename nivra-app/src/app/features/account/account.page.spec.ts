import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { LoadingController } from '@ionic/angular/standalone';
import { AccountService } from '../../core/services/account.service';
import { AppLockService } from '../../core/services/app-lock.service';
import { AppSettingsService } from '../../core/services/app-settings.service';
import { AuthService } from '../../core/services/auth.service';
import { CallsService } from '../../core/services/calls.service';
import { NativeDeviceService } from '../../core/services/native-device.service';
import { PanicPinService } from '../../core/services/panic-pin.service';
import { PushService } from '../../core/services/push.service';
import { TranslateService } from '../../core/services/translate.service';
import { AccountPage } from './account.page';
import { DeviceAuthorityService } from '../../core/services/device-authority.service';

describe('Account recovery email profile binding', () => {
  let page: AccountPage;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [
      { provide: DeviceAuthorityService, useValue: { authority: signal(null) } },
      { provide: AuthService, useValue: { session: signal({ user: { email: 'perfil@nivra.test' } }) } },
      { provide: AccountService, useValue: { loading: signal(false), privacy: signal(null) } },
      { provide: AppLockService, useValue: {} },
      { provide: AppSettingsService, useValue: {} },
      { provide: CallsService, useValue: {} },
      { provide: TranslateService, useValue: { instant: (_key: string, fallback: string) => fallback } },
      { provide: PanicPinService, useValue: {} },
      { provide: PushService, useValue: {} },
      { provide: NativeDeviceService, useValue: {} },
      { provide: Router, useValue: {} },
      { provide: LoadingController, useValue: {} },
    ] });
    page = TestBed.runInInjectionContext(() => new AccountPage());
  });

  it('navigates by URL without disclosing draft data and restores a draft on return', () => {
    const router = TestBed.inject(Router);
    router.navigate = jasmine.createSpy().and.resolveTo(true);
    page.displayName = 'Mi borrador';
    page.openAccountSectionById('account-profile');
    expect(router.navigate).toHaveBeenCalledOnceWith(['/app/account'], {
      fragment: 'account-profile', queryParamsHandling: 'preserve', state: { nivraSettings: 'account-profile' },
    });
    page['showSection']('account-profile');
    expect(page.activeSection()).toBe('account-profile');
    page['showSection']('account-privacy');
    expect(page.sectionTitle('account-privacy')).toBe('Privacidad');
    page['showSection'](null);
    expect(page.activeSection()).toBeNull();
    expect(page.displayName).toBe('Mi borrador');
    page.ngOnDestroy();
  });

  it('leaves QR capture when navigating back and ignores unknown screen names', () => {
    const stop = spyOn(page, 'stopQrScanner').and.resolveTo();
    page['showSection']('account-link');
    expect(page.activeSection()).toBe('account-link');
    page['showSection']('not-an-account-page');
    expect(stop).toHaveBeenCalledTimes(1);
    expect(page.activeSection()).toBeNull();
    page.ngOnDestroy();
  });

  it('shows a verified recovery email in the readonly profile value', () => {
    page.onRecoveryEmailState({ email: 'recuperacion@nivra.test', verified: true });

    expect(page.recoveryEmailVerified).toBeTrue();
    expect(page.email).toBe('recuperacion@nivra.test');
  });

  it('does not retain a stale recovery email when verification is absent', () => {
    page.email = 'recuperacion@nivra.test';
    page.onRecoveryEmailState({ email: null, verified: false });

    expect(page.recoveryEmailVerified).toBeFalse();
    expect(page.email).toBe('perfil@nivra.test');
  });
});
