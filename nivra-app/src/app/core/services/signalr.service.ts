import { HttpErrorResponse } from '@angular/common/http';
import { Injectable, OnDestroy, computed, inject, signal } from '@angular/core';
import { HubConnection, HubConnectionBuilder, HubConnectionState, LogLevel } from '@microsoft/signalr';
import { Subject, firstValueFrom, timeout } from 'rxjs';
import { ApiEndpointPool } from './api-endpoint-pool.service';
import { PresenceResponse, RealtimeEvent, RecipientCipherRequest } from '../models/nivra.models';
import { AuthService } from './auth.service';
import { NivraApiService } from './nivra-api.service';
import { NetworkPolicyService } from './network-policy.service';

@Injectable({ providedIn: 'root' })
export class SignalrService implements OnDestroy {
  private readonly auth = inject(AuthService);
  private readonly api = inject(NivraApiService);
  private readonly pool = inject(ApiEndpointPool);
  private readonly network = inject(NetworkPolicyService);
  private readonly endpointChanges = this.pool.changes$.subscribe(() => {
    void this.reconnectForEndpointChange();
  });
  private connection: HubConnection | null = null;
  private reconnectTimer: number | null = null;
  private startPromise: Promise<void> | null = null;
  private connectionGeneration = 0;
  private startScope = '';
  private connectionScope = '';
  private reconnectScope = '';
  private reconnectAttempt = 0;
  private wakeTimer: number | null = null;
  private lastWakeAt = 0;
  private wakeProbe: { connection: HubConnection; timer: number } | null = null;
  private readonly wake = () => this.scheduleNetworkWake();
  private readonly restored = (event: PageTransitionEvent) => {
    if (event.persisted) this.scheduleNetworkWake();
  };
  private readonly visible = () => {
    if (document.visibilityState !== 'hidden') this.scheduleNetworkWake();
    else this.cancelWakeProbe();
  };

  readonly connectionState = signal<HubConnectionState>(HubConnectionState.Disconnected);
  readonly connected = computed(() => this.connectionState() === HubConnectionState.Connected);
  readonly events$ = new Subject<RealtimeEvent>();

  constructor() {
    window.addEventListener('online', this.wake);
    window.addEventListener('pageshow', this.restored);
    document.addEventListener('visibilitychange', this.visible);
  }

  ngOnDestroy(): void {
    this.endpointChanges.unsubscribe();
    window.removeEventListener('online', this.wake);
    window.removeEventListener('pageshow', this.restored);
    document.removeEventListener('visibilitychange', this.visible);
    if (this.wakeTimer !== null) window.clearTimeout(this.wakeTimer);
    void this.disconnect();
    this.events$.complete();
  }

  private activeScope(): string {
    const session = this.auth.session();
    return session ? `${session.user.id}:${session.device.id}:${this.auth.sessionGeneration?.() ?? 0}` : '';
  }

  connect(): Promise<void> {
    const scope = this.activeScope();
    if (this.connection?.state === HubConnectionState.Connected && this.connectionScope === scope) return Promise.resolve();
    if (this.startPromise && this.startScope === scope) return this.startPromise;
    if (this.reconnectTimer !== null) {
      if (this.reconnectScope === scope) return Promise.resolve();
      this.clearReconnectTimer();
    }
    this.startScope = scope;
    const generation = this.connectionGeneration;
    const operation = this.connectCore(generation, scope).finally(() => {
      if (this.startPromise === operation) this.startPromise = null;
    });
    this.startPromise = operation;
    return operation;
  }

  private async connectCore(generation: number, scope: string): Promise<void> {
    const fresh = await this.auth.ensureFreshSession().catch(() => false);
    if (generation !== this.connectionGeneration || (scope && this.activeScope() !== scope)) return;
    // After a long sleep a transient refresh failure happens before there
    // is any transport to emit onclose. Keep one retry for this session.
    if (!fresh) {
      if (this.activeScope() && !this.auth.lastRefreshFailedPermanently?.()) {
        this.scheduleReconnect(this.auth.refreshRetryRemainingMs?.() || undefined);
      }
      return;
    }
    const owner = this.activeScope();
    await this.pool.prepareForRequest();
    if (generation !== this.connectionGeneration || !owner || this.activeScope() !== owner) return;
    const token = this.auth.accessToken();
    if (!token) {
      return;
    }
    this.clearReconnectTimer();
    if (
      this.connection &&
      this.connectionScope === owner &&
      [HubConnectionState.Connected, HubConnectionState.Connecting, HubConnectionState.Reconnecting].includes(this.connection.state)
    ) {
      return;
    }
    await this.openConnection(false);
  }

