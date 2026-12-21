import { DestroyRef, Injectable, computed, effect, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';
import {
  Entitlements,
  NivraDevice,
  NivraUser,
  PatchProfileRequest,
  PrivacySettings,
} from '../models/nivra.models';
import { AuthService } from './auth.service';
import { CryptoService } from './crypto.service';
import { NivraApiService } from './nivra-api.service';
import { SignalrService } from './signalr.service';

/** A saved null means no expiry. Missing values remain unsynchronized. */
export function accountMessageDuration(privacy: PrivacySettings | null | undefined): number | null {
  const seconds = privacy?.defaultMessageTtlSeconds;
  if (seconds === null) return 0;
  return typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : null;
}

@Injectable({ providedIn: 'root' })
export class AccountService {
  private readonly api = inject(NivraApiService);
  private readonly auth = inject(AuthService);
  private readonly crypto = inject(CryptoService);
  private readonly realtime = inject(SignalrService);
  private readonly destroyRef = inject(DestroyRef);

  private readonly activeScope = computed(() => {
    const session = this.auth.session();
    return session?.user.id ? JSON.stringify([session.user.id, session.device?.id, this.auth.sessionGeneration?.()]) : '';
  });
  private readonly confirmedPrivacy = signal<{ scope: string; settings: PrivacySettings } | null>(null);

  readonly devices = signal<NivraDevice[]>([]);
  readonly privacy = computed(() => {
    const confirmed = this.confirmedPrivacy();
    return confirmed?.scope === this.activeScope() ? confirmed.settings : null;
  });
  readonly effectivePrivacy = computed(() => this.privacy() ?? this.auth.session()?.user.privacySettings ?? null);
  readonly entitlements = signal<Entitlements | null>(null);
  readonly loading = signal(false);
  private loadInFlight: { scope: string; promise: Promise<void> } | null = null;
  private privacyInFlight: { scope: string; promise: Promise<void> } | null = null;
  private deviceRead: { promise: Promise<void>; dirty: boolean } | null = null;
  private devicesRequested = false;
  private scopeRevision = 0;
  private privacyRevision = 0;
  private observedScope = this.activeScope();

  constructor() {
    effect(() => this.observeScope(this.activeScope()));
    this.realtime.events$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((event) => {
        if (event.type === 'connected' || event.type === 'reconnected') {
          void this.refreshPrivacy().catch(() => undefined);
          if (this.devicesRequested) void this.refreshDevices(true).catch(() => undefined);
        }
        if (event.type === 'device.listChanged' && this.auth.isAuthenticated()) {
          const change = event.payload as Partial<NivraDevice> & { deviceId?: string } | undefined;
          if (change?.userId && change.userId !== this.auth.session()?.user.id) return;
          if (change?.revokedAt && change.deviceId) this.removeDevice(change.deviceId);
          if (this.devicesRequested) void this.refreshDevices(true).catch(() => undefined);
        }
        if (
          event.type === 'profile.updated' &&
          this.auth.isAuthenticated() &&
          String((event.payload as { userId?: unknown })?.userId || '') === this.auth.session()?.user.id
        ) {
          // A pending read can have started before the server saved this change.
          void this.refreshPrivacy(true).catch(() => undefined);
          void this.load().catch(() => undefined);
        }
      });
  }

  load(): Promise<void> {
    const scope = this.activeScope();
    this.observeScope(scope);
    if (!scope || !this.auth.isAuthenticated()) return Promise.resolve();
    if (this.loadInFlight?.scope === scope) return this.loadInFlight.promise;
    const revision = this.scopeRevision;
    const promise = this.loadForScope(scope, revision);
    this.loadInFlight = { scope, promise };
    void promise.finally(() => {
      if (this.loadInFlight?.promise === promise) this.loadInFlight = null;
    }).catch(() => undefined);
    return promise;
  }

  private async loadForScope(scope: string, revision: number): Promise<void> {
    this.loading.set(true);
    try {
      const [me, , , entitlements] = await Promise.all([
        firstValueFrom(this.api.get<NivraUser>('/me')),
        this.refreshDevices(),
        this.refreshPrivacy(false, false),
        firstValueFrom(this.api.get<Entitlements>('/monetization/entitlements')).catch(() => null),
      ]);
      const current = this.auth.session();
      if (!this.isCurrent(scope, revision) || !current || me.id !== current.user.id) return;
      await this.auth.updateUser({ ...me, privacySettings: this.effectivePrivacy() ?? me.privacySettings });
      if (!this.isCurrent(scope, revision)) return;
      this.entitlements.set(entitlements);
    } finally {
      if (this.isCurrent(scope, revision)) this.loading.set(false);
    }
  }

  async updateProfile(patch: PatchProfileRequest): Promise<NivraUser> {
    const current = this.auth.session();
    const scope = this.activeScope();
    this.observeScope(scope);
    const revision = this.scopeRevision;
    this.requireCurrent(scope, revision);
    const requestedAlias = this.normalizeAlias(patch.alias);
    const shouldMoveLocalKeys = Boolean(
      current?.device?.id &&
      requestedAlias &&
      requestedAlias !== this.normalizeAlias(current.user.alias),
    );
    const currentKeys = shouldMoveLocalKeys && current
      ? await this.crypto.currentKeyMaterial(current.user.alias, current.device.id)
      : null;

    this.requireCurrent(scope, revision);
    const user = await firstValueFrom(this.api.patch<NivraUser>('/me', patch));
    this.requireCurrent(scope, revision);
    if (user.id !== current?.user.id) throw new Error('ACCOUNT_SESSION_CHANGED');
    if (currentKeys && current?.device?.id) {
      await this.crypto.saveDeviceKeys(
        user.alias,
        current.device.id,
        this.crypto.materialToDeviceKeys(currentKeys),
        { userId: user.id },
      );
    }
    this.requireCurrent(scope, revision);
    const profile = { ...user, privacySettings: this.privacy() ?? user.privacySettings };
    await this.auth.updateUser(profile);
    this.requireCurrent(scope, revision);
    return profile;
  }

  async checkAliasAvailable(alias: string): Promise<boolean> {
    const normalizedAlias = this.normalizeAlias(alias);
    if (!normalizedAlias) {
      return false;
    }
    return firstValueFrom(this.api.get<boolean>(`/users/check-alias?alias=${encodeURIComponent(normalizedAlias)}`));
  }

  async updatePrivacy(patch: PrivacySettings): Promise<PrivacySettings> {
    const scope = this.activeScope();
    this.observeScope(scope);
    const revision = this.scopeRevision;
    this.requireCurrent(scope, revision);
    const privacy = await firstValueFrom(this.api.patch<PrivacySettings>('/privacy', patch));
    this.requireCurrent(scope, revision);
    ++this.privacyRevision;
    await this.publishPrivacy(scope, privacy);
    this.requireCurrent(scope, revision);
    return this.privacy() ?? privacy;
  }

  refreshPrivacy(replaceInFlight = false, persistToSession = true): Promise<void> {
    const scope = this.activeScope();
    this.observeScope(scope);
    if (!scope || !this.auth.isAuthenticated()) return Promise.resolve();
    if (!replaceInFlight && this.privacyInFlight?.scope === scope) return this.privacyInFlight.promise;
    const revision = this.scopeRevision;
    const privacyRevision = this.privacyRevision;
    const promise = firstValueFrom(this.api.get<PrivacySettings>('/privacy'))
      .then(settings => {
        if (this.privacyInFlight?.promise !== promise || !this.isCurrent(scope, revision)
          || privacyRevision !== this.privacyRevision) return;
        return this.publishPrivacy(scope, settings, persistToSession);
      })
      .finally(() => {
        if (this.privacyInFlight?.promise === promise) this.privacyInFlight = null;
      });
    this.privacyInFlight = { scope, promise };
    return promise;
  }

  private async publishPrivacy(scope: string, settings: PrivacySettings, persistToSession = true): Promise<void> {
    const current = this.auth.session();
    if (!current || !settings) return;
    this.confirmedPrivacy.set({ scope, settings });
    // Save the confirmed settings for a later offline session.
    if (persistToSession && JSON.stringify(current.user.privacySettings) !== JSON.stringify(settings)) {
      await this.auth.updateUser({ ...current.user, privacySettings: settings });
    }
  }

  private refreshDevices(changed = false): Promise<void> {
    const scope = this.activeScope();
    this.observeScope(scope);
    if (!scope || !this.auth.isAuthenticated()) return Promise.resolve();
    this.devicesRequested = true;
    if (this.deviceRead) {
      this.deviceRead.dirty ||= changed;
      return this.deviceRead.promise;
    }
    const revision = this.scopeRevision;
    const owner = this.auth.session()?.user.id;
    const read = { dirty: false, promise: Promise.resolve() };
    this.deviceRead = read;
    read.promise = (async () => {
      try {
        do {
          read.dirty = false;
          try {
            const rows = await firstValueFrom(this.api.get<NivraDevice[]>('/devices'));
            if (!this.isCurrent(scope, revision)) return;
            // An event during the GET makes the entire snapshot obsolete.
            if (!read.dirty) this.devices.set((rows ?? []).filter(row => !row.revokedAt && (!row.userId || row.userId === owner)));
          } catch (error) {
            if (!read.dirty) throw error;
          }
        } while (read.dirty && this.isCurrent(scope, revision));
      } finally {
        if (this.deviceRead === read) this.deviceRead = null;
      }
    })();
    return read.promise;
  }

  private removeDevice(deviceId: string): void {
    if (this.deviceRead) this.deviceRead.dirty = true;
    this.devices.update(devices => devices.filter(device => device.id !== deviceId && device.hardwareId !== deviceId));
  }

  async revokeDevice(deviceId: string): Promise<void> {
    const scope = this.activeScope();
    this.observeScope(scope);
    const revision = this.scopeRevision;
    this.requireCurrent(scope, revision);
    await firstValueFrom(this.api.post(`/devices/${encodeURIComponent(deviceId)}/revoke`, {}));
    this.requireCurrent(scope, revision);
    this.removeDevice(deviceId);
  }

  async requestDataDelete(confirmation: string): Promise<void> {
    await firstValueFrom(this.api.post('/data/delete-request', { confirmation }));
  }

  private normalizeAlias(value: string | null | undefined): string {
    return String(value || '').trim().replace(/^@/, '').toLowerCase();
  }

  private observeScope(scope: string): void {
    if (scope === this.observedScope) return;
    this.observedScope = scope;
    this.scopeRevision += 1;
    this.deviceRead = null;
    this.devicesRequested = false;
    this.devices.set([]);
    this.confirmedPrivacy.set(null);
    this.entitlements.set(null);
    this.loading.set(false);
  }

  private isCurrent(scope: string, revision: number): boolean {
    return !!scope && scope === this.activeScope() && revision === this.scopeRevision;
  }

  private requireCurrent(scope: string, revision: number): void {
    if (!this.isCurrent(scope, revision)) throw new Error('ACCOUNT_SESSION_CHANGED');
  }
}
