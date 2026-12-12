import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Capacitor } from '@capacitor/core';
import { TranslateService } from '../../core/services/translate.service';
import { NotificationCheckComponent } from './notification-check.component';
import { AuthService } from '../../core/services/auth.service';
import { PushService } from '../../core/services/push.service';
import { NativeDeviceService } from '../../core/services/native-device.service';

describe('notification diagnosis lifecycle', () => {
  const session = signal<any>({ user: { id: 'alice' }, device: { id: 'a' } });
  let push: any;
  beforeEach(() => {
    session.set({ user: { id: 'alice' }, device: { id: 'a' } });
    push = {
      refreshStatus: jasmine.createSpy().and.resolveTo(true), requestPermissionAndRegister: jasmine.createSpy().and.resolveTo(true),
      registeredOnServer: signal(false), permission: signal('granted'), settingsBlocked: signal(null),
      callChannelEnabled: signal(true), serverReady: signal(true), registering: signal(false),
    };
    TestBed.configureTestingModule({ providers: [
      provideRouter([]),
      { provide: AuthService, useValue: { session, sessionGeneration: signal(0) } },
      { provide: PushService, useValue: push },
      { provide: NativeDeviceService, useValue: { openNotificationSettings: jasmine.createSpy().and.resolveTo() } },
      { provide: TranslateService, useValue: { instant: (_key: string, fallback: string) => fallback } },
    ] });
  });
  const create = () => TestBed.runInInjectionContext(() => new NotificationCheckComponent());
  it('checks automatically without prompting for permission', async () => {
    const panel = create(); TestBed.flushEffects(); await Promise.resolve();
    expect(push.refreshStatus).toHaveBeenCalledTimes(1);
    expect(push.requestPermissionAndRegister).not.toHaveBeenCalled();
    expect(panel.checked()).toBeTrue(); expect(panel.reachable()).toBeTrue();
  });
  it('ignores late results from another account', async () => {
    let finish!: (ok: boolean) => void;
    push.refreshStatus.and.returnValue(new Promise<boolean>(resolve => finish = resolve));
    const panel = create(); TestBed.flushEffects();
    session.set({ user: { id: 'bob' }, device: { id: 'b' } });
    push.refreshStatus.and.resolveTo(false); TestBed.flushEffects(); await Promise.resolve();
    finish(true); await Promise.resolve(); await Promise.resolve();
    expect(panel.reachable()).toBeFalse(); expect(panel.registered()).toBeNull();
  });
  it('keeps a completed diagnosis when credentials rotate for the same session', async () => {
    const panel = create(); TestBed.flushEffects(); await Promise.resolve();
    session.set({ ...session(), tokens: { accessToken: 'renewed' } });
    TestBed.flushEffects();
    expect(panel.checked()).toBeTrue();
    expect(push.refreshStatus).toHaveBeenCalledTimes(1);
  });
  it('shows both disabled Android channels and opens the corresponding settings from each row', async () => {
    spyOn(Capacitor, 'getPlatform').and.returnValue('android');
    push.settingsBlocked.set('messages');
    push.callChannelEnabled.set(false);
    const fixture = TestBed.createComponent(NotificationCheckComponent);
    fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const rows = Array.from(root.querySelectorAll<HTMLElement>('.channel-warning'));
    expect(rows.length).toBe(2);
    expect(root.querySelector('li')?.classList.contains('ok')).toBeFalse();
    expect(rows[0].textContent).toContain('mensajes');
    expect(rows[1].textContent).toContain('llamadas entrantes');
    for (const width of [320, 780]) {
      root.style.width = width + 'px';
      expect(rows.every(row => row.scrollWidth <= row.clientWidth)).withContext('diagnosis fits ' + width + ' px').toBeTrue();
    }
    for (const row of rows) row.querySelector('button')!.click();
    const settings = TestBed.inject(NativeDeviceService).openNotificationSettings as jasmine.Spy;
    expect(settings.calls.allArgs()).toEqual([['app'], ['calls']]);
  });
  it('offers retry after failure and registers only on explicit action', async () => {
    const panel = create(); TestBed.flushEffects(); await Promise.resolve();
    push.refreshStatus.and.rejectWith(new Error('offline'));
    await panel.check(); expect(panel.checked()).toBeTrue(); expect(panel.busy()).toBeFalse(); expect(panel.reachable()).toBeFalse();
    await panel.check(true); expect(push.requestPermissionAndRegister).toHaveBeenCalledTimes(1);
  });
});