  async disconnect(options: { clearReconnect?: boolean } = {}): Promise<void> {
    const generation = ++this.connectionGeneration;
    this.cancelWakeProbe();
    if (options.clearReconnect !== false) {
      this.clearReconnectTimer();
      if (this.wakeTimer !== null) window.clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
      this.lastWakeAt = 0;
    }
    const connection = this.connection;
    this.connection = null;
    this.connectionScope = '';
    if (connection) {
      this.unbind(connection);
      await connection.stop().catch(() => undefined);
    }
    if (generation === this.connectionGeneration && this.connection === null) {
      this.connectionState.set(HubConnectionState.Disconnected);
    }
  }

  private async reconnectForEndpointChange(): Promise<void> {
    const scope = this.activeScope();
    const stopping = this.disconnect();
    const generation = this.connectionGeneration;
    await stopping;
    // A reconnect timer that fires while an old handshake is pending only joins
    // that old startPromise. Wait until it releases the connection slot first.
    await this.startPromise?.catch(() => undefined);
    if (generation !== this.connectionGeneration || !scope || this.activeScope() !== scope) return;
    this.scheduleReconnect(0);
  }

  async joinConversation(conversationId: string): Promise<void> {
    await this.ensureConnected();
    await this.connection?.invoke('JoinConversation', conversationId).catch(() => undefined);
  }

  async typing(conversationId: string, encryptedState: string): Promise<void> {
    await this.ensureConnected();
    await this.connection?.invoke('Typing', conversationId, encryptedState).catch(() => undefined);
  }

  async presence(userIds: string[]): Promise<PresenceResponse[]> {
    const ids = [...new Set(userIds.filter(Boolean))].slice(0, 80);
    if (!ids.length) {
      return [];
    }
    await this.ensureConnected();
    return this.connection?.invoke<PresenceResponse[]>('Presence', ids).catch(() => []) ?? [];
  }

  async callUser(payload: { type: 'Voice' | 'Video'; conversationId?: string | null; participantUserIds?: string[] }): Promise<void> {
    await this.ensureConnected();
    await this.connection?.invoke('CallUser', {
      type: payload.type,
      conversationId: payload.conversationId ?? null,
      participantUserIds: payload.participantUserIds ?? [],
    }).catch(() => undefined);
  }

  async syncReadReceipts(conversationId: string, messageIds: string[], options: { openedMessageIds?: string[] } = {}): Promise<void> {
    const ids = [...new Set((messageIds ?? []).filter(Boolean))].slice(0, 500);
    if (!conversationId || !ids.length) return;
    const idSet = new Set(ids);
    const openedIds = [...new Set((options.openedMessageIds ?? []).filter(id => idSet.has(id)))];
    const session = this.auth.session();
    const generation = this.auth.sessionGeneration?.();
    const current = () => !!session && this.auth.session()?.user.id === session.user.id
      && this.auth.session()?.device.id === session.device.id && this.auth.sessionGeneration?.() === generation;
    if (!current()) return;
    if (!openedIds.length) {
      try {
        await firstValueFrom(this.api.post('/messages/sync/read', { conversationId, messageIds: ids }).pipe(timeout(this.network.readTimeoutMs())));
        return;
      } catch (error) {
        if (!(error instanceof HttpErrorResponse && error.status === 404)) throw error;
      }
    }
    if (!current()) return;
    await this.ensureConnected();
    if (!current()) return;
    const connection = this.connection;
    if (connection?.state !== HubConnectionState.Connected) throw Error("Read synchronization is offline");
    await connection.invoke('SyncReadReceipts', conversationId, ids, openedIds);
  }

  async callAnsweredElsewhere(callId: string): Promise<void> {
    if (!callId) {
      return;
    }
    await this.ensureConnected();
    await this.connection?.invoke('CallAnsweredElsewhere', callId).catch(() => undefined);
  }

