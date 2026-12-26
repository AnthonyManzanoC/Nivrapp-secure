import { DestroyRef, Injectable, computed, effect, inject, signal } from '@angular/core';
import { Capacitor } from '@capacitor/core';
import { FirebaseMessaging, Importance, Visibility, type Notification as NativeFcmNotification } from '@capacitor-firebase/messaging';
import { LocalNotifications } from '@capacitor/local-notifications';
import { ToastController } from '@ionic/angular/standalone';
import type { FirebaseApp, FirebaseOptions } from 'firebase/app';
import type { MessagePayload, Messaging } from 'firebase/messaging';
import { firstValueFrom, timeout } from 'rxjs';
import { environment } from '../../../environments/environment';
import { FirebaseWebConfigResponse, MessageResponse, PushStatusResponse, PushTokenResponse, RealtimeEvent } from '../models/nivra.models';
import { AuthService } from './auth.service';
import { ContactSyncService } from './contact-sync.service';
import { CryptoService } from './crypto.service';
import { NivraApiService } from './nivra-api.service';
import { NativeDeviceService } from './native-device.service';
import { DeviceWipeService } from './device-wipe.service';
import { CallsService } from './calls.service';
import { DesktopInactivePushService } from './desktop-inactive-push.service';
import { clearPendingWebPushClick, pendingWebPushAccountWipes, readPendingWebPushClick, savePushAccountScopes, PushAccountScope } from './push-account-scopes';
import { PrivateChatLockService } from './private-chat-lock.service';

type PushSource = 'web-fcm' | 'native-fcm' | 'service-worker-click' | 'native-action' | 'realtime' | 'desktop-inactive';
type PushRegistration = { provider: 'fcm' | 'fcm-fid' | 'webpush'; token: string };

const FIREBASE_APP_NAME = 'nivra';
const FIREBASE_RESETTABLE_IDB_NAMES = ['fcm_token_details_db', 'firebase-installations-database'];
const FIREBASE_LOCAL_STORAGE_PREFIXES = ['firebase:', 'firebase-messaging', 'fcm_'];
const FCM_REGISTRATION_RETRY_AFTER_KEY = 'nivra.fcm.retryAfter';
const STANDARD_WEB_PUSH_PUBLIC_KEY_STORAGE_KEY = 'nivra.webpush.publicKey';

type FirebaseWebOptions = FirebaseOptions & {
  vapidKey?: string;
};

interface ResolvedFirebaseWebConfig {
  firebase: FirebaseOptions;
  vapidKey: string;
  sdkVersion: string;
  webPushPublicKey: string;
}

interface NivraRuntimeGlobals {
  NIVRA_FIREBASE_CONFIG?: Partial<FirebaseWebOptions>;
  NIVRA_FIREBASE_VAPID_KEY?: string;
  NIVRA_FIREBASE_SDK_VERSION?: string;
}

@Injectable({ providedIn: 'root' })
export class PushService {
  private readonly api = inject(NivraApiService);
  private readonly auth = inject(AuthService);
  private readonly contactSync = inject(ContactSyncService);
  private readonly crypto = inject(CryptoService);
  private readonly nativeDevice = inject(NativeDeviceService);
  private readonly toastController = inject(ToastController);
  private readonly deviceWipe = inject(DeviceWipeService);
  private readonly calls = inject(CallsService);
  private readonly desktop = inject(DesktopInactivePushService);
  private readonly privateChats = inject(PrivateChatLockService);
  private readonly destroyRef = inject(DestroyRef);
  private foregroundBound = false;
  private serviceWorkerBound = false;
  private nativeBound = false;
  private registration: { scope: string; promise: Promise<boolean>; webSubscriptionChanged?: boolean } | null = null;
  private registrationRevision = 0;
  private statusRead: { scope: string; revision: number; promise: Promise<boolean> } | null = null;
  private permissionRead = 0;
  private webRepairTimer: number | null = null;
  private webRepairAttempt = 0;
  private lastWebSuccessAt = 0;
  private observedNativeSession = false;
  private registrationEpoch = 0;
  private scopeSync: Promise<void> = Promise.resolve();
  private notificationPrivacySnapshot = '';
  private notificationPrivacyScopes: PushAccountScope[] = [];
  private webConfigPromise?: Promise<ResolvedFirebaseWebConfig | null>;
  private readonly visualDedupe = new Map<string, number>();
  private readonly browserCallNotifications = new Map<string, Notification>();
  private readonly silencedRings = new Map<string, number>();
  private readonly browserNotifications = new Set<Notification>();
  private readonly foregroundToasts = new Map<HTMLIonToastElement, Record<string, string>>();
  private visibleConversation: { conversationId: string; userId: string; deviceId: string } | null = null;
  private pushClickQueue: Promise<void> = Promise.resolve();
  private readonly pushClicks = new Map<string, { at: number; promise: Promise<void> }>();
  private observedPushScope = '';
  private nativeResume: { scope: string; promise: Promise<boolean> } | null = null;
  private nativeRepairTimer: number | null = null;
  private nativeRepairAttempt = 0;
  private lastNativeAttemptAt = 0;
  private lastNativeSuccessAt = 0;
  private readonly nativePermissions = {
    check: () => FirebaseMessaging.checkPermissions(),
    request: () => FirebaseMessaging.requestPermissions(),
  };

  readonly supported = signal(false);
  readonly permission = signal<NotificationPermission | 'unsupported'>('default');
  readonly serverReady = signal(false);
  readonly registeredOnServer = signal<boolean | null>(null);
  readonly tokenId = signal<string | null>(null);
  readonly lastMessage = signal<MessagePayload | null>(null);
  readonly error = signal('');
  readonly registering = signal(false);
  readonly settingsBlocked = signal<'app' | 'messages' | null>(null);
  readonly callChannelEnabled = signal<boolean | null>(null);
  private readonly nativeRegistrationReady = computed(() => this.permission() === 'granted'
    && this.serverReady() && this.registeredOnServer() === true && Boolean(this.tokenId()));
  readonly nativeBackgroundReady = computed(() => this.nativeRegistrationReady() && !this.settingsBlocked()
    && this.callChannelEnabled() !== false);

  constructor() {
    const foregroundRepair = (event: Event) => {
      if (document.visibilityState === 'hidden' || !this.auth.isAuthenticated()) return;
      if (Capacitor.isNativePlatform()) {
        if (event.type === 'online' && !this.nativeRegistrationReady()) this.lastNativeAttemptAt = 0;
        void this.resumeNativeRegistration().catch(() => undefined);
      } else if (!this.isElectronRuntime() && 'Notification' in window && Notification.permission === 'granted'
          && (this.lastWebSuccessAt === 0 || Date.now() - this.lastWebSuccessAt >= 6 * 3600_000)) {
        void this.initialize().catch(() => undefined);
      }
    };
    window.addEventListener('online', foregroundRepair);
    window.addEventListener('focus', foregroundRepair);
    document.addEventListener('visibilitychange', foregroundRepair);
    const desktopEvents = this.desktop.events$.subscribe(data => void this.handlePushData(data, 'desktop-inactive').catch(() => undefined));
    this.destroyRef.onDestroy(() => {
      desktopEvents.unsubscribe(); this.cancelNativeRepair(); this.cancelWebRepair();
      window.removeEventListener('online', foregroundRepair); window.removeEventListener('focus', foregroundRepair);
      document.removeEventListener('visibilitychange', foregroundRepair);
      for (const notification of this.browserNotifications) notification.close();
      for (const toast of this.foregroundToasts.keys()) void toast.dismiss(undefined, 'closed').catch(() => undefined);
    });
    void this.consumePendingPushIntent().catch(() => undefined);
    void this.nativeDevice.addPushIntentListener(event => {
      if (event.data) void this.handlePushData({ ...event.data, nivraRouteIntent: 'tap' }, 'native-action').then(async () => {
        if (this.isCurrentRecipient(event.data!)) await this.nativeDevice.clearPendingPushIntent(event.data?.['nivraIntentId']);
      }).catch(() => undefined);
    }).catch(() => undefined);
    void this.nativeDevice.addForegroundPushListener?.(event => {
      void this.handlePushData(event.data, 'native-fcm').catch(() => undefined);
    }).then(async handle => {
      if (!handle) return;
      if (this.destroyRef.destroyed) await handle.remove();
      else this.destroyRef.onDestroy(() => void handle.remove());
    }).catch(() => undefined);
    effect(() => {
      const session = this.auth.session();
      const pushScope = this.pushScope();
      if (pushScope !== this.observedPushScope) {
        this.observedPushScope = pushScope;
        this.cancelWebRepair();
        for (const toast of this.foregroundToasts.keys()) void toast.dismiss(undefined, 'account-changed').catch(() => undefined);
        this.tokenId.set(null); this.registeredOnServer.set(null); this.serverReady.set(false);
        this.lastWebSuccessAt = 0;
        this.error.set('');
        if (this.registration?.scope !== pushScope) this.registering.set(false);
        this.lastNativeSuccessAt = 0; this.lastNativeAttemptAt = 0; this.nativeRepairAttempt = 0;
        this.cancelNativeRepair();
      }
      const saved = this.auth.savedAccounts();
      // Observe local protection changes synchronously, including the inactive account.
      for (const account of saved) this.privateChats.protectedIdsForUser(account.id);
      if (session) this.privateChats.protectedIdsForUser(session.user.id);
      // Endpoint changes and the first verified cluster pin must reach the sleeping native worker.
      this.api.baseUrl;
      this.api.clusterFingerprint;
      if (session?.tokens.refreshToken || saved.length) {
        this.observedNativeSession = true;
        void this.syncNativeRegistration().catch(() => undefined);
      } else if (this.observedNativeSession) {
        this.observedNativeSession = false;
        this.tokenId.set(null);
        this.registeredOnServer.set(null);
        this.serverReady.set(false);
        void this.syncNativeRegistration().catch(() => undefined);
      }
    });
  }

