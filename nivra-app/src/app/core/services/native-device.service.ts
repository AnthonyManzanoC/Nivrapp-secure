import { Injectable, effect, inject } from '@angular/core';
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { NivraNative } from './native-plugin';
import { AppSettingsService, type NivraAppSettings } from './app-settings.service';
import { AuthService } from './auth.service';

type AudioFocusMode = 'record' | 'playback';
type MediaKind = 'image' | 'video' | 'audio' | 'document';

declare global {
  interface Window {
    nivraContentProtection?: {
      setSecureScreen(options: { enabled: boolean }): Promise<{ enabled: boolean }>;
    };
  }
}
export type RaiseGestureEvent = { kind: 'listen' | 'talk'; near: boolean; at: number };
export type NativeShareFile = {
  uri: string;
  name?: string;
  mimeType?: string;
  size?: number;
};
export type NativeShareIntent = {
  id: string;
  action?: string;
  mimeType?: string;
  subject?: string;
  text?: string;
  files?: NativeShareFile[];
  at?: number;
};
export type NativeCallActionEvent = {
  showQuickReplies?: boolean;
  action: 'answer' | 'reject' | 'open';
  callId?: string;
  callerName?: string;
  callerUserId?: string;
  callType?: string;
  conversationId?: string;
  recipientUserId?: string;
  recipientDeviceId?: string;
  at?: number;
};
export type NativeDeviceContact = {
  id?: string;
  displayName?: string;
  tel: string[];
};
export type FirebaseSigningDiagnostics = {
  platform: string;
  packageName: string;
  appVersion: string;
  appBuild: string;
  signingSha1: string;
  signingSha256: string;
};

export type NativeAppUpdateState = { phase: 'idle' | 'downloading' | 'ready' | 'permission' | 'error'; progress: number; error?: string };
export type AndroidRelease = { version: string; versionCode: number; url: string; sha256: string; size: number };
export type NativePushRegistration = { apiBaseUrl: string; clusterFingerprint?: string; userId: string; deviceId: string; accessToken?: string; refreshToken: string; hideNotificationContent?: boolean; protectedConversationIds?: readonly string[] };

interface NativeDiagnostics {
  platform?: string;
  packageName?: string;
  osVersion?: string;
  sdkInt?: number;
  manufacturer?: string;
  model?: string;
  appVersion?: string;
  appBuild?: string;
  signingSha1?: string;
  signingSha256?: string;
  memoryClassMb?: number;
  availableMemoryMb?: number;
  lowMemory?: boolean;
  powerSaveMode?: boolean;
  thermalStatus?: number;
  notificationsEnabled?: boolean;
  messageChannelEnabled?: boolean;
  incomingCallChannelEnabled?: boolean;
}

interface SaveSessionResponse {
  sessionId: string;
}

interface SaveFileResponse {
  uri?: string;
  path?: string;
  public?: boolean;
}

interface PendingShareResponse {
  share?: NativeShareIntent | null;
}

interface SharedChunkResponse {
  base64?: string;
  bytesRead?: number;
  eof?: boolean;
}

interface DeviceContactsResponse {
  contacts?: NativeDeviceContact[];
  permission?: string;
}

interface BatteryOptimizationResponse {
  supported?: boolean;
  ignoring?: boolean;
  requested?: boolean;
}

