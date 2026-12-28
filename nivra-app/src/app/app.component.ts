import { CommonModule } from '@angular/common';
import { CallReturnBarComponent } from './shared/call-return-bar.component';
import { globalCallReturnVisible } from './shared/call-return-visibility';
import { Component, DestroyRef, Injector, NgZone, computed, effect, inject, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { App } from '@capacitor/app';
import { Capacitor, SystemBars, SystemBarsStyle } from '@capacitor/core';
import { Keyboard, KeyboardResize, KeyboardStyle } from '@capacitor/keyboard';
import { StatusBar, Style } from '@capacitor/status-bar';
import { SystemUiService } from './core/services/system-ui.service';
import { NavigationEnd, Router } from '@angular/router';
import { IonApp, IonIcon, IonRouterOutlet, IonToast, Platform } from '@ionic/angular/standalone';
import { addIcons } from 'ionicons';
import { callOutline, chevronDownOutline, chevronUpOutline, shieldCheckmarkOutline, videocamOutline } from 'ionicons/icons';
import { AuthService } from './core/services/auth.service';
import { AccountService } from './core/services/account.service';
import { AppLockService } from './core/services/app-lock.service';
import { AppSettingsService } from './core/services/app-settings.service';
import type { CallsService } from './core/services/calls.service';
import type { ChatService } from './core/services/chat.service';
import { LocalHistoryService } from './core/services/local-history.service';
import { ContactBlockService } from './core/services/contact-block.service';
import { ContactSyncService } from './core/services/contact-sync.service';
import { DeviceWipeService } from './core/services/device-wipe.service';
import type { PushService } from './core/services/push.service';
import { SignalrService } from './core/services/signalr.service';
import { TranslatePipe } from './core/pipes/translate.pipe';
import { TranslateService } from './core/services/translate.service';
import { NativeDeviceService, type NativeShareIntent } from './core/services/native-device.service';
import { PerformanceModeService } from './core/services/performance-mode.service';
import { PrivacyEnforcementService } from './core/services/privacy-enforcement.service';
import { AppLockScreenComponent } from './shared/app-lock-screen.component';
import { WebLaunchService } from './core/services/web-launch.service';
import { DailyAppLaunchService } from './core/services/daily-app-launch.service';
import { HistoryApprovalDialogComponent } from './shared/history-approval-dialog.component';
import { AndroidUpdateService } from './core/services/android-update.service';
import { AndroidUpdateDialogComponent } from './shared/android-update-dialog.component';
import { DesktopUpdateService } from './core/services/desktop-update.service';
import { DesktopUpdateDialogComponent } from './shared/desktop-update-dialog.component';
import { LauncherAppearanceService } from './core/services/launcher-appearance.service';
import { AccountViewBoundaryService } from './core/services/account-view-boundary.service';
import type { AccountHistorySyncService } from './core/services/account-history-sync.service';

const CONTACT_ALIAS_PATTERN = /^[a-zA-Z0-9_.-]{3,32}$/;
interface NativeStatusBarSurface {
  color: string;
  style: Style;
  ensureVisible?: boolean;
}

@Component({
  selector: 'app-root',
  templateUrl: 'app.component.html',
  styleUrls: ['app.component.scss'],
  standalone: true,
  imports: [CallReturnBarComponent, CommonModule, TranslatePipe, IonApp, IonIcon, IonRouterOutlet, IonToast, AppLockScreenComponent, HistoryApprovalDialogComponent, AndroidUpdateDialogComponent, DesktopUpdateDialogComponent],
})
export class AppComponent {
  readonly accountView = inject(AccountViewBoundaryService);
  private readonly injector = inject(Injector);
  private accountHistorySync!: AccountHistorySyncService;
  private messagingLoad?: Promise<void>;
  readonly messagingReady = signal(false);
  readonly messagingUnavailable = signal(false);
  private readonly zone = inject(NgZone);
  private resumeOperation: { generation: number; promise: Promise<void> } | null = null;
  private systemBarUpdate: Promise<void> = Promise.resolve();
  private systemBarEpoch = 0;
  private lastSystemBarSurface?: NativeStatusBarSurface;
  private readonly nativeSystemBars = StatusBar;
  private readonly nativeEdgeBars = SystemBars;
  private readonly systemUi = inject(SystemUiService);
  private readonly auth = inject(AuthService);
  private readonly account = inject(AccountService);
  readonly appLock = inject(AppLockService);
  private readonly appSettings = inject(AppSettingsService);
  private chat!: ChatService;
  private readonly localHistory = inject(LocalHistoryService);
  private readonly contactBlocks = inject(ContactBlockService);
  private readonly contactSync = inject(ContactSyncService);
  private readonly deviceWipe = inject(DeviceWipeService);
  private push!: PushService;
  private readonly router = inject(Router);
  private readonly realtime = inject(SignalrService);
  private readonly translate = inject(TranslateService);
  private readonly nativeDevice = inject(NativeDeviceService);
  private readonly performanceMode = inject(PerformanceModeService);
  private readonly privacyEnforcement = inject(PrivacyEnforcementService);
  private readonly destroyRef = inject(DestroyRef);
  private calls!: CallsService;
  readonly webLaunch = inject(WebLaunchService);
  readonly dailyLaunch = inject(DailyAppLaunchService);
  protected readonly androidUpdates = inject(AndroidUpdateService);
  protected readonly desktopUpdates = inject(DesktopUpdateService);
  private readonly launcherAppearance = inject(LauncherAppearanceService);
  private readonly currentUrl = signal(this.router.url);
  // A scope change detaches the outlet for one frame. A lazy public route may
  // need longer, so never remount the previous chat shell with an empty session.
  readonly leavingWorkspace = computed(() => !this.auth.session() && /^\/app(?:[/?#;]|$)/.test(this.currentUrl()));
  readonly canRetryExit = computed(() => this.leavingWorkspace() && !this.router.currentNavigation());
  private readonly foreground = signal(document.visibilityState !== 'hidden');
  private readonly windowFocused = signal(document.hasFocus());
  private readonly dismissedWebVersion = signal<string | null>(null);
  readonly showWebUpdate = computed(() => {
    const version = this.webLaunch.availableVersion();
    return !!version && this.dismissedWebVersion() !== version && this.foreground()
      && this.accountView.ready() && !this.appLock.isContentLocked() && !this.dailyLaunch.visible()
      && this.canPresentDailyLaunch(this.currentUrl()) && this.canApplyWebUpdate();
  });
  readonly webUpdateButtons = computed(() => [
    { text: this.translate.instant('UPDATE.LATER', 'Más tarde'), role: 'cancel' },
    { text: this.translate.instant('UPDATE.WEB_RELOAD', 'Actualizar'), handler: () => this.webLaunch.applyAvailableUpdate(() => this.canApplyWebUpdate()) },
  ]);
  private startingServices: { generation: number; promise: Promise<void> } | null = null;
  private lastPushRouteKey = '';
  private lastNativeShareId = '';
  private initialAppRouteHandled = false;
  readonly showCallBanner = computed(() => {
    if (!this.messagingReady()) return false;
    return globalCallReturnVisible({ url: this.currentUrl(), authenticated: this.auth.isAuthenticated(),
      locked: this.appLock.isContentLocked(), active: Boolean(this.calls.activeCall()), phase: this.calls.phase() });
  });

  constructor() {
    effect(() => this.appSettings.publicSurface?.set(!this.currentUrl().startsWith('/app')));
    void this.translate;
    void this.performanceMode;
    void this.privacyEnforcement;
    // Pending revocations must run even on the public sign-in screen.
    void this.deviceWipe.processPendingAccountWipes().catch(() => undefined);
    const reconnect = () => {
      if (this.auth.isAuthenticated() && !this.messagingReady()) this.retryMessaging();
    };
    window.addEventListener('online', reconnect);
    this.destroyRef.onDestroy(() => window.removeEventListener('online', reconnect));
    // On installed clients attach native notification handlers immediately,
    // including when restoring a protected session or a cold-start intent.
    if (Capacitor.isNativePlatform() || location.protocol === 'file:') void this.loadMessaging().catch(() => undefined);
    void this.webLaunch.start(() => this.canApplyWebUpdate());
    effect(() => {
      const url = this.currentUrl();
      const accountId = this.auth.isAuthenticated() ? this.auth.session()?.user.id ?? null : null;
      const canShow = this.foreground() && this.canPresentDailyLaunch(url)
        && !this.appLock.isContentLocked() && this.canApplyWebUpdate();
      const ready = this.messagingReady() && !this.chat.loading();
      untracked(() => this.dailyLaunch.update({ accountId, canShow, ready }));
    });
    this.androidUpdates.start();
    effect(() => this.androidUpdates.safe.set(!this.appLock.isContentLocked() && !this.dailyLaunch.visible() && this.canApplyWebUpdate()));
    this.desktopUpdates.start();
    effect(() => this.desktopUpdates.safe.set(!this.appLock.isContentLocked() && !this.dailyLaunch.visible() && this.canApplyWebUpdate()));
    if (Capacitor.getPlatform() === 'android') {
      // Ionic overlays and router navigation retain their higher priorities.
      // At the root, background the existing activity instead of finishing it.
      const back = inject(Platform).backButton.subscribeWithPriority(-1, () => { void App.minimizeApp(); });
      this.destroyRef.onDestroy(() => back.unsubscribe());
    }
    this.bindAppLinks();
    this.bindNativeShares();
    this.bindAppLifecycleLock();
    // Refresher and account controls can render before the lazy chat route.
    // Register these shared arrows here so Ionicons never attempts a runtime
    // SVG URL lookup (which has no resource base in bundled WebViews).
    addIcons({ callOutline, chevronDownOutline, chevronUpOutline, shieldCheckmarkOutline, videocamOutline });
    void this.configureNativeKeyboard();

    const updateTimer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void this.webLaunch.checkForUpdate();
    }, 60_000);
    this.destroyRef.onDestroy(() => window.clearInterval(updateTimer));

    this.router.events
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((event) => {
        if (event instanceof NavigationEnd) {
          void this.webLaunch.start(() => this.canApplyWebUpdate());
          void this.webLaunch.checkForUpdate();
          const url = event.urlAfterRedirects || event.url;
          this.currentUrl.set(url);
          const path = this.safeAppRoute(url);
          if (path) {
            if (!this.initialAppRouteHandled) {
              this.initialAppRouteHandled = true;
              void this.restoreLastAppRoute(path);
            } else {
              this.persistLastAppRoute(path);
            }
          }
        }
      });

    this.realtime.events$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((event) => {
        if (this.shouldForceWipe(event)) {
          void this.deviceWipe.nukeDevice();
          return;
        }
        if (this.messagingReady()) void this.push.notifyRealtimeEvent(event);
      });

    effect(() => {
      const settings = this.appSettings.settings();
      untracked(() => void this.nativeDevice.configureRaiseGestures(settings));
    });

    effect(() => {
      const light = this.appSettings.resolvedLightTheme();
      const url = this.currentUrl();
      const activeCall = this.messagingReady() && Boolean(this.calls.activeCall());
      const surface = this.systemUi.darkOverlay()
        ? { color: '#070b0d', style: Style.Dark, ensureVisible: true }
        : this.nativeStatusBarSurface(light, url, activeCall);
      untracked(() => void this.configureNativeSystemBars(surface));
    });

    effect(() => {
      if (this.auth.isAuthenticated()) {
        // Switching saved accounts leaves isAuthenticated() true. The new
        // installation membership still needs its own startup pass.
        const generation = this.auth.sessionGeneration();
        untracked(() => void this.startAuthenticatedServices(generation));
        untracked(() => void this.openPendingNativeShare());
      } else {
        this.messagingUnavailable.set(false);
        void this.realtime.disconnect();
      }
    });

    effect(() => {
      const request = this.auth.forceWipeRequested();
      const scope = this.auth.forceWipeScope();
      if (request > 0 && scope && scope.generation === this.auth.sessionGeneration()) {
        untracked(() => void this.deviceWipe.wipeAccount(scope));
      }
    });

    effect(() => {
      if (!this.messagingReady()) return;
      const url = this.currentUrl();
      const selected = this.chat.selectedConversationId();
      const [, area, tab, id, extra] = url.split(/[?#]/, 1)[0].split('/');
      const opened = area === 'app' && tab === 'chats' && !extra ? id : undefined;
      const visible = this.foreground() && this.windowFocused() && this.accountView.ready() && !this.appLock.isContentLocked() && opened === selected;
      this.push.setVisibleConversation(visible ? selected : null);
    });

    effect(() => {
      if (!this.messagingReady()) return;
      const message = this.push.lastMessage();
      const data = message?.data as Record<string, string> | undefined;
      if (!this.auth.isAuthenticated() || !data || !this.accountView.ready()) {
        return;
      }
      if (data['nivraRouteIntent'] !== 'tap') {
        return;
      }
      const session = this.auth.session()!;
      if ((data['recipientUserId'] && data['recipientUserId'] !== session.user.id)
        || (data['recipientDeviceId'] && data['recipientDeviceId'] !== session.device.id)) return;
      const routeIdentity = data['nivraIntentId'] || data['messageId'] || data['callId'] || data['tag'];
      const key = `${session.user.id}:${session.device.id}:${routeIdentity || JSON.stringify(data)}`;
      if (key === this.lastPushRouteKey) {
        return;
      }
      this.lastPushRouteKey = key;
      const pushType = (data['type'] || '').replace(/_/g, '-').toLowerCase();
      if (data['callId'] || pushType.includes('call')) {
        void this.router.navigateByUrl('/app/calls');
      } else if (pushType === 'contact-joined') {
        void this.router.navigateByUrl('/app/world');
      } else if (pushType.startsWith('vault-') && data['roomId']) {
        void this.router.navigate(['/app/vault'], { queryParams: { room: data['roomId'] } });
      } else if (data['communityId']) {
        void this.router.navigate(['/app/communities'], { queryParams: { id: data['communityId'] } });
      } else if (data['conversationId']) {
        void this.router.navigateByUrl(`/app/chats/${encodeURIComponent(data['conversationId'])}`);
      }
    });
  }

  private canApplyWebUpdate(): boolean {
    if (this.messagingReady?.() === false && this.auth.isAuthenticated()) return false;
    const history = this.chat?.deviceHistory;
    const hasDraft = Array.from(document.querySelectorAll('ion-textarea,textarea,input.ng-dirty,[contenteditable="true"]'))
      .some(element => {
        if (element instanceof HTMLInputElement && !['text', 'search', 'email', 'password', 'url', 'tel', 'number'].includes(element.type)) return false;
        return ('value' in element ? String(element.value ?? '') : element.textContent ?? '').trim().length > 0;
      });
    const hasOverlay = Array.from(document.querySelectorAll('ion-modal,ion-alert,ion-action-sheet,ion-popover'))
      .some(element => 'isOpen' in element && Boolean(element.isOpen));
    // The URL may still be a private route while second-account navigation is
    // pending. Reloading here would discard the in-memory sign-in intent.
    return !this.auth.busy() && !this.auth.addingAccount() && !this.auth.accountsBusy()
      && !this.calls?.activeCall() && !this.calls?.resumableCall()
      && !this.chat?.uploading() && !history?.approvingRequestId()
      && history?.state() !== 'syncing' && !history?.pendingRequests().length && !hasDraft && !hasOverlay;
  }

  dismissWebUpdate(role?: string): void {
    if (role === 'cancel' || role === 'timeout') this.dismissedWebVersion.set(this.webLaunch.availableVersion());
  }

  retryExit(): void {
    if (!this.canRetryExit()) return;
    // Navigation alone is safe to retry. Never revoke the session twice or
    // discard the saved return account while opening the add-account form.
    const target = this.auth.addingAccount() ? '/auth' : '/welcome';
    void this.router.navigateByUrl(target, { replaceUrl: true }).catch(() => undefined);
  }

  private canPresentDailyLaunch(url: string): boolean {
    // Deep links, composing/sharing and call screens must stay immediately usable.
    return /^\/app\/(?:chats(?:\/[A-Za-z0-9_-]+)?|world|account)(?:[?#].*)?$/.test(url);
  }

  private async configureNativeKeyboard(): Promise<void> {
    try {
      await Keyboard.setResizeMode({ mode: KeyboardResize.Body });
      await Keyboard.setStyle({ style: this.appSettings.resolvedLightTheme() ? KeyboardStyle.Light : KeyboardStyle.Dark });
    } catch {
      // Web and desktop do not expose the native keyboard bridge.
    }
  }

  private async configureNativeSystemBars(surface: NativeStatusBarSurface): Promise<void> {
    this.lastSystemBarSurface = surface;
    const epoch = ++this.systemBarEpoch;
    this.systemBarUpdate = this.systemBarUpdate.catch(() => undefined).then(async () => {
      try {
        if (epoch !== this.systemBarEpoch) return;
        await this.nativeSystemBars.setOverlaysWebView({ overlay: false }).catch(() => undefined);
        if (epoch !== this.systemBarEpoch) return;
        await this.nativeSystemBars.setStyle({ style: surface.style }).catch(() => undefined);
        if (epoch !== this.systemBarEpoch) return;
        await this.nativeSystemBars.setBackgroundColor({ color: surface.color }).catch(() => undefined);
        if (epoch !== this.systemBarEpoch) return;
        if (Capacitor.getPlatform() === 'android') {
          // Capacitor reapplies its own edge-to-edge icon style when Android rotates.
          await this.nativeEdgeBars.setStyle({
            style: surface.style === Style.Light ? SystemBarsStyle.Light : SystemBarsStyle.Dark,
          }).catch(() => undefined);
          if (epoch !== this.systemBarEpoch) return;
        }
        await this.nativeDevice?.configureNavigationBar?.(surface.color, surface.style === Style.Light);
        if (surface.ensureVisible && epoch === this.systemBarEpoch) await this.nativeSystemBars.show();
      } catch {
        // Web, desktop, and some Android shells do not expose the native status bar bridge.
      }
    });
    await this.systemBarUpdate;
  }

  private nativeStatusBarSurface(light: boolean, url: string, activeCall: boolean): NativeStatusBarSurface {
    const path = this.pathFromUrl(url);
    const darkSurface = (color = '#070b0d'): NativeStatusBarSurface => ({ color, style: Style.Dark });
    const lightSurface = (color = '#f8fafc'): NativeStatusBarSurface => ({ color, style: Style.Light });

    if (path.startsWith('/welcome')) {
      return light ? lightSurface('#f7f8f2') : darkSurface('#0d1815');
    }

    if (activeCall && path.startsWith('/app/calls')) {
      return darkSurface('#030607');
    }

    if (this.isChatDetailPath(path)) {
      return light ? lightSurface('#ffffff') : darkSurface('#080d0f');
    }

    if (path.startsWith('/app/chats')) {
      return light ? lightSurface('#ffffff') : darkSurface('#080d0f');
    }

    if (
      path.startsWith('/app/account')
      || path.startsWith('/app/world')
      || path.startsWith('/app/vault')
      || path.startsWith('/app/share')
      || path.startsWith('/contact')
      || path.startsWith('/vault/invite')
      || path.startsWith('/auth')
    ) {
      return light ? lightSurface('#f8fafc') : darkSurface('#070b0d');
    }

    return light ? lightSurface('#f8fafc') : darkSurface('#070b0d');
  }

  private pathFromUrl(url: string): string {
    return (url || '/').split(/[?#]/)[0] || '/';
  }

  private isChatDetailPath(path: string): boolean {
    return /^\/app\/chats\/[^/]+/.test(path);
  }

  private bindAppLinks(): void {
    void App.getLaunchUrl().then(event => { if (event?.url) this.zone.run(() => this.handleAppUrlOpen(event.url)); }).catch(() => undefined);
    void App.addListener('appUrlOpen', (event) => this.zone.run(() => this.handleAppUrlOpen(event.url)))
      .then((handle) => this.destroyRef.onDestroy(() => void handle.remove()))
      .catch(() => undefined);
  }

  private bindNativeShares(): void {
    void this.nativeDevice.onNativeShareIntent((share) => {
      void this.openNativeShare(share);
    })
      .then((handle) => {
        if (handle) {
          this.destroyRef.onDestroy(() => void handle.remove());
        }
      })
      .catch(() => undefined);

    window.setTimeout(() => void this.openPendingNativeShare(), 0);
  }

  private async openPendingNativeShare(): Promise<void> {
    const share = await this.nativeDevice.getPendingShareIntent();
    await this.openNativeShare(share);
  }

  private async openNativeShare(share: NativeShareIntent | null | undefined): Promise<void> {
    if (!this.auth.isAuthenticated() || !this.hasNativeShareContent(share)) {
      return;
    }
    if (share.id === this.lastNativeShareId && this.router.url.startsWith('/app/share')) {
      return;
    }
    this.lastNativeShareId = share.id;
    await this.router.navigate(['/app/share'], { queryParams: { share: share.id } });
  }

  private bindAppLifecycleLock(): void {
    let nativeActive = true;
    const synchronizeForeground = () => {
      const active = nativeActive && document.visibilityState !== 'hidden';
      const wasActive = this.foreground();
      this.foreground.set(active);
      if (!active) this.appLock.lock();
      else if (!wasActive) void this.handleAppResume();
    };
    const restorePage = (event: PageTransitionEvent) => {
      if (event.persisted && this.foreground() && document.visibilityState !== 'hidden') void this.handleAppResume();
    };
    const synchronizeFocus = () => this.windowFocused.set(document.hasFocus());
    document.addEventListener('visibilitychange', synchronizeForeground);
    window.addEventListener('pageshow', restorePage);
    window.addEventListener('focus', synchronizeFocus);
    window.addEventListener('blur', synchronizeFocus);
    this.destroyRef.onDestroy(() => {
      document.removeEventListener('visibilitychange', synchronizeForeground);
      window.removeEventListener('pageshow', restorePage);
      window.removeEventListener('focus', synchronizeFocus);
      window.removeEventListener('blur', synchronizeFocus);
    });
    if (Capacitor.isNativePlatform()) {
      void this.nativeDevice.addPushMessagesDeletedListener?.(() => {
        if (this.foreground() && document.visibilityState !== 'hidden') void this.handleAppResume();
      }).then(async handle => {
        if (!handle) return;
        if (this.destroyRef.destroyed) await handle.remove();
        else this.destroyRef.onDestroy(() => void handle.remove());
      }).catch(() => undefined);
      void App.addListener('appStateChange', ({ isActive }) => {
        nativeActive = isActive;
        synchronizeForeground();
      }).then(async (handle) => {
        if (this.destroyRef.destroyed) await handle.remove();
        else this.destroyRef.onDestroy(() => void handle.remove());
      }).catch(() => undefined);
    }
  }

  private handleAppResume(): Promise<void> {
    const generation = this.auth.sessionGeneration();
    if (this.resumeOperation?.generation === generation) return this.resumeOperation.promise;
    if (this.lastSystemBarSurface) void this.configureNativeSystemBars(this.lastSystemBarSurface);
    void this.webLaunch.checkForUpdate();
    void this.appLock.refreshBiometryAvailability().catch(() => undefined);
    const promise = this.resumeExistingSession().catch(() => undefined).finally(() => {
      if (this.resumeOperation?.promise === promise) this.resumeOperation = null;
    });
    this.resumeOperation = { generation, promise };
    return promise;
  }

  private async resumeExistingSession(): Promise<void> {
    if (!this.auth.isAuthenticated()) {
      await this.auth.ensureSessionRestored();
    }
    if (this.destroyRef.destroyed || !this.foreground() || !this.auth.isAuthenticated()) {
      return;
    }
    const generation = this.auth.sessionGeneration();
    if (!this.chat) {
      await this.loadMessaging();
      if (!this.chat || this.destroyRef.destroyed || !this.foreground() || !this.auth.isAuthenticated()
          || generation !== this.auth.sessionGeneration()) return;
      void this.startAuthenticatedServices(generation);
    }
    void this.localHistory.retryNativeStorage().catch(() => undefined);
    void this.contactBlocks.refresh(true).catch(() => undefined);
    void this.account.refreshPrivacy().catch(() => undefined);
    if (Capacitor.isNativePlatform()) void this.push.resumeNativeRegistration().catch(() => undefined);
    void this.realtime.connect().catch(() => undefined);
    this.accountHistorySync.resume();
    await this.chat.resumeSoftSync().catch(() => undefined);
  }

  private safeAppRoute(url: string): string | null {
    const path = (url || '').split(/[?#]/)[0];
    return /^\/app\/(?:chats(?:\/[A-Za-z0-9_-]+)?|world|vault|calls|account)$/.test(path) ? path : null;
  }

  private routeStorageKey(userId: string): string {
    return `nivra.lastAppRoute.${userId}`;
  }

  private persistLastAppRoute(path: string): void {
    const userId = this.auth.session()?.user.id;
    if (!userId) return;
    try {
      localStorage.setItem(this.routeStorageKey(userId), path);
    } catch {
      // Restoring the last tab is a convenience; it must not block navigation.
    }
  }

  private async restoreLastAppRoute(initialPath: string): Promise<void> {
    const userId = this.auth.session()?.user.id;
    if (!userId || this.auth.consumeFreshAuthNavigation()) {
      this.persistLastAppRoute(initialPath);
      return;
    }
    let savedPath = '';
    try {
      savedPath = localStorage.getItem(this.routeStorageKey(userId)) || '';
    } catch {
      // Continue with the normal Chats landing page if storage is unavailable.
    }
    const safeSavedPath = this.safeAppRoute(savedPath);
    if (initialPath === '/app/chats' && safeSavedPath && safeSavedPath !== initialPath) {
      await this.router.navigateByUrl(safeSavedPath, { replaceUrl: true });
      return;
    }
    this.persistLastAppRoute(initialPath);
  }

  private handleAppUrlOpen(rawUrl: string): void {
    if (!rawUrl) {
      return;
    }

    try {
      const url = new URL(rawUrl);
      if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || url.hostname.toLowerCase() !== 'nivrapp-secure.vercel.app') {
        return;
      }

      const path = url.pathname.replace(/\/+$/, '');
      if (path === '/group/invite') {
        const code = url.hash.slice(1);
        if (/^[A-Za-z0-9_-]{43}$/.test(code)) void this.router.navigateByUrl('/group/invite#' + code);
        return;
      }
      if (path === '/recover') {
        void this.router.navigateByUrl('/recover' + url.hash);
        return;
      }
      if (path === '/contact') {
        const alias = this.normalizeContactAlias(url.searchParams.get('alias') || '');
        if (alias) {
          void this.router.navigate(['/contact'], { queryParams: { alias } });
        }
        return;
      }

      if (path === '/vault/invite') {
        const code = (url.searchParams.get('code') || '').trim();
        if (code) {
          void this.router.navigate(['/vault/invite'], { queryParams: { code } });
        }
      }
    } catch {
      // Ignore URLs that do not belong to Nivra app links.
    }
  }

  private normalizeContactAlias(value: string): string {
    const alias = value.trim().replace(/^@+/, '');
    return CONTACT_ALIAS_PATTERN.test(alias) ? alias.toLowerCase() : '';
  }

  private hasNativeShareContent(share: NativeShareIntent | null | undefined): share is NativeShareIntent {
    return Boolean(
      share?.id
      && ((share.files?.length ?? 0) > 0 || share.text?.trim() || share.subject?.trim()),
    );
  }

  private shouldForceWipe(event: { type: string; payload: unknown }): boolean {
    const payload = event.payload && typeof event.payload === 'object'
      ? event.payload as { code?: unknown; deviceId?: unknown; userId?: unknown }
      : null;
    const currentDeviceId = this.auth.session()?.device.id;
    const currentUserId = this.auth.session()?.user.id;
    if (!currentUserId || !currentDeviceId || payload?.deviceId !== currentDeviceId
      || (payload.userId && payload.userId !== currentUserId)) return false;
    if (event.type === 'FORCE_WIPE') {
      return !payload?.deviceId || payload.deviceId === currentDeviceId;
    }
    if (payload?.code === 'FORCE_WIPE') {
      return !payload.deviceId || payload.deviceId === currentDeviceId;
    }
    return event.type === 'device.revoked' && (!payload?.deviceId || payload.deviceId === currentDeviceId);
  }

  async openActiveCall(): Promise<void> {
    await this.router.navigateByUrl('/app/calls');
  }

  private loadMessaging(): Promise<void> {
    if (this.messagingLoad) return this.messagingLoad;
    this.messagingLoad = import('./core/services/messaging-runtime').then(({ messagingRuntime }) => {
      if (this.destroyRef.destroyed) return;
      const runtime = messagingRuntime(this.injector);
      this.chat = runtime.chat;
      this.calls = runtime.calls;
      this.push = runtime.push;
      this.accountHistorySync = runtime.accountHistorySync;
      this.messagingReady.set(true);
      this.messagingUnavailable.set(false);
    }).catch(error => {
      this.messagingLoad = undefined;
      if (!this.destroyRef.destroyed && this.auth.isAuthenticated()) this.messagingUnavailable.set(true);
      throw error;
    });
    return this.messagingLoad;
  }

  retryMessaging(): void {
    if (this.auth.isAuthenticated()) void this.startAuthenticatedServices(this.auth.sessionGeneration());
  }

  private startAuthenticatedServices(generation: number): Promise<void> {
    if (this.startingServices?.generation === generation) return this.startingServices.promise;
    const current = () => !this.destroyRef.destroyed && this.auth.sessionGeneration() === generation && this.auth.isAuthenticated();
    const promise = (async () => {
      if (!this.push) await this.loadMessaging();
      if (!current()) return;
      // Android can persist its background worker before the API wakes up.
      // A blocked permission bridge must not stall chat or contact sync.
      const registration = this.push.initialize().catch(() => false);
      if (!await this.auth.ensureFreshSession() || !current()) return;
      void this.account.refreshPrivacy().catch(() => undefined);
      void this.realtime.connect().catch(() => undefined);
      void this.contactSync.syncCachedContactsInBackground().catch(() => undefined);
      await registration;
      if (current()) void this.nativeDevice.ensureBatteryOptimizationExemption().catch(() => undefined);
    })().catch(() => undefined).finally(() => {
      if (this.startingServices?.promise === promise) this.startingServices = null;
    });
    this.startingServices = { generation, promise };
    return promise;
  }

}