  async updateGroupRoles(conversationId: string, admins: string[]): Promise<void> {
    await this.ensureConnected();
    await this.connection?.invoke('UpdateGroupRoles', conversationId, admins).catch(() => undefined);
  }

  async updateGroupParticipants(conversationId: string, participantIds: string[]): Promise<void> {
    await this.ensureConnected();
    await this.connection?.invoke('UpdateGroupParticipants', conversationId, participantIds).catch(() => undefined);
  }

  async joinVaultRoom(roomId: string): Promise<void> {
    await this.ensureConnected();
    if (!this.connection) throw new Error('No hay conexión con la sala. Revisa tu red y vuelve a intentarlo.');
    await this.connection.invoke('JoinVaultRoom', roomId);
  }

  async leaveVaultRoom(roomId: string): Promise<void> {
    await this.ensureConnected();
    await this.connection?.invoke('LeaveVaultRoom', roomId);
  }

  async closeVaultRoomView(roomId: string): Promise<void> {
    // Do not reconnect just to close a panel, or invoke destructive LeaveVaultRoom.
    if (this.connection) await this.connection.invoke('CloseVaultRoomView', roomId);
  }

  async sendVaultRoomMessage(
    roomId: string,
    payload: {
      clientMessageId: string;
      kind: string;
      recipients: RecipientCipherRequest[];
      sharedPayloadIv?: string;
      sharedPayloadCiphertext?: string;
      fileObjectId?: string | null;
    },
  ): Promise<void> {
    await this.ensureConnected();
    if (!this.connection) throw new Error('No hay conexión con la sala. Tu mensaje no se confirmó.');
    const request = {
      clientMessageId: payload.clientMessageId,
      kind: payload.kind,
      recipients: payload.recipients,
      fileObjectId: payload.fileObjectId ?? null,
      sharedPayloadIv: payload.sharedPayloadIv ?? null,
      sharedPayloadCiphertext: payload.sharedPayloadCiphertext ?? null,
    };
    if (new TextEncoder().encode(JSON.stringify(request)).length > 500 * 1024) throw Error('El mensaje supera el tamaño permitido de la sala. Reduce su contenido antes de enviar.');
    try { await this.connection?.invoke('SendVaultRoomRatchetMessage', roomId, request); }
    catch (error) {
      if (/Unknown hub method/i.test(String((error as Error)?.message))) {
        await this.api.recoverEndpoint(this.connection?.baseUrl || this.api.baseUrl + '/hubs/realtime');
        throw Object.assign(new Error('Este servidor necesita completar la actualización del cifrado de la sala.'), { status: 503, retryable: true });
      }
      throw error;
    }
  }

  private async openConnection(hasRefreshedToken: boolean): Promise<void> {
    const session = this.auth.session();
    const sessionGeneration = this.auth.sessionGeneration?.();
    const sameSession = () => this.auth.sessionGeneration?.() === sessionGeneration
      && this.auth.session()?.user.id === session?.user.id && this.auth.session()?.device.id === session?.device.id;
    const stopping = this.disconnect({ clearReconnect: false });
    const generation = this.connectionGeneration;
    await stopping;
    // Stopping an older transport can finish after logout, another connection
    // attempt or an account switch. Only the owner that requested this start
    // may create its replacement transport.
    if (generation !== this.connectionGeneration || !sameSession() || !session || !this.auth.accessToken()) return;
    const endpoint = this.api.url('/hubs/realtime');
    const connection = new HubConnectionBuilder()
      .withUrl(endpoint, {
        accessTokenFactory: () => sameSession() ? this.auth.accessToken() : '',
        withCredentials: false,
        timeout: this.network.readTimeoutMs(),
      })
      .withAutomaticReconnect({ nextRetryDelayInMilliseconds: context => {
        if (context.previousRetryCount >= 5 || !this.network.onlineHint() || !sameSession()) return null;
        return this.network.retryDelayMs(context.previousRetryCount, 1000, 60_000);
      } })
      .configureLogging(LogLevel.None)
      .build();

    connection.serverTimeoutInMilliseconds = this.network.serverTimeoutMs();

    this.bind(connection);
    this.connection = connection;
    this.connectionScope = this.activeScope();
    this.connectionState.set(connection.state);

    try {
      await connection.start();
      if (this.connection !== connection || !sameSession()) { await connection.stop().catch(() => undefined); return; }
      this.connectionState.set(connection.state);
      this.reconnectAttempt = 0;
      this.pool.reportSuccess(endpoint);
      this.events$.next({ type: 'connected', payload: null });
    } catch (error) {
      if (this.connection !== connection || !sameSession()) return;
      this.connection = null;
      this.connectionState.set(HubConnectionState.Disconnected);
      await connection.stop().catch(() => undefined);
      const status = (error as { statusCode?: number })?.statusCode;
      const unauthorized = status === 401;
      const infrastructureFailure = status === undefined || [0, 502, 503, 504].includes(status);
      if (generation !== this.connectionGeneration || !sameSession()) return;
      const recovered = !hasRefreshedToken && ((unauthorized && await this.auth.refreshToken()) ||
        (infrastructureFailure && await this.pool.recover(endpoint)));
      // An explicit disconnect or endpoint change can own the next start
      // while this failed handshake is waiting for refresh or readiness.
      if (generation !== this.connectionGeneration || !sameSession()) return;
      if (recovered) {
        await this.openConnection(true);
        return;
      }
      if (!unauthorized || !this.auth.lastRefreshFailedPermanently?.()) this.scheduleReconnect(status === 429 ? 30000 : undefined);
    }
  }