export interface NivraNativePlugin {
  setNavigationBar(options: { color: string; darkIcons: boolean }): Promise<void>;
  syncPushRegistration(options: NativePushRegistration): Promise<{ registered?: boolean; ready?: boolean }>;
  syncPushRegistrations(options: { accounts: NativePushRegistration[]; activeUserId?: string; activeDeviceId?: string }): Promise<{ registered?: boolean }>;
  clearPushRegistration(options?: { userId?: string; deviceId?: string }): Promise<void>;
  getPendingPushAccountWipes(): Promise<{ scopes: Array<{ userId: string; deviceId: string }> }>;
  acknowledgePushAccountWipe(options: { userId: string; deviceId: string }): Promise<void>;
  getPendingPushIntent(): Promise<{ data?: Record<string, string> | null }>;
  clearPendingPushIntent(options?: { intentId?: string }): Promise<void>;
  openNotificationSettings(options: { section: 'app' | 'calls' | 'full-screen' }): Promise<void>;
  getAppUpdateState(): Promise<NativeAppUpdateState>;
  fetchAppUpdateFeed(): Promise<unknown>;
  downloadAppUpdate(options: AndroidRelease): Promise<NativeAppUpdateState>;
  installAppUpdate(): Promise<NativeAppUpdateState>;
  cancelAppUpdate(): Promise<NativeAppUpdateState>;
  setAppUpdateAllowed(options: { allowed: boolean }): Promise<void>;
  setActiveCall(options: { callId: string; video: boolean; active: boolean }): Promise<{ active: boolean }>;
  setSecureScreen(options: { enabled: boolean }): Promise<{ enabled: boolean }>;
  setAudioFocus(options: { active: boolean; mode: AudioFocusMode }): Promise<{ active: boolean }>;
  configureRaiseGestures(options: { listen: boolean; talk: boolean }): Promise<{ enabled: boolean }>;
  isIgnoringBatteryOptimizations(): Promise<BatteryOptimizationResponse>;
  requestIgnoreBatteryOptimizations(): Promise<BatteryOptimizationResponse>;
  diagnostics(): Promise<NativeDiagnostics>;
  writeClipboard(options: { value: string; label?: string }): Promise<void>;
  shareText(options: { text: string; title: string }): Promise<void>;
  saveFileChunkedStart(options: { fileName: string; mimeType: string; public: boolean; mediaKind: MediaKind }): Promise<SaveSessionResponse>;
  saveFileChunk(options: { sessionId: string; base64: string }): Promise<void>;
  saveFileChunkedFinish(options: { sessionId: string }): Promise<SaveFileResponse>;
  saveFileChunkedAbort(options: { sessionId: string }): Promise<void>;
  showIncomingCall(options: {
    callId: string;
    callerName: string;
    expiresAt?: string;
    isGroup?: boolean;
    recipientUserId?: string;
    recipientDeviceId?: string;
    callerUserId?: string;
    callType?: string;
    conversationId?: string;
  }): Promise<void>;
  silenceIncomingCall(options: { callId: string; recipientUserId: string; recipientDeviceId: string }): Promise<void>;
  clearIncomingCall(options: { callId: string; recipientUserId?: string; recipientDeviceId?: string }): Promise<void>;
  clearConversationNotifications(options: { conversationId: string; userId: string; deviceId: string }): Promise<void>;
  getPendingShareIntent(): Promise<PendingShareResponse>;
  clearPendingShareIntent(options: { id?: string }): Promise<void>;
  readSharedFileChunk(options: { uri: string; offset: number; length: number }): Promise<SharedChunkResponse>;
  getDeviceContacts(options: { requestPermission?: boolean; limit?: number }): Promise<DeviceContactsResponse>;
  addListener(eventName: 'raiseGesture', listener: (event: RaiseGestureEvent) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'nativeCallAction', listener: (event: NativeCallActionEvent) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'nativeForegroundPush', listener: (event: { data: Record<string, string> }) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'nativePushMessagesDeleted', listener: () => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'nativePushIntent', listener: (event: { data?: Record<string, string> }) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'nativeShareIntent', listener: (event: NativeShareIntent) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'nativeAppUpdateState', listener: (event: NativeAppUpdateState) => void): Promise<PluginListenerHandle>;
}

const BATTERY_OPTIMIZATION_PROMPT_KEY = 'nivra.androidBatteryOptimizationPrompted';

@Injectable({ providedIn: 'root' })
export class NativeDeviceService {
  private readonly auth = inject(AuthService);
  private readonly appSettings = inject(AppSettingsService);

  readonly native = Capacitor.isNativePlatform();

