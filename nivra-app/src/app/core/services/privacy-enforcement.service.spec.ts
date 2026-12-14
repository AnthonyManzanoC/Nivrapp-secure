import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { PrivacyEnforcementService } from './privacy-enforcement.service';
import { AuthService } from './auth.service';
import { AccountService } from './account.service';
import { AppLockService } from './app-lock.service';
import { NativeDeviceService } from './native-device.service';

describe('Screen privacy across app lock and conversation changes', () => {
  const enabled = signal(false), locked = signal(true);
  const ownCapturePreference = signal<boolean | undefined>(undefined);
  const chatView = {};
  let native: jasmine.Spy, service: PrivacyEnforcementService;
  beforeEach(() => {
    enabled.set(false); locked.set(true);
    ownCapturePreference.set(undefined);
    native = jasmine.createSpy('screen policy').and.resolveTo();
    TestBed.configureTestingModule({ providers: [
      { provide: AuthService, useValue: { session: () => ({ user: { id: 'me', privacySettings: { allowScreenshots: false } } }) } },
      { provide: AccountService, useValue: { effectivePrivacy: () => ({ allowScreenshots: ownCapturePreference() }) } },
      { provide: AppLockService, useValue: { isEnabled: enabled, isContentLocked: locked } },
      { provide: NativeDeviceService, useValue: { setScreenshotsAllowed: native } },
    ] });
    service = TestBed.inject(PrivacyEnforcementService); TestBed.flushEffects();
  });
  it('protects startup/lock screens and keeps every screen protected while Safe Mode is enabled', () => {
    expect(native).toHaveBeenCalledWith(false);
    locked.set(false); enabled.set(true); TestBed.flushEffects();
    service.clearActiveConversation(chatView); TestBed.flushEffects();
    expect(service.screenshotsAllowed()).toBeFalse();
    enabled.set(false); TestBed.flushEffects(); expect(native.calls.mostRecent().args).toEqual([true]);
    locked.set(true); TestBed.flushEffects(); expect(native.calls.mostRecent().args).toEqual([false]);
  });
  it('continues respecting a remote participant after unlocking and leaving Safe Mode', () => {
    locked.set(false);
    service.setActiveConversation(chatView, { id: 'chat', participants: [
      { userId: 'me' }, { userId: 'peer', privacyPolicy: { allowScreenshots: false } },
    ] } as any); TestBed.flushEffects();
    expect(service.screenshotsAllowed()).toBeFalse();
    enabled.set(true); service.clearActiveConversation(chatView); TestBed.flushEffects();
    expect(service.screenshotsAllowed()).toBeFalse();
    enabled.set(false); TestBed.flushEffects(); expect(service.screenshotsAllowed()).toBeTrue();
  });
  it('honors my own capture preference in the chat and does not override a participant who opts out', () => {
    locked.set(false);
    ownCapturePreference.set(false);
    service.setActiveConversation(chatView, { id: 'chat', participants: [{ userId: 'me' }, { userId: 'peer' }] } as any);
    TestBed.flushEffects();
    expect(native.calls.mostRecent().args).toEqual([false]);
    ownCapturePreference.set(true);
    TestBed.flushEffects();
    expect(native.calls.mostRecent().args).toEqual([true]);
    service.setActiveConversation(chatView, { id: 'chat', participants: [{ userId: 'me' }, { userId: 'peer', privacyPolicy: { allowScreenshots: false } }] } as any);
    TestBed.flushEffects();
    expect(native.calls.mostRecent().args).toEqual([false]);
  });

  it('removes a leaving chat policy without clearing the next mounted chat', () => {
    locked.set(false);
    ownCapturePreference.set(true);
    const protectedChat = { id: 'private', participants: [
      { userId: 'me' }, { userId: 'peer', privacyPolicy: { allowScreenshots: false } },
    ] } as any;
    const allowedChat = { id: 'normal', participants: [{ userId: 'me' }, { userId: 'peer' }] } as any;
    const nextView = {};
    service.setActiveConversation(chatView, protectedChat);
    TestBed.flushEffects();
    expect(service.restriction()).toBe('participant');
    service.setActiveConversation(nextView, allowedChat);
    service.clearActiveConversation(chatView);
    TestBed.flushEffects();
    expect(service.screenshotsAllowed()).toBeTrue();
    service.setActiveConversation(nextView, protectedChat);
    service.clearActiveConversation(chatView);
    TestBed.flushEffects();
    expect(service.restriction()).toBe('participant');
    service.clearActiveConversation(nextView);
    TestBed.flushEffects();
    expect(native.calls.mostRecent().args).toEqual([true]);
  });

  it('applies a temporary view-once restriction even when the confirmed account permits screenshots', async () => {
    locked.set(false);
    ownCapturePreference.set(true);
    service.setActiveConversation(chatView, { id: 'chat', participants: [{ userId: 'me' }] } as any);
    TestBed.flushEffects();
    expect(native.calls.mostRecent().args).toEqual([true]);
    await service.protectSingleView(chatView);
    expect(native.calls.mostRecent().args).toEqual([false]);
    expect(service.restriction()).toBe('single-view');
    service.releaseSingleView({});
    expect(service.restriction()).toBe('single-view');
    service.releaseSingleView(chatView);
    TestBed.flushEffects();
    expect(native.calls.mostRecent().args).toEqual([true]);
  });
});