  initialize(options: { requestPermission?: boolean } = {}): Promise<boolean> {
    if (this.destroyRef.destroyed || !this.auth.isAuthenticated()) return Promise.resolve(false);
    const scope = this.pushScope();
    if (this.registration?.scope === scope) return this.registration.promise;
    const promise = this.initializeForScope(scope, options).finally(() => {
      if (this.registration?.promise !== promise) return;
      const subscriptionChanged = this.registration.webSubscriptionChanged;
      this.registration = null;
      this.registering.set(false);
      if (this.destroyRef.destroyed || scope !== this.pushScope()) return;
      if (!Capacitor.isNativePlatform()) {
        // An in-flight request may have confirmed the old endpoint. Read the
        // current subscription once after it settles, or on the next resume.
        if (subscriptionChanged) {
          this.lastWebSuccessAt = 0;
          if (this.canRepairWeb()) void this.initialize().catch(() => undefined);
          return;
        }
        if (this.registeredOnServer() === true && this.lastWebSuccessAt) this.cancelWebRepair();
        else this.scheduleWebRepair();
        return;
      }
      if (this.nativeRegistrationReady()) {
        this.lastNativeSuccessAt = Date.now(); this.nativeRepairAttempt = 0; this.cancelNativeRepair();
      } else this.scheduleNativeRepair();
    });
    this.registration = { scope, promise };
    return promise;
  }

  private async initializeForScope(scope: string, options: { requestPermission?: boolean }): Promise<boolean> {
    const current = () => !this.destroyRef.destroyed && scope === this.pushScope();
    const revision = this.registrationRevision;
    if (Capacitor.isNativePlatform()) this.lastNativeAttemptAt = Date.now();
    this.registering.set(true);
    this.error.set('');
    try {
      // Registration itself authenticates and verifies the provider. Never
      // require a second, short-lived status probe first on a sleeping API.
      if (Capacitor.isNativePlatform()) return await this.initializeNativeFirebase(options);
      if (this.isElectronRuntime()) return await this.initializeDesktopNotifications(options);
      this.bindServiceWorkerMessages();
      await this.consumePendingWebPushIntent().catch(() => undefined);
      if (!current()) return false;
      if (!('Notification' in window)) {
        this.permission.set('unsupported');
        return false;
      }

      if (!('serviceWorker' in navigator)) {
        return this.initializeDesktopNotifications(options);
      }

      const { isSupported } = await import('firebase/messaging');
      const supported = await isSupported().catch(() => false);
      if (!current()) return false;
      this.supported.set(supported);
      if (!supported) {
        return this.initializeDesktopNotifications(options);
      }

      const permission = await this.ensureWebNotificationPermission(options.requestPermission === true);
      if (!current() || permission !== 'granted') {
        return false;
      }
      const registration = await this.registerFirebaseMessagingServiceWorker();
      const webConfig = await this.resolveWebFirebaseConfig();
      if (!current()) return false;
      if (!webConfig) {
        this.error.set('Firebase Web Push no esta configurado.');
        return this.initializeDesktopNotifications(options);
      }
      const remoteRegistration = await this.getRemoteWebPushRegistration(webConfig, registration, options.requestPermission === true);
      if (!current()) return false;
      if (!remoteRegistration?.token) {
        this.error.set('No se obtuvo token remoto FCM/Web Push.');
        return false;
      }

      await this.registerServerToken(remoteRegistration.token, remoteRegistration.provider);
      if (!current()) return false;
      this.lastWebSuccessAt = Date.now();
      this.clearFirebaseRegistrationBackoff();
      return true;
    } catch (error) {
      if (!current()) return false;
      if (this.isElectronRuntime()) {
        return this.initializeDesktopNotifications(options);
      }
      // Only getWebFcmToken may diagnose an invalid Firebase installation.
      // A rejected API session must never erase a working browser subscription.
      if (revision === this.registrationRevision) {
        this.registeredOnServer.set(null);
        this.lastNativeSuccessAt = 0;
        this.lastWebSuccessAt = 0;
      }
      this.error.set(Capacitor.isNativePlatform()
        ? 'No se pudo confirmar el registro de este teléfono. Nivra volverá a intentarlo al recuperar la conexión.'
        : 'No se pudo confirmar el registro de este navegador. Revisa tu conexión y vuelve a intentarlo.');
      return false;
    }
  }

  async requestPermissionAndRegister(): Promise<boolean> {
    if (Capacitor.isNativePlatform()) {
      // The system permission is independent from API availability. A slow or
      // temporarily offline server must not swallow a deliberate permission tap.
      if (!this.auth.isAuthenticated()) return false;
      const scope = this.pushScope();
      let permission = (await this.nativePermissions.check()).receive;
      if (permission !== 'granted') permission = (await this.nativePermissions.request()).receive;
      if (scope !== this.pushScope()) return false;
      this.permission.set(this.mapNativePermission(permission));
      if (permission !== 'granted') return false;
      return this.registerAfterPermission(scope);
    }
    if (!this.auth.isAuthenticated() || !('Notification' in window)) return false;
    const scope = this.pushScope();
    if (await this.ensureWebNotificationPermission(true) !== 'granted') return false;
    return this.registerAfterPermission(scope, true);
  }

  private async registerAfterPermission(scope: string, web = false): Promise<boolean> {
    if (this.destroyRef.destroyed || scope !== this.pushScope()) return false;
    // A startup check may already have captured "prompt" before the user granted access.
    if (this.registration?.scope === scope && await this.registration.promise) return scope === this.pushScope();
    if (scope !== this.pushScope()) return false;
    return this.initialize({ requestPermission: web });
  }

  async refreshPermission(): Promise<NotificationPermission | 'unsupported'> {
    const request = ++this.permissionRead;
    const scope = this.pushScope();
    if (Capacitor.isNativePlatform()) {
      const result = await this.nativePermissions.check().catch(() => null);
      const settings = await this.nativeDevice.notificationStatus?.().catch(() => undefined);
      if (this.destroyRef.destroyed || request !== this.permissionRead || scope !== this.pushScope()) return this.permission();
      const permission = result ? this.mapNativePermission(result.receive) : this.permission();
      // Android 13 reports notifications disabled before the first runtime
      // permission too. That is an opportunity to ask, not a settings denial.
      const appBlocked = settings?.notificationsEnabled === false && permission !== 'default';
      this.settingsBlocked.set(appBlocked ? 'app'
        : settings?.messageChannelEnabled === false ? 'messages' : null);
      this.callChannelEnabled.set(settings?.incomingCallChannelEnabled ?? null);
      if (result) this.permission.set(appBlocked ? 'denied' : permission);
    } else this.permission.set('Notification' in window ? Notification.permission : 'unsupported');
    return this.permission();
  }

  resumeNativeRegistration(): Promise<boolean> {
    if (this.destroyRef.destroyed || !Capacitor.isNativePlatform() || !this.auth.isAuthenticated() || document.visibilityState === 'hidden') return Promise.resolve(false);
    const scope = this.pushScope();
    if (this.nativeResume?.scope === scope) return this.nativeResume.promise;
    const promise = this.repairNativeRegistration().finally(() => {
      if (this.nativeResume?.promise === promise) this.nativeResume = null;
    });
    this.nativeResume = { scope, promise };
    return promise;
  }

  private async repairNativeRegistration(): Promise<boolean> {
    const scope = this.pushScope(), previous = this.permission();
    await this.refreshPermission();
    if (scope !== this.pushScope() || this.permission() !== 'granted') return false;
    const now = Date.now();
    if (this.nativeRegistrationReady() && now - this.lastNativeSuccessAt < 300_000) return this.nativeBackgroundReady();
    if (previous === 'granted' && this.lastNativeAttemptAt > 0 && now - this.lastNativeAttemptAt < 15_000) {
      if (!this.registration && !this.nativeRegistrationReady()) this.scheduleNativeRepair();
      return false;
    }
    return this.initialize();
  }

  private pushScope(): string {
    const session = this.auth.session();
    return session ? JSON.stringify([session.user.id, session.device.id, this.auth.sessionGeneration?.() ?? 0]) : '';
  }

  private cancelNativeRepair(): void {
    if (this.nativeRepairTimer !== null) window.clearTimeout(this.nativeRepairTimer);
    this.nativeRepairTimer = null;
  }