  private async ensureConnected(): Promise<void> {
    if (this.connection?.state === HubConnectionState.Connected && this.connectionScope && this.connectionScope === this.activeScope()) {
      return;
    }
    await this.connect();
  }

  private bind(connection: HubConnection): void {
    const scope = this.activeScope();
    const endpoint = this.api.url('/hubs/realtime');
    const current = () => this.connection === connection && !!scope && this.activeScope() === scope;
    const forward = (type: string) => (payload: unknown) => {
      if (!current()) return;
      this.cancelWakeProbe(connection);
      this.events$.next({ type, payload });
    };
    [
      'message.received',
      'message.available',
      'account.historyUpdated',
      'message.receipt',
      'sync_read_receipts',
      'conversation.typing',
      'presence.changed',
      'MessageDeleted',
      'ChatCleared',
      'conversation.created',
      'conversation.updated',
      'conversation.inboxState',
      'conversation.removed',
      'community.changed',
      'profile.updated',
      'contacts.updated',
      'contacts.blocksChanged',
      'friend.requested',
      'friend.updated',
      'story.created',
      'story.worldCreated',
      'story.deleted',
      'story.viewed',
      'story.reacted',
      'story.commented',
      'vault.invited',
      'vault.approved',
      'vault.joinRequested',
      'vault.message',
      'vault.closed',
      'vault.left',
      'incomingCall',
      'call.started',
      'call.updated',
      'GroupCallStarted',
      'group.call.started',
      'groupCallStarted',
      'call.signal',
      'call_answered_elsewhere',
      'call.ended',
      'CallEnded',
      'call.rejected',
      'CallRejected',
      'call.timeout',
      'CallTimeout',
      'call.failed',
      'FORCE_WIPE',
      'device.revoked',
      'device.listChanged',
      'account.app-lock.updated',
      'account.appearanceChanged',
      'broadcast.updated',
      'history.requested',
      'history.available',
      'ratchet.binding.requested',
      'ratchet.binding.ready',
    ].forEach((eventName) => connection.on(eventName, forward(eventName)));

    connection.onreconnecting(error => {
      if (!current()) return;
      this.cancelWakeProbe(connection);
      this.connectionState.set(HubConnectionState.Reconnecting);
      const status = (error as { statusCode?: number })?.statusCode;
      if (status === undefined || [0, 502, 503, 504].includes(status)) {
        // Rebuild on a verified replacement instead of waiting through every old-host retry.
        void this.pool.recover(endpoint).catch(() => undefined);
      }
    });
    connection.onreconnected(() => {
      if (!current()) return;
      this.cancelWakeProbe(connection);
      this.clearReconnectTimer();
      this.reconnectAttempt = 0;
      this.connectionState.set(HubConnectionState.Connected);
      this.pool.reportSuccess(endpoint);
      this.events$.next({ type: 'reconnected', payload: null });
    });
    connection.onclose(() => {
      if (current()) {
        this.cancelWakeProbe(connection);
        this.connectionState.set(HubConnectionState.Disconnected);
        this.scheduleReconnect();
      }
    });
  }

