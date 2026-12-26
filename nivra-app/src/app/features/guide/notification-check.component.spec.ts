import { signal } from '@angular/core';
import { fakeAsync, flushMicrotasks, TestBed, tick } from '@angular/core/testing';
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
  it('clears stale success offline, ignores late HTTP results, then rechecks once without prompting', fakeAsync(() => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    push.registeredOnServer.set(true);
    const fixture = TestBed.createComponent(NotificationCheckComponent);
    fixture.detectChanges(); flushMicrotasks(); fixture.detectChanges();
    const panel = fixture.componentInstance;
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('time')?.dateTime).toBe(panel.checkedAt()!.iso);
    expect(panel.registered()).toBeTrue();
    let late!: (reachable: boolean) => void;
    push.refreshStatus.and.returnValue(new Promise<boolean>(resolve => late = resolve));
    void panel.check();
    window.dispatchEvent(new Event('offline'));
    late(true); flushMicrotasks(); fixture.detectChanges();
    expect(panel.busy()).toBeFalse();
    expect(panel.reachable()).toBeFalse();
    expect(panel.registered()).toBeNull();
    expect(root.querySelector('time')).toBeNull();
    expect(root.textContent).not.toContain('Disponible');
    push.refreshStatus.and.resolveTo(true);
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('focus'));
    tick(300); flushMicrotasks(); fixture.detectChanges();
    expect(push.refreshStatus).toHaveBeenCalledTimes(3);
    expect(panel.registered()).toBeTrue();
    expect(root.querySelector('time')).not.toBeNull();
    expect(push.requestPermissionAndRegister).not.toHaveBeenCalled();
    fixture.destroy();
  }));

  it('rechecks a reopened Account disclosure and avoids hidden checks after a session switch', async () => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    const fixture = TestBed.createComponent(NotificationCheckComponent);
    const panel = fixture.componentInstance;
    const disclosure = document.createElement('details');
    disclosure.open = true;
    document.body.appendChild(disclosure);
    disclosure.appendChild(fixture.nativeElement);
    try {
      fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
      expect(panel.reachable()).toBeTrue();
        const toggled = () => new Promise<void>(resolve => disclosure.addEventListener('toggle', () => resolve(), { once: true }));
        const closed = toggled();
        disclosure.open = false;
        await closed;
      expect(panel.checked()).toBeFalse();
      session.set({ user: { id: 'bob' }, device: { id: 'b' } });
      fixture.detectChanges(); await fixture.whenStable();
      expect(push.refreshStatus).toHaveBeenCalledTimes(1);
      push.refreshStatus.and.resolveTo(false);
        const reopened = toggled();
        disclosure.open = true;
        await reopened;
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(push.refreshStatus).toHaveBeenCalledTimes(2);
      expect(panel.checked()).toBeTrue();
      expect(panel.reachable()).toBeFalse();
      expect(push.requestPermissionAndRegister).not.toHaveBeenCalled();
    } finally {
      fixture.destroy();
      disclosure.remove();
    }
  });

  it('ignores an old settings error when a newer check has already completed', async () => {
    spyOn(Capacitor, 'getPlatform').and.returnValue('android');
    const panel = create(); TestBed.flushEffects(); await Promise.resolve();
    const native = TestBed.inject(NativeDeviceService);
    let fail!: (error: Error) => void;
    (native.openNotificationSettings as jasmine.Spy).and.returnValue(new Promise<void>((_, reject) => fail = reject));
    const attempt = panel.settings('calls');
    await panel.check();
    fail(new Error('delayed result'));
    await attempt;
    expect(panel.notice()).toBe('');
    expect(panel.reachable()).toBeTrue();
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

  it('follows the live registration after revocation or background repair without another button press', async () => {
    push.registeredOnServer.set(true);
    const panel = create(); TestBed.flushEffects(); await Promise.resolve();
    expect(panel.registered()).toBeTrue();
    push.registeredOnServer.set(false);
    expect(panel.registered()).toBeFalse();
    push.registeredOnServer.set(true);
    expect(panel.registered()).toBeTrue();
    push.refreshStatus.and.resolveTo(false);
    await panel.check();
    expect(panel.registered()).toBeNull();
  });

  it('automatically rechecks once after returning from settings and never asks for a new permission', fakeAsync(() => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    spyOn(Capacitor, 'getPlatform').and.returnValue('android');
    push.permission.set('denied');
    const fixture = TestBed.createComponent(NotificationCheckComponent);
    fixture.detectChanges(); flushMicrotasks(); fixture.detectChanges();
    const panel = fixture.componentInstance;
    expect(panel.blocked()).toBeTrue();
    const native = TestBed.inject(NativeDeviceService);
    fixture.nativeElement.querySelector('button.primary').click(); flushMicrotasks();
    expect(native.openNotificationSettings).toHaveBeenCalledOnceWith('app');
    push.refreshStatus.and.callFake(async () => { push.permission.set('granted'); return true; });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    tick(300); flushMicrotasks();
    expect(push.refreshStatus).toHaveBeenCalledTimes(2);
    expect(panel.permissionOk()).toBeTrue();
    expect(push.requestPermissionAndRegister).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('focus'));
    fixture.destroy();
    tick(500);
    expect(push.refreshStatus).toHaveBeenCalledTimes(2);
  }));

  it('does not confuse a failed permission or registration attempt with an unreachable server', async () => {
    spyOn(Capacitor, 'getPlatform').and.returnValue('android');
    push.requestPermissionAndRegister.and.rejectWith(new Error('private plugin detail'));
    const panel = create(); TestBed.flushEffects(); await Promise.resolve();
    await panel.check(true);
    expect(panel.reachable()).toBeTrue();
    expect(panel.registered()).toBeFalse();
    expect(panel.notice()).toBe('COMMON.ACTION_ERROR');
    push.callChannelEnabled.set(false);
    await panel.check(true);
    expect(push.requestPermissionAndRegister).toHaveBeenCalledTimes(1);
  });

  it('shows the delivery limitation outside the collapsed test and avoids cloud registration claims on Windows', async () => {
    const fixture = TestBed.createComponent(NotificationCheckComponent);
    Object.defineProperty(fixture.componentInstance, 'desktop', { value: true });
    push.registeredOnServer.set(true);
    fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelectorAll('li').length).toBe(3);
    expect(root.textContent).toContain('Avisos en Windows');
    expect(root.textContent).not.toContain('Registro de este dispositivo');
    expect(root.querySelector('.limit')?.textContent).toContain('no garantizan la entrega');
    expect(root.querySelector('details .limit')).toBeNull();
  });

  it('never carries a late settings failure or registration attempt across accounts', async () => {
    spyOn(Capacitor, 'getPlatform').and.returnValue('android');
    const panel = create(); TestBed.flushEffects(); await Promise.resolve();
    let reject!: (reason: Error) => void;
    const native = TestBed.inject(NativeDeviceService);
    (native.openNotificationSettings as jasmine.Spy).and.returnValue(new Promise<void>((_, fail) => reject = fail));
    const old = panel.settings('calls');
    session.set(null);
    TestBed.flushEffects();
    reject(new Error('previous account'));
    await old;
    await panel.check(true);
    expect(panel.notice()).toBe('');
    expect(panel.checked()).toBeFalse();
    expect(push.requestPermissionAndRegister).not.toHaveBeenCalled();
    expect(push.refreshStatus).toHaveBeenCalledTimes(1);
  });
});