  async syncPushRegistration(options: NativePushRegistration): Promise<boolean> {
    if (Capacitor.getPlatform() !== 'android') return false;
    const result = await NivraNative.syncPushRegistration(options).catch(() => null);
    return result?.registered === true || result?.ready === true;
  }
  async syncPushRegistrations(accounts: NativePushRegistration[], active?: { userId: string; deviceId: string }): Promise<void> {
    if (Capacitor.getPlatform() === 'android') await NivraNative.syncPushRegistrations({ accounts, activeUserId: active?.userId, activeDeviceId: active?.deviceId });
  }
  async clearPushRegistration(scope?: { userId: string; deviceId: string }): Promise<void> {
    if (Capacitor.getPlatform() === 'android') await NivraNative.clearPushRegistration(scope);
  }
  async pendingPushAccountWipes(): Promise<Array<{ userId: string; deviceId: string }>> {
    return Capacitor.getPlatform() === 'android' ? (await NivraNative.getPendingPushAccountWipes()).scopes : [];
  }
  async acknowledgePushAccountWipe(scope: { userId: string; deviceId: string }): Promise<void> {
    if (Capacitor.getPlatform() === 'android') await NivraNative.acknowledgePushAccountWipe(scope);
  }
  async pendingPushIntent(): Promise<Record<string, string> | null> {
    return Capacitor.getPlatform() === 'android' ? (await NivraNative.getPendingPushIntent()).data ?? null : null;
  }
  async clearPendingPushIntent(intentId = ''): Promise<void> {
    if (Capacitor.getPlatform() === 'android') await NivraNative.clearPendingPushIntent({ intentId });
  }
  async addPushIntentListener(listener: (event: { data?: Record<string, string> }) => void): Promise<PluginListenerHandle | null> {
    return Capacitor.getPlatform() === 'android' ? NivraNative.addListener('nativePushIntent', listener) : null;
  }
  async addForegroundPushListener(listener: (event: { data: Record<string, string> }) => void): Promise<PluginListenerHandle | null> {
    return Capacitor.getPlatform() === 'android' ? NivraNative.addListener('nativeForegroundPush', listener) : null;
  }
  async addPushMessagesDeletedListener(listener: () => void): Promise<PluginListenerHandle | null> {
    return Capacitor.getPlatform() === 'android' ? NivraNative.addListener('nativePushMessagesDeleted', listener) : null;
  }
  async openNotificationSettings(section: 'app' | 'calls' | 'full-screen' = 'app'): Promise<void> {
    if (Capacitor.getPlatform() === 'android') await NivraNative.openNotificationSettings({ section });
  }
  async getAppUpdateState(): Promise<NativeAppUpdateState> { return NivraNative.getAppUpdateState(); }
  async fetchAppUpdateFeed(): Promise<unknown> { return NivraNative.fetchAppUpdateFeed(); }
  async downloadAppUpdate(release: AndroidRelease): Promise<NativeAppUpdateState> { return NivraNative.downloadAppUpdate(release); }
  async installAppUpdate(): Promise<NativeAppUpdateState> { return NivraNative.installAppUpdate(); }
  async cancelAppUpdate(): Promise<NativeAppUpdateState> { return NivraNative.cancelAppUpdate(); }
  async setAppUpdateAllowed(allowed: boolean): Promise<void> {
    if (Capacitor.getPlatform() === 'android') await NivraNative.setAppUpdateAllowed({ allowed });
  }
  async onAppUpdateState(listener: (state: NativeAppUpdateState) => void): Promise<PluginListenerHandle> {
    return NivraNative.addListener('nativeAppUpdateState', listener);
  }

  constructor() {
    effect(() => {
      if (!this.auth.isAuthenticated()) {
        void this.setActiveCall({ callId: '', video: false, active: false });
      }
    });
  }

  async setActiveCall(options: { callId: string; video: boolean; active: boolean }): Promise<boolean> {
    if (!this.native || Capacitor.getPlatform() !== 'android') {
      return false;
    }
    const result = await NivraNative.setActiveCall({
      ...options,
      active: options.active && this.auth.isAuthenticated(),
    }).catch(() => null);
    return result?.active === true;
  }