  private unbind(connection: HubConnection): void {
    [
      'message.received',
      'message.available',
      'account.historyUpdated',
      'message.receipt',
      'sync_read_receipts',
      'conversation.typing',
      'presence.changed',
      'MessageDeleted',
      'ChatCleared',
      'conversation.created',
      'conversation.updated',
      'conversation.inboxState',
      'conversation.removed',
      'community.changed',
      'profile.updated',
      'contacts.updated',
      'contacts.blocksChanged',
      'friend.requested',
      'friend.updated',
      'story.created',
      'story.worldCreated',
      'story.deleted',
      'story.viewed',
      'story.reacted',
      'story.commented',
      'vault.invited',
      'vault.approved',
      'vault.joinRequested',
      'vault.message',
      'vault.closed',
      'vault.left',
      'incomingCall',
      'call.started',
      'call.updated',
      'GroupCallStarted',
      'group.call.started',
      'groupCallStarted',
      'call.signal',
      'call_answered_elsewhere',
      'call.ended',
      'CallEnded',
      'call.rejected',
      'CallRejected',
      'call.timeout',
      'CallTimeout',
      'call.failed',
      'FORCE_WIPE',
      'device.revoked',
      'device.listChanged',
      'account.app-lock.updated',
      'account.appearanceChanged',
      'broadcast.updated',
      'history.requested',
      'history.available',
      'ratchet.binding.requested',
      'ratchet.binding.ready',
    ].forEach((eventName) => connection.off(eventName));
  }

  private scheduleReconnect(delayMs?: number): void {
    if (this.reconnectTimer !== null || !this.auth.accessToken() || !this.network.onlineHint()) {
      return;
    }
    this.reconnectScope = this.activeScope();
    const scope = this.reconnectScope;
    const delay = delayMs === 0 ? 0 : Math.max(delayMs ?? 0, this.network.retryDelayMs(this.reconnectAttempt++));
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!scope || this.activeScope() !== scope) return;
      void this.connect();
    }, delay);
  }

  private scheduleNetworkWake(): void {
    if (this.wakeTimer !== null || !this.auth.accessToken() || !this.network.onlineHint()) return;
    // A fast second resume can follow a radio change or a cancelled probe.
    // Keep its trailing edge instead of losing the only online notification.
    const age = Date.now() - this.lastWakeAt;
    const delay = this.lastWakeAt && age >= 0 ? Math.max(400, 2000 - age) : 400;
    const scope = this.activeScope();
    this.wakeTimer = window.setTimeout(() => {
      this.wakeTimer = null;
      if (!scope || scope !== this.activeScope()) return;
      if (!this.auth.accessToken() || !this.network.onlineHint()) return;
      this.lastWakeAt = Date.now();
      this.clearReconnectTimer();
      const connection = this.connection;
      if (connection?.state === HubConnectionState.Connected && this.connectionScope === scope) {
        this.checkAwakeConnection(connection, scope);
      } else {
        void this.connect().catch(() => undefined);
      }
    }, delay);
  }

  private cancelWakeProbe(connection?: HubConnection): void {
    if (!this.wakeProbe || (connection && this.wakeProbe.connection !== connection)) return;
    window.clearTimeout(this.wakeProbe.timer);
    this.wakeProbe = null;
  }

  private checkAwakeConnection(connection: HubConnection, scope: string): void {
    // Android and suspended tabs can retain a Connected socket that no longer
    // receives packets. Presence([]) is an authenticated, database-free round trip.
    if (this.wakeProbe || document.visibilityState === 'hidden') return;
    const probe = { connection, timer: window.setTimeout(() => {
      if (this.wakeProbe !== probe) return;
      this.wakeProbe = null;
      if (connection !== this.connection || scope !== this.activeScope() ||
          connection.state !== HubConnectionState.Connected || !this.network.onlineHint() ||
          document.visibilityState === 'hidden') return;
      void this.reconnectForEndpointChange().catch(() => undefined);
    }, this.network.probeTimeoutMs() * 2) };
    this.wakeProbe = probe;
    // A hub error is also a response. Only total silence justifies replacing
    // an established connection. A late reply cannot cancel a newer probe.
    const answered = () => { if (this.wakeProbe === probe) this.cancelWakeProbe(connection); };
    void connection.invoke('Presence', []).then(answered, answered);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