  private scheduleNativeRepair(): void {
    if (this.destroyRef.destroyed || this.nativeRepairTimer !== null || this.permission() !== 'granted'
      || !this.auth.isAuthenticated() || document.visibilityState === 'hidden' || navigator.onLine === false) return;
    const scope = this.pushScope();
    const delay = Math.min(300_000, 15_000 * 2 ** Math.min(this.nativeRepairAttempt++, 5));
    this.nativeRepairTimer = window.setTimeout(() => {
      this.nativeRepairTimer = null;
      if (scope === this.pushScope()) void this.resumeNativeRegistration().catch(() => undefined);
    }, delay);
  }

  private cancelWebRepair(): void {
    if (this.webRepairTimer !== null) window.clearTimeout(this.webRepairTimer);
    this.webRepairTimer = null;
    this.webRepairAttempt = 0;
  }

  private canRepairWeb(): boolean {
    return !this.destroyRef.destroyed && !Capacitor.isNativePlatform() && !this.isElectronRuntime()
      && this.auth.isAuthenticated() && document.visibilityState !== 'hidden' && navigator.onLine !== false
      && 'serviceWorker' in navigator && 'Notification' in window && Notification.permission === 'granted'
      && this.permission() !== 'unsupported';
  }

  private scheduleWebRepair(): void {
    if (this.webRepairTimer !== null || !this.canRepairWeb()) return;
    const scope = this.pushScope();
    const delay = Math.min(300_000, 15_000 * 2 ** Math.min(this.webRepairAttempt++, 5));
    this.webRepairTimer = window.setTimeout(() => {
      this.webRepairTimer = null;
      if (scope === this.pushScope() && this.canRepairWeb()) void this.initialize().catch(() => undefined);
    }, delay);
  }

  refreshStatus(): Promise<boolean> {
    if (this.destroyRef.destroyed || !this.auth.isAuthenticated()) return Promise.resolve(false);
    const scope = this.pushScope(), revision = this.registrationRevision;
    if (this.statusRead?.scope === scope && this.statusRead.revision === revision) return this.statusRead.promise;
    const promise = this.readStatus(scope, revision).finally(() => {
      if (this.statusRead?.promise === promise) this.statusRead = null;
    });
    this.statusRead = { scope, revision, promise };
    return promise;
  }

  private async readStatus(scope: string, revision: number): Promise<boolean> {
    const current = () => !this.destroyRef.destroyed && !!scope && scope === this.pushScope();
    await this.refreshPermission();
    if (!current() || !await this.auth.ensureFreshSession() || !current()) return false;
    const status = await firstValueFrom(this.api.get<PushStatusResponse>('/push-tokens/status').pipe(timeout(12_000))).catch(() => null);
    if (!current()) return false;
    if (revision !== this.registrationRevision) return this.registeredOnServer() === true;
    if (!status) { this.serverReady.set(false); this.registeredOnServer.set(null); return false; }
    this.serverReady.set(Capacitor.isNativePlatform() ? status.fcmReady ?? status.serverReady : status.serverReady);
    this.registeredOnServer.set(status.hasRegistration ?? null);
    if (status.hasRegistration === false && this.permission() === 'granted') {
      this.lastNativeSuccessAt = 0;
      this.lastWebSuccessAt = 0;
      if (Capacitor.isNativePlatform()) this.scheduleNativeRepair();
      else this.scheduleWebRepair();
    }
    return true;
  }

  async revokeCurrentToken(): Promise<void> {
    const id = this.tokenId();
    if (!id) {
      return;
    }
    await firstValueFrom(this.api.delete(`/push-tokens/${encodeURIComponent(id)}`));
    if (this.tokenId() !== id) return;
    this.registrationRevision++;
    this.tokenId.set(null);
    this.cancelWebRepair();
    this.cancelNativeRepair();
    this.registeredOnServer.set(false);
  }

  async notifyRealtimeEvent(event: RealtimeEvent): Promise<void> {
    if (!this.auth.isAuthenticated()) {
      return;
    }
    const data = this.dataFromRealtimeEvent(event);
    if (!data) {
      return;
    }
    await this.handlePushData(data, 'realtime');
  }

  private bindServiceWorkerMessages(): void {
    if (this.serviceWorkerBound || !('serviceWorker' in navigator)) {
      return;
    }
    navigator.serviceWorker.addEventListener('message', (event) => {
      this.handleServiceWorkerMessage(event.data, () => event.ports?.[0]?.postMessage({ handled: true }));
    });
    this.serviceWorkerBound = true;
  }

  private handleServiceWorkerMessage(raw: unknown, acknowledge?: () => void): void {
    const payload = raw as { type?: string; intent?: string; data?: Record<string, string> } | null;
    if (payload?.type === 'nivra.push.subscriptionChanged') {
      this.lastWebSuccessAt = 0;
      if (this.registration && this.registration.scope === this.pushScope()) this.registration.webSubscriptionChanged = true;
      else if (this.canRepairWeb()) void this.initialize().catch(() => undefined);
      return;
    }
    if (payload?.type !== 'nivra.push' && payload?.type !== 'nivra.push.received') return;
    const data = this.normalizeWebData(payload.data ?? {});
    // Older workers already marked notificationclick in the data itself. Keep
    // those clicks working during an update, but never promote a reception to
    // navigation. An explicit receipt also overrides any stale payload marker.
    const clicked = payload.type === 'nivra.push' && (payload.intent === 'click'
      || (payload.intent === undefined && data['nivraRouteIntent'] === 'tap'));
    if (clicked) data['nivraRouteIntent'] = 'tap';
    else delete data['nivraRouteIntent'];
    void this.handlePushData(data, clicked ? 'service-worker-click' : 'web-fcm').then(async () => {
      if (clicked && this.isCurrentRecipient(data)) await clearPendingWebPushClick();
      const active = this.auth?.session?.();
      if (!clicked && this.isAppInteractive() && active?.user.id === data['recipientUserId']
        && active?.device.id === data['recipientDeviceId']) acknowledge?.();
    }).catch(() => undefined);
  }

  private async initializeDesktopNotifications(options: { requestPermission?: boolean }): Promise<boolean> {
    if (!this.isElectronRuntime() || !('Notification' in window)) {
      this.supported.set(false);
      this.permission.set('unsupported');
      return false;
    }
    this.supported.set(true);
    const permission = await this.ensureWebNotificationPermission(options.requestPermission === true);
    if (permission === 'granted') this.desktop.enable();
    return permission === 'granted';
  }

  private async initializeNativeFirebase(options: { requestPermission?: boolean }): Promise<boolean> {
    const scope = this.pushScope();
    const current = () => !this.destroyRef.destroyed && scope === this.pushScope();
    let permission = await this.refreshPermission();
    if (!current()) return false;
    await this.syncNativeRegistration();
    if (!current()) return false;
    const support = await FirebaseMessaging.isSupported();
    if (!current()) return false;
    this.supported.set(Boolean(support.isSupported));
    if (!support.isSupported) {
      this.permission.set('unsupported');
      return false;
    }

    if (options.requestPermission && permission === 'default') {
      permission = this.mapNativePermission((await this.nativePermissions.request()).receive);
      if (!current()) return false;
      this.permissionRead++;
      this.permission.set(permission);
    }
    if (permission !== 'granted') return false;

    await this.ensureNativeChannels(options.requestPermission === true);
    await this.bindNativeFirebaseListeners();
    if (!current()) return false;
    const token = (await FirebaseMessaging.getToken()).token;
    if (!current()) return false;
    if (!token) throw new Error('No se obtuvo token FCM nativo.');
    await this.registerServerToken(token);
    if (!current()) return false;
    if (!this.serverReady()) this.error.set('El servidor todavía no tiene avisos FCM activos para este teléfono.');
    return this.nativeBackgroundReady();
  }