  async setScreenshotsAllowed(allowed: boolean): Promise<void> {
    if (typeof document !== 'undefined') {
      document.documentElement.classList.toggle('nivra-secure-screen', !allowed);
      document.body?.classList.toggle('nivra-secure-screen', !allowed);
    }
    if (!this.native) {
      await window.nivraContentProtection?.setSecureScreen({ enabled: !allowed }).catch(() => undefined);
      return;
    }
    await NivraNative.setSecureScreen({ enabled: !allowed }).catch(() => undefined);
  }

  async configureNavigationBar(color: string, darkIcons: boolean): Promise<void> {
    if (!this.native) return;
    await NivraNative.setNavigationBar({ color, darkIcons }).catch(() => undefined);
  }

  async setAudioFocus(active: boolean, mode: AudioFocusMode): Promise<void> {
    if (!this.native) {
      return;
    }
    await NivraNative.setAudioFocus({ active, mode }).catch(() => undefined);
  }

  async configureRaiseGestures(settings: Pick<NivraAppSettings, 'raiseToListen' | 'raiseToTalk'>): Promise<void> {
    if (!this.native) {
      return;
    }
    await NivraNative.configureRaiseGestures({
      listen: Boolean(settings.raiseToListen),
      talk: Boolean(settings.raiseToTalk),
    }).catch(() => undefined);
  }

  async ensureBatteryOptimizationExemption(options: { force?: boolean } = {}): Promise<boolean> {
    if (!this.native || Capacitor.getPlatform() !== 'android') {
      return false;
    }
    const status = await NivraNative.isIgnoringBatteryOptimizations().catch(() => null);
    if (status?.ignoring || status?.supported === false) {
      return Boolean(status?.ignoring);
    }
    if (!options.force && this.readLocalFlag(BATTERY_OPTIMIZATION_PROMPT_KEY)) {
      return false;
    }
    this.writeLocalFlag(BATTERY_OPTIMIZATION_PROMPT_KEY);
    const requested = await NivraNative.requestIgnoreBatteryOptimizations().catch(() => null);
    return Boolean(requested?.ignoring);
  }

  async onRaiseGesture(listener: (event: RaiseGestureEvent) => void): Promise<PluginListenerHandle | null> {
    if (!this.native) {
      return null;
    }
    return NivraNative.addListener('raiseGesture', listener);
  }

  async showIncomingCall(options: {
    callId: string;
    callerName: string;
    expiresAt?: string;
    isGroup?: boolean;
    recipientUserId?: string;
    recipientDeviceId?: string;
    callerUserId?: string;
    callType?: string;
    conversationId?: string;
  }): Promise<void> {
    if (!this.native || !options.callId) {
      return;
    }
    await NivraNative.showIncomingCall(options).catch(() => undefined);
  }

  async silenceIncomingCall(callId: string, scope: { userId: string; deviceId: string }): Promise<void> {
    if (Capacitor.getPlatform() !== 'android' || !callId) return;
    await NivraNative.silenceIncomingCall({ callId, recipientUserId: scope.userId, recipientDeviceId: scope.deviceId }).catch(() => undefined);
  }

  async clearIncomingCall(callId: string | null | undefined, scope?: { userId: string; deviceId: string }): Promise<void> {
    if (!this.native || !callId) {
      return;
    }
    await NivraNative.clearIncomingCall({ callId, recipientUserId: scope?.userId, recipientDeviceId: scope?.deviceId }).catch(() => undefined);
  }

  async clearConversationNotifications(scope: { conversationId: string; userId: string; deviceId: string }): Promise<void> {
    if (Capacitor.getPlatform() !== 'android') return;
    await NivraNative.clearConversationNotifications(scope).catch(() => undefined);
  }

  async onNativeCallAction(listener: (event: NativeCallActionEvent) => void): Promise<PluginListenerHandle | null> {
    if (!this.native) {
      return null;
    }
    return NivraNative.addListener('nativeCallAction', listener);
  }