  private async syncNativeRegistration(): Promise<void> {
    const epoch = ++this.registrationEpoch;
    this.scopeSync = this.scopeSync.catch(() => undefined).then(async () => {
      const sessions = await this.auth.storedSessionCredentials();
      if (epoch !== this.registrationEpoch) return;
      const active = this.auth.session();
      const scope = active ? { userId: active.user.id, deviceId: active.device.id } : undefined;
      const privacyScopes = sessions.map(session => ({ userId: session.user.id, deviceId: session.device.id,
        hideNotificationContent: session.user.privacySettings?.hideNotificationContent === true,
        protectedConversationIds: this.privateChats.protectedIdsForUser(session.user.id) }));
      // Android's encrypted registry is the authority for FCM. The web
      // worker's separate IndexedDB is not needed by a native installation.
      if (!Capacitor.isNativePlatform()) await savePushAccountScopes(privacyScopes, scope);
      if (epoch !== this.registrationEpoch) return;
      const privacySnapshot = JSON.stringify(privacyScopes.map(item => [item.userId,item.deviceId,item.hideNotificationContent,[...item.protectedConversationIds].sort()]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
      if (privacySnapshot !== this.notificationPrivacySnapshot) {
        this.closeProtectedBrowserNotifications(privacyScopes, this.notificationPrivacyScopes);
        if (!Capacitor.isNativePlatform() && 'serviceWorker' in navigator) {
          const worker = await navigator.serviceWorker.getRegistration('/').catch(() => undefined);
          if (epoch !== this.registrationEpoch) return;
          worker?.active?.postMessage({ type: 'nivra.push.privacyChanged', previousScopes: this.notificationPrivacyScopes });
        }
        this.notificationPrivacySnapshot = privacySnapshot;
        this.notificationPrivacyScopes = privacyScopes;
      }
      if (epoch !== this.registrationEpoch || !Capacitor.isNativePlatform()) return;
      await this.nativeDevice.syncPushRegistrations(sessions.filter(session => session.tokens.refreshToken).map(session => ({
        apiBaseUrl: this.api.baseUrl, clusterFingerprint: this.api.clusterFingerprint,
        userId: session.user.id, deviceId: session.device.id,
        accessToken: session.tokens.accessToken, refreshToken: session.tokens.refreshToken,
        hideNotificationContent: session.user.privacySettings?.hideNotificationContent === true,
        protectedConversationIds: this.privateChats.protectedIdsForUser(session.user.id),
      })), scope);
    });
    return this.scopeSync;
  }

  private async consumePendingPushIntent(): Promise<void> {
    const data = await this.nativeDevice.pendingPushIntent();
    if (!data) return;
    // Auth restoration owns account adoption; wait for its protected registry.
    await this.auth.storedSessionCredentials();
    await this.handlePushData({ ...data, nivraRouteIntent: 'tap' }, 'native-action');
    if (this.isCurrentRecipient(data)) await this.nativeDevice.clearPendingPushIntent(data['nivraIntentId']);
  }

  private async consumePendingWebPushIntent(): Promise<void> {
    const data = await readPendingWebPushClick();
    if (!data) return;
    await this.handlePushData({ ...data, nivraRouteIntent: 'tap' }, 'service-worker-click');
    if (this.isCurrentRecipient(data)) await clearPendingWebPushClick();
  }

  private isCurrentRecipient(data: Record<string, string>): boolean {
    return this.auth.session()?.user.id === data['recipientUserId'] && this.auth.session()?.device.id === data['recipientDeviceId'];
  }

  private async resolveWebFirebaseConfig(): Promise<ResolvedFirebaseWebConfig | null> {
    // Coalesce concurrent requests only. A fallback obtained while offline
    // must not mask restored server settings on the next registration.
    this.webConfigPromise ??= this.loadWebFirebaseConfig().finally(() => { this.webConfigPromise = undefined; });
    return this.webConfigPromise;
  }

  private async loadWebFirebaseConfig(): Promise<ResolvedFirebaseWebConfig | null> {
    const backend = await firstValueFrom(
      this.api.get<FirebaseWebConfigResponse>('/push-tokens/web-config', { skipAuth: true }).pipe(timeout(60_000)),
    ).catch(() => null);
    const backendConfig = backend
      ? this.normalizeWebFirebaseConfig({
        apiKey: backend.apiKey,
        authDomain: backend.authDomain,
        projectId: backend.projectId,
        storageBucket: backend.storageBucket,
        messagingSenderId: backend.messagingSenderId,
        appId: backend.appId,
      }, backend.vapidKey, backend.sdkVersion, backend.webPushPublicKey)
      : null;
    if (backendConfig) {
      return backendConfig;
    }

    const runtime = this.runtimeWebFirebaseConfig();
    if (runtime) {
      return runtime;
    }

    return this.normalizeWebFirebaseConfig(
      environment.firebase,
      this.environmentVapidKey(),
      (globalThis as NivraRuntimeGlobals).NIVRA_FIREBASE_SDK_VERSION,
      '',
    );
  }

  private runtimeWebFirebaseConfig(): ResolvedFirebaseWebConfig | null {
    const runtime = globalThis as NivraRuntimeGlobals;
    return this.normalizeWebFirebaseConfig(
      runtime.NIVRA_FIREBASE_CONFIG,
      runtime.NIVRA_FIREBASE_VAPID_KEY,
      runtime.NIVRA_FIREBASE_SDK_VERSION,
      '',
    );
  }

  private normalizeWebFirebaseConfig(
    firebase: Partial<FirebaseOptions> | null | undefined,
    vapidKey: string | null | undefined,
    sdkVersion: string | null | undefined,
    webPushPublicKey: string | null | undefined,
  ): ResolvedFirebaseWebConfig | null {
    const source = firebase as Partial<FirebaseWebOptions> | null | undefined;
    const config: FirebaseOptions = {
      apiKey: String(source?.apiKey || '').trim(),
      authDomain: String(source?.authDomain || '').trim(),
      projectId: String(source?.projectId || '').trim(),
      storageBucket: String(source?.storageBucket || '').trim(),
      messagingSenderId: String(source?.messagingSenderId || '').trim(),
      appId: String(source?.appId || '').trim(),
    };
    const publicVapidKey = String(vapidKey || source?.vapidKey || this.environmentVapidKey()).trim();
    if (!config.apiKey || !config.projectId || !config.messagingSenderId || !config.appId || !String(config.appId).includes(':web:') || publicVapidKey.length < 20) {
      return null;
    }
    return {
      firebase: config,
      vapidKey: publicVapidKey,
      sdkVersion: String(sdkVersion || '12.19.0').trim(),
      webPushPublicKey: String(webPushPublicKey || '').trim(),
    };
  }

  private async getRemoteWebPushRegistration(
    webConfig: ResolvedFirebaseWebConfig,
    serviceWorkerRegistration: ServiceWorkerRegistration,
    forceFcmAttempt: boolean,
  ): Promise<PushRegistration | null> {
    const activeRegistration = await this.waitForActiveServiceWorker(serviceWorkerRegistration);
    if (webConfig.webPushPublicKey) {
      const standardRegistration = await this.getStandardWebPushRegistration(activeRegistration, webConfig.webPushPublicKey);
      if (standardRegistration?.token) {
        this.clearFirebaseRegistrationBackoff();
        return standardRegistration;
      }
    }

    if (!forceFcmAttempt && this.isFirebaseRegistrationBackedOff()) {
      return null;
    }

    if (forceFcmAttempt || !this.isFirebaseRegistrationBackedOff()) {
      try {
        return await this.getWebFcmToken(webConfig.firebase, activeRegistration, webConfig.vapidKey);
      } catch (error) {
        if (!this.shouldResetFirebaseMessagingState(error)) {
          throw error;
        }
        this.deferFirebaseRegistrationRetry();
        await this.cleanupRejectedWebPushState(activeRegistration, { unregisterWorker: false }).catch(() => undefined);
        this.error.set(this.firebaseMessagingErrorMessage(error));
      }
    }

    const fallbackRegistration = await navigator.serviceWorker.getRegistration('/firebase-messaging-sw.js')
      .catch(() => undefined) ?? activeRegistration;
    return this.getStandardWebPushRegistration(fallbackRegistration, webConfig.webPushPublicKey);
  }

  private async firebaseAppForWebConfig(config: FirebaseOptions): Promise<FirebaseApp> {
    const { getApps, deleteApp, initializeApp } = await import('firebase/app');
    const existing = getApps().find((candidate) => candidate.name === FIREBASE_APP_NAME);
    if (existing && this.firebaseOptionsMatch(existing.options, config)) {
      return existing;
    }
    if (existing) {
      await deleteApp(existing).catch(() => undefined);
    }
    const stillExisting = getApps().find((candidate) => candidate.name === FIREBASE_APP_NAME);
    if (stillExisting && this.firebaseOptionsMatch(stillExisting.options, config)) {
      return stillExisting;
    }
    return initializeApp(config, stillExisting ? `${FIREBASE_APP_NAME}-${Date.now()}` : FIREBASE_APP_NAME);
  }

  private async getWebFcmToken(
    firebaseConfig: FirebaseOptions,
    serviceWorkerRegistration: ServiceWorkerRegistration,
    vapidKey: string,
  ): Promise<PushRegistration> {
    const strictVapidKey = this.environmentVapidKey() || vapidKey;
    const tokenOptions = { vapidKey: strictVapidKey, serviceWorkerRegistration };
    const messaging = await this.messagingForWebConfig(firebaseConfig);
    const { getToken } = await import('firebase/messaging');
    const token = await getToken(messaging, tokenOptions);
    return { provider: 'fcm', token };
  }

  private async messagingForWebConfig(config: FirebaseOptions, forceFresh = false): Promise<Messaging> {
    if (forceFresh) {
      await this.deleteFirebaseMessagingApp();
    }
    const app = await this.firebaseAppForWebConfig(config);
    const { getMessaging, onMessage } = await import('firebase/messaging');
    const messaging = getMessaging(app);
    this.bindForegroundMessaging(messaging, onMessage);
    return messaging;
  }

  private bindForegroundMessaging(messaging: Messaging, onMessage: typeof import('firebase/messaging').onMessage): void {
    if (this.foregroundBound) {
      return;
    }
    onMessage(messaging, (payload) => {
      void this.handlePushData(this.normalizeWebData(payload.data), 'web-fcm');
    });
    this.foregroundBound = true;
  }

  private async registerFirebaseMessagingServiceWorker(): Promise<ServiceWorkerRegistration> {
    const registration = await navigator.serviceWorker.register('/firebase-messaging-sw.js', { scope: '/' });
    try { registration.active?.postMessage({ type: 'nivra.push.resumed' }); }
    catch { /* A worker being replaced must not block subscription repair. */ }
    await registration.update?.().catch(() => undefined);
    return this.waitForActiveServiceWorker(registration);
  }

  private async getStandardWebPushRegistration(
    serviceWorkerRegistration: ServiceWorkerRegistration,
    publicKey: string,
  ): Promise<PushRegistration | null> {
    const activeRegistration = await this.waitForActiveServiceWorker(serviceWorkerRegistration);
    if (!('PushManager' in window) || !activeRegistration.pushManager) {
      return null;
    }
    const applicationServerKey = String(publicKey || '').trim();
    if (!applicationServerKey) {
      return null;
    }
    const keyBytes = this.base64UrlToUint8Array(applicationServerKey);
    const keyBuffer = keyBytes.buffer.slice(keyBytes.byteOffset, keyBytes.byteOffset + keyBytes.byteLength) as ArrayBuffer;
    let existing = await activeRegistration.pushManager.getSubscription().catch(() => null);
    const boundKey = existing?.options?.applicationServerKey;
    const storedKey = this.storedStandardWebPushPublicKey();
    // Browser subscription metadata survives cleared or unavailable localStorage.
    const changed = boundKey
      ? boundKey.byteLength !== keyBytes.byteLength || new Uint8Array(boundKey).some((byte, index) => byte !== keyBytes[index])
      : !!storedKey && storedKey !== applicationServerKey;
    const expired = (value: PushSubscription) => value.expirationTime != null && value.expirationTime <= Date.now();
    if (existing && (changed || expired(existing))) {
      await existing.unsubscribe().catch(() => false);
      existing = null;
    }
    const subscription = existing ?? await activeRegistration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: keyBuffer,
    });
    if (subscription && expired(subscription)) throw new Error('El navegador debe renovar la suscripción de avisos.');
    if (subscription) {
      this.storeStandardWebPushPublicKey(applicationServerKey);
    }
    return subscription ? { provider: 'webpush', token: this.serializePushSubscription(subscription) } : null;
  }