  async onNativeShareIntent(listener: (event: NativeShareIntent) => void): Promise<PluginListenerHandle | null> {
    if (!this.native) {
      return null;
    }
    return NivraNative.addListener('nativeShareIntent', listener);
  }

  async getPendingShareIntent(): Promise<NativeShareIntent | null> {
    if (!this.native) {
      return null;
    }
    const response = await NivraNative.getPendingShareIntent().catch(() => ({ share: null }));
    return response.share ?? null;
  }

  async clearPendingShareIntent(id?: string): Promise<void> {
    if (!this.native) {
      return;
    }
    await NivraNative.clearPendingShareIntent({ id }).catch(() => undefined);
  }

  async readDeviceContacts(options: { requestPermission?: boolean; limit?: number } = {}): Promise<NativeDeviceContact[]> {
    if (!this.native) {
      return [];
    }
    const response = await NivraNative.getDeviceContacts({
      requestPermission: options.requestPermission ?? true,
      limit: options.limit ?? 5000,
    });
    const contacts = Array.isArray(response.contacts) ? response.contacts : [];
    return contacts
      .map((contact) => ({
        id: typeof contact.id === 'string' ? contact.id : '',
        displayName: typeof contact.displayName === 'string' ? contact.displayName : '',
        tel: Array.isArray(contact.tel) ? contact.tel.map(String).filter(Boolean) : [],
      }))
      .filter((contact) => contact.tel.length > 0);
  }

  async sharedFileToFile(item: NativeShareFile): Promise<File> {
    if (!this.native || !item.uri) {
      throw new Error('Archivo compartido no disponible.');
    }
    const chunkSize = 384 * 1024;
    const chunks: Uint8Array[] = [];
    let offset = 0;
    for (;;) {
      const chunk = await NivraNative.readSharedFileChunk({
        uri: item.uri,
        offset,
        length: chunkSize,
      });
      const bytes = this.base64ToBytes(chunk.base64 || '');
      if (bytes.length) {
        chunks.push(bytes);
        offset += bytes.length;
      }
      if (chunk.eof || !bytes.length) {
        break;
      }
    }
    const mimeType = item.mimeType || 'application/octet-stream';
    const fileName = this.safeSharedFileName(item.name, mimeType);
    const parts = chunks.map((bytes) => bytes.slice().buffer as ArrayBuffer);
    return new File(parts, fileName, { type: mimeType, lastModified: Date.now() });
  }

  async copyToClipboard(value: string, label = 'Nivra'): Promise<void> {
    if (this.native) {
      await NivraNative.writeClipboard({ value, label });
      return;
    }
    await navigator.clipboard.writeText(value);
  }

  async shareText(text: string, title = 'Nivra'): Promise<'shared' | 'copied' | 'cancelled'> {
    if (Capacitor.getPlatform() === 'android') {
      await NivraNative.shareText({ text, title });
      return 'shared';
    }
    if (navigator.share) {
      try { await navigator.share({ text, title }); return 'shared'; }
      catch (error) { if (error instanceof DOMException && error.name === 'AbortError') return 'cancelled'; }
    }
    await this.copyToClipboard(text, title);
    return 'copied';
  }

  async diagnostics(): Promise<Record<string, unknown>> {
    const nativeDiagnostics = this.native ? await NivraNative.diagnostics().catch(() => ({})) : {};
    const memory = (performance as Performance & { memory?: { usedJSHeapSize?: number; totalJSHeapSize?: number; jsHeapSizeLimit?: number } }).memory;
    return {
      app: 'Nivra',
      platform: Capacitor.getPlatform(),
      native: this.native,
      userId: this.auth.session()?.user.id ?? null,
      alias: this.auth.session()?.user.alias ?? null,
      deviceId: this.auth.session()?.device.id ?? null,
      deviceName: this.auth.session()?.device.name ?? null,
      settings: this.appSettings.settings(),
      browser: typeof navigator !== 'undefined' ? {
        userAgent: navigator.userAgent,
        language: navigator.language,
        online: navigator.onLine,
      } : null,
      webMemory: memory ? {
        usedJSHeapSize: memory.usedJSHeapSize,
        totalJSHeapSize: memory.totalJSHeapSize,
        jsHeapSizeLimit: memory.jsHeapSizeLimit,
      } : null,
      nativeDiagnostics,
      createdAt: new Date().toISOString(),
    };
  }

  async notificationStatus(): Promise<Pick<NativeDiagnostics, 'notificationsEnabled' | 'messageChannelEnabled' | 'incomingCallChannelEnabled'>> {
    if (Capacitor.getPlatform() !== 'android') return {};
    const status = await NivraNative.diagnostics().catch(() => ({} as NativeDiagnostics));
    return {
      notificationsEnabled: status.notificationsEnabled,
      messageChannelEnabled: status.messageChannelEnabled,
      incomingCallChannelEnabled: status.incomingCallChannelEnabled,
    };
  }

  async firebaseSigningDiagnostics(): Promise<FirebaseSigningDiagnostics | null> {
    if (!this.native) {
      return null;
    }
    const diagnostics = await NivraNative.diagnostics().catch(() => null);
    if (!diagnostics) {
      return null;
    }
    return {
      platform: String(diagnostics.platform || Capacitor.getPlatform()),
      packageName: String(diagnostics.packageName || 'com.nivra.app'),
      appVersion: String(diagnostics.appVersion || ''),
      appBuild: String(diagnostics.appBuild || ''),
      signingSha1: String(diagnostics.signingSha1 || ''),
      signingSha256: String(diagnostics.signingSha256 || ''),
    };
  }

  async saveBlob(blob: Blob, fileName: string, mimeType: string, savePublic: boolean, mediaKind: MediaKind, isCurrent: () => boolean = () => true): Promise<SaveFileResponse | null> {
    if (!this.native) {
      return null;
    }
    if (!isCurrent()) throw new Error('La cuenta cambió antes de guardar el archivo.');

    const session = await NivraNative.saveFileChunkedStart({
      fileName,
      mimeType,
      public: savePublic,
      mediaKind,
    });
    const sessionId = session.sessionId;
    try {
      const chunkSize = 512 * 1024;
      for (let offset = 0; offset < blob.size; offset += chunkSize) {
        if (!isCurrent()) throw new Error('La cuenta cambió durante el guardado.');
        const chunk = blob.slice(offset, Math.min(blob.size, offset + chunkSize));
        const base64 = await this.blobToBase64(chunk);
        if (!isCurrent()) throw new Error('La cuenta cambió durante el guardado.');
        await NivraNative.saveFileChunk({
          sessionId,
          base64,
        });
      }
      if (!isCurrent()) throw new Error('La cuenta cambió durante el guardado.');
      return await NivraNative.saveFileChunkedFinish({ sessionId });
    } catch (error) {
      await NivraNative.saveFileChunkedAbort({ sessionId }).catch(() => undefined);
      throw error;
    }
  }

  private blobToBase64(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const value = String(reader.result || '');
        resolve(value.includes(',') ? value.slice(value.indexOf(',') + 1) : value);
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  private base64ToBytes(value: string): Uint8Array {
    if (!value) {
      return new Uint8Array();
    }
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }

  private safeSharedFileName(name: string | null | undefined, mimeType: string): string {
    const cleaned = (name || '').replace(/[\\/:*?"<>|\n\r\t]/g, '_').trim();
    if (cleaned) {
      return cleaned;
    }
    const extension = mimeType.startsWith('image/') ? mimeType.slice(6)
      : mimeType.startsWith('video/') ? mimeType.slice(6)
        : mimeType.startsWith('audio/') ? mimeType.slice(6)
          : 'bin';
    return `nivra-share.${extension || 'bin'}`;
  }

  private readLocalFlag(key: string): boolean {
    try {
      return localStorage.getItem(key) === '1';
    } catch {
      return false;
    }
  }

  private writeLocalFlag(key: string): void {
    try {
      localStorage.setItem(key, '1');
    } catch {
      // Some embedded webviews can deny localStorage during early startup.
    }
  }
}