  private async waitForActiveServiceWorker(registration: ServiceWorkerRegistration): Promise<ServiceWorkerRegistration> {
    if (registration.active) {
      return registration;
    }

    const activated = new Promise<ServiceWorkerRegistration>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(registration);
      };
      const workers = [registration.active, registration.installing, registration.waiting].filter(Boolean) as ServiceWorker[];
      for (const worker of workers) {
        if (worker.state === 'activated') {
          finish();
          return;
        }
        worker.addEventListener('statechange', () => {
          if (worker.state === 'activated') {
            finish();
          }
        }, { once: false });
      }
    });

    const ready = navigator.serviceWorker.ready.then((readyRegistration) =>
      readyRegistration.scope === registration.scope ? readyRegistration : registration);
    const timeout = new Promise<ServiceWorkerRegistration>((_, reject) => {
      window.setTimeout(() => reject(new Error('El service worker de notificaciones no se activo a tiempo.')), 12000);
    });
    return Promise.race([ready, activated, timeout]);
  }

  private async cleanupRejectedWebPushState(
    serviceWorkerRegistration?: ServiceWorkerRegistration,
    options: { unregisterWorker?: boolean } = {},
  ): Promise<void> {
    this.tokenId.set(null);
    this.webConfigPromise = undefined;
    await this.deleteFirebaseMessagingApp();
    const registration = serviceWorkerRegistration ?? await navigator.serviceWorker?.getRegistration?.('/firebase-messaging-sw.js').catch(() => undefined);
    if (registration) {
      await this.resetFirebaseMessagingState(registration);
      if (options.unregisterWorker !== false) {
        await registration.unregister().catch(() => false);
      }
    } else {
      await Promise.all(FIREBASE_RESETTABLE_IDB_NAMES.map((name) => this.deleteIndexedDbDatabase(name)));
    }
    this.clearFirebaseLocalStorageState();
  }

  private deferFirebaseRegistrationRetry(durationMs = 5 * 60 * 1000): void {
    try {
      localStorage.setItem(FCM_REGISTRATION_RETRY_AFTER_KEY, String(Date.now() + durationMs));
    } catch {
      // Best effort only; browsers can deny localStorage in privacy modes.
    }
  }

  private clearFirebaseRegistrationBackoff(): void {
    try {
      localStorage.removeItem(FCM_REGISTRATION_RETRY_AFTER_KEY);
    } catch {
      // Best effort only; browsers can deny localStorage in privacy modes.
    }
  }

  private isFirebaseRegistrationBackedOff(): boolean {
    try {
      const retryAfter = Number(localStorage.getItem(FCM_REGISTRATION_RETRY_AFTER_KEY) || '0');
      return Number.isFinite(retryAfter) && retryAfter > Date.now();
    } catch {
      return false;
    }
  }

  private async deleteFirebaseMessagingApp(): Promise<void> {
    const { getApps, deleteApp } = await import('firebase/app');
    const apps = getApps().filter((candidate) =>
      candidate.name === FIREBASE_APP_NAME ||
      new RegExp(`^${FIREBASE_APP_NAME}-\\d+$`).test(candidate.name));
    await Promise.all(apps.map((app) => deleteApp(app).catch(() => undefined)));
    this.foregroundBound = false;
  }

  private async resetFirebaseMessagingState(serviceWorkerRegistration: ServiceWorkerRegistration): Promise<void> {
    const subscription = await serviceWorkerRegistration.pushManager?.getSubscription?.().catch(() => null);
    if (subscription) {
      await subscription.unsubscribe().catch(() => false);
    }
    await Promise.all(FIREBASE_RESETTABLE_IDB_NAMES.map((name) => this.deleteIndexedDbDatabase(name)));
  }

  private deleteIndexedDbDatabase(name: string): Promise<boolean> {
    return new Promise((resolve) => {
      if (typeof indexedDB === 'undefined' || !indexedDB.deleteDatabase) {
        resolve(false);
        return;
      }
      let settled = false;
      const finish = (value: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        window.clearTimeout(timeout);
        resolve(value);
      };
      const timeout = window.setTimeout(() => finish(false), 3000);
      try {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => finish(true);
        request.onerror = () => finish(false);
        request.onblocked = () => finish(false);
      } catch {
        finish(false);
      }
    });
  }

  private clearFirebaseLocalStorageState(): void {
    try {
      for (const key of Object.keys(localStorage)) {
        const normalized = key.toLowerCase();
        if (FIREBASE_LOCAL_STORAGE_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
          localStorage.removeItem(key);
        }
      }
    } catch {
      // LocalStorage can be unavailable in locked-down browsers.
    }
  }

  private async bindNativeFirebaseListeners(): Promise<void> {
    if (this.nativeBound) {
      return;
    }
    await FirebaseMessaging.addListener('tokenReceived', (event) => {
      void this.registerServerToken(event.token).catch(() => this.scheduleNativeRepair());
    });
    await FirebaseMessaging.addListener('notificationReceived', (event) => {
      void this.handleNativeNotification(event.notification).catch(() => undefined);
    });
    // Android validates and persists notification intents in NivraNative before routing.
    if (Capacitor.getPlatform() !== 'android') {
      await FirebaseMessaging.addListener('notificationActionPerformed', (event) => {
        void this.handleNativeNotification(event.notification, event.actionId || 'tap').catch(() => undefined);
      });
    }
    this.nativeBound = true;
  }

  private async registerServerToken(token: string, provider: PushRegistration['provider'] = 'fcm'): Promise<void> {
    const initial = this.auth.session();
    const generation = this.auth.sessionGeneration?.();
    const sameAccount = () => Boolean(initial && this.auth.session()?.user.id === initial.user.id &&
      this.auth.session()?.device.id === initial.device.id && this.auth.sessionGeneration?.() === generation);
    if (!await this.auth.ensureFreshSession()) {
      throw new Error('Sesion vencida; no se pudo registrar el token push.');
    }
    if (!sameAccount()) return;
    const response = await firstValueFrom(this.api.post<PushTokenResponse>('/push-tokens', {
      provider,
      token,
    }).pipe(timeout(75_000)));
    if (!sameAccount()) return;
    this.registrationRevision++;
    this.tokenId.set(response.id);
    this.registeredOnServer.set(true);
    this.serverReady.set(Capacitor.isNativePlatform() ? response.fcmReady ?? response.serverReady : response.serverReady);
    if (!Capacitor.isNativePlatform()) {
      // The refresh credential authorizes this one membership operation only;
      // it neither switches the UI nor rotates the sleeping account's session.
      for (const saved of await this.auth.storedSessionCredentials()) {
        if (saved.user.id === initial!.user.id && saved.device.id === initial!.device.id) continue;
        await this.api.fetch('/push-tokens/native-renew', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId: saved.user.id, deviceId: saved.device.id,
            refreshToken: saved.tokens.refreshToken, token, provider: provider === 'webpush' ? 'webpush' : 'fcm' }),
        }, true).catch(() => undefined);
      }
      await this.syncNativeRegistration();
    }
  }

  private async handleNativeNotification(notification: NativeFcmNotification, actionId = ''): Promise<void> {
    const data = this.normalizeNativeData(notification);
    const source: PushSource = actionId ? 'native-action' : 'native-fcm';
    if (actionId) {
      data['action'] = data['action'] || actionId;
      data['nivraRouteIntent'] = 'tap';
    }
    await this.handlePushData(data, source);
  }

  private async handlePushData(rawData: Record<string, string>, source: PushSource): Promise<void> {
    const data = this.normalizeWebData(rawData);
    const clicked = source === 'service-worker-click' || source === 'native-action';
    if (!clicked) {
      delete data['nivraRouteIntent'];
      delete data['action'];
    }
    const session = this.auth.session();
    if (source === 'realtime' && session) {
      data['recipientUserId'] ||= session.user.id;
      data['recipientDeviceId'] ||= session.device.id;
    }
    const userId = data['recipientUserId']; const deviceId = data['recipientDeviceId'];
    if (!userId || !deviceId) return;
    const sessions = await this.auth.storedSessionCredentials();
    const type = this.normalizePushType(data['type']);
    const savedRecipient = sessions.some(saved => saved.user.id === userId && saved.device.id === deviceId);
    if (type === 'force-wipe' && data['code'] === 'FORCE_WIPE') {
      const pending = Capacitor.isNativePlatform()
        ? await this.nativeDevice.pendingPushAccountWipes() : await pendingWebPushAccountWipes();
      if (!savedRecipient && !pending.some(scope => scope.userId === userId && scope.deviceId === deviceId)) return;
      await this.deviceWipe.wipeAccount({ userId, deviceId });
      return;
    }
    if (!savedRecipient) return;
    const ringKey = JSON.stringify([userId, deviceId, data['callId']]);
    const answered = type === 'call-answered-elsewhere';
    const terminal = ['end-call', 'missed-call', 'call-ended', 'call-rejected', 'call-timeout', 'call-failed'].includes(type);
    if (answered || (terminal && !clicked)) {
      if (data['callId'] && (!answered || (data['answeredByDeviceId'] && data['answeredByDeviceId'] !== deviceId))) {
        const now = Date.now();
        for (const [key, expires] of this.silencedRings) if (expires <= now) this.silencedRings.delete(key);
        this.silencedRings.set(ringKey, now + 120_000);
        while (this.silencedRings.size > 100) this.silencedRings.delete(this.silencedRings.keys().next().value!);
        if (answered) await this.cancelCallNotification(data['callId'], { userId, deviceId });
      }
      if (answered) return;
    }
    const incoming = type === 'incoming-call' || type === 'incomingcall';
    const expiresAt = Number(data['expiresAt']);
    if (!clicked && (incoming || type === 'message') && expiresAt > 0 && expiresAt <= Date.now()) return;
    if (incoming && (this.silencedRings.get(ringKey) ?? 0) > Date.now()) return;
    // A caller's other installation may receive an outgoing mirror. It must
    // never ring or offer to answer as though it were a callee account.
    if (incoming && (data['callerUserId'] || data['initiatorUserId']) === userId) return;
    if (clicked) return this.routePushClick(data, userId, deviceId);
    const active = () => this.auth.session()?.user.id === userId && this.auth.session()?.device.id === deviceId;
    if (active()) this.lastMessage.set({ data } as MessagePayload);

    if (type === 'contact-joined' && active()) {
      this.contactSync.markContactJoinedHint();
    }
    if (terminal) {
      await this.cancelCallNotification(data['callId'], { userId, deviceId });
      if (type !== 'missed-call') return;
    }
    if (data['action'] === 'decline') {
      await this.cancelCallNotification(data['callId'], { userId, deviceId });
    }

    if (data['nivraRouteIntent'] === 'tap' || data['action'] === 'accept' || data['action'] === 'decline') {
      return;
    }
    // A socket may still report "connected" while its tab is waking up.
    // Suppress only an actual duplicate or a message already on screen.
    if (this.isMessageForVisibleConversation(data) || this.shouldSkipVisual(data)) {
      return;
    }
    if (source === 'desktop-inactive') {
      await this.showBrowserNotification(data);
      return;
    }
    if (this.isAppInteractive()) {
      await this.showForegroundToast(data);
      return;
    }
    await this.showBrowserNotification(data);
  }

  private routePushClick(data: Record<string, string>, userId: string, deviceId: string): Promise<void> {
    const action = data['action'] === 'accept' || data['action'] === 'answer' ? 'answer'
      : data['action'] === 'decline' || data['action'] === 'reject' ? 'reject' : 'open';
    const identity = data['nivraIntentId'] || '';
    const key = JSON.stringify([userId, deviceId, data['callId'] || data['messageId'] || data['tag'], action, identity]);
    const now = Date.now();
    for (const [id, entry] of this.pushClicks) if (now - entry.at > 300_000) this.pushClicks.delete(id);
    const prior = this.pushClicks.get(key);
    if (prior && now - prior.at < (identity ? 300_000 : 4500)) return prior.promise;
    const operation = this.pushClickQueue.catch(() => undefined).then(async () => {
      const saved = await this.auth.storedSessionCredentials();
      if (!saved.some(account => account.user.id === userId && account.device.id === deviceId)) return false;
      const active = () => this.isCurrentRecipient(data);
      if (!active()) {
        // A call continued on a different device is only a recovery hint. It
        // must not block answering the callee account on this phone.
        if (this.calls.activeCall()) {
          this.error.set('Finaliza la llamada actual antes de abrir la otra cuenta.');
          return false;
        }
        if (!await this.auth.switchToStoredAccount(userId, deviceId) || !active()) return false;
      }
      const generation = this.auth.sessionGeneration?.();
      const current = () => active() && this.auth.sessionGeneration?.() === generation;
      if (!await this.auth.ensureFreshSession() || !current()) return false;
      await this.syncNativeRegistration();
      // An auth effect may have queued a newer native snapshot while adopting
      // the account. Complete that snapshot before delivering its call action.
      await this.scopeSync;
      if (!current()) return false;
      if (data['callId']) {
        await this.cancelCallNotification(data['callId'], { userId, deviceId });
        if (!current()) return false;
        await this.calls.handleNotificationCallAction({ action, callId: data['callId'],
          showQuickReplies: data['callQuickReplies'] === '1',
          recipientUserId: userId, recipientDeviceId: deviceId,
          callerUserId: data['callerUserId'] || data['initiatorUserId'], callType: data['callType'],
          conversationId: data['conversationId'] });
      }
      if (!current()) return false;
      this.lastMessage.set({ data } as MessagePayload);
      return true;
    });
    const tracked = operation.then(delivered => {
      if (!delivered) this.pushClicks.delete(key);
    }).catch(error => { this.pushClicks.delete(key); throw error; });
    this.pushClickQueue = tracked;
    this.pushClicks.set(key, { at: now, promise: tracked });
    while (this.pushClicks.size > 100) this.pushClicks.delete(this.pushClicks.keys().next().value!);
    return tracked;
  }

  private async ensureNativeChannels(requestLocalPermission: boolean): Promise<void> {
    if (Capacitor.getPlatform() !== 'android') {
      return;
    }
    if (requestLocalPermission) {
      const permission = await LocalNotifications.checkPermissions().catch(() => ({ display: 'denied' as const }));
      if (permission.display !== 'granted') {
        await LocalNotifications.requestPermissions().catch(() => undefined);
      }
    }
    await FirebaseMessaging.createChannel({
      id: 'nivra_messages',
      name: 'Nivra',
      description: 'Mensajes privados de Nivra',
      importance: Importance.High,
      visibility: Visibility.Private,
      vibration: true,
    }).catch(() => undefined);
    await FirebaseMessaging.createChannel({
      id: 'nivra_calls',
      name: 'Llamadas Nivra',
      description: 'Avisos de llamadas entrantes de Nivra',
      importance: Importance.Max,
      visibility: Visibility.Private,
      vibration: true,
    }).catch(() => undefined);
    await LocalNotifications.createChannel({
      id: 'nivra_messages',
      name: 'Nivra',
      description: 'Mensajes privados de Nivra',
      importance: 4,
      visibility: 0,
      vibration: true,
    }).catch(() => undefined);
    await LocalNotifications.createChannel({
      id: 'nivra_calls',
      name: 'Llamadas Nivra',
      description: 'Avisos de llamadas entrantes de Nivra',
      importance: 5,
      visibility: 0,
      vibration: true,
    }).catch(() => undefined);
  }

  setVisibleConversation(conversationId: string | null): void {
    const session = this.auth.session();
    const previous = this.visibleConversation;
    const next = session && conversationId && !this.privateChats.isLocked(conversationId)
      ? { conversationId, userId: session.user.id, deviceId: session.device.id } : null;
    this.visibleConversation = next;
    if (!next || (previous?.conversationId === next.conversationId && previous.userId === next.userId
      && previous.deviceId === next.deviceId)) return;
    for (const [toast, data] of this.foregroundToasts) {
      if (this.isMessageForVisibleConversation(data)) void toast.dismiss(undefined, 'conversation-open').catch(() => undefined);
    }
    for (const notification of this.browserNotifications) {
      if (this.isMessageForVisibleConversation(notification.data)) notification.close();
    }
    void this.nativeDevice.clearConversationNotifications(next).catch(() => undefined);
    if ('serviceWorker' in navigator) {
      void navigator.serviceWorker.getRegistration().then(async registration => {
        for (const notification of await registration?.getNotifications() ?? []) {
          if (this.isMessageForVisibleConversation(notification.data)) notification.close();
        }
      }).catch(() => undefined);
    }
  }

  private isMessageForVisibleConversation(data?: Record<string, string>): boolean {
    const open = this.visibleConversation;
    return Boolean(open && data && this.normalizePushType(data['type']) === 'message'
      && data['conversationId'] === open.conversationId && data['recipientUserId'] === open.userId
      && data['recipientDeviceId'] === open.deviceId && this.isAppInteractive());
  }

  private async showForegroundToast(data: Record<string, string>): Promise<void> {
    const visual = await this.visualForData(data);
    if (this.isMessageForVisibleConversation(data) || this.destroyRef.destroyed) return;
    const toast = await this.toastController.create({
      header: visual.title,
      message: visual.body,
      duration: 2500,
      animated: true,
      position: 'top',
      swipeGesture: 'vertical',
      color: 'dark',
      cssClass: 'nivra-premium-toast nivra-safe-toast',
      buttons: [
        {
          text: 'Abrir',
          role: 'open',
          handler: () => {
            this.openFromPush(data);
          },
        },
        {
          text: 'Cerrar',
          role: 'cancel',
        },
      ],
    });
    this.foregroundToasts.set(toast, data);
    void toast.onDidDismiss().then(() => this.foregroundToasts.delete(toast)).catch(() => undefined);
    try {
      await toast.present();
      if (this.isMessageForVisibleConversation(data) || this.destroyRef.destroyed) {
        await toast.dismiss(undefined, 'conversation-open');
      }
    } catch (error) {
      this.foregroundToasts.delete(toast);
      throw error;
    }
  }

  private async showBrowserNotification(data: Record<string, string>): Promise<void> {
    if (Capacitor.isNativePlatform() || !('Notification' in window) || Notification.permission !== 'granted') {
      return;
    }
    const visual = await this.visualForData(data);
    if (this.isMessageForVisibleConversation(data) || this.destroyRef.destroyed) return;
    const options: NotificationOptions = {
      body: visual.body,
      tag: visual.tag,
      data,
      icon: 'assets/icon/favicon.png',
      requireInteraction: visual.requireInteraction,
    };
    (options as NotificationOptions & { renotify?: boolean }).renotify = visual.requireInteraction || !!data['messageId'];
    const notification = new Notification(visual.title, options);
    this.browserNotifications.add(notification);
    const callKey = data['callId'] ? JSON.stringify([data['recipientUserId'], data['recipientDeviceId'], data['callId']]) : '';
    notification.onclose = () => {
      this.browserNotifications.delete(notification);
      if (callKey && this.browserCallNotifications.get(callKey) === notification) this.browserCallNotifications.delete(callKey);
    };
    if (data['callId']) {
      this.browserCallNotifications.get(callKey)?.close();
      this.browserCallNotifications.set(callKey, notification);
    }
    notification.onclick = () => {
      const desktopWindow = (window as Window & { nivraDesktopWindow?: { show(): Promise<void> } }).nivraDesktopWindow;
      if (desktopWindow) void desktopWindow.show().catch(() => undefined);
      else window.focus();
      notification.close();
      this.openFromPush(data);
    };
  }

  private closeProtectedBrowserNotifications(scopes: PushAccountScope[], previous: PushAccountScope[] = []): void {
    for (const notification of this.browserNotifications) {
      const data = notification.data as Record<string,string> | undefined;
      if (!data) continue;
      const scope = scopes.find(item => item.userId === data['recipientUserId'] && item.deviceId === data['recipientDeviceId']);
      if (!scope) {
        if (previous.some(item => item.userId === data['recipientUserId'] && item.deviceId === data['recipientDeviceId'])) notification.close();
        continue;
      }
      const ids = scope.protectedConversationIds ?? [];
      const prior = previous.find(item => item.userId === scope.userId && item.deviceId === scope.deviceId);
      const oldIds = prior?.protectedConversationIds ?? [];
      const wasHidden = prior?.hideNotificationContent || oldIds.includes('*') || (data['conversationId'] ? oldIds.includes(data['conversationId']) : oldIds.length > 0);
      if (!wasHidden && (scope.hideNotificationContent || ids.includes('*') || (data['conversationId'] ? ids.includes(data['conversationId']) : ids.length > 0))) notification.close();
    }
  }

  private openFromPush(data: Record<string, string>): void {
    void this.handlePushData({ ...data, nivraRouteIntent: 'tap' }, 'service-worker-click');
  }

  private dataFromRealtimeEvent(event: RealtimeEvent): Record<string, string> | null {
    const currentUserId = this.auth.session()?.user.id;
    if (event.type === 'message.received') {
      const message = event.payload as MessageResponse;
      if (!message?.id || !message.conversationId || message.senderUserId === currentUserId) {
        return null;
      }
      return {
        type: 'message',
        conversationId: message.conversationId,
        messageId: message.id,
        senderUserId: message.senderUserId,
        tag: `nivra-message-${message.conversationId}`,
      };
    }

    if (event.type === 'call.started' || event.type === 'incomingCall') {
      const call = this.recordPayload(event.payload);
      const callId = this.stringValue(call, 'id') || this.stringValue(call, 'callId');
      const initiatorUserId = this.stringValue(call, 'initiatorUserId') || this.stringValue(call, 'callerUserId');
      if (!callId || initiatorUserId === currentUserId) {
        return null;
      }
      return {
        type: 'incoming_call',
        callId,
        callerUserId: initiatorUserId,
        conversationId: this.stringValue(call, 'conversationId'),
        callType: this.stringValue(call, 'type') || this.stringValue(call, 'callType'),
        tag: `nivra-call-${callId}`,
      };
    }

    if (['call.ended', 'CallEnded', 'call.rejected', 'CallRejected', 'call.timeout', 'CallTimeout', 'call.failed'].includes(event.type)) {
      const call = this.recordPayload(event.payload);
      const callId = this.stringValue(call, 'id') || this.stringValue(call, 'callId');
      if (!callId) {
        return null;
      }
      return {
        type: event.type.toLowerCase().includes('reject') ? 'call-rejected' : 'end_call',
        callId,
        conversationId: this.stringValue(call, 'conversationId'),
        tag: `nivra-call-${callId}`,
      };
    }

    if (event.type === 'friend.requested') {
      return { type: 'friend_request', tag: `nivra-${event.type}` };
    }
    if (event.type === 'story.created' || event.type === 'story.worldCreated') {
      return { type: 'story', tag: `nivra-${event.type}` };
    }
    if (event.type.startsWith('vault.')) {
      const payload = this.recordPayload(event.payload);
      const roomId = this.stringValue(payload, 'roomId') || this.stringValue(payload, 'id');
      return { type: event.type.replace('.', '_'), roomId, tag: `nivra-${event.type}-${roomId}` };
    }
    if (event.type === 'conversation.created') {
      const conversation = this.recordPayload(event.payload);
      const conversationId = this.stringValue(conversation, 'id');
      return conversationId ? { type: 'conversation', conversationId, tag: `nivra-conversation-${conversationId}` } : null;
    }

    return null;
  }

  private async visualForData(data: Record<string, string>): Promise<{ title: string; body: string; tag: string; requireInteraction: boolean }> {
    const type = this.normalizePushType(data['type']);
    const tag = `${data['recipientUserId'] || ''}:${data['recipientDeviceId'] || ''}:${data['tag'] || data['callId'] || data['messageId'] || 'nivra-event'}`;
    const current = this.auth.session();
    const generation = this.auth.sessionGeneration?.();
    if (data['recipientUserId'] !== current?.user.id || data['recipientDeviceId'] !== current?.device.id) {
      return { title: 'Nivra', body: type.includes('call') ? 'Llamada en tu otra cuenta' : 'Nueva actividad en tu otra cuenta', tag,
        requireInteraction: type === 'incoming-call' || type === 'incomingcall' };
    }
    if (this.hideNotificationContent(data)) {
      return { title: 'Nivra', body: type.includes('call') ? 'Llamada privada' : type === 'message' ? 'Nuevo mensaje privado' : 'Nueva actividad privada', tag,
        requireInteraction: type === 'incoming-call' || type === 'incomingcall' };
    }
    const preview = await this.decryptPreviewIfPresent(data);
    if (this.auth.sessionGeneration?.() !== generation || this.auth.session()?.user.id !== current.user.id
      || this.auth.session()?.device.id !== current.device.id || this.hideNotificationContent(data)) {
      return { title: 'Nivra', body: 'Nueva actividad privada', tag, requireInteraction: type === 'incoming-call' || type === 'incomingcall' };
    }
    if (preview) {
      return {
        title: preview.title || 'Nivra',
        body: preview.body || 'Nueva actividad privada',
        tag,
        requireInteraction: type === 'incoming-call' || type === 'incomingcall',
      };
    }
    if (type === 'incoming-call' || type === 'incomingcall') {
      return { title: 'Nivra', body: 'Llamada entrante', tag, requireInteraction: true };
    }
    if (type === 'missed-call') {
      return { title: 'Nivra', body: 'Llamada perdida', tag, requireInteraction: false };
    }
    if (type.includes('call')) {
      return { title: 'Nivra', body: 'Actualizacion de llamada', tag, requireInteraction: false };
    }
    if (type === 'message') {
      return { title: 'Nivra', body: 'Nuevo mensaje privado', tag, requireInteraction: false };
    }
    if (type === 'contact-joined') {
      return { title: 'Nivra', body: 'Un contacto de tu agenda se ha unido a Nivra.', tag, requireInteraction: false };
    }
    return { title: 'Nivra', body: 'Nueva actividad privada', tag, requireInteraction: false };
  }

  private hideNotificationContent(data: Record<string,string>): boolean {
    if (this.auth.session()?.user.privacySettings?.hideNotificationContent === true) return true;
    try {
      const ids = this.privateChats.protectedIdsForUser(data['recipientUserId']);
      return ids.includes('*') || (data['conversationId'] ? ids.includes(data['conversationId']) : ids.length > 0);
    } catch { return true; }
  }

  private async decryptPreviewIfPresent(data: Record<string, string>): Promise<{ title?: string; body?: string } | null> {
    const header = data['previewHeader'] || data['notificationHeader'] || data['encryptedHeader'];
    const ciphertext = data['previewCiphertext'] || data['notificationCiphertext'] || data['encryptedPreview'];
    const current = this.auth.session();
    if (!header || !ciphertext || !current) {
      return null;
    }
    try {
      const own = await this.crypto.currentKeyMaterial(current.user.alias, current.device.id);
      if (own.userId !== current.user.id || (data['recipientUserId'] && data['recipientUserId'] !== own.userId)
        || (data['recipientDeviceId'] && data['recipientDeviceId'] !== current.device.id)) return null;
      const preview = await this.crypto.decryptEnvelope<{ title?: unknown; body?: unknown }>(own, header, ciphertext);
      return {
        title: typeof preview.title === 'string' ? preview.title.slice(0, 80) : undefined,
        body: typeof preview.body === 'string' ? preview.body.slice(0, 160) : undefined,
      };
    } catch {
      return null;
    }
  }

  private async cancelCallNotification(callId?: string, scope?: { userId: string; deviceId: string }): Promise<void> {
    if (!callId) return;
    for (const [toast, data] of this.foregroundToasts) {
      if (data['callId'] === callId && data['recipientUserId'] === scope?.userId && data['recipientDeviceId'] === scope?.deviceId) {
        void toast.dismiss(undefined, 'call-ended').catch(() => undefined);
      }
    }
    if (!Capacitor.isNativePlatform()) {
      const key = JSON.stringify([scope?.userId, scope?.deviceId, callId]);
      this.browserCallNotifications.get(key)?.close(); this.browserCallNotifications.delete(key);
      return;
    }
    await this.nativeDevice.clearIncomingCall(callId, scope).catch(() => undefined);
    // Legacy local call IDs were unscoped. Only the active account can clear
    // those old notices; inactive terminal events use the scoped native path.
    if (scope && (scope.userId !== this.auth.session()?.user.id || scope.deviceId !== this.auth.session()?.device.id)) return;
    await LocalNotifications.cancel({
      notifications: [{ id: this.callNotificationId(callId) }],
    }).catch(() => undefined);
  }

  private normalizeNativeData(notification: NativeFcmNotification): Record<string, string> {
    return this.normalizeWebData(notification.data && typeof notification.data === 'object'
      ? notification.data as Record<string, unknown>
      : {});
  }

  private normalizeWebData(raw: Record<string, unknown> | undefined): Record<string, string> {
    const data: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw ?? {})) {
      if (value !== undefined && value !== null) {
        data[key] = String(value);
      }
    }
    data['tag'] ||= data['callId'] || data['messageId'] || data['conversationId'] || 'nivra-event';
    return data;
  }

  private normalizePushType(type?: string): string {
    return (type || '').replace(/_/g, '-').toLowerCase();
  }

  private firebaseOptionsMatch(current: FirebaseOptions, expected: FirebaseOptions): boolean {
    return ['apiKey', 'projectId', 'messagingSenderId', 'appId'].every((key) =>
      String(current[key as keyof FirebaseOptions] || '') === String(expected[key as keyof FirebaseOptions] || ''),
    );
  }

  private shouldResetFirebaseMessagingState(error: unknown): boolean {
    const candidate = error as { code?: string; message?: string };
    const text = `${candidate?.code || ''} ${candidate?.message || error || ''}`.toLowerCase();
    return text.includes('401') ||
      text.includes('unauthorized') ||
      text.includes('authentication credential') ||
      text.includes('token-subscribe-failed');
  }

  private firebaseMessagingErrorMessage(error: unknown): string {
    const candidate = error as { code?: string; message?: string };
    const text = `${candidate?.code || ''} ${candidate?.message || error || ''}`.toLowerCase();
    if (text.includes('permission')) {
      return 'Permiso activo, pero el navegador no autorizo el token FCM.';
    }
    if (this.shouldResetFirebaseMessagingState(error)) {
      return 'Firebase rechazo el registro web. Se limpio el estado local de FCM; vuelve a tocar Activar avisos si el navegador pide reintento.';
    }
    if (text.includes('unsupported') || text.includes('not-supported')) {
      return 'Este navegador no soporta FCM Web Push remoto.';
    }
    return candidate?.message || 'No se pudo activar push.';
  }

  private environmentVapidKey(): string {
    return String((environment.firebase as FirebaseWebOptions).vapidKey || environment.firebaseVapidKey || '').trim();
  }

  private serializePushSubscription(subscription: PushSubscription): string {
    const value = subscription.toJSON() as {
      endpoint?: string;
      expirationTime?: number | null;
      keys?: Record<string, string>;
    };
    return JSON.stringify({
      endpoint: value.endpoint || subscription.endpoint,
      expirationTime: value.expirationTime ?? subscription.expirationTime ?? null,
      keys: value.keys || {},
    });
  }

  private base64UrlToUint8Array(value: string): Uint8Array {
    const normalized = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const binary = atob(padded);
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  }

  private storedStandardWebPushPublicKey(): string {
    try {
      return localStorage.getItem(STANDARD_WEB_PUSH_PUBLIC_KEY_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  }

  private storeStandardWebPushPublicKey(publicKey: string): void {
    try {
      localStorage.setItem(STANDARD_WEB_PUSH_PUBLIC_KEY_STORAGE_KEY, publicKey);
    } catch {
      // Best effort only.
    }
  }

  private shouldSkipVisual(data: Record<string, string>): boolean {
    const type = this.normalizePushType(data['type']);
    const incoming = type === 'incoming-call' || type === 'incomingcall';
    const key = JSON.stringify([data['recipientUserId'], data['recipientDeviceId'], incoming ? 'incoming' : type,
      data['callId'] || data['messageId'] || data['tag'] || JSON.stringify(data)]);
    const now = Date.now();
    for (const [tag, at] of this.visualDedupe.entries()) {
      if (now - at > 90_000) {
        this.visualDedupe.delete(tag);
      }
    }
    const previous = this.visualDedupe.get(key);
    if (previous && now - previous < (incoming ? 75_000 : 4500)) {
      return true;
    }
    this.visualDedupe.set(key, now);
    return false;
  }

  private isAppInteractive(): boolean {
    return typeof document !== 'undefined' &&
      document.visibilityState === 'visible' &&
      (typeof document.hasFocus !== 'function' || document.hasFocus());
  }

  private async ensureWebNotificationPermission(requestPermission: boolean): Promise<NotificationPermission> {
    let permission = Notification.permission;
    if (requestPermission && permission !== 'granted') {
      permission = await Notification.requestPermission();
    }
    this.permission.set(permission);
    return permission;
  }

  private isElectronRuntime(): boolean {
    return typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('electron');
  }

  private callNotificationId(callId: string): number {
    let hash = 0;
    for (let index = 0; index < callId.length; index += 1) {
      hash = ((hash << 5) - hash + callId.charCodeAt(index)) | 0;
    }
    return Math.abs(hash || 1);
  }

  private recordPayload(payload: unknown): Record<string, unknown> {
    return payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
  }

  private stringValue(payload: Record<string, unknown>, key: string): string {
    const value = payload[key];
    return typeof value === 'string' ? value : '';
  }

  private mapNativePermission(permission: string): NotificationPermission | 'unsupported' {
    if (permission === 'granted') {
      return 'granted';
    }
    if (permission === 'denied') {
      return 'denied';
    }
    return 'default';
  }
}
