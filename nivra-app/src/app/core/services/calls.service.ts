import { DestroyRef, Injectable, NgZone, OnDestroy, computed, effect, inject, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { callBandwidth } from './call-bandwidth';
import { callRingDeadline, playLocalCue, type TonePhase } from './call-tone';
import { Router } from '@angular/router';
import { Capacitor } from '@capacitor/core';
import type { Room, Track, AudioCaptureOptions, VideoCaptureOptions, DisconnectReason } from 'livekit-client';
import { loadLiveKit } from './livekit-loader';
import { defer, firstValueFrom, retry, throwError, timeout, timer } from 'rxjs';
import { CallPhase, CallSession, CallSignalEvent, GroupCallRoom, PublicKeyDirectory, RecipientCipherRequest } from '../models/nivra.models';
import { AuthService } from './auth.service';
import { CallAudioOutputService } from './call-audio-output.service';
import { ChatService } from './chat.service';
import { CryptoService } from './crypto.service';
import { LocalHistoryService } from './local-history.service';
import { NativeDeviceService, type NativeCallActionEvent } from './native-device.service';
import { NivraApiService } from './nivra-api.service';
import { SignalrService } from './signalr.service';
import { NIVRA_CALL_PROTOCOL } from '../release';
import { CallGameSessionService } from './call-game-session.service';
import { GroupCallCryptoService, type GroupEncryptionContext } from './group-call-crypto.service';
import { decodeAuthenticatedMediaKeySignal } from './authenticated-media-signal';
import { NativeScreenShareService } from './native-screen-share.service';
import { CALL_CAMERA_PREFERENCES, cameraFailureMessage, canRetryCameraCapture, captureCallMedia } from './call-media-capture';

// Public SDK source identifiers; using them does not load the media SDK.
const LIVEKIT_TRACK_SOURCE = { Microphone: 'microphone' as Track.Source, Camera: 'camera' as Track.Source, ScreenShare: 'screen_share' as Track.Source,
  ScreenShareAudio: 'screen_share_audio' as Track.Source };

interface PeerState {
  connection: RTCPeerConnection;
  pendingIce: RTCIceCandidate[];
  iceRestartAttempts: number;
  iceRestartInFlight?: boolean;
  disconnectTimer: number | null;
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  negotiationQueued: boolean;
  negotiationPending?: boolean;
  acceptanceHandled?: boolean;
}

interface DecodedCallSignalPayload {
  type?: string;
  payload?: unknown;
  at?: string;
  sourceDeviceId?: string | null;
  sourceSessionId?: string | null;
}

interface SecureCallSignalEnvelope {
  v: 2;
  type: 'nivra-call-signal';
  recipients: RecipientCipherRequest[];
}

interface LiveKitRoomTokenResponse {
  serverUrl: string;
  token: string;
}

interface WebRtcIceConfigResponse {
  iceServers?: Array<{
    urls: string | string[];
    username?: string | null;
    credential?: string | null;
  }>;
  relayOnly?: boolean;
}

interface LiveKitTrackLike {
  mediaStreamTrack?: MediaStreamTrack;
  source?: unknown;
}

interface LiveKitPublicationLike {
  source?: unknown;
  isMuted?: boolean;
  track?: LiveKitTrackLike | null;
}

const VIDEO_UPGRADE_RESPONSE_TIMEOUT_MS = 30_000;
const CALL_RECOVERY_HINT_KEY = 'nivra.callRecoveryHint';
const TERMINAL_CALL_STATUSES = new Set(['Ended', 'Rejected', 'Cancelled', 'Canceled', 'Missed', 'Busy', 'Failed']);
const isTerminalCall = (call: CallSession): boolean => Boolean(call.endedAt) || TERMINAL_CALL_STATUSES.has(call.status);
const MAX_ICE_RESTART_ATTEMPTS = 3;
const DIRECT_SIGNAL_TYPES = new Set(['accepted', 'ice-restart-request', 'renegotiate-request', 'offer', 'answer', 'ice']);
const MAX_PENDING_ICE_CANDIDATES = 128;
const CALL_SIGNAL_POLL_MS = 1_500;
const ICE_CONFIG_MAX_AGE_MS = 4 * 60_000;
const CONNECTION_RECOVERY_DELAY_MS = 10_000;
const CONNECTION_FAILURE_DELAY_MS = 30_000;
const CALL_READ_BUDGET_MS = 28_000;
const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:global.stun.twilio.com:3478' },
];
const CALL_AUDIO_PROCESSING: AudioCaptureOptions = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};
const CALL_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  channelCount: { ideal: 1 },
  sampleRate: { ideal: 48_000 },
};

@Injectable({ providedIn: 'root' })
export class CallsService implements OnDestroy {
  readonly quickReplies = [
    { id: 'busy', text: 'Estoy ocupado, te llamo más tarde.' },
    { id: 'soon', text: 'Ahora no puedo hablar. Te llamo en cuanto pueda.' },
    { id: 'message', text: 'No puedo atender. Escríbeme por aquí.' },
  ] as const;
  readonly quickRepliesOpen = signal(false);
  readonly quickReplyBusy = signal(false);
  readonly lastResult = signal<{ call: CallSession; kind: 'missed' | 'rejected' | 'busy'; incoming: boolean; replied?: boolean } | null>(null);
  private resultTimer: number | null = null;
  private readonly api = inject(NivraApiService);
  private readonly auth = inject(AuthService);
  readonly audioOutput = inject(CallAudioOutputService);
  readonly games = inject(CallGameSessionService);
  private readonly groupCrypto = inject(GroupCallCryptoService);
  private livekit?: typeof import('livekit-client');
  private readonly nativeScreen = inject(NativeScreenShareService);
  private screenShareBusy = false;
  private readonly chat = inject(ChatService);
  private readonly crypto = inject(CryptoService);
  private readonly historyStore = inject(LocalHistoryService);
  private readonly nativeDevice = inject(NativeDeviceService);
  private readonly realtime = inject(SignalrService);
  private readonly router = inject(Router);
  private readonly zone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);
  private observedCallScope = this.callAccountScope();
  private returnLocation: {scope:string;path:string} | null = null;
  private readonly peers = new Map<string, PeerState>();
  private readonly pendingRemoteStreams = new Map<string, MediaStream>();
  private readonly pendingSignals: CallSignalEvent[] = [];
  private readonly timedOutCallIds = new Set<string>();
  private readonly systemLoggedCallIds = new Set<string>();
  private readonly directories = new Map<string, PublicKeyDirectory>();
  private readonly directoryRequests = new Map<string, Promise<PublicKeyDirectory | null>>();
  private liveKitRoom: Room | null = null;
  private readyLiveKitRoom: Room | null = null;
  private liveKitJoin: { callId: string; generation: number; operation: Promise<void> } | null = null;
  private pendingRoomRecovery: { timer: number; current: () => boolean; until: number } | null = null;
  private groupEncryptionContext: GroupEncryptionContext | null = null;
  private readonly textDecoder = new TextDecoder();
  private ringTimeout: number | null = null;
  private tone: { callId: string; phase: TonePhase; stop: () => void } | null = null;
  readonly ringToneStream = signal<MediaStream | null>(null);
  private readonly silentCallId = signal('');
  readonly ringSilenced = computed(() => !!this.silentCallId() && this.activeCall()?.id === this.silentCallId());
  private mediaUpgradeAwaitTimer: number | null = null;
  private outgoingVideoRequestId = '';
  private incomingVideoRequestId = '';
  private readonly callSignalSessionId = crypto.randomUUID();
  private callActionInFlight = false;
  private recoveryLookupInFlight = '';
  private mediaGeneration = 0;
  private mediaPreparation: { generation: number; withVideo: boolean; scope: string; promise: Promise<MediaStream> } | null = null;
  private readonly dismissedCallIds = new Set<string>();
  private connectedUiReconcileTimers: number[] = [];
  private screenShareStream: MediaStream | null = null;
  private cameraTrackBeforeScreenShare: MediaStreamTrack | null = null;
  private readonly screenShareAudioTrackIds = new Set<string>();
  private iceServers: RTCIceServer[] = DEFAULT_ICE_SERVERS;
  private iceTransportPolicy: RTCIceTransportPolicy = 'all';
  private iceConfigPromise: Promise<void> | null = null;
  private iceConfigInFlight = false;
  private iceConfigScope = '';
  private iceConfigLoadedAt = 0;
  private signalPollTimer: number | null = null;
  private signalPollCallId: string | null = null;
  private signalPollInFlight = false;
  private readonly processedSignalIds = new Set<string>();
  private readonly applyingSignals = new Map<string, Promise<void>>();
  private connectionRecoveryTimer: number | null = null;
  private connectionFailureTimer: number | null = null;
  private connectionWatchdogGeneration = 0;
  private networkRecoveryInFlight = false;
  private directPathChangedDuringRetry = false;
  private callGeneration = 0;
  private connectionError = '';
  private readonly acceptedPeerInFlight = new Map<string, Promise<void>>();
  private rejoinInFlight: { key: string; promise: Promise<void> } | null = null;
  private relayTimer: number | null = null;
  private relayRequested = false;
  private hadDirectConnection = false;
  readonly optimizingConnection = signal(false);
  private groupMigrationCallId: string | null = null;
  private groupMigrationPromise: Promise<void> | null = null;
  private readonly groupRoomRevisions = new Map<string, number>();
  private groupDiscoveryScope = '';
  private groupDiscoverySignature = '';
  private readonly onlineHandler = () => {
    const call = this.activeCall();
    if (call) void this.pollPersistedSignals(call.id);
    void this.recoverAfterNetworkChange(true);
    void this.refreshActiveGroupRooms();
  };
  private lastNetworkType = this.networkInformation()?.type;
  private readonly connectionChangeHandler = () => {
    const type = this.networkInformation()?.type;
    const changedPath = !!type && type !== 'none' && type !== this.lastNetworkType;
    this.lastNetworkType = type;
    for (const peer of this.peers.values()) void this.tuneOutgoingSenders(peer.connection).catch(() => undefined);
    void this.recoverAfterNetworkChange(changedPath);
  };
  private readonly visibilityChangeHandler = () => {
    if (document.visibilityState === 'visible') {
      void this.refreshActiveGroupRooms();
      this.syncNativeCall();
      const call = this.activeCall();
      const userId = this.auth.session()?.user.id;
      if (!call && userId && !this.resumableCall()) void this.restoreCallRecoveryHint(userId);
      if (call?.id) {
        void this.pollPersistedSignals(call.id);
      }
      const directPeersHealthy = !this.usesRoomTransport(call) &&
        this.peers.size > 0 &&
        [...this.peers.values()].every((peer) => this.peerConnectionLooksConnected(peer.connection));
      if (this.phase() !== 'connected' || (!this.usesRoomTransport(call) && !directPeersHealthy)) {
        void this.recoverAfterNetworkChange();
      }
    }
  };

  readonly activeCall = signal<CallSession | null>(null);
  readonly phase = signal<CallPhase>('idle');
  private readonly reconnectingState = signal(false);
  readonly reconnecting = this.reconnectingState.asReadonly();
  readonly localStream = signal<MediaStream | null>(null);
  readonly remoteStreams = signal<Record<string, MediaStream>>({});
  readonly remoteStates = signal<Record<string, Record<string, unknown>>>({});
  readonly muted = signal(false);
  readonly cameraOff = signal(false);
  /** Whether incoming audio is audible; physical routing belongs to audioOutput. */
  readonly speaker = signal(true);
  readonly screenSharing = signal(false);
  readonly mediaUpgradeInFlight = signal(false);
  /** A direct-call peer asked us to turn on our camera. Camera capture requires our own action. */
  readonly mediaUpgradeRequested = signal(false);
  /** Our camera is on, but the other participant has not answered the video request yet. */
  readonly mediaUpgradeAwaitingPeer = signal(false);
  readonly mediaUpgradeNotice = signal('');
  readonly audioPlaybackBlocked = this.audioOutput.playbackBlocked;
  readonly activeScreenShareStreamId = signal<string | null>(null);
  readonly error = signal('');
  readonly screenShareNotice = signal('');
  readonly resumableCall = signal<CallSession | null>(null);
  readonly history = signal<CallSession[]>(this.loadHistory());
  readonly activeGroupRooms = signal<Record<string, GroupCallRoom>>({});
  readonly remoteEntries = computed(() => Object.entries(this.remoteStreams()));

  constructor() {
    // Reset before the effects that mirror a live call into native routing or
    // recovery hints. An A→B transition must never label A's call as B's.
    effect(() => {
      const scope = this.callAccountScope();
      const userId = this.auth.session()?.user.id;
      untracked(() => {
        if (scope !== this.observedCallScope) {
          this.lastResult.set(null);
          this.quickRepliesOpen.set(false);
          this.observedCallScope = scope;
          this.cleanup({ remember: false, returnToPrevious:false });
          this.resumableCall.set(null);
          this.activeGroupRooms.set({});
          this.dismissedCallIds.clear();
          this.systemLoggedCallIds.clear();
          this.recoveryLookupInFlight = '';
        }
        this.history.set(userId ? this.loadHistory() : []);
        if (userId) {
          void this.loadPersistentHistory();
          void this.restoreCallRecoveryHint(userId);
        } else this.cleanup({ remember: false });
      });
    });
    effect(() => {
      const call = this.activeCall();
      const userId = this.auth.session()?.user.id;
      untracked(() => {
        if (call && userId) {
          this.persistCallRecoveryHint(userId, call.id);
          this.games.configure(call, userId);
          const stillCurrent = this.currentCallGuard(call);
          void this.groupCrypto.updateRoster(call).catch(() => {
            if (stillCurrent()) {
              this.cancelRoomRecovery();
              this.clearConnectionWatchdog();
              this.disconnectLiveKitRoom();
              this.phase.set('failed');
              this.error.set('No se pudieron renovar las claves de la sala. Vuelve a unirte.');
            }
          });
        }
      });
    });
    effect(() => {
      const callId = this.activeCall()?.id ?? null;
      const userId = this.auth.session()?.user.id;
      this.localStream();
      this.phase();
      untracked(() => {
        if (callId && userId) this.persistCallRecoveryHint(userId, callId);
        this.syncNativeCall();
      });
    });
    effect(() => {
      const streams = this.remoteStreams();
      const tone = this.ringToneStream();
      const muted = !this.speaker();
      untracked(() => this.audioOutput.sync(tone ? {...streams, 'nivra-local-ring': tone} : streams, muted));
    });
    effect(() => {
      const call = this.activeCall();
      const phase = this.phase();
      const live = call && ['calling', 'connecting', 'connected'].includes(phase);
      untracked(() => this.audioOutput.setCallSession?.(live ? call.id : null, live ? call.type === 'Video' : false));
    });
    effect(() => {
      const phase = this.phase();
      const reconnecting = this.reconnecting();
      untracked(() => {
        if (!reconnecting && ['calling', 'ringing', 'connecting'].includes(phase)) this.startRingingTone(phase);
        else this.stopRingingTone();
      });
    });
    this.realtime.events$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((event) => {
      if (event.type === 'connected' || event.type === 'reconnected') {
        void this.refreshActiveGroupRooms();
        const callId = this.activeCall()?.id;
        if (callId) void this.pollPersistedSignals(callId);
      }
      if (event.type === 'call.started' || event.type === 'incomingCall') {
        void this.receiveIncoming(event.payload as CallSession);
      }
      if (event.type === 'call.updated') {
        void this.applyActiveCallUpdate(event.payload as CallSession);
      }
      if (event.type === 'GroupCallStarted' || event.type === 'group.call.started' || event.type === 'groupCallStarted') {
        void this.receiveGroupCallStarted(event.payload);
      }
      if (event.type === 'call.signal') {
        void this.handleCallSignal(event.payload as CallSignalEvent).catch(() => undefined);
      }
      if (event.type === 'call_answered_elsewhere') {
        this.handleAnsweredElsewhere(event.payload);
      }
      if (event.type === 'call.ended' || event.type === 'CallEnded') {
        const snapshot = event.payload as CallSession;
        if (!snapshot?.id) return;
        const call = isTerminalCall(snapshot) ? snapshot : { ...snapshot, status: 'Ended', endedAt: new Date().toISOString() };
        this.forgetGroupRoom(call);
        if (call?.id === this.activeCall()?.id && ['calling','ringing'].includes(this.phase())) {
          const kind = call.status === 'Busy' ? 'busy' : call.status === 'Rejected' ? 'rejected' : 'missed';
          const incoming = call.initiatorUserId !== this.currentUserId();
          const finished = {...call, status:kind === 'missed' ? 'Missed' : call.status, endedAt:call.endedAt || new Date().toISOString()};
          this.cleanup({remember:false});
          this.showCallResult({call:finished,kind,incoming});
          this.addHistory(finished);
          if (!incoming && kind === 'missed') void this.recordCallSystemOnce(finished,'missed-call');
          return;
        }
        if (this.isGroupCall(call)) {
          void this.recordCallSystemOnce(call, 'call-ended', this.durationMsForCall(call));
        }
        if (call?.id === this.activeCall()?.id) {
          this.cleanup({ remember: false });
        }
        if (call?.id && this.timedOutCallIds.delete(call.id)) {
          this.addHistory({ ...call, status: 'Missed' });
        } else {
          this.addHistory(call);
        }
      }
      if (
        event.type === 'call.rejected' ||
        event.type === 'CallRejected' ||
        event.type === 'call.timeout' ||
        event.type === 'CallTimeout' ||
        event.type === 'call.failed'
      ) {
        const call = event.payload as CallSession;
        if (!call?.id) return;
        const historyStatus = event.type.toLowerCase().includes('timeout')
          ? 'Missed'
          : event.type.toLowerCase().includes('failed') ? 'Failed' : 'Rejected';
        if (call?.id === this.activeCall()?.id) {
          this.cleanup({ historyStatus });
        }
        this.addHistory(isTerminalCall(call) ? call : { ...call, status: historyStatus, endedAt: new Date().toISOString() });
      }
    });

    effect(() => {
      const session = this.auth.session();
      const ids = this.chat.conversations().filter(item => String(item.type).toLowerCase() === 'group').map(item => item.id).sort();
      const scope = session ? `${session.user.id}:${session.device.id}` : '';
      const signature = `${scope}:${ids.join('|')}`;
      untracked(() => {
        if (scope !== this.groupDiscoveryScope) {
          if (this.groupDiscoveryScope) this.cleanup({ remember: false });
          this.groupDiscoveryScope = scope;
          this.activeGroupRooms.set({});
          this.groupRoomRevisions.clear();
        }
        if (signature !== this.groupDiscoverySignature) {
          this.groupDiscoverySignature = signature;
          if (scope) void this.refreshActiveGroupRooms();
        }
      });
    });

    void this.nativeDevice.onNativeCallAction((event) => {
      void this.handleNativeCallAction(event);
    }).catch(() => undefined);

    effect(() => {
      const callId = this.activeCall()?.id ?? null;
      untracked(() => {
        if (callId) {
          this.lastResult.set(null);
          this.startSignalPolling(callId);
        } else {
          this.stopSignalPolling();
        }
      });
    });

    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.onlineHandler);
      document.addEventListener('visibilitychange', this.visibilityChangeHandler);
      this.networkInformation()?.addEventListener?.('change', this.connectionChangeHandler);
    }
  }

  ngOnDestroy(): void {
    this.dismissCallResult(false);
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.onlineHandler);
      document.removeEventListener('visibilitychange', this.visibilityChangeHandler);
      this.networkInformation()?.removeEventListener?.('change', this.connectionChangeHandler);
    }
    this.cleanup({ remember: false, preserveNativeCall: true });
  }

  async start(type: 'Voice' | 'Video', conversationId: string | null, participantUserIds: string[] = []): Promise<CallSession> {
    this.error.set('');
    if (this.activeCall() || this.callActionInFlight) {
      const error = new Error('Ya hay una llamada activa.');
      this.error.set(error.message);
      throw error;
    }
    if (this.router.url?.split(/[?#]/,1)[0] === '/app/calls') this.returnLocation={scope:this.callAccountScope(),path:'/app/calls'};
    else this.rememberCallLocation();
    this.callActionInFlight = true;
    const scope = this.callAccountScope(), generation = this.callGeneration;
    const isCurrent = () => this.callAccountScope() === scope && this.callGeneration === generation;
    const assertCurrent = () => { if (!isCurrent()) throw new Error('La cuenta o la llamada cambió durante la preparación.'); };
    let ownedStart: CallSession | null = null;
    try {
      const groupCall = this.isGroupConversationId(conversationId) ||
        new Set(participantUserIds.filter(id => id && id !== this.currentUserId())).size > 1;
      if (!groupCall) {
        await this.loadIceConfiguration(true);
        assertCurrent();
      }
      if (type === 'Video' && !groupCall) {
        await this.prepareMedia(true);
        assertCurrent();
      }
      const call = await firstValueFrom(this.api.post<CallSession>('/calls/start', {
        type,
        conversationId,
        participantUserIds,
        groupId: groupCall ? conversationId : null,
        roomMode: groupCall ? 'GroupRoom' : 'Direct',
        clientSessionId: this.callSignalSessionId,
        clientProtocol: NIVRA_CALL_PROTOCOL,
        supportsEncryptedRelay: !groupCall && !!this.groupCrypto.supported?.(),
        mediaEncryption: 'livekit-e2ee-v1',
      }));
      const normalized = this.withGroupRoomMetadata(call, conversationId, groupCall);
      assertCurrent();
      // The recipient can reject and end the call over SignalR before the
      // HTTP start response reaches the caller. Never replay that invitation.
      if (isTerminalCall(normalized) || (!groupCall && this.invitationClosed(normalized.id))) {
        throw new Error('La llamada ya finalizó.');
      }
      this.rememberGroupRoom(normalized);
      this.activeCall.set(normalized);
      this.phase.set('calling');
      this.addHistory(normalized);
      if (groupCall) {
        if (!await this.claimCall(normalized)) { throw new Error('La llamada está abierta en otra sesión.'); }
        assertCurrent();
        ownedStart = normalized;
        await this.connectLiveKitRoom(normalized);
        assertCurrent();
      } else {
        ownedStart = normalized;
        this.scheduleRingTimeout(normalized);
        this.startRingingTone('calling');
        await this.flushPendingCallSignals();
        assertCurrent();
      }
      return normalized;
    } catch (error) {
      if (!isCurrent()) throw error;
      this.cleanup({ remember: false });
      const cleanupGeneration = this.callGeneration;
      if (ownedStart) {
        await firstValueFrom(this.api.post(`/calls/${encodeURIComponent(ownedStart.id)}/leave`, {
          clientSessionId: this.callSignalSessionId,
        })).catch(() => undefined);
      }
      if (this.callAccountScope() === scope && this.callGeneration === cleanupGeneration) this.error.set(error instanceof Error ? error.message : 'No se pudo iniciar la llamada.');
      throw error;
    } finally {
      if (isCurrent()) this.callActionInFlight = false;
    }
  }

  async accept(): Promise<void> {
    const call = this.activeCall();
    if (!call || this.callActionInFlight || this.phase() !== 'ringing') {
      return;
    }
    if (callRingDeadline(call.startedAt) <= Date.now()) {
      await this.handleRingTimeout(call.id);
      return;
    }
    const isCurrent = this.currentCallGuard(call);
    this.callActionInFlight = true;
    this.clearRingTimeout();
    this.silenceRinging();
    try {
      this.error.set('');
      if (!await this.claimCall(call) || !isCurrent()) { return; }
      this.setConnectingPhase();
      this.clearRingTimeout();
      void this.nativeDevice.clearIncomingCall(call.id);
      const claimed = this.activeCall()!;
      if (this.usesRoomTransport(claimed)) {
        await this.connectLiveKitRoom(claimed);
        return;
      }
      await this.connectDirectAnswer(call);
    } catch (error) {
      if (isCurrent()) {
        if (this.reconcileHealthyConnection(call)) return;
        this.phase.set('failed');
        this.stopRingingTone();
        this.clearRingTimeout();
        this.error.set(error instanceof Error ? error.message : 'No se pudo contestar. Revisa el permiso del micrófono y vuelve a intentar.');
      }
    } finally {
      if (isCurrent()) this.callActionInFlight = false;
    }
  }

  private async connectDirectAnswer(call: CallSession, rejoined = false): Promise<void> {
    const sameCall = this.currentCallGuard(call);
    const current = () => sameCall() && !this.usesRoomTransport(this.activeCall());
    await Promise.all([this.loadIceConfiguration(), this.prepareMedia(call.type === 'Video')]);
    if (!current()) return;
    this.clearConnectionWatchdog();
    this.setConnectingPhase();
    await this.broadcastControl('camera', this.cameraOff() ? 'off' : 'on');
    if (!current()) return;
    const response = rejoined ? { accepted: true, rejoined: true } : { accepted: true };
    await Promise.all(this.otherParticipantIds(call).map((userId) =>
      this.sendCallSignal(call, userId, 'accepted', response).catch(() => undefined)));
    if (!current()) return;
    await this.establishCallPeers();
    if (!current()) return;
    await this.flushPendingCallSignals();
    if (current()) this.scheduleConnectedUiReconcile(call.id);
  }

  async decline(replyId?: string): Promise<void> {
    const call = this.activeCall();
    if (!call || this.phase() !== 'ringing' || this.callActionInFlight) {
      return;
    }
    const reply = replyId ? this.quickReplies.find(item => item.id === replyId) : null;
    if (replyId && (!reply || this.phase() !== 'ringing' || this.isGroupCall(call) || call.initiatorUserId === this.currentUserId())) return;
    const current = this.currentCallGuard(call);
    const scope = this.callAccountScope();
    this.callActionInFlight = true;
    this.quickReplyBusy.set(Boolean(reply));
    this.silenceRinging();
    try {
    if (this.isGroupCall(call) && this.phase() === 'ringing') {
      this.rememberDismissal(call.id);
      this.cleanup({ historyStatus: 'Rejected' });
      return;
    }
    if (!this.isGroupCall(call) && !await this.claimCall(call)) { return; }
    if (!current()) return;
    if (reply) {
      const conversation = this.conversationForCall(call);
      const members = conversation?.participants.filter(member => !member.removedAt).map(member => member.userId) ?? [];
      if (!conversation || conversation.type !== 'Direct' || members.length !== 2 || !members.includes(this.currentUserId()!) || !members.includes(call.initiatorUserId)) {
        throw new Error('Abre el chat para responder a esta llamada.');
      }
      await this.chat.enqueueText(conversation, reply.text);
      if (!current()) return;
    }
    void this.nativeDevice.clearIncomingCall(call.id);
    this.phase.set('rejected');
    await Promise.all(this.otherParticipantIds(call).map((userId) =>
      this.sendCallSignal(call, userId, 'declined', { declined: true }).catch(() => undefined)));
    if (!current()) return;
    const shouldEndRoom = !this.isGroupCall(call) || call.initiatorUserId === this.currentUserId();
    this.cleanup({ historyStatus: 'Rejected' });
    if (reply) this.showCallResult({ call, kind:'rejected', incoming:true, replied:true });
    if (shouldEndRoom) {
      const ended = await firstValueFrom(this.api.post<CallSession>(`/calls/${encodeURIComponent(call.id)}/end`, { clientSessionId: this.callSignalSessionId })).catch(() => null);
      if (ended && scope === this.callAccountScope() && !this.isGroupCall(call)) await this.recordCallSystemOnce({ ...call, ...ended }, 'call-rejected');
    }
    } catch (error) {
      if (current()) this.error.set(error instanceof Error ? error.message : 'No se pudo responder. Puedes rechazar la llamada o volver a intentarlo.');
    } finally {
      if (current()) this.callActionInFlight = false;
      if (current()) this.quickReplyBusy.set(false);
    }
  }

  async redialLast(): Promise<void> {
    const result = this.lastResult();
    if (!result || this.activeCall() || this.callActionInFlight) return;
    const conversation = this.conversationForCall(result.call);
    if (!conversation) return;
    const location = this.returnLocation;
    this.dismissCallResult(false);
    try {
      const started=await this.start(result.call.type === 'Video' ? 'Video' : 'Voice', conversation.id,
        conversation.participants.filter(member => !member.removedAt && member.userId !== this.currentUserId()).map(member => member.userId));
      if (location?.scope === this.callAccountScope()) this.returnLocation = location;
      if (this.activeCall()?.id === started.id) await this.openCallView();
    } catch { /* The start path exposes its actionable error. */ }
  }

  dismissCallResult(returnToPrevious = true): void {
    const result = this.lastResult();
    if (this.resultTimer !== null) window.clearTimeout(this.resultTimer);
    this.resultTimer = null;
    this.lastResult.set(null);
    if (returnToPrevious && result && !result.incoming && !this.activeCall() && this.returnLocation?.scope === this.callAccountScope()) {
      const location = this.returnLocation;
      this.returnLocation = null;
      if (this.router.url?.split(/[?#]/,1)[0] === '/app/calls') void Promise.resolve(this.router.navigateByUrl(location.path)).catch(() => undefined);
    }
  }

  private showCallResult(result: NonNullable<ReturnType<typeof this.lastResult>>): void {
    this.dismissCallResult(false);
    this.lastResult.set(result);
    const scope = this.callAccountScope();
    this.resultTimer = window.setTimeout(() => {
      if (scope === this.callAccountScope() && this.lastResult() === result) this.dismissCallResult();
    }, 12000);
  }

  async messageLastCaller(): Promise<void> {
    const result = this.lastResult();
    if (!result || this.activeCall()) return;
    const scope = this.callAccountScope();
    const conversation = this.conversationForCall(result.call);
    if (!conversation) return;
    if (scope === this.callAccountScope()) {
      this.dismissCallResult(false);
      this.returnLocation = null;
      await this.router.navigate(['/app/chats', conversation.id]);
    }
  }

  openCallView(): Promise<boolean> {
    this.rememberCallLocation();
    return this.router.navigateByUrl('/app/calls');
  }

  private rememberCallLocation(): void {
    const scope = this.callAccountScope();
    const key = this.callReturnKey();
    const current = this.router.url;
    let path = current;
    if (current?.split(/[?#]/,1)[0] === '/app/calls') {
      if (this.returnLocation?.scope === scope) return;
      try { path = localStorage.getItem(key) || '/app/chats'; } catch { path='/app/chats'; }
    }
    if (!path || path.length > 2048 || !/^\/app\/(?:chats(?:\/[a-zA-Z0-9_-]{1,100})?|world|communities|broadcasts|contacts|account|vault|calls)(?:[?#][^\r\n]*)?$/.test(path)) path='/app/chats';
    this.returnLocation = {scope,path};
    try { localStorage.setItem(key,path); } catch { /* In-memory return remains available. */ }
  }

  private callReturnKey(): string {
    const session=this.auth.session();
    return `nivra.callReturn.${session?.user.id ?? ''}.${session?.device.id ?? ''}`;
  }

  async end(callId = this.activeCall()?.id): Promise<void> {
    if (!callId) {
      return;
    }
    void this.nativeDevice.clearIncomingCall(callId);
    const activeBeforeEnd = this.activeCall();
    if (activeBeforeEnd?.id === callId && this.isGroupCall(activeBeforeEnd)) {
      await this.leaveGroupCallLocally(activeBeforeEnd);
      return;
    }
    if (activeBeforeEnd?.id !== callId) { return; }
    const scope = this.callAccountScope();
    this.rememberDismissal(callId);
    this.cleanup({ remember: false });
    try {
      const call = await firstValueFrom(this.api.post<CallSession>(`/calls/${encodeURIComponent(callId)}/end`, { clientSessionId: this.callSignalSessionId }));
      // Release media immediately, but never let a delayed acknowledgement write
      // the previous user's history, send a chat summary, or close a new call.
      if (scope !== this.callAccountScope() || call.id !== callId) return;
      const callLog = { ...activeBeforeEnd, ...call, endedAt: call.endedAt || new Date().toISOString() };
      this.forgetGroupRoom(callLog);
      this.addHistory(callLog);
      await this.recordCallSystemOnce(callLog, 'call-ended', this.durationMsForCall(callLog));
    } catch {
      if (scope !== this.callAccountScope()) return;
      this.addHistory({ ...activeBeforeEnd, status: 'Ended', endedAt: new Date().toISOString() });
      if (!this.activeCall()) {
        this.error.set('La llamada se cerró en este dispositivo. No se pudo confirmar el cierre con el servidor.');
      }
    }
  }

  canEndGroupForEveryone(): boolean {
    const call = this.activeCall();
    return Boolean(call && this.isGroupCall(call) && call.initiatorUserId === this.currentUserId() &&
      !this.ownedElsewhere(call) && this.phase() !== 'ringing');
  }

  async endGroupForEveryone(): Promise<void> {
    const call = this.activeCall();
    if (!call || !this.canEndGroupForEveryone() || this.callActionInFlight) return;
    const current = this.currentCallGuard(call);
    this.callActionInFlight = true;
    try {
      const ended = await firstValueFrom(this.api.post<CallSession>(`/calls/${encodeURIComponent(call.id)}/end`, {
        clientSessionId: this.callSignalSessionId, reason: 'end-for-all',
      }));
      if (!current() || ended.id !== call.id) return;
      this.forgetGroupRoom(ended);
      this.cleanup({ remember: false });
      this.addHistory(ended);
      await this.recordCallSystemOnce(ended, 'call-ended', this.durationMsForCall(ended));
    } catch (error) {
      if (current()) this.error.set(error instanceof Error ? error.message : 'No se pudo finalizar la sala. Inténtalo otra vez.');
    } finally {
      if (current()) this.callActionInFlight = false;
    }
  }

  rejoin(callId: string, incomingOnly = false): Promise<void> {
    const key = JSON.stringify([this.callAccountScope(), this.callGeneration, callId, incomingOnly]);
    if (this.rejoinInFlight?.key === key) return this.rejoinInFlight.promise;
    const promise = this.rejoinCore(callId, incomingOnly).finally(() => {
      if (this.rejoinInFlight?.promise === promise) this.rejoinInFlight = null;
    });
    this.rejoinInFlight = { key, promise };
    return promise;
  }

  private async rejoinCore(callId: string, incomingOnly: boolean): Promise<void> {
    if (!callId || this.activeCall() || this.callActionInFlight || (incomingOnly && this.invitationClosed(callId))) {
      return;
    }
    const session = this.auth.session();
    if (!session) return;
    const scope = this.callAccountScope();
    const generation = this.callGeneration;
    const isCurrent = () => this.callAccountScope() === scope && this.callGeneration === generation;
    const call = await firstValueFrom(this.api.get<CallSession>(`/calls/${encodeURIComponent(callId)}`));
    if (!isCurrent() || this.callActionInFlight || call.id !== callId || (incomingOnly && this.invitationClosed(callId))) return;
    if (incomingOnly && (call.initiatorUserId === session.user.id || !call.participantUserIds?.includes(session.user.id))) return;
    // A native answer and the live invitation can race on a cold launch.
    // Finish the action on that invitation, without claiming a second time.
    if (this.activeCall()) {
      if (incomingOnly && this.activeCall()?.id === callId && this.phase() === 'ringing') {
        if (isTerminalCall(call) || this.ownedElsewhere(call)) await this.applyActiveCallUpdate(call);
        else await this.accept();
      }
      return;
    }
    if (isTerminalCall(call)) {
      this.addHistory(call);
      return;
    }
    if (incomingOnly && this.ownedElsewhere(call)) {
      this.dismissCallLocally(call);
      this.resumableCall.set(call);
      return;
    }
    if (incomingOnly && this.discardExpiredInvitation(call)) return;
    let normalized = this.withGroupRoomMetadata(call, call.conversationId ?? null, this.isGroupCall(call));
    this.callActionInFlight = true;
    try {
      if (!await this.claimCall(normalized, claimed => normalized = { ...normalized, ...claimed })) return;
      if (!isCurrent() || this.activeCall() || (incomingOnly && this.invitationClosed(callId))) return;
      await this.enterClaimedCall(normalized);
    } finally {
      if (isCurrent()) this.callActionInFlight = false;
    }
  }

  private async enterClaimedCall(call: CallSession): Promise<void> {
    // Expose the claimed call before awaiting media. A hangup or a remote
    // cancellation must invalidate even a still-open permission prompt.
    this.dismissedCallIds.delete(call.id);
    this.rememberGroupRoom(call);
    this.activeCall.set(call);
    const current = this.currentCallGuard(call);
    this.setConnectingPhase();
    this.clearRingTimeout();
    this.addHistory(call);
    try {
      if (this.usesRoomTransport(call)) {
        await this.connectLiveKitRoom(call);
        return;
      }
      await this.connectDirectAnswer(call, true);
    } catch (error) {
      if (!current() || this.reconcileHealthyConnection(call)) return;
      this.clearConnectionWatchdog();
      this.phase.set('failed');
      this.setConnectionError(error instanceof Error ? error.message : 'No se pudo conectar la llamada.');
      throw error;
    }
  }

  async toggleMute(): Promise<void> {
    const next = !this.muted();
    const call = this.activeCall();
    if (!call) return;
    const current = this.currentCallGuard(call);
    try {
      if (this.usesRoomTransport(call) && this.liveKitRoom) {
        await (this.liveKitRoom.localParticipant as unknown as {
          setMicrophoneEnabled: (enabled: boolean, options?: AudioCaptureOptions) => Promise<unknown>;
        }).setMicrophoneEnabled(!next, CALL_AUDIO_PROCESSING);
        if (!current()) return;
        this.syncLiveKitLocalTracks();
      } else if (!next && !this.localStream()?.getAudioTracks().some(track => track.readyState === 'live' && !track.muted)) {
        await this.restoreDirectMediaTrack('audio');
      }
      if (!current()) return;
      this.muted.set(next);
      this.localStream()?.getAudioTracks().forEach((track) => {
        track.enabled = !next;
      });
      this.error.set('');
      this.broadcastControl('muted', next);
    } catch {
      if (current()) this.error.set('No se pudo reactivar el microfono. Revisa el permiso del dispositivo.');
    }
  }

  async toggleCamera(): Promise<void> {
    const call = this.activeCall();
    if (!call || this.mediaUpgradeInFlight()) return;
    if (this.mediaUpgradeRequested()) {
      await this.acceptVideoUpgrade();
      return;
    }
    if (call && call.type !== 'Video') {
      await this.enableVideo();
      return;
    }
    const next = !this.cameraOff();
    const generation = this.mediaGeneration;
    this.mediaUpgradeInFlight.set(true);
    try {
      if (next && this.screenSharing()) await this.stopScreenShare();
      if (generation !== this.mediaGeneration || this.activeCall()?.id !== call.id) return;
      if (this.usesRoomTransport(call) && this.liveKitRoom) {
        await this.setLiveKitCameraEnabled(this.liveKitRoom, !next, call.id);
        if (generation !== this.mediaGeneration || this.activeCall()?.id !== call.id) return;
        this.syncLiveKitLocalTracks();
      } else if (!next) {
        await this.restoreDirectMediaTrack('video');
      }
      if (generation !== this.mediaGeneration || this.activeCall()?.id !== call.id) return;
      this.cameraOff.set(next);
      this.localStream()?.getVideoTracks().forEach((track) => {
        track.enabled = !next;
      });
      this.error.set('');
      this.broadcastControl('camera', next ? 'off' : 'on');
    } catch (error) {
      if (generation !== this.mediaGeneration || this.activeCall()?.id !== call.id) return;
      if (this.usesRoomTransport(call) && this.liveKitRoom) {
        this.localStream()?.getVideoTracks().forEach(track => { track.enabled = false; });
        await this.setLiveKitCameraEnabled(this.liveKitRoom, false, call.id).catch(() => undefined);
        this.syncLiveKitLocalTracks();
      } else {
        await this.removeDirectVideoTrack();
      }
      if (generation !== this.mediaGeneration || this.activeCall()?.id !== call.id) return;
      this.cameraOff.set(true);
      this.broadcastControl('camera', 'off');
      this.error.set(this.videoUpgradeError(error));
    } finally {
      if (generation === this.mediaGeneration && this.activeCall()?.id === call.id) this.mediaUpgradeInFlight.set(false);
    }
  }

  async enableVideo(): Promise<void> {
    const call = this.activeCall();
    if (!call || this.mediaUpgradeInFlight()) {
      return;
    }
    if (call.type === 'Video') {
      if (this.cameraOff()) {
        await this.toggleCamera();
      }
      return;
    }
    if (!['connecting', 'connected'].includes(this.phase())) {
      this.error.set('Espera a que la llamada conecte antes de activar el video.');
      return;
    }

    this.mediaUpgradeInFlight.set(true);
    this.error.set('');
    const roomTransport = this.usesRoomTransport(call);
    const generation = this.mediaGeneration;
    this.mediaUpgradeNotice.set('');
    try {
      if (roomTransport) {
        const participant = this.liveKitRoom?.localParticipant as unknown as {
          setCameraEnabled?: (enabled: boolean) => Promise<unknown>;
        } | undefined;
        if (typeof participant?.setCameraEnabled !== 'function') {
          throw new Error('La sala aun no esta lista para publicar video.');
        }
        await this.setLiveKitCameraEnabled(this.liveKitRoom!, true, call.id);
        if (generation !== this.mediaGeneration || this.activeCall()?.id !== call.id) return;
        this.syncLiveKitLocalTracks();
      } else {
        await this.restoreDirectMediaTrack('video', false);
      }

      if (generation !== this.mediaGeneration || this.activeCall()?.id !== call.id) {
        throw new Error('La llamada ya terminó.');
      }

      const response = await firstValueFrom(this.api.patch<CallSession>(
        `/calls/${encodeURIComponent(call.id)}/type`,
        { type: 'Video', clientSessionId: this.callSignalSessionId },
      ));
      if (generation !== this.mediaGeneration || this.activeCall()?.id !== call.id) {
        throw new Error('La llamada ya terminó.');
      }
      const updated = {
        ...call,
        ...response,
        type: 'Video',
      } as CallSession;
      this.activeCall.set(updated);
      this.cameraOff.set(false);
      this.rememberGroupRoom(updated);
      this.addHistory(updated);

      if (!this.isGroupCall(call)) {
        const remoteUserId = this.otherParticipantIds(updated)[0];
        const remoteVideo = remoteUserId && this.remoteStates()[remoteUserId]?.['camera'] !== 'off' ? this.remoteStreams()[remoteUserId]?.getVideoTracks()
          .some((track) => track.readyState === 'live' && track.enabled && !track.muted) : false;
        const requestId = crypto.randomUUID();
        if (!remoteVideo) this.beginAwaitingVideoResponse(call.id, requestId);
        await this.broadcastControl('media-mode', { type: 'Video', video: true, action: 'request', requestId });
        if (generation !== this.mediaGeneration || this.activeCall()?.id !== call.id) return;
        this.broadcastControl('camera', 'on');
        await this.renegotiateDirectPeers();
      }
    } catch (error) {
      if (generation !== this.mediaGeneration || this.activeCall()?.id !== call.id) {
        return;
      }
      if (roomTransport) {
        const participant = this.liveKitRoom?.localParticipant as unknown as {
          setCameraEnabled?: (enabled: boolean) => Promise<unknown>;
        } | undefined;
        if (typeof participant?.setCameraEnabled === 'function') {
          await participant.setCameraEnabled(false).catch(() => undefined);
        }
        this.syncLiveKitLocalTracks();
      } else {
        await this.removeDirectVideoTrack();
      }
      if (generation !== this.mediaGeneration || this.activeCall()?.id !== call.id) return;
      this.finishAwaitingVideoResponse();
      this.cameraOff.set(true);
      this.error.set(this.videoUpgradeError(error));
    } finally {
      if (generation === this.mediaGeneration && this.activeCall()?.id === call.id) this.mediaUpgradeInFlight.set(false);
    }
  }

  toggleSpeaker(): void {
    this.toggleOutputMute();
  }

  toggleOutputMute(): void {
    this.speaker.update((value) => !value);
  }

  async resumeAudioPlayback(): Promise<void> {
    this.speaker.set(true);
    await this.audioOutput.resume();
  }

  canOfferScreenShare(): boolean {
    const call = this.activeCall();
    if (!call || call.type !== 'Video') {
      return false;
    }
    if (this.isNativePlatform()) return this.nativeScreen.supported();
    if (this.usesRoomTransport(call)) {
      const participant = this.liveKitRoom?.localParticipant as unknown as { setScreenShareEnabled?: (enabled: boolean, options?: unknown) => Promise<unknown> } | undefined;
      return typeof participant?.setScreenShareEnabled === 'function' || Boolean(this.displayMediaApi());
    }
    return Boolean(this.displayMediaApi());
  }

  canShareScreen(): boolean {
    const call = this.activeCall();
    if (!call || call.type !== 'Video' || !['connecting', 'connected'].includes(this.phase())) {
      return false;
    }
    return !this.screenShareBusy && this.canOfferScreenShare();
  }

  async toggleScreenShare(): Promise<void> {
    if (this.screenSharing()) {
      await this.stopScreenShare();
    } else {
      await this.startScreenShare();
    }
  }

  async retryConnection(resetDeadline = true): Promise<void> {
    const call = this.activeCall();
    if (!call || this.phase() === 'ringing' || this.networkRecoveryInFlight || this.optimizingConnection()) {
      return;
    }
    if (this.reconcileHealthyConnection(call)) return;
    const sameCall = this.currentCallGuard(call);
    if (this.usesRoomTransport(call)) {
      this.cancelRoomRecovery();
      this.networkRecoveryInFlight = true;
      this.setConnectingPhase(true);
      this.error.set('');
      try {
        // A failed first handoff retains the direct captures and peer. Retry
        // the handoff itself so success retires the old transport as well.
        if (this.isDirectRelay(call) && this.peers.size && !this.liveKitRoom) {
          await this.migrateDirectCallToGroupRoom(call);
        } else {
          await this.connectLiveKitRoom(call, true);
        }
      } catch (error) {
        if (!sameCall() || this.reconcileHealthyConnection(call)) return;
        this.phase.set('failed');
        this.setConnectionError(error instanceof Error ? error.message : 'No se pudo reconectar la sala.');
      } finally { if (sameCall()) this.networkRecoveryInFlight = false; }
      return;
    }

    // Migration preserves the call ID. A late direct retry must not restart
    // capture, send an acceptance or fail the newly connected encrypted room.
    const isCurrent = () => sameCall() && !this.usesRoomTransport(this.activeCall());
    this.networkRecoveryInFlight = true;
    this.error.set('');
    this.setConnectingPhase(true);
    try {
      await this.loadIceConfiguration(resetDeadline);
      if (!isCurrent() || this.reconcileHealthyConnection(call)) return;
      if (!this.localStream()) {
        await this.prepareMedia(call.type === 'Video');
      }
      if (!isCurrent() || this.reconcileHealthyConnection(call)) return;
      if (resetDeadline) this.clearConnectionWatchdog();
      this.setConnectingPhase();
      await Promise.all(this.otherParticipantIds(call).map((userId) =>
        this.sendCallSignal(call, userId, 'accepted', { accepted: true, recovery: true }).catch(() => undefined)));
      if (!isCurrent() || this.reconcileHealthyConnection(call)) return;
      // Do not create an ordinary offer ahead of the ICE restart. It would
      // leave the offer owner waiting for an answer over the failed path.
      await this.establishCallPeers(null, false);
      if (!isCurrent() || this.reconcileHealthyConnection(call)) return;
      for (const [userId, peer] of this.peers.entries()) {
        if (!isCurrent()) return;
        if (this.peerConnectionLooksConnected(peer.connection)) continue;
        if (resetDeadline) peer.iceRestartAttempts = 0;
        peer.connection.setConfiguration({
          // setConfiguration replaces the configuration; omitted values use
          // defaults. Keep the negotiated pool, certificates and transport
          // options immutable while refreshing only the ICE credentials.
          ...peer.connection.getConfiguration(),
          iceServers: this.iceServers,
          iceTransportPolicy: this.iceTransportPolicy,
        });
        await this.restartIceForPeer(userId);
      }
      if (!isCurrent()) return;
      await this.pollPersistedSignals(call.id);
      if (!isCurrent()) return;
      this.scheduleConnectedUiReconcile(call.id);
    } catch (error) {
      if (!isCurrent() || this.reconcileHealthyConnection(call)) return;
      this.phase.set('failed');
      this.setConnectionError(error instanceof Error ? error.message : 'No se pudo reintentar la conexión.');
    } finally {
      if (sameCall()) {
        this.networkRecoveryInFlight = false;
        const changed = this.directPathChangedDuringRetry;
        this.directPathChangedDuringRetry = false;
        // A recovered network can arrive while credentials for the old path
        // are still failing. Coalesce that edge, never race two SDP offers.
        if (changed && this.phase() === 'failed' && !this.usesRoomTransport(this.activeCall())) {
          void this.recoverAfterNetworkChange(true);
        }
      }
    }
  }

  releaseLocalResources(): void {
    this.cleanup({ remember: false });
  }

  activeGroupRoomForConversation(conversationId: string | null | undefined): GroupCallRoom | null {
    if (!conversationId) {
      return null;
    }
    return this.activeGroupRooms()[conversationId] ?? null;
  }

  gameInvitationLabel(): string {
    const host = this.games.state()?.hostUserId;
    return host ? `${this.chat.participantDisplayName(host)} está esperando para jugar.` : 'Únete sin salir de la llamada.';
  }

  async refreshActiveGroupRoom(conversationId: string | null | undefined): Promise<GroupCallRoom | null> {
    const id = conversationId?.trim();
    if (!id || !this.isGroupConversationId(id)) {
      return null;
    }

    const session = this.auth.session();
    if (!session) return null;
    const scope = `${session.user.id}:${session.device.id}`;
    const revision = this.groupRoomRevisions.get(id) ?? 0;
    const current = () => {
      const next = this.auth.session();
      return Boolean(next && `${next.user.id}:${next.device.id}` === scope);
    };
    try {
      const call = await firstValueFrom(this.api.get<CallSession | null>(`/calls/active/${encodeURIComponent(id)}`));
      if (!current()) return null;
      if ((this.groupRoomRevisions.get(id) ?? 0) !== revision) return this.activeGroupRoomForConversation(id);
      if (!call || isTerminalCall(call)) {
        this.forgetGroupRoom({ id: '', conversationId: id, groupId: id } as CallSession);
        return null;
      }
      const normalized = this.withGroupRoomMetadata(call, id, true);
      this.rememberGroupRoom(normalized);
      return this.activeGroupRoomForConversation(id);
    } catch (error) {
      if (!current()) return null;
      if ((error as { status?: number })?.status === 404 && (this.groupRoomRevisions.get(id) ?? 0) === revision) {
        this.forgetGroupRoom({ id: '', conversationId: id } as CallSession);
        return null;
      }
      return this.activeGroupRoomForConversation(id);
    }
  }

  async refreshActiveGroupRooms(): Promise<void> {
    const ids = this.chat.conversations().filter(item => String(item.type).toLowerCase() === 'group').map(item => item.id);
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(4, ids.length) }, async () => {
      while (index < ids.length) await this.refreshActiveGroupRoom(ids[index++]);
    }));
  }

  async joinGroupRoom(room: GroupCallRoom): Promise<void> {
    if (!room?.call?.id) {
      return;
    }
    if (this.activeCall()?.id === room.call.id) {
      if (this.phase() === 'ringing') { await this.accept(); }
      return;
    }
    if (this.activeCall() || this.callActionInFlight) {
      this.error.set('Ya hay una llamada activa.');
      return;
    }
    this.callActionInFlight = true;
    const scope = this.callAccountScope(), generation = this.callGeneration;
    const current = () => scope === this.callAccountScope() && generation === this.callGeneration;
    try {
      const fresh = await this.refreshActiveGroupRoom(room.conversationId);
      if (!current() || this.activeCall() || fresh?.call.id !== room.call.id) return;
      let call = this.withGroupRoomMetadata(fresh.call, fresh.conversationId, true);
      if (!await this.claimCall(call, claimed => call = { ...call, ...claimed })) return;
      if (!current() || this.activeCall() || this.activeGroupRoomForConversation(room.conversationId)?.call.id !== call.id) return;
      await this.enterClaimedCall(call);
    } finally {
      if (current()) this.callActionInFlight = false;
    }
  }

  private async startScreenShare(): Promise<void> {
    const call = this.activeCall();
    if (!call || call.type !== 'Video' || this.screenShareBusy) {
      return;
    }
    const generation = this.mediaGeneration;
    this.error.set('');
    this.screenShareNotice.set(this.isNativePlatform()
      ? 'Se compartirá el audio de las aplicaciones que permitan su captura.'
      : 'Recuerda marcar Compartir audio en la ventana del navegador. Algunas ventanas o sistemas no ofrecen esta opción.');
    if (!this.isNativePlatform() && this.usesRoomTransport(call) && this.liveKitRoom) {
      const room = this.liveKitRoom;
      const participant = this.liveKitRoom.localParticipant as unknown as {
        setScreenShareEnabled?: (enabled: boolean, options?: unknown) => Promise<unknown>;
      };
      if (typeof participant.setScreenShareEnabled === 'function') {
        this.screenShareBusy = true;
        try {
          await participant.setScreenShareEnabled(true, { audio: true });
          if (this.activeCall()?.id !== call.id || this.liveKitRoom !== room) { await participant.setScreenShareEnabled(false); return; }
        } catch (error) {
          this.error.set(error instanceof Error ? error.message : 'No se pudo iniciar la pantalla compartida.');
          return;
        } finally { this.screenShareBusy = false; }
        this.screenSharing.set(true);
        this.broadcastControl('screen', 'on');
        this.syncLiveKitLocalTracks();
        return;
      }
    }

    const getDisplayMedia = this.displayMediaApi();
    if (!getDisplayMedia && !this.nativeScreen.supported()) {
      return;
    }
    this.screenShareBusy = true;
    let displayStream: MediaStream | null = null;
    try {
      displayStream = this.nativeScreen.supported() ? await this.nativeScreen.start() : await getDisplayMedia!({ video: true, audio: true });
    } catch (error) {
      if (this.activeCall()?.id === call.id) this.error.set(error instanceof Error ? error.message : 'No se pudo iniciar la captura de pantalla.');
      return;
    } finally { this.screenShareBusy = false; }
    if (this.mediaGeneration !== generation || this.activeCall()?.id !== call.id) {
      displayStream?.getTracks().forEach(track => track.stop());
      return;
    }
    const screenTrack = displayStream?.getVideoTracks()[0];
    if (!displayStream || !screenTrack) {
      this.error.set('No se pudo iniciar la captura de pantalla.');
      return;
    }

    if (!displayStream.getAudioTracks().length) {
      this.screenShareNotice.set('Pantalla compartida sin audio interno. La fuente seleccionada no entregó una pista de audio; tu micrófono sigue disponible.');
    }
    screenTrack.contentHint = 'detail';
    this.screenShareStream = displayStream;
    screenTrack.onended = () => { if (this.screenShareStream === displayStream) void this.stopScreenShare(); };
    if (this.usesRoomTransport(call) && this.liveKitRoom) {
      const room = this.liveKitRoom;
      try {
        await room.localParticipant.publishTrack(screenTrack, { source: LIVEKIT_TRACK_SOURCE.ScreenShare, name: 'Pantalla', simulcast: false });
        for (const audioTrack of displayStream.getAudioTracks()) {
          await room.localParticipant.publishTrack(audioTrack, { source: LIVEKIT_TRACK_SOURCE.ScreenShareAudio, name: 'Audio de pantalla' });
        }
        if (this.activeCall()?.id !== call.id || this.liveKitRoom !== room) {
          for (const track of displayStream.getTracks()) { await room.localParticipant.unpublishTrack(track); track.stop(); }
          return;
        }
        this.screenSharing.set(true);
        this.broadcastControl('screen', 'on');
        this.syncLiveKitLocalTracks();
      } catch {
        for (const track of displayStream.getTracks()) await room.localParticipant.unpublishTrack(track).catch(() => undefined);
        await this.nativeScreen.stop();
        this.screenShareStream = null;
        this.error.set('No se pudo publicar la pantalla en la sala cifrada.');
      }
      return;
    }
    this.cameraTrackBeforeScreenShare = this.localStream()?.getVideoTracks()[0] ?? null;
    await this.replaceOutgoingVideoTrack(screenTrack);
    if (generation !== this.mediaGeneration || this.activeCall()?.id !== call.id) return;
    await this.addOutgoingScreenAudioTracks(displayStream);
    if (generation !== this.mediaGeneration || this.activeCall()?.id !== call.id) return;
    this.publishLocalScreenTrack(screenTrack);
    this.screenSharing.set(true);
    this.broadcastControl('screen', 'on');
  }

  private async stopScreenShare(options: { restoreCamera?: boolean; broadcast?: boolean } = {}): Promise<void> {
    const restoreCamera = options.restoreCamera !== false;
    const broadcast = options.broadcast !== false;
    const call = this.activeCall();
    const generation = this.mediaGeneration;
    const screenStream = this.screenShareStream;

    if (this.liveKitRoom && this.usesRoomTransport(call)) {
      if (screenStream) {
        for (const track of screenStream.getTracks()) await this.liveKitRoom.localParticipant.unpublishTrack(track).catch(() => undefined);
      }
      const participant = this.liveKitRoom.localParticipant as unknown as {
        setScreenShareEnabled?: (enabled: boolean, options?: unknown) => Promise<unknown>;
      };
      if (typeof participant.setScreenShareEnabled === 'function') {
        await participant.setScreenShareEnabled(false).catch(() => undefined);
        this.syncLiveKitLocalTracks();
      }
    }
    if (generation !== this.mediaGeneration || this.activeCall()?.id !== call?.id) return;

    const previousCamera = this.cameraTrackBeforeScreenShare;
    if (restoreCamera && previousCamera && previousCamera.readyState !== 'ended') {
      await this.replaceOutgoingVideoTrack(previousCamera).catch(() => undefined);
      this.publishLocalCameraTrack(previousCamera);
    }

    await this.removeOutgoingScreenAudioTracks();
    if (generation !== this.mediaGeneration || this.activeCall()?.id !== call?.id) return;
    await this.nativeScreen.stop();
    if (generation !== this.mediaGeneration || this.activeCall()?.id !== call?.id) return;
    this.screenShareStream?.getTracks().forEach((track) => track.stop());
    this.screenShareStream = null;
    this.cameraTrackBeforeScreenShare = null;
    if (this.screenSharing()) {
      this.screenSharing.set(false);
      if (broadcast) {
        this.broadcastControl('screen', 'off');
      }
    }
  }

  private displayMediaApi(): ((constraints?: DisplayMediaStreamOptions) => Promise<MediaStream>) | null {
    if (typeof navigator === 'undefined' || this.isNativePlatform()) {
      return null;
    }
    const devices = navigator.mediaDevices as MediaDevices & {
      getDisplayMedia?: (constraints?: DisplayMediaStreamOptions) => Promise<MediaStream>;
    };
    return typeof devices?.getDisplayMedia === 'function'
      ? devices.getDisplayMedia.bind(devices)
      : null;
  }

  private async replaceOutgoingVideoTrack(track: MediaStreamTrack): Promise<void> {
    let requiresNegotiation = false;
    for (const peer of this.peers.values()) {
      const stream = this.screenShareStream ?? this.localStream() ?? new MediaStream([track]);
      requiresNegotiation = await this.setOutgoingTrack(peer.connection, 'video', track, stream)
        || requiresNegotiation;
    }
    if (requiresNegotiation) {
      await this.renegotiateDirectPeers();
    }
  }

  private async addOutgoingScreenAudioTracks(displayStream: MediaStream): Promise<void> {
    const audioTracks = displayStream.getAudioTracks();
    if (!audioTracks.length) {
      return;
    }
    let changed = false;
    audioTracks.forEach((track) => this.screenShareAudioTrackIds.add(track.id));
    for (const peer of this.peers.values()) {
      const existingTrackIds = new Set(peer.connection.getSenders().map((sender) => sender.track?.id).filter(Boolean));
      audioTracks.forEach((track) => {
        if (!existingTrackIds.has(track.id)) {
          try {
            const sender = peer.connection.addTrack(track, displayStream);
            void this.tuneOutgoingSender(sender);
            changed = true;
          } catch {
            this.screenShareAudioTrackIds.delete(track.id);
          }
        }
      });
    }
    if (changed) {
      await this.renegotiateDirectPeers();
    }
  }

  private async removeOutgoingScreenAudioTracks(): Promise<void> {
    if (!this.screenShareAudioTrackIds.size) {
      return;
    }
    let changed = false;
    for (const peer of this.peers.values()) {
      peer.connection.getSenders()
        .filter((sender) => sender.track?.id && this.screenShareAudioTrackIds.has(sender.track.id))
        .forEach((sender) => {
          peer.connection.removeTrack(sender);
          changed = true;
        });
    }
    this.screenShareAudioTrackIds.clear();
    if (changed) {
      await this.renegotiateDirectPeers();
    }
  }

  private publishLocalScreenTrack(screenTrack: MediaStreamTrack): void {
    const current = this.localStream();
    const audioTracks = (current?.getAudioTracks() ?? []).filter((track) => !this.screenShareAudioTrackIds.has(track.id));
    const tracks = [...audioTracks, screenTrack];
    this.localStream.set(new MediaStream(tracks.filter((track, index) => tracks.findIndex((item) => item.id === track.id) === index)));
  }

  private publishLocalCameraTrack(cameraTrack: MediaStreamTrack): void {
    const current = this.localStream();
    const audioTracks = (current?.getAudioTracks() ?? []).filter((track) => !this.screenShareAudioTrackIds.has(track.id));
    this.localStream.set(new MediaStream([...audioTracks, cameraTrack]));
  }

  private connectLiveKitRoom(call: CallSession, preserveMediaIntent = false): Promise<void> {
    const generation = this.callGeneration;
    if (this.liveKitJoin?.callId === call.id && this.liveKitJoin.generation === generation) return this.liveKitJoin.operation;
    const operation = this.connectLiveKitRoomCore(call, preserveMediaIntent).finally(() => {
      if (this.liveKitJoin?.operation === operation) this.liveKitJoin = null;
    });
    this.liveKitJoin = { callId: call.id, generation, operation };
    return operation;
  }

  private async connectLiveKitRoomCore(call: CallSession, preserveMediaIntent: boolean): Promise<void> {
    if (this.activeCall()?.id === call.id) call = this.activeCall()!;
    const isCurrent = this.currentCallGuard(call);
    if (!preserveMediaIntent) this.error.set('');
    const credentials = await this.liveKitCredentialsForCall(call, !preserveMediaIntent);
    if (!isCurrent()) return;
    if (preserveMediaIntent && this.liveKitRoom && this.reconcileHealthyConnection(call)) return;
    await this.disconnectLiveKitRoomForReconnect();
    if (!isCurrent()) return;
    this.livekit = await loadLiveKit();
    if (!isCurrent()) return;
    const encryptionContext = await this.groupCrypto.prepare(call, this.currentUserId() ?? '', async (target, type, payload) => {
      const current = this.activeCall();
      if (!isCurrent() || !current) throw new Error('La llamada ya se cerró.');
      return this.sendCallSignal(current, target, type, payload);
    });
    if (!isCurrent()) { encryptionContext.dispose(); return; }
    let room: Room;
    try {
      const caps = callBandwidth(this.networkInformation());
      const lowData = caps.cameraFps <= 12;
      room = new this.livekit.Room({
        encryption: encryptionContext.encryption,
        audioCaptureDefaults: CALL_AUDIO_PROCESSING,
        ...(caps.cameraFps < 30 ? {
          videoCaptureDefaults: { resolution: {
            width: lowData ? 426 : 640, height: lowData ? 240 : 360, frameRate: caps.cameraFps,
          } },
          publishDefaults: {
            videoEncoding: { maxBitrate: caps.camera, maxFramerate: caps.cameraFps },
            screenShareEncoding: { maxBitrate: caps.screen, maxFramerate: caps.screenFps },
          },
        } : {}),
        // The views use srcObject rather than LiveKit track.attach().
        adaptiveStream: false,
        dynacast: true,
      });
    } catch (error) {
      encryptionContext.dispose();
      throw error;
    }
    this.groupEncryptionContext = encryptionContext;
    this.liveKitRoom = room;
    const isCurrentRoom = () => isCurrent() && this.liveKitRoom === room;
    this.games.configure(this.activeCall() ?? call, this.currentUserId() ?? '');
    const isMediaReady = () => isCurrentRoom() && this.readyLiveKitRoom === room && room.isE2EEEnabled;
    room.on(this.livekit!.RoomEvent.TrackSubscribed, (track: unknown, publication: unknown, participant: { identity?: string }) => {
      if (!isMediaReady()) return;
      this.addLiveKitRemoteTrack(participant?.identity || '', track, publication);
    });
    room.on(this.livekit!.RoomEvent.TrackUnsubscribed, (track: unknown, publication: unknown, participant: { identity?: string }) => {
      if (!isMediaReady()) return;
      this.removeLiveKitRemoteTrack(participant?.identity || '', track, publication);
    });
    room.on(this.livekit!.RoomEvent.ParticipantConnected, () => {
      if (!isMediaReady()) return;
      this.refreshLiveKitRemoteStreams();
    });
    room.on(this.livekit!.RoomEvent.ParticipantDisconnected, () => {
      if (isMediaReady()) this.refreshLiveKitRemoteStreams();
    });
    const reconcileLocalPublication = () => { if (isMediaReady()) this.syncLiveKitLocalTracks(); };
    room.on(this.livekit!.RoomEvent.LocalTrackPublished, reconcileLocalPublication);
    room.on(this.livekit!.RoomEvent.LocalTrackUnpublished, reconcileLocalPublication);
    const reconcilePublication = () => {
      if (!isMediaReady()) return;
      this.syncLiveKitLocalTracks();
      this.refreshLiveKitRemoteStreams();
    };
    room.on(this.livekit!.RoomEvent.TrackMuted, reconcilePublication);
    room.on(this.livekit!.RoomEvent.TrackUnmuted, reconcilePublication);
    const onReconnecting = () => { if (isCurrentRoom()) this.setConnectingPhase(true); };
    room.on(this.livekit!.RoomEvent.SignalReconnecting, onReconnecting);
    room.on(this.livekit!.RoomEvent.Reconnecting, onReconnecting);
    room.on(this.livekit!.RoomEvent.Reconnected, () => {
      if (!isCurrentRoom() || this.readyLiveKitRoom !== room) return;
      if (!room.isE2EEEnabled) {
        this.failLiveKitRoom('Se perdió el cifrado de la sala. Vuelve a entrar.');
        return;
      }
      this.refreshLiveKitRemoteStreams();
      this.syncLiveKitLocalTracks();
      this.setConnectedPhase();
    });
    room.on(this.livekit!.RoomEvent.Disconnected, (reason) => {
      if (isCurrentRoom() && this.readyLiveKitRoom === room) {
        this.handleRoomDisconnect(reason);
      }
    });
    try {
      await room.setE2EEEnabled(true);
      if (!isCurrentRoom()) return;
      await this.withTimeout(room.connect(credentials.serverUrl, credentials.token), 20_000, 'La sala está tardando demasiado en conectar.');
      if (!isCurrentRoom()) return;
      await encryptionContext.enable(room);
      if (!isCurrentRoom()) return;
      await this.publishLiveKitLocalMedia(room, call, preserveMediaIntent);
      if (!isCurrentRoom()) return;
      if (!room.isE2EEEnabled || room.state === 'disconnected' || (this.groupMigrationPromise && room.state !== 'connected')) {
        throw new Error('No se pudo mantener la conexión cifrada con la sala.');
      }
      this.readyLiveKitRoom = room;
      this.games.transport.attachRoom(room);
      this.syncLiveKitLocalTracks();
      this.refreshLiveKitRemoteStreams();
      if (room.state === 'connected') this.setConnectedPhase();
    } catch (error) {
      if (isCurrentRoom()) {
        if (!this.groupMigrationPromise) this.clearLiveKitMedia();
        await this.disconnectLiveKitRoomForReconnect().catch(() => undefined);
      }
      throw error;
    }
  }

  private handleRoomDisconnect(reason?: DisconnectReason): void {
    const call = this.activeCall();
    const code = this.livekit?.DisconnectReason;
    if (!call || !this.usesRoomTransport(call)) return;
    if (code && reason !== undefined && [
      code.PARTICIPANT_REMOVED, code.DUPLICATE_IDENTITY, code.ROOM_DELETED, code.ROOM_CLOSED, code.CLIENT_INITIATED,
    ].includes(reason)) {
      // No leave POST here: a different session may already own the call.
      this.forgetGroupRoom(call);
      this.dismissCallLocally(call);
      return;
    }
    // The SDK exhausts its own reconnection sequence before disconnecting
    // without a reason. Never classify a generic failure on initial join as a retry.
    const interrupted = reason === undefined || reason === code?.UNKNOWN_REASON ? this.reconnecting() : !!code && [
      code.SIGNAL_CLOSE, code.CONNECTION_TIMEOUT, code.MEDIA_FAILURE, code.SERVER_SHUTDOWN, code.MIGRATION,
    ].includes(reason);
    this.failLiveKitRoom('La sala perdió la conexión. Puedes intentar unirte de nuevo.');
    if (!interrupted || !this.ownsEncryptedRoom(call)) return;
    this.reconnectingState.set(true);
    this.pendingRoomRecovery = {
      current: this.currentCallGuard(call),
      until: Date.now() + CONNECTION_FAILURE_DELAY_MS,
      timer: window.setTimeout(() => { void this.recoverInterruptedRoom(); }, 1_500),
    };
  }

  private ownsEncryptedRoom(call: CallSession): boolean {
    const userId = this.currentUserId();
    const owner = userId ? call.participantSessions?.[userId] : undefined;
    return !!userId && this.usesRoomTransport(call) && !isTerminalCall(call) && call.mediaEncryption === 'livekit-e2ee-v1' &&
      call.participantUserIds.includes(userId) && owner?.deviceId === this.currentDeviceId() &&
      owner?.clientSessionId === this.callSignalSessionId;
  }

  private cancelRoomRecovery(): void {
    if (this.pendingRoomRecovery) window.clearTimeout(this.pendingRoomRecovery.timer);
    this.pendingRoomRecovery = null;
  }

  private async recoverInterruptedRoom(): Promise<void> {
    const pending = this.pendingRoomRecovery;
    const call = this.activeCall();
    if (!pending) return;
    if (!call || !pending.current() || Date.now() >= pending.until || this.phase() !== 'failed' ||
        this.liveKitRoom || !this.ownsEncryptedRoom(call)) {
      this.cancelRoomRecovery();
      if (pending.current() && this.phase() === 'failed') this.reconnectingState.set(false);
      return;
    }
    if (navigator.onLine === false || this.networkRecoveryInFlight) {
      // Android WebView can miss the online event during a radio handover.
      // Only recheck local state, never contact the room while offline.
      window.clearTimeout(pending.timer);
      pending.timer = window.setTimeout(() => { void this.recoverInterruptedRoom(); },
        Math.min(2000, Math.max(1, pending.until - Date.now())));
      return;
    }
    this.cancelRoomRecovery();
    // Fetch a fresh grant bound to this exact room, user, device and tab.
    await this.retryConnection(false);
  }

  private failLiveKitRoom(message: string): void {
    this.cancelRoomRecovery();
    this.clearConnectionWatchdog();
    this.phase.set('failed');
    this.setConnectionError(message);
    this.clearLiveKitMedia();
    void this.disconnectLiveKitRoomForReconnect().catch(() => undefined);
  }

  private clearLiveKitMedia(): void {
    this.localStream.set(null);
    this.remoteStreams.set({});
    this.activeScreenShareStreamId.set(null);
  }

  /** A room migration/reconnect preserves the participant's own capture choices. */
  private async publishLiveKitLocalMedia(room: Room, call: CallSession, preserveMediaIntent: boolean): Promise<void> {
    const cameraWanted = call.type === 'Video' && (!preserveMediaIntent || !this.cameraOff());
    const microphoneWanted = !preserveMediaIntent || !this.muted();
    // Retain the captures already consented to on P2P until the encrypted
    // publications are ready. Never request a new camera during a relay switch.
    const captures = preserveMediaIntent && this.isDirectRelay(call) && this.peers.size ? this.localStream() : null;
    const audio = captures?.getAudioTracks().find(track => track.readyState === 'live' && track.enabled);
    const video = captures?.getVideoTracks().find(track => track.readyState === 'live' && track.enabled);
    try {
      if (audio && microphoneWanted) {
        await room.localParticipant.publishTrack(audio, { source: LIVEKIT_TRACK_SOURCE.Microphone });
      } else {
        await room.localParticipant.setMicrophoneEnabled(microphoneWanted, CALL_AUDIO_PROCESSING);
      }
    } catch (error) {
      if (this.activeCall()?.id !== call.id || this.liveKitRoom !== room) return;
      if (!microphoneWanted || (room.state !== 'connected' && room.state !== 'reconnecting')) throw error;
      this.muted.set(true);
      this.error.set('Puedes escuchar. Revisa el permiso del micrófono y toca Activar micrófono para hablar.');
    }
    if (this.activeCall()?.id !== call.id || this.liveKitRoom !== room) return;
    const screen = preserveMediaIntent ? this.screenShareStream : null;
    if (screen?.getVideoTracks().some(track => track.readyState === 'live')) {
      try {
        for (const track of screen.getTracks().filter(track => track.readyState === 'live')) {
          await room.localParticipant.publishTrack(track, {
            source: track.kind === 'video' ? LIVEKIT_TRACK_SOURCE.ScreenShare : LIVEKIT_TRACK_SOURCE.ScreenShareAudio,
            name: track.kind === 'video' ? 'Pantalla' : 'Audio de pantalla', simulcast: false,
          });
          if (this.activeCall()?.id !== call.id || this.liveKitRoom !== room) return;
        }
        this.screenSharing.set(true);
        this.screenShareNotice.set('La pantalla compartida continúa después de reconectar.');
      } catch {
        if (this.activeCall()?.id === call.id && this.liveKitRoom === room) {
          this.screenShareNotice.set('La llamada continúa. Vuelve a compartir la pantalla si no aparece.');
          await this.stopScreenShare({ restoreCamera: false });
        }
      }
    }
    if (call.type !== 'Video') {
      this.cameraOff.set(true);
      return;
    }
    // Group publication can briefly report cameraOff while the microphone
    // attaches. Only a direct relay depends on an already active camera.
    if (cameraWanted && (!captures || !this.cameraOff())) {
      try {
        if (captures && !this.screenSharing()) {
          if (!video) { this.cameraOff.set(true); return; }
          await room.localParticipant.publishTrack(video, { source: LIVEKIT_TRACK_SOURCE.Camera, simulcast: false });
        } else if (!captures) {
          await this.setLiveKitCameraEnabled(room, true, call.id);
        }
        if (this.activeCall()?.id === call.id && this.liveKitRoom === room) this.cameraOff.set(false);
      } catch (error) {
        if (this.activeCall()?.id !== call.id || this.liveKitRoom !== room) return;
        this.cameraOff.set(true);
        this.error.set(this.videoUpgradeError(error));
      }
    }
  }

  private async setLiveKitCameraEnabled(room: Room, enabled: boolean, callId: string): Promise<void> {
    const generation = this.mediaGeneration;
    const participant = room.localParticipant as unknown as {
      setCameraEnabled: (enabled: boolean, options?: VideoCaptureOptions) => Promise<unknown>;
      getTrackPublication?: (source: Track.Source) => {
        track?: { mediaStreamTrack?: MediaStreamTrack; restartTrack?: (options?: VideoCaptureOptions) => Promise<void> };
      } | undefined;
    };
    const isCurrent = () => generation === this.mediaGeneration && this.liveKitRoom === room && this.activeCall()?.id === callId;
    if (!isCurrent()) return;
    const publish = async (options?: VideoCaptureOptions) => {
      const camera = participant.getTrackPublication?.(LIVEKIT_TRACK_SOURCE.Camera)?.track;
      if (enabled && camera?.mediaStreamTrack &&
          (camera.mediaStreamTrack.readyState === 'ended' || camera.mediaStreamTrack.muted) && camera.restartTrack) {
        // An interrupted device can leave a publication whose unmute is a no-op.
        // Restart that SDK-owned source without touching any microphone/screen tracks.
        await camera.restartTrack(options);
        if (!isCurrent()) return;
      }
      if (options) await participant.setCameraEnabled(enabled, options);
      else await participant.setCameraEnabled(enabled);
    };
    try {
      await publish();
    } catch (error) {
      if (!enabled || !canRetryCameraCapture(error) || !isCurrent()) throw error;
      // The SDK keeps the microphone publication intact; lower the camera's
      // capture preference once instead of replacing the room or all tracks.
      await publish({ resolution: { width: 640, height: 360, frameRate: 24 } });
    }
    if (enabled && !isCurrent()) {
      // A late permission grant belongs to this old room, never the next call.
      await participant.setCameraEnabled(false).catch(() => undefined);
    }
  }

  private async liveKitCredentialsForCall(call: CallSession, allowGroupLookup = true): Promise<LiveKitRoomTokenResponse> {
    const query = `?clientSessionId=${encodeURIComponent(this.callSignalSessionId)}`;
    const current = this.currentCallGuard(call);
    if (this.isDirectRelay(call)) allowGroupLookup = false;
    const callCredentials = await this.readCallSetup<LiveKitRoomTokenResponse>(
      `/calls/${encodeURIComponent(call.id)}/room-token${query}`,
      () => {
        const active = this.activeCall();
        return current() && !!active && this.ownsEncryptedRoom(active);
      },
    ).catch((error) => {
      if (allowGroupLookup && (error as { status?: number })?.status === 404) return null;
      throw new Error('No se pudo obtener el acceso a la sala. Intenta de nuevo.');
    });
    if (callCredentials?.serverUrl && callCredentials.token) {
      return callCredentials;
    }

    const groupId = call.groupId || call.conversationId;
    if (!current() || !allowGroupLookup || !groupId || !this.isGroupConversationId(groupId)) {
      throw new Error('No se pudo resolver la sala segura para esta llamada.');
    }

    const response = await firstValueFrom(
      this.api.get<LiveKitRoomTokenResponse>(`/api/calls/room-token/${encodeURIComponent(groupId)}${query}`).pipe(timeout(CALL_READ_BUDGET_MS)),
    ).catch(() => { throw new Error('No se pudo obtener el acceso a la sala. Intenta de nuevo.'); });
    if (!response?.serverUrl || !response.token) {
      throw new Error('El servidor no devolvio credenciales LiveKit validas.');
    }
    return response;
  }

  private addLiveKitRemoteTrack(participantId: string, track: unknown, publication?: unknown): void {
    const mediaTrack = (track as LiveKitTrackLike).mediaStreamTrack;
    if (!participantId || !mediaTrack || mediaTrack.readyState === 'ended' ||
        (mediaTrack.kind === 'video' && (publication as LiveKitPublicationLike | null)?.isMuted)) {
      return;
    }
    const streamId = this.liveKitStreamId(participantId, track, publication);
    this.zone.run(() => {
      const stream = this.remoteStreams()[streamId] ?? new MediaStream();
      if (!stream.getTracks().some((item) => item.id === mediaTrack.id)) {
        stream.addTrack(mediaTrack);
      }
      this.remoteStreams.update((items) => ({ ...items, [streamId]: stream }));
      if (mediaTrack.kind === 'video' && this.isLiveKitScreenShare(track, publication)) {
        this.activeScreenShareStreamId.set(streamId);
      }
    });
  }

  private removeLiveKitRemoteTrack(participantId: string, track: unknown, publication?: unknown): void {
    const mediaTrack = (track as LiveKitTrackLike).mediaStreamTrack;
    if (!participantId || !mediaTrack) {
      return;
    }
    const streamId = this.liveKitStreamId(participantId, track, publication);
    this.zone.run(() => {
      const stream = this.remoteStreams()[streamId];
      stream?.removeTrack(mediaTrack);
      if (this.activeScreenShareStreamId() === streamId && (!stream || !stream.getVideoTracks().length)) {
        this.activeScreenShareStreamId.set(null);
      }
      if (streamId !== participantId && !stream?.getTracks().length) {
        this.remoteStreams.update((items) => {
          const next = { ...items };
          delete next[streamId];
          return next;
        });
      } else if (stream) {
        this.remoteStreams.update((items) => ({ ...items, [streamId]: stream }));
      }
    });
  }

  private refreshLiveKitRemoteStreams(): void {
    const participants = (this.liveKitRoom as unknown as {
      remoteParticipants?: Map<string, { identity?: string; trackPublications?: Map<string, LiveKitPublicationLike> }>;
    } | null)?.remoteParticipants;

    const streams = new Map<string, MediaStreamTrack[]>();
    const videoScreens = new Set<string>();
    for (const participant of participants?.values() ?? []) {
      const participantId = participant.identity;
      if (!participantId) continue;
      streams.set(participantId, []);
      for (const publication of participant.trackPublications?.values() ?? []) {
        const track = publication.track;
        const mediaTrack = track?.mediaStreamTrack;
        if (!mediaTrack || mediaTrack.readyState === 'ended' || (mediaTrack.kind === 'video' && publication.isMuted)) continue;
        const streamId = this.liveKitStreamId(participantId, track, publication);
        const tracks = streams.get(streamId) ?? [];
        if (!tracks.some(item => item.id === mediaTrack.id)) tracks.push(mediaTrack);
        streams.set(streamId, tracks);
        if (mediaTrack.kind === 'video' && streamId !== participantId) videoScreens.add(streamId);
      }
    }

    this.zone.run(() => {
      const currentStreams = this.remoteStreams();
      const next = Object.fromEntries([...streams].map(([id, tracks]) => {
        const current = currentStreams[id];
        const currentTracks = current?.getTracks();
        const sameTracks = currentTracks?.length === tracks.length && tracks.every(track => currentTracks.includes(track));
        return [id, sameTracks ? current : new MediaStream(tracks)];
      }));
      this.remoteStreams.set(next);
      const currentScreen = this.activeScreenShareStreamId();
      this.activeScreenShareStreamId.set(currentScreen && videoScreens.has(currentScreen)
        ? currentScreen : videoScreens.values().next().value ?? null);
    });
  }

  private liveKitStreamId(participantId: string, track: unknown, publication?: unknown): string {
    return this.isLiveKitScreenShare(track, publication)
      ? this.screenShareStreamId(participantId)
      : participantId;
  }

  private screenShareStreamId(participantId: string): string {
    return `${participantId}:screen`;
  }

  private isLiveKitScreenShare(track: unknown, publication?: unknown): boolean {
    const source = this.liveKitTrackSource(track, publication);
    return source.includes('screen') || source.includes('share');
  }

  private isLiveKitScreenShareAudio(track: unknown, publication?: unknown): boolean {
    const mediaTrack = (track as LiveKitTrackLike | null)?.mediaStreamTrack;
    const source = this.liveKitTrackSource(track, publication);
    return mediaTrack?.kind === 'audio' && source.includes('screen') && (source.includes('audio') || source.includes('share'));
  }

  private liveKitTrackSource(track: unknown, publication?: unknown): string {
    const source = (publication as LiveKitPublicationLike | null)?.source
      ?? (track as LiveKitTrackLike | null)?.source
      ?? '';
    return String(source).toLowerCase();
  }

  private syncLiveKitLocalTracks(): void {
    const localParticipant = this.liveKitRoom?.localParticipant as unknown as {
      trackPublications?: Map<string, { source?: unknown; isMuted?: boolean; track?: { mediaStreamTrack?: MediaStreamTrack; source?: unknown } | null }>;
    } | undefined;
    const publications = [...(localParticipant?.trackPublications?.values() ?? [])];
    const tracks = publications
      .filter((publication) => !this.isLiveKitScreenShareAudio(publication.track, publication))
      .map((publication) => publication.track?.mediaStreamTrack)
      .filter((track): track is MediaStreamTrack => Boolean(track));
    this.localStream.set(tracks.length ? new MediaStream(tracks) : null);
    const camera = publications.find(publication => this.liveKitTrackSource(publication.track, publication) === 'camera');
    const microphone = publications.find(publication => this.liveKitTrackSource(publication.track, publication) === 'microphone');
    if (camera) this.cameraOff.set(Boolean(camera.isMuted) || camera.track?.mediaStreamTrack?.readyState !== 'live' || !camera.track?.mediaStreamTrack?.enabled);
    if (microphone) this.muted.set(Boolean(microphone.isMuted) || microphone.track?.mediaStreamTrack?.readyState !== 'live' || !microphone.track?.mediaStreamTrack?.enabled);
  }

  private async disconnectLiveKitRoomForReconnect(): Promise<void> {
    const room = this.liveKitRoom;
    this.liveKitRoom = null;
    this.readyLiveKitRoom = null;
    this.groupEncryptionContext?.dispose();
    this.groupEncryptionContext = null;
    if (!room) return;
    room.removeAllListeners();
    const publications = Array.from(room.localParticipant.trackPublications.values());
    if (!this.screenShareStream && this.screenSharing()) {
      const tracks = publications.filter(publication => publication.source === LIVEKIT_TRACK_SOURCE.ScreenShare || publication.source === LIVEKIT_TRACK_SOURCE.ScreenShareAudio)
        .map(publication => publication.track?.mediaStreamTrack).filter((track): track is MediaStreamTrack => !!track && track.readyState === 'live');
      if (tracks.some(track => track.kind === 'video')) {
        const stream = new MediaStream(tracks);
        this.screenShareStream = stream;
        stream.getVideoTracks()[0].onended = () => { if (this.screenShareStream === stream) void this.stopScreenShare(); };
      }
    }
    const preserved = new Set(this.screenShareStream?.getTracks() ?? []);
    if (this.optimizingConnection()) this.localStream()?.getTracks().forEach(track => preserved.add(track));
    // The SDK's default disconnect stops externally supplied projection tracks.
    // Keep the existing consented capture; replace only SDK-owned mic/camera tracks.
    try { await room.disconnect(false); }
    finally {
      for (const publication of publications) {
        const track = publication.track?.mediaStreamTrack;
        if (track && !preserved.has(track)) track.stop();
      }
    }
  }

  private disconnectLiveKitRoom(): void {
    const room = this.liveKitRoom;
    this.liveKitRoom = null;
    this.readyLiveKitRoom = null;
    this.groupEncryptionContext?.dispose();
    this.groupEncryptionContext = null;
    if (!room) {
      return;
    }
    room.removeAllListeners();
    room.disconnect();
  }

  async inviteToCall(contactId: string): Promise<void> {
    const call = this.activeCall();
    const targetUserId = contactId.trim();
    if (!call?.id || !targetUserId || targetUserId === this.currentUserId()) {
      return;
    }
    const isCurrent = this.currentCallGuard(call);
    this.error.set('');
    try {
      const response = await firstValueFrom(this.api.post<CallSession>(`/calls/${encodeURIComponent(call.id)}/invite`, {
        userId: targetUserId,
        clientSessionId: this.callSignalSessionId,
      }));
      if (!isCurrent()) return;
      const normalized = this.withGroupRoomMetadata(response, response.conversationId ?? call.conversationId ?? call.groupId ?? null, this.isGroupCall(response) || this.isGroupCall(call));
      const participantUserIds = [...new Set([...(call.participantUserIds ?? []), ...(normalized.participantUserIds ?? []), targetUserId])];
      const updated = {
        ...call,
        ...normalized,
        participantUserIds,
      };
      await this.applyActiveCallUpdate(updated);
    } catch (error) {
      if (!isCurrent()) return;
      this.error.set(error instanceof Error ? error.message : 'No se pudo invitar al contacto a la llamada.');
      throw error;
    }
  }

  private async applyActiveCallUpdate(nextCall: CallSession): Promise<void> {
    const current = this.activeCall();
    if (!current?.id || !nextCall?.id || current.id !== nextCall.id) {
      if (!nextCall?.id) return;
      if (isTerminalCall(nextCall)) {
        this.forgetGroupRoom(nextCall);
        this.addHistory(nextCall);
      } else if (!this.invitationClosed(nextCall.id)) {
        this.rememberGroupRoom(nextCall);
        if (this.ownedElsewhere(nextCall)) this.dismissCallLocally(nextCall);
      }
      return;
    }
    if (isTerminalCall(nextCall)) {
      this.forgetGroupRoom(nextCall);
      const waiting = this.isWaitingForAnswer();
      const incoming = current.initiatorUserId !== this.currentUserId();
      const kind = nextCall.status === 'Busy' ? 'busy' : nextCall.status === 'Rejected' ? 'rejected' : 'missed';
      this.cleanup({remember:false});
      this.addHistory(nextCall);
      if (waiting && !['Cancelled','Canceled'].includes(nextCall.status)) this.showCallResult({call:nextCall,kind,incoming});
      return;
    }
    if (this.ownedElsewhere(nextCall)) {
      this.dismissCallLocally(nextCall);
      return;
    }
    if (current.status === 'Active' && nextCall.status === 'Ringing') return;
    if (!this.usesRoomTransport(current)) {
      for (const userId of this.otherParticipantIds(current)) {
        const previous = current.participantSessions?.[userId];
        const next = nextCall.participantSessions?.[userId];
        if (previous && next && (previous.deviceId !== next.deviceId || previous.clientSessionId !== next.clientSessionId)) {
          this.closePeerConnectionForUser(userId);
        }
      }
    }

    // A poll already in transit when call.updated arrived may still carry the
    // previous P2P roster. A committed relay stays active until hangup.
    if (this.isDirectRelay(current) && !this.isDirectRelay(nextCall) && !this.isGroupCall(nextCall)) return;
    const wasGroupCall = this.isGroupCall(current);
    const participantUserIds = [...new Set([
      ...(current.participantUserIds ?? []),
      ...(nextCall.participantUserIds ?? []),
    ])];
    const candidate = {
      ...current,
      ...nextCall,
      participantUserIds,
    } as CallSession;
    const updated = this.withGroupRoomMetadata(
      candidate,
      candidate.conversationId ?? candidate.groupId ?? null,
      this.isGroupCall(candidate),
    );

    // Repeated snapshots must not reset the polling interval, rebuild the UI,
    // refresh native call state and persist the same history over and over.
    if (JSON.stringify(current) !== JSON.stringify(updated)) {
      this.activeCall.set(updated);
      this.rememberGroupRoom(updated);
      this.addHistory(updated);
    }
    if (this.phase() === 'connecting' && this.peers.size) this.scheduleDirectRelay();
    if (this.phase() === 'calling' && updated.status === 'Active' &&
        this.otherParticipantIds(updated).some((userId) => Boolean(updated.participantSessions?.[userId]))) {
      this.clearRingTimeout();
      this.stopRingingTone();
      this.setConnectingPhase();
    }
    if (!wasGroupCall && updated.type === 'Video' && !this.mediaPreparation && !this.localStream()?.getVideoTracks().some((track) => track.readyState === 'live' && track.enabled)) {
      this.cameraOff.set(true);
    }

    if (this.isDirectRelay(updated) && !this.isDirectRelay(current) && this.phase() !== 'ringing') {
      this.clearRelayTimer();
      this.clearConnectionWatchdog();
      this.setConnectingPhase(true);
      // Keep the fallback poll running: if SignalR is down it delivers the
      // encrypted media-key exchange needed by connectLiveKitRoom itself.
      void this.migrateDirectCallToGroupRoom(updated);
    } else if (!wasGroupCall && this.isGroupCall(updated) && this.phase() !== 'ringing') {
      this.finishAwaitingVideoResponse();
      this.mediaUpgradeRequested.set(false);
      this.mediaUpgradeNotice.set('');
      this.incomingVideoRequestId = '';
      await this.migrateDirectCallToGroupRoom(updated);
    }
  }

  private async migrateDirectCallToGroupRoom(call: CallSession): Promise<void> {
    if (this.groupMigrationCallId === call.id && this.groupMigrationPromise) {
      return this.groupMigrationPromise;
    }
    if (this.liveKitRoom || !this.usesRoomTransport(call)) {
      return;
    }

    const isCurrent = this.currentCallGuard(call);
    const previousPhase = this.phase();
    const previousLocal = this.localStream();
    const previousRemoteStreams = this.remoteStreams();
    const previousRemoteTracks = Object.values(previousRemoteStreams).flatMap((stream) => stream.getTracks());
    this.groupMigrationCallId = call.id;
    if (this.isDirectRelay(call)) this.optimizingConnection.set(true);
    this.setConnectingPhase();
    this.groupMigrationPromise = (async () => {
      try {
        await this.connectLiveKitRoom(call, true);
        if (!isCurrent()) return;
        if (!this.liveKitRoom || this.phase() === 'failed') {
          throw new Error(this.error() || 'No se pudo migrar la llamada a la sala grupal.');
        }

        this.closePeerConnections();
        this.stopPendingRemoteMedia();
        const activeTrackIds = new Set([
          ...(this.localStream()?.getTracks() ?? []),
          ...Object.values(this.remoteStreams()).flatMap((stream) => stream.getTracks()),
        ].map((track) => track.id));
        previousLocal?.getTracks()
          .filter((track) => !activeTrackIds.has(track.id))
          .forEach((track) => track.stop());
        previousRemoteTracks
          .filter((track) => !activeTrackIds.has(track.id))
          .forEach((track) => track.stop());
      } catch (error) {
        if (!isCurrent()) return;
        const failedLocal = this.localStream();
        const failedRemoteTracks = Object.values(this.remoteStreams()).flatMap((stream) => stream.getTracks());
        this.disconnectLiveKitRoom();
        const previousTrackIds = new Set([
          ...(previousLocal?.getTracks() ?? []),
          ...previousRemoteTracks,
        ].map((track) => track.id));
        failedLocal?.getTracks()
          .filter((track) => !previousTrackIds.has(track.id))
          .forEach((track) => track.stop());
        failedRemoteTracks
          .filter((track) => !previousTrackIds.has(track.id))
          .forEach((track) => track.stop());
        this.localStream.set(previousLocal);
        this.remoteStreams.set(previousRemoteStreams);
        if (this.isDirectRelay(call)) {
          this.clearConnectionWatchdog();
          this.phase.set('failed');
          this.setConnectionError('No se pudo optimizar la conexión. Toca Reintentar para continuar la llamada.');
          return;
        }
        if ([...this.peers.values()].some((peer) => this.peerConnectionLooksConnected(peer.connection))) {
          this.setConnectedPhase();
        } else {
          this.phase.set(previousPhase);
        }
        this.error.set(error instanceof Error ? error.message : 'No se pudo preparar la sala grupal.');
      } finally {
        if (isCurrent()) {
          this.optimizingConnection.set(false);
          this.groupMigrationCallId = null;
          this.groupMigrationPromise = null;
        }
      }
    })();
    return this.groupMigrationPromise;
  }

  clearInactiveCallUi(): void {
    const phase = this.phase();
    const terminal = ['idle', 'ended', 'missed', 'rejected'].includes(phase);
    if (!this.activeCall()) {
      if (phase !== 'idle') {
        this.phase.set('idle');
      }
      return;
    }
    if (terminal) {
      this.cleanup({ remember: false });
    }
  }

  callTitle(call: CallSession | null | undefined): string {
    const conversation = this.conversationForCall(call);
    if (conversation) {
      return this.chat.conversationTitle(conversation);
    }
    const participantNames = call
      ? this.callParticipantIds(call).map((userId) => this.chat.participantDisplayName(userId)).filter(Boolean)
      : [];
    if (participantNames.length) {
      return participantNames.join(', ');
    }
    return call?.type === 'Video' ? 'Videollamada' : 'Llamada';
  }

  callPhoto(call: CallSession | null | undefined): string {
    const conversation = this.conversationForCall(call);
    if (conversation) {
      return this.chat.conversationPhoto(conversation);
    }
    const participantId = call ? this.callParticipantIds(call)[0] : null;
    return this.chat.participantPhoto(participantId);
  }

  callInitials(call: CallSession | null | undefined): string {
    const conversation = this.conversationForCall(call);
    return conversation ? this.chat.avatarLabel(conversation) : this.initials(this.callTitle(call));
  }

  callStatusLabel(call: CallSession | null | undefined): string {
    const phase = this.phase();
    if (phase === 'failed' && call?.id === this.activeCall()?.id) return 'Sin conexión';
    if (phase === 'calling') {
      return 'Llamando';
    }
    if (phase === 'ringing') {
      return 'Entrante';
    }
    if (phase === 'connecting') {
      return 'Conectando';
    }
    if (phase === 'connected') {
      return 'En llamada';
    }
    if (phase === 'missed') {
      return 'No respondio';
    }
    return call?.status || phase;
  }

  callParticipantAvatars(call: CallSession | null | undefined): { id: string; label: string; photo: string; initials: string }[] {
    const conversation = this.conversationForCall(call);
    const currentUserId = this.currentUserId();
    const fallbackParticipants: Array<{
      userId: string;
      displayName?: string | null;
      phone?: string | null;
      alias?: string | null;
      profilePhotoDataUrl?: string | null;
    }> = (call?.participantUserIds ?? [])
      .filter((userId) => userId !== currentUserId)
      .map((userId) => ({ userId }));
    const participants = conversation?.participants?.length
      ? conversation.participants.filter((participant) => !participant.removedAt && participant.userId !== currentUserId)
      : fallbackParticipants;
    return participants.slice(0, 6).map((participant) => {
      const label = this.chat.participantDisplayName(participant.userId, participant);
      return {
        id: participant.userId,
        label,
        photo: this.chat.participantPhoto(participant.userId, participant),
        initials: this.initials(label),
      };
    });
  }

  // Transport changes never turn a two-person call into a group. Both owners
  // must have advertised support and the server must have committed the switch.
  private isDirectRelay(call: CallSession | null | undefined): boolean {
    return !!call && call.status === 'Active' && call.mediaEncryption === 'livekit-e2ee-v1' &&
      call.participantUserIds?.length === 2 && !this.isGroupCall(call) &&
      call.participantUserIds.every(id => call.participantSessions?.[id]?.encryptedRelayActive === true);
  }

  private usesRoomTransport(call: CallSession | null | undefined): boolean {
    return this.isGroupCall(call) || this.isDirectRelay(call);
  }

  private canRequestRelay(call: CallSession): boolean {
    const local = call.participantSessions?.[call.initiatorUserId];
    return call.initiatorUserId === this.currentUserId() && call.status === 'Active' && !call.endedAt &&
      local?.deviceId === this.currentDeviceId() && local?.clientSessionId === this.callSignalSessionId &&
      call.mediaEncryption === 'livekit-e2ee-v1' && !this.usesRoomTransport(call) &&
      call.participantUserIds.length === 2 && call.participantUserIds.every(id =>
        call.participantSessions?.[id]?.supportsEncryptedRelay === true) && !!this.groupCrypto.supported?.();
  }

  private clearRelayTimer(): void {
    if (this.relayTimer !== null) window.clearTimeout(this.relayTimer);
    this.relayTimer = null;
  }

  private scheduleDirectRelay(failed = false): void {
    const call = this.activeCall();
    if (!call || !this.canRequestRelay(call) || this.relayRequested || this.phase() !== 'connecting') return;
    const immediately = failed && !this.hadDirectConnection;
    if (this.relayTimer !== null && !immediately) return;
    this.clearRelayTimer();
    const current = this.currentCallGuard(call);
    const timer = window.setTimeout(() => {
      if (!current() || this.relayTimer !== timer) return;
      this.relayTimer = null;
      const latest = this.activeCall();
      if (!latest || !this.canRequestRelay(latest) || this.phase() !== 'connecting' ||
          this.reconcileHealthyConnection(latest) || navigator.onLine === false) return;
      // A claim can precede the microphone permission. Do not spend relay
      // minutes for a call whose peers have not attempted ICE yet.
      if (!this.peers.size || this.mediaPreparation) return;
      void this.requestDirectRelay(latest);
    }, immediately ? 0 : 5_000);
    this.relayTimer = timer;
  }

  private async requestDirectRelay(call: CallSession): Promise<void> {
    if (this.relayRequested || !this.canRequestRelay(call)) return;
    const current = this.currentCallGuard(call);
    // A lost response can still mean the server committed the switch.
    // Resolve it from call updates instead of posting a second upgrade.
    this.relayRequested = true;
    try {
      const updated = await firstValueFrom(this.api.post<CallSession>(
        `/calls/${encodeURIComponent(call.id)}/upgrade-to-livekit`,
        { clientSessionId: this.callSignalSessionId },
      ).pipe(timeout(CALL_READ_BUDGET_MS)));
      if (current() && updated.id === call.id && this.isDirectRelay(updated)) await this.applyActiveCallUpdate(updated);
    } catch {
      // Continue existing direct recovery. The next state poll also covers a
      // committed switch whose response was lost on the previous network.
    }
  }

  isGroupCall(call: CallSession | null | undefined): boolean {
    if (!call) {
      return false;
    }
    const participants = new Set([
      call.initiatorUserId,
      ...(call.participantUserIds ?? []),
    ].filter(Boolean));
    return Boolean(
      call.isGroupRoom ||
      call.groupId ||
      participants.size > 2 ||
      (call.conversationId && this.isGroupConversationId(call.conversationId))
    );
  }

  private async receiveIncoming(call: CallSession): Promise<void> {
    if (!call?.id || isTerminalCall(call) || this.invitationClosed(call.id)) {
      return;
    }
    const currentUserId = this.currentUserId();
    if (!currentUserId) {
      return;
    }
    const normalized = this.withGroupRoomMetadata(call, call.conversationId ?? call.groupId ?? null, this.isGroupCall(call));
    if (this.activeCall()?.id === normalized.id) {
      await this.applyActiveCallUpdate(normalized);
      return;
    }
    this.rememberGroupRoom(normalized);
    // Only the HTTP start response opens the caller UI. A broadcast must never
    // create another outgoing WebRTC connection, even when tabs share a device.
    if (this.ownedElsewhere(normalized)) {
      this.dismissCallLocally(normalized);
      return;
    }
    if (normalized.initiatorUserId === currentUserId) {
      this.addHistory(normalized);
      return;
    }
    if (this.discardExpiredInvitation(normalized)) return;
    if (this.callActionInFlight && !this.activeCall()) { this.addHistory(normalized); return; }
    if (this.activeCall() && this.activeCall()?.id !== normalized.id && this.phase() !== 'idle') {
      if (this.isGroupCall(normalized)) {
        this.addHistory(normalized);
        return;
      }
      // A busy tab cannot reject an invitation on behalf of another free device.
      this.addHistory(normalized);
      return;
    }

    this.activeCall.set(normalized);
    this.phase.set(normalized.initiatorUserId === currentUserId ? 'calling' : 'ringing');
    this.addHistory(normalized);
    this.scheduleRingTimeout(normalized);
    this.startRingingTone(this.phase());
    if (this.phase() === 'ringing') {
      void this.nativeDevice.showIncomingCall({
        callId: normalized.id,
        recipientUserId: currentUserId,
        recipientDeviceId: this.currentDeviceId() ?? undefined,
        expiresAt: String(callRingDeadline(normalized.startedAt)),
        isGroup: this.isGroupCall(normalized),
        callerName: this.callTitle(normalized),
        callerUserId: normalized.initiatorUserId,
        callType: normalized.type,
        conversationId: normalized.conversationId ?? normalized.groupId ?? '',
      });
    }
    if (this.phase() !== 'ringing') {
      await this.flushPendingCallSignals();
    }
  }

  private handleAnsweredElsewhere(payload: unknown): void {
    const value = payload as { callId?: string; answeredByUserId?: string; answeredByDeviceId?: string | null; answeredBySessionId?: string | null };
    const call = this.activeCall();
    if (!value?.callId || !value.answeredByUserId || value.answeredByUserId !== this.currentUserId()) {
      return;
    }
    if (value.answeredBySessionId === this.callSignalSessionId ||
        (!value.answeredBySessionId && (!value.answeredByDeviceId || value.answeredByDeviceId === this.currentDeviceId()))) {
      return;
    }
    // The answer can beat the invitation on a sleeping tab. Do not touch an
    // unrelated active call, and never claim this ID from a delayed native tap.
    if (call?.id === value.callId) this.dismissCallLocally(call);
    else {
      this.rememberDismissal(value.callId);
      void this.nativeDevice.clearIncomingCall(value.callId).catch(() => undefined);
    }
  }

  private ownedElsewhere(call: CallSession): boolean {
    const userId = this.currentUserId();
    const owner = userId ? call.participantSessions?.[userId] : undefined;
    return Boolean(owner && (owner.deviceId !== this.currentDeviceId() ||
      (owner.clientSessionId && owner.clientSessionId !== this.callSignalSessionId)));
  }

  private invitationClosed(callId: string): boolean {
    return this.dismissedCallIds.has(callId) || this.history().some(item => item.id === callId && isTerminalCall(item));
  }

  private rememberDismissal(callId: string): void {
    this.dismissedCallIds.add(callId);
    if (this.dismissedCallIds.size > 200) {
      this.dismissedCallIds.delete(this.dismissedCallIds.values().next().value!);
    }
  }

  private dismissCallLocally(call: CallSession): void {
    this.rememberDismissal(call.id);
    if (this.activeCall()?.id === call.id) { this.cleanup({ remember: false }); }
    this.addHistory({ ...call, status: 'Active' });
  }

  private async claimCall(call: CallSession, onClaimed?: (claimed: CallSession) => void): Promise<boolean> {
    const scope = this.callAccountScope();
    const generation = this.callGeneration;
    const previousCallId = this.activeCall()?.id;
    const isCurrent = () => this.callAccountScope() === scope && generation === this.callGeneration
      && this.activeCall()?.id === previousCallId;
    try {
      const claimed = await firstValueFrom(this.api.post<CallSession>(`/calls/${encodeURIComponent(call.id)}/claim`, {
        clientSessionId: this.callSignalSessionId,
        supportsEncryptedRelay: !!this.groupCrypto.supported?.(),
      }));
      if (!isCurrent()) return false;
      onClaimed?.(claimed);
      if (this.activeCall()?.id === call.id) {
        this.activeCall.set({ ...call, ...claimed });
      }
      this.resumableCall.set(null);
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      if ((error as { status?: number }).status === 409) {
        this.dismissCallLocally(call);
        const code = (error as { error?: { code?: string } }).error?.code;
        if (code === 'call_ended') {
          this.forgetGroupRoom(call);
          this.error.set('Esta llamada ya finalizó.');
          return false;
        }
        this.resumableCall.set(call);
        this.error.set('Esta llamada está abierta en otra sesión. Puedes continuar aquí si quieres trasladarla.');
        return false;
      }
      throw error;
    }
  }

  /** Deliberate user action; ordinary answer claims never take over another tab. */
  async resumeHere(): Promise<void> {
    const candidate = this.resumableCall();
    if (!candidate || this.activeCall() || this.callActionInFlight) { return; }
    this.callActionInFlight = true;
    const scope = this.callAccountScope(), generation = this.callGeneration;
    const isCurrent = () => this.callAccountScope() === scope && this.callGeneration === generation;
    try {
      const resumed = await firstValueFrom(this.api.post<CallSession>(`/calls/${encodeURIComponent(candidate.id)}/resume`, {
        clientSessionId: this.callSignalSessionId,
        supportsEncryptedRelay: !!this.groupCrypto.supported?.(),
      }));
      if (!isCurrent()) return;
      if (isTerminalCall(resumed)) {
        this.resumableCall.set(null);
        this.error.set('La llamada ya finalizó.');
        return;
      }
      this.dismissedCallIds.delete(resumed.id);
      this.resumableCall.set(null);
      this.activeCall.set(resumed);
      this.setConnectingPhase();
      this.error.set('');
      await this.openCallView();
      if (!isCurrent()) return;
      await this.retryConnection();
    } catch (error) {
      if (!isCurrent()) return;
      this.error.set((error as { status?: number }).status === 409
        ? 'La llamada ya finalizó.' : 'No se pudo trasladar la llamada. Vuelve a intentar.');
    } finally {
      if (isCurrent()) this.callActionInFlight = false;
    }
  }

  /** Push routing adopts the exact saved account before dispatching this action. */
  handleNotificationCallAction(event: NativeCallActionEvent): Promise<void> {
    return this.handleNativeCallAction(event);
  }

  private async handleNativeCallAction(event: NativeCallActionEvent): Promise<void> {
    const action = event.action;
    const callId = event.callId || '';
    if (!action || !callId) {
      return;
    }
    if (!this.auth.session()) await this.auth.ensureSessionRestored?.();
    const session = this.auth.session();
    if (!session || (event.recipientUserId && event.recipientUserId !== session.user.id) ||
        (event.recipientDeviceId && event.recipientDeviceId !== session.device.id)) return;
    const scope = this.callAccountScope();
    const generation = this.callGeneration;
    const isCurrent = () => this.callAccountScope() === scope && generation === this.callGeneration;
    await this.nativeDevice.clearIncomingCall(callId).catch(() => undefined);
    if (!isCurrent() || this.invitationClosed(callId)) return;
    if (action === 'open') {
      await this.openCallView();
      if (!isCurrent()) return;
      if (this.activeCall()) {
        if (this.activeCall()?.id === callId && this.phase() === 'ringing' && event.showQuickReplies) this.quickRepliesOpen.set(true);
        return;
      }
      const call = await firstValueFrom(this.api.get<CallSession>(`/calls/${encodeURIComponent(callId)}`)).catch(() => null);
      if (!isCurrent() || this.activeCall() || !call || call.id !== callId || this.invitationClosed(callId) || call.initiatorUserId === session.user.id
        || !call.participantUserIds?.includes(session.user.id) || isTerminalCall(call)) return;
      if (this.ownedElsewhere(call)) {
        this.dismissCallLocally(call);
        this.resumableCall.set(call);
      } else await this.receiveIncoming(call);
      if (this.activeCall()?.id === callId && this.phase() === 'ringing' && event.showQuickReplies) this.quickRepliesOpen.set(true);
      return;
    }
    if (action === 'answer') {
      await this.openCallView();
      if (!isCurrent()) return;
      if (this.activeCall()?.id === callId) {
        await this.accept();
        return;
      }
      await this.rejoin(callId, true).catch((error) => {
        if (isCurrent()) this.error.set(error instanceof Error ? error.message : 'No se pudo contestar la llamada.');
      });
      return;
    }
    if (action === 'reject') {
      if (this.activeCall()?.id === callId) {
        await this.decline();
        return;
      }
      await this.rejectIncomingCallById(callId);
    }
  }

  private persistCallRecoveryHint(userId: string, callId: string): void {
    try {
      localStorage.setItem(CALL_RECOVERY_HINT_KEY, JSON.stringify({ userId, callId }));
    } catch {
      // Call recovery is a convenience; the live session remains authoritative.
    }
  }

  /** The recipient explicitly allows camera capture for a direct-call video request. */
  async acceptVideoUpgrade(): Promise<void> {
    const call = this.activeCall();
    if (!call || this.isGroupCall(call) || !this.mediaUpgradeRequested() || this.mediaUpgradeInFlight()) return;
    const generation = this.mediaGeneration;
    const requestId = this.incomingVideoRequestId;
    this.mediaUpgradeInFlight.set(true);
    this.error.set('');
    this.mediaUpgradeNotice.set('');
    try {
      if (this.isDirectRelay(call)) {
        if (!this.liveKitRoom) throw new Error('Esperando la conexión cifrada.');
        await this.setLiveKitCameraEnabled(this.liveKitRoom, true, call.id);
        this.syncLiveKitLocalTracks();
      } else {
        await this.restoreDirectMediaTrack('video', false);
      }
      if (generation !== this.mediaGeneration || this.activeCall()?.id !== call.id || this.isGroupCall(this.activeCall())) return;
      this.cameraOff.set(false);
      this.localStream()?.getVideoTracks().forEach((track) => { track.enabled = true; });
      await this.renegotiateDirectPeers();
      if (generation !== this.mediaGeneration || this.activeCall()?.id !== call.id) return;
      this.mediaUpgradeRequested.set(false);
      this.incomingVideoRequestId = '';
      this.broadcastControl('media-mode', { type: 'Video', video: true, action: 'accepted', requestId });
      this.broadcastControl('camera', 'on');
    } catch (error) {
      if (generation === this.mediaGeneration && this.activeCall()?.id === call.id && !this.isGroupCall(this.activeCall())) {
        if (this.isDirectRelay(call) && this.liveKitRoom) {
          await this.setLiveKitCameraEnabled(this.liveKitRoom, false, call.id).catch(() => undefined);
          this.syncLiveKitLocalTracks();
        } else await this.removeDirectVideoTrack();
        if (generation !== this.mediaGeneration || this.activeCall()?.id !== call.id) return;
        this.cameraOff.set(true);
        this.error.set(this.videoUpgradeError(error));
      }
    } finally {
      if (generation === this.mediaGeneration && this.activeCall()?.id === call.id) this.mediaUpgradeInFlight.set(false);
    }
  }

  private videoUpgradeError(error: unknown): string {
    const name = (error as { name?: string } | null)?.name;
    console.warn('Nivra: no se pudo actualizar el video', {
      name: name ?? 'Error',
      ...(error instanceof Error || error instanceof DOMException ? { message: error.message } : {}),
    });
    return cameraFailureMessage(error);
  }

  /** Dismiss the request without ending the voice call or exposing our camera. */
  declineVideoUpgrade(): void {
    const call = this.activeCall();
    if (!call || !this.mediaUpgradeRequested() || this.mediaUpgradeInFlight() || this.isGroupCall(call)) return;
    this.mediaUpgradeRequested.set(false);
    this.cameraOff.set(true);
    this.broadcastControl('media-mode', { type: 'Video', video: true, action: 'declined', requestId: this.incomingVideoRequestId });
    this.incomingVideoRequestId = '';
  }

  private beginAwaitingVideoResponse(callId: string, requestId: string): void {
    this.finishAwaitingVideoResponse();
    this.outgoingVideoRequestId = requestId;
    this.mediaUpgradeAwaitingPeer.set(true);
    this.mediaUpgradeNotice.set('');
    this.mediaUpgradeAwaitTimer = window.setTimeout(() => {
      if (this.activeCall()?.id !== callId || this.outgoingVideoRequestId !== requestId) return;
      this.finishAwaitingVideoResponse(true);
      this.mediaUpgradeNotice.set('El contacto aún no ha activado su cámara. Puedes seguir conversando por audio.');
    }, VIDEO_UPGRADE_RESPONSE_TIMEOUT_MS);
  }

  private finishAwaitingVideoResponse(preserveRequestId = false): void {
    if (this.mediaUpgradeAwaitTimer !== null) window.clearTimeout(this.mediaUpgradeAwaitTimer);
    this.mediaUpgradeAwaitTimer = null;
    if (!preserveRequestId) this.outgoingVideoRequestId = '';
    this.mediaUpgradeAwaitingPeer.set(false);
  }

  private async restoreCallRecoveryHint(userId: string): Promise<void> {
    const scope = this.callAccountScope();
    if (this.auth.session()?.user.id !== userId) return;
    if (this.activeCall() || this.resumableCall() || this.recoveryLookupInFlight) return;
    let hint: { userId?: string; callId?: string } | null = null;
    try {
      hint = JSON.parse(localStorage.getItem(CALL_RECOVERY_HINT_KEY) || 'null');
      if (!hint?.callId || hint.userId !== userId) {
        if (hint) localStorage.removeItem(CALL_RECOVERY_HINT_KEY);
        return;
      }
    } catch { return; }
    const lookup = JSON.stringify([scope, hint.callId]);
    this.recoveryLookupInFlight = lookup;
    try {
      const call = await firstValueFrom(this.api.get<CallSession>(`/calls/${encodeURIComponent(hint.callId)}`));
      if (this.callAccountScope() !== scope || this.activeCall() || this.resumableCall()) return;
      if (isTerminalCall(call) || this.history().some(entry => entry.id === call.id && isTerminalCall(entry))) {
        localStorage.removeItem(CALL_RECOVERY_HINT_KEY);
      } else {
        // User initiated: never take a live call away from another tab or device.
        this.resumableCall.set(call);
      }
    } catch {
      // Keep the hint through temporary network/offline failures.
    } finally {
      if (this.recoveryLookupInFlight === lookup) this.recoveryLookupInFlight = '';
    }
  }

  private async rejectIncomingCallById(callId: string): Promise<void> {
    const session = this.auth.session();
    const scope = this.callAccountScope();
    const generation = this.callGeneration;
    if (!session || this.callActionInFlight) return;
    const call = await firstValueFrom(this.api.get<CallSession>(`/calls/${encodeURIComponent(callId)}`)).catch(() => null);
    if (this.callAccountScope() !== scope || this.callGeneration !== generation || this.callActionInFlight) return;
    if (!call || call.id !== callId || this.invitationClosed(callId) || this.ownedElsewhere(call) ||
      call.initiatorUserId === session.user.id || !call.participantUserIds?.includes(session.user.id) || isTerminalCall(call) ||
      (!this.isGroupCall(call) && call.status !== 'Ringing')) {
      return;
    }
    if (this.activeCall()) {
      if (this.activeCall()?.id === callId && this.phase() === 'ringing') await this.decline();
      return;
    }
    if (this.discardExpiredInvitation(call)) return;
    const normalized = this.withGroupRoomMetadata(call, call.conversationId ?? call.groupId ?? null, this.isGroupCall(call));
    this.activeCall.set(normalized);
    this.phase.set('ringing');
    await this.decline();
  }

  private prepareMedia(withVideo: boolean): Promise<MediaStream> {
    const pending = this.mediaPreparation;
    if (pending?.generation === this.mediaGeneration && pending.scope === this.callAccountScope() && (pending.withVideo || !withVideo)) {
      // Claim updates and an early SDP offer can arrive while permissions are
      // open. They must share one capture instead of reopening the camera.
      return pending.promise;
    }
    this.stopLocalMedia();
    const generation = this.mediaGeneration;
    const scope = this.callAccountScope();
    const promise = this.capturePreparedMedia(withVideo, generation, scope);
    this.mediaPreparation = { generation, withVideo, scope, promise };
    void promise.finally(() => {
      if (this.mediaPreparation?.promise === promise) this.mediaPreparation = null;
    }).catch(() => undefined);
    return promise;
  }

  private async capturePreparedMedia(withVideo: boolean, generation: number, scope = this.callAccountScope()): Promise<MediaStream> {
    this.muted.set(false);
    this.cameraOff.set(true);
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Este navegador no expone microfono/camara.');
    }
    let stream: MediaStream;
    let cameraFailure: { error: unknown } | null = null;
    try {
      stream = await captureCallMedia(constraints => navigator.mediaDevices.getUserMedia(constraints), {
        audio: CALL_AUDIO_CONSTRAINTS,
        video: withVideo ? CALL_CAMERA_PREFERENCES : false,
      }, () => generation === this.mediaGeneration);
    } catch (error) {
      if (generation !== this.mediaGeneration) throw new Error('La llamada se cerró antes de activar el dispositivo.');
      if (!withVideo) {
        throw new Error('Permite el microfono para la llamada.');
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: CALL_AUDIO_CONSTRAINTS, video: false });
        cameraFailure = { error };
      } catch {
        throw new Error('Permite camara y microfono para la videollamada.');
      }
    }
    if (generation !== this.mediaGeneration || scope !== this.callAccountScope()) {
      stream.getTracks().forEach((track) => track.stop());
      throw new Error('La llamada se cerró antes de activar el micrófono.');
    }
    if (cameraFailure) {
      this.cameraOff.set(true);
      this.error.set(this.videoUpgradeError(cameraFailure.error));
    }
    this.prepareLocalTracks(stream);
    this.localStream.set(stream);
    // Publish the capture and its UI state together after the asynchronous
    // permission grant. A claim notification cannot leave a live camera hidden.
    this.cameraOff.set(!stream.getVideoTracks().some(track => track.readyState === 'live' && track.enabled));
    this.muted.set(!stream.getAudioTracks().some(track => track.readyState === 'live' && track.enabled));
    return stream;
  }

  // A radio handover can interrupt either setup read after endpoint failover.
  // Re-resolve the endpoint once, inside the original deadline, and only if
  // the same session still owns the operation. Never retry a claim or denial.
  private readCallSetup<T>(path: string, canRetry: () => boolean): Promise<T> {
    let attempted = false;
    return firstValueFrom(defer(() => {
      if (attempted && (navigator.onLine === false || !canRetry())) {
        return throwError(() => new Error('La conexión o la llamada cambió.'));
      }
      attempted = true;
      return this.api.get<T>(path);
    }).pipe(
      retry({ count: 1, delay: error => navigator.onLine !== false && [0, 408, 502, 503, 504].includes(error?.status)
        ? timer(750) : throwError(() => error) }),
      timeout(CALL_READ_BUDGET_MS),
    ));
  }

  private loadIceConfiguration(force = false): Promise<void> {
    const scope = this.callAccountScope();
    if (this.iceConfigScope === scope && this.iceConfigInFlight && this.iceConfigPromise) return this.iceConfigPromise;
    if (this.iceConfigScope !== scope || force || (this.iceConfigLoadedAt && Date.now() - this.iceConfigLoadedAt >= ICE_CONFIG_MAX_AGE_MS)) {
      this.iceConfigPromise = null;
    }
    if (this.iceConfigPromise) return this.iceConfigPromise;
    this.iceConfigScope = scope;
    this.iceConfigInFlight = true;
    const generation = this.callGeneration;
    const operation = this.readCallSetup<WebRtcIceConfigResponse>('/calls/ice-config',
      () => this.callAccountScope() === scope && generation === this.callGeneration)
      .then((response) => {
        if (this.callAccountScope() !== scope || this.iceConfigPromise !== operation) return;
        if (typeof response?.relayOnly !== 'boolean') throw new Error('No se pudo verificar la conexión de la llamada.');
        const servers = (response?.iceServers ?? [])
          .map((server): RTCIceServer | null => {
            const urls = (Array.isArray(server.urls) ? server.urls : [server.urls])
              .map((url) => String(url || '').trim())
              .filter((url) => /^(stuns?|turns?):/i.test(url));
            if (!urls.length) {
              return null;
            }
            return {
              urls,
              ...(server.username ? { username: server.username } : {}),
              ...(server.credential ? { credential: server.credential } : {}),
            };
          })
          .filter((server): server is RTCIceServer => Boolean(server));
        const hasRelay = servers.some(server => server.username && server.credential &&
          (Array.isArray(server.urls) ? server.urls : [server.urls]).some(url => /^turns?:/i.test(url)));
        if (response.relayOnly && !hasRelay) throw new Error('La conexión privada de llamadas todavía no está disponible.');
        this.iceServers = servers.length ? servers : DEFAULT_ICE_SERVERS;
        this.iceTransportPolicy = response.relayOnly ? 'relay' : 'all';
        this.iceConfigLoadedAt = Date.now();
      })
      .catch((error) => {
        if (this.callAccountScope() !== scope || this.iceConfigPromise !== operation) return;
        this.iceConfigLoadedAt = 0;
        throw new Error(error?.error?.message || 'No se pudo verificar la conexión de la llamada. Comprueba tu conexión y reintenta.');
      }).finally(() => {
        if (this.iceConfigPromise === operation) { this.iceConfigInFlight = false; if (!this.iceConfigLoadedAt) this.iceConfigPromise = null; }
      });
    this.iceConfigPromise = operation;
    return this.iceConfigPromise;
  }

  private async handleCallSignal(signal: CallSignalEvent): Promise<void> {
    // The live channel and recovery poll may deliver the same packet together.
    // Only commit its ID after successful handling so a transient failure can retry.
    const id = this.callSignalId(signal);
    if (!id) return this.applyCallSignal(signal);
    const key = JSON.stringify([this.callAccountScope(), this.callGeneration, signal.callId, id]);
    const active = this.applyingSignals.get(key);
    if (active) return active;
    const work = this.applyCallSignal(signal);
    this.applyingSignals.set(key, work);
    try { await work; }
    finally { if (this.applyingSignals.get(key) === work) this.applyingSignals.delete(key); }
  }

  private async applyCallSignal(signal: CallSignalEvent): Promise<void> {
    const scope = this.callAccountScope();
    const generation = this.callGeneration;
    const isCurrent = () => this.callAccountScope() === scope && generation === this.callGeneration;
    if ((signal.targetDeviceId && signal.targetDeviceId !== this.currentDeviceId()) ||
        (signal.targetClientSessionId && signal.targetClientSessionId !== this.callSignalSessionId)) { return; }
    if (this.dismissedCallIds.has(signal.callId)) { return; }
    const expectedSender = this.activeCall()?.participantSessions?.[signal.fromUserId];
    if (signal.fromClientSessionId && expectedSender && expectedSender.clientSessionId !== signal.fromClientSessionId) {
      // A late SDP packet from the previous owner must not rebuild its peer.
      const latest = await firstValueFrom(this.api.get<CallSession>(`/calls/${encodeURIComponent(signal.callId)}`)).catch(() => null);
      if (!isCurrent()) return;
      if (!latest || latest.participantSessions?.[signal.fromUserId]?.clientSessionId !== signal.fromClientSessionId) { return; }
      await this.applyActiveCallUpdate(latest);
      if (!isCurrent()) return;
    }
    const call = this.activeCall();
    const signalType = (signal.signalType || '').toLowerCase();
    if (!signal.callId || !call || signal.callId !== call.id) {
      if (signal.callId) {
        const signalId = this.callSignalId(signal);
        if (!signalId || !this.pendingSignals.some((pending) => this.callSignalId(pending) === signalId)) {
          this.pendingSignals.push(signal);
        }
      }
      return;
    }
    const signalId = this.callSignalId(signal);
    if (signalId && this.processedSignalIds.has(signalId)) {
      return;
    }
    if (!this.otherParticipantIds(call).includes(signal.fromUserId)) return;
    const senderCurrent = () => {
      const latest = this.activeCall();
      const owner = latest?.participantSessions?.[signal.fromUserId];
      return isCurrent() && !!latest && latest.id === call.id &&
        this.otherParticipantIds(latest).includes(signal.fromUserId) &&
        (!signal.fromClientSessionId || !owner || signal.fromClientSessionId === owner.clientSessionId);
    };
    if (this.groupCrypto.isMediaKeySignal(signalType)) {
      const localOwner = call.participantSessions?.[this.currentUserId() ?? ''];
      if (this.phase() === 'ringing' || localOwner?.deviceId !== this.currentDeviceId() ||
          localOwner?.clientSessionId !== this.callSignalSessionId) return;
      const directory = await this.directoryForUser(signal.fromUserId, signal.fromDeviceId ?? undefined);
      if (!senderCurrent()) return;
      const payload = await decodeAuthenticatedMediaKeySignal(signal, directory, this.auth.session(), this.crypto);
      if (payload !== null && senderCurrent()) {
        await this.groupCrypto.handleSignal(this.activeCall()!, signal.fromUserId, signalType, payload);
        if (signalId && senderCurrent()) this.rememberProcessedSignal(signalId);
      }
      return;
    }
    // Do not mark SDP/ICE/accepted as processed while it is only queued. It
    // must still be consumed once this session has won the answer claim.
    if (this.phase() === 'ringing' && ['accepted', 'offer', 'answer', 'ice'].includes(signalType)) {
      if (!signalId || !this.pendingSignals.some((pending) => this.callSignalId(pending) === signalId)) {
        this.pendingSignals.push(signal);
      }
      return;
    }
    if (DIRECT_SIGNAL_TYPES.has(signalType)) {
      if (signalType === 'accepted' && !this.usesRoomTransport(call)) {
        await this.handleAcceptedCallPeer(call, signal.fromUserId);
      } else if (!this.usesRoomTransport(call) && this.phase() !== 'ringing') {
        if (signalType === 'ice-restart-request' || signalType === 'renegotiate-request') {
          if (this.shouldCreateOfferTo(signal.fromUserId)) {
            await this.loadIceConfiguration();
            if (!senderCurrent() || this.usesRoomTransport(this.activeCall())) return;
            if (signalType === 'ice-restart-request') {
              await this.restartIceForPeer(signal.fromUserId, true);
            } else {
              const connection = this.ensurePeerConnection(signal.fromUserId);
              if (connection) this.queuePeerNegotiation(signal.fromUserId, connection);
            }
          }
        } else {
          await this.handleWebRtcSignal(signal);
        }
      }
      if (signalId && senderCurrent()) this.rememberProcessedSignal(signalId);
      return;
    }
    if (signalId) { this.rememberProcessedSignal(signalId); }

    if (signalType === 'declined' || signalType === 'busy') {
      if (this.isGroupCall(call) || call.participantUserIds.length > 2) {
        this.updateRemoteCallState(signal.fromUserId, signalType, true);
        this.closePeerConnectionForUser(signal.fromUserId);
        return;
      }
      this.phase.set(signalType === 'busy' ? 'failed' : 'rejected');
      this.cleanup({ historyStatus: signalType === 'busy' ? 'Busy' : 'Rejected' });
      this.showCallResult({call,kind:signalType === 'busy' ? 'busy' : 'rejected',incoming:false});
      return;
    }

    if (signalType === 'left') {
      this.updateRemoteCallState(signal.fromUserId, 'left', true);
      this.closePeerConnectionForUser(signal.fromUserId);
      return;
    }

    if (signalType === 'media-mode') {
      if (this.isGroupCall(call) || !['connecting', 'connected'].includes(this.phase()) ||
          !this.otherParticipantIds(call).includes(signal.fromUserId)) return;
      const generation = this.mediaGeneration;
      const decoded = await this.decodeCallSignalPayload(signal);
      if (generation !== this.mediaGeneration || this.activeCall()?.id !== call.id) return;
      const payload = decoded?.payload as { type?: string; video?: boolean; action?: string; requestId?: string } | undefined;
      if (payload?.type === 'Video' || payload?.video === true) {
        if (payload.action === 'accepted' || payload.action === 'declined') {
          if (payload.requestId && payload.requestId !== this.outgoingVideoRequestId) return;
          this.finishAwaitingVideoResponse();
          this.mediaUpgradeNotice.set(payload.action === 'declined'
            ? 'El contacto prefiere continuar por audio.' : '');
          this.updateRemoteCallState(signal.fromUserId, 'camera', payload.action === 'declined' ? 'off' : 'on');
          return;
        }
        if (payload.action && payload.action !== 'request') return;
        await this.applyActiveCallUpdate({ ...call, type: 'Video' });
        if (this.activeCall()?.id !== call.id || this.isGroupCall(this.activeCall())) return;
        const localVideo = this.localStream()?.getVideoTracks()
          .some((track) => track.readyState === 'live' && track.enabled);
        if (localVideo) {
          this.mediaUpgradeRequested.set(false);
          this.incomingVideoRequestId = '';
          this.broadcastControl('media-mode', { type: 'Video', video: true, action: 'accepted', requestId: payload.requestId });
          this.broadcastControl('camera', 'on');
        } else {
          this.incomingVideoRequestId = payload.requestId ?? '';
          this.mediaUpgradeNotice.set('');
          this.mediaUpgradeRequested.set(true);
        }
      }
      return;
    }

    if (signalType === 'muted' || signalType === 'camera' || signalType === 'screen') {
      const decoded = await this.decodeCallSignalPayload(signal);
      if (isCurrent() && this.activeCall()?.id === call.id && decoded) {
        this.updateRemoteCallState(signal.fromUserId, signalType, decoded.payload);
      }
    }
  }

  private async establishCallPeers(onlyUserId: string | null = null, createOffers = true): Promise<void> {
    const call = this.activeCall();
    if (!call || !this.localStream()) {
      return;
    }
    const isCurrent = this.currentCallGuard(call);
    for (const userId of this.otherParticipantIds(call).filter((id) => !onlyUserId || id === onlyUserId)) {
      if (!isCurrent() || this.usesRoomTransport(this.activeCall())) return;
      this.ensurePeerConnection(userId);
      if (createOffers && this.shouldCreateOfferTo(userId)) {
        await this.createAndSendOffer(userId);
      }
    }
  }

  private async establishAcceptedCallPeer(userId: string): Promise<void> {
    const call = this.activeCall();
    if (!call) return;
    const isCurrent = this.currentCallGuard(call);
    const peer = this.peers.get(userId);
    if (this.shouldCreateOfferTo(userId) && peer?.connection && !peer.acceptanceHandled && !peer.connection.remoteDescription) {
      this.closePeerConnectionForUser(userId);
    }
    await this.establishCallPeers(userId);
    if (!isCurrent() || this.usesRoomTransport(this.activeCall())) return;
    const accepted = this.peers.get(userId);
    if (accepted) accepted.acceptanceHandled = true;
  }

  private handleAcceptedCallPeer(call: CallSession, userId: string): Promise<void> {
    const sameCall = this.currentCallGuard(call);
    const source = call.participantSessions?.[userId];
    const isCurrent = () => {
      const current = this.activeCall();
      const session = current?.participantSessions?.[userId];
      return sameCall() && !this.usesRoomTransport(current) && (!source ||
        (source.deviceId === session?.deviceId && source.clientSessionId === session?.clientSessionId));
    };
    if (!isCurrent()) return Promise.resolve();
    const peer = this.peers.get(userId);
    if (peer && this.peerConnectionLooksConnected(peer.connection)) {
      this.reconcileHealthyConnection(call);
      return Promise.resolve();
    }
    const key = JSON.stringify([this.callAccountScope(), this.callGeneration, call.id, userId]);
    const pending = this.acceptedPeerInFlight.get(key);
    if (pending) return pending;
    const operation = (async () => {
      this.setConnectingPhase();
      this.clearRingTimeout();
      await this.loadIceConfiguration();
      if (!isCurrent()) return;
      if (!this.localStream()) await this.prepareMedia(call.type === 'Video');
      if (!isCurrent()) return;
      if (this.reconcileHealthyConnection(call)) return;
      await this.establishAcceptedCallPeer(userId);
      if (isCurrent()) this.scheduleConnectedUiReconcile(call.id);
    })().catch(error => {
      if (!isCurrent() || this.reconcileHealthyConnection(call)) return;
      this.phase.set('failed');
      this.error.set(error instanceof Error ? error.message : 'No se pudo preparar la llamada. Vuelve a intentar.');
    }).finally(() => {
      if (this.acceptedPeerInFlight.get(key) === operation) this.acceptedPeerInFlight.delete(key);
    });
    this.acceptedPeerInFlight.set(key, operation);
    return operation;
  }

  private ensurePeerConnection(userId: string): RTCPeerConnection | null {
    if (!window.RTCPeerConnection) {
      this.error.set('Este navegador no soporta WebRTC.');
      return null;
    }
    const existing = this.peers.get(userId);
    if (existing?.connection) {
      return existing.connection;
    }

    const connection = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceTransportPolicy: this.iceTransportPolicy,
      iceCandidatePoolSize: 4,
    });
    const call = this.activeCall();
    const callCurrent = call ? this.currentCallGuard(call) : () => false;
    const peerCurrent = () => callCurrent() && !this.usesRoomTransport(this.activeCall()) && this.peers.get(userId)?.connection === connection;
    this.scheduleDirectRelay();
    this.peers.set(userId, {
      connection,
      pendingIce: [],
      iceRestartAttempts: 0,
      disconnectTimer: null,
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      negotiationQueued: false,
    });
    this.attachLocalTracks(connection);
    const gameCall = this.activeCall();
    if (gameCall) this.games.configure(gameCall, this.currentUserId() ?? '');
    this.games.transport.attachDirect(userId, connection, this.shouldCreateOfferTo(userId));

    connection.onicecandidate = (event) => {
      if (!peerCurrent()) return;
      if (event.candidate) {
        const call = this.activeCall();
        if (call) {
          void this.sendCallSignal(call, userId, 'ice', { candidate: event.candidate.toJSON() }).catch(() => undefined);
        }
      }
    };
    connection.onicecandidateerror = (event) => {
      if (!peerCurrent()) return;
      const error = event as RTCPeerConnectionIceErrorEvent;
      this.updateRemoteCallState(userId, 'iceError', {
        code: error.errorCode,
        text: error.errorText,
        url: error.url,
      });
    };
    connection.onsignalingstatechange = () => {
      if (!peerCurrent()) return;
      if (connection.signalingState === 'stable') this.publishRemoteStreamIfConnected(userId, connection);
      const peer = this.peers.get(userId);
      if (connection.signalingState === 'stable' && peer?.negotiationPending) {
        this.queuePeerNegotiation(userId, connection);
      }
    };
    connection.onnegotiationneeded = () => {
      if (!peerCurrent()) return;
      this.queuePeerNegotiation(userId, connection);
    };
    connection.ontrack = (event) => {
      if (!peerCurrent()) return;
      const stream = this.pendingRemoteStreams.get(userId) || this.remoteStreams()[userId] || new MediaStream();
      const incomingTracks = [event.track, ...(event.streams ?? []).flatMap(incoming => incoming.getTracks())];
      for (const track of incomingTracks) {
        if (!stream.getTracks().some((item) => item.id === track.id)) {
          stream.addTrack(track);
        }
      }
      this.pendingRemoteStreams.set(userId, stream);
      event.track.onunmute = () => { if (peerCurrent()) this.publishRemoteStreamIfConnected(userId, connection); };
      event.track.onended = () => {
        if (!peerCurrent()) return;
        stream.removeTrack(event.track);
        if (!this.streamHasLiveTracks(stream)) {
          this.removeRemoteStream(userId);
        } else {
          this.publishRemoteStreamIfConnected(userId, connection);
        }
      };
      this.publishRemoteStreamIfConnected(userId, connection);
    };
    connection.onconnectionstatechange = () => {
      if (!peerCurrent()) return;
      if (connection.connectionState === 'connected' && this.peerConnectionLooksConnected(connection)) {
        this.resetPeerRecovery(userId);
        void this.tuneOutgoingSenders(connection);
        this.setConnectedPhase();
        this.publishRemoteStreamIfConnected(userId, connection);
      }
      if (connection.connectionState === 'failed') {
        void this.restartIceForPeer(userId);
      }
      if (connection.connectionState === 'disconnected') {
        this.schedulePeerDisconnectRecovery(userId, connection);
      }
      if (connection.connectionState === 'closed') {
        this.removeRemoteStream(userId);
      }
    };
    connection.oniceconnectionstatechange = () => {
      if (!peerCurrent()) return;
      this.handlePeerIceState(userId, connection);
    };

    return connection;
  }

  private shouldCreateOfferTo(userId: string): boolean {
    const currentUserId = this.currentUserId();
    return Boolean(currentUserId && String(currentUserId) < String(userId));
  }

  private async createAndSendOffer(userId: string, iceRestart = false): Promise<void> {
    const call = this.activeCall();
    const connection = this.ensurePeerConnection(userId);
    const peer = this.peers.get(userId);
    if (!call || !connection || !peer || connection.signalingState !== 'stable' || peer.makingOffer ||
        (peer.iceRestartInFlight && !iceRestart)) {
      return;
    }
    const callCurrent = this.currentCallGuard(call);
    const isCurrent = () => callCurrent() && !this.usesRoomTransport(this.activeCall()) && this.peers.get(userId) === peer;
    peer.makingOffer = true;
    try {
      // Unified Plan uses transceiver directions. The legacy
      // offerToReceiveVideo:false option changes a newly added camera's
      // sendrecv transceiver to sendonly while the server still says Voice.
      // Never downgrade that receiver during a voice-to-video upgrade.
      if (call.type === 'Video' && !this.transceiverForKind(connection, 'video')) {
        connection.addTransceiver('video', { direction: 'recvonly' });
      }
      const offer = await connection.createOffer({
        iceRestart,
      });
      if (!isCurrent() || connection.signalingState !== 'stable') {
        return;
      }
      await connection.setLocalDescription(offer);
      if (!isCurrent()) return;
      await this.sendCallSignal(call, userId, 'offer', { description: connection.localDescription });
    } finally {
      peer.makingOffer = false;
    }
  }

  private queuePeerNegotiation(userId: string, connection: RTCPeerConnection): void {
    const peer = this.peers.get(userId);
    if (!peer || connection.connectionState === 'closed') { return; }
    peer.negotiationPending = true;
    if (peer.negotiationQueued) { return; }
    peer.negotiationQueued = true;
    queueMicrotask(() => {
      void (async () => {
        try {
          const call = this.activeCall();
          const currentPeer = this.peers.get(userId);
          if (
            !call ||
            !currentPeer ||
            currentPeer.connection !== connection ||
            this.usesRoomTransport(call) ||
            this.phase() === 'ringing'
          ) {
            return;
          }
          if (connection.signalingState !== 'stable' || currentPeer.makingOffer || currentPeer.iceRestartInFlight) {
            return;
          }
          currentPeer.negotiationPending = false;
          if (this.shouldCreateOfferTo(userId)) {
            await this.createAndSendOffer(userId);
          } else {
            await this.sendCallSignal(call, userId, 'renegotiate-request', {});
          }
        } catch {
          if (this.peers.get(userId)?.connection === connection) {
            this.error.set('No se pudo actualizar el video de la llamada. Intenta activar la cámara nuevamente.');
          }
        } finally {
          const currentPeer = this.peers.get(userId);
          if (currentPeer?.connection === connection) {
            currentPeer.negotiationQueued = false;
            if (currentPeer.negotiationPending && connection.signalingState === 'stable' && !currentPeer.makingOffer &&
                !currentPeer.iceRestartInFlight && this.activeCall() && this.phase() !== 'ringing' && !this.usesRoomTransport(this.activeCall())) {
              this.queuePeerNegotiation(userId, connection);
            }
          }
        }
      })();
    });
  }

  private async renegotiateDirectPeers(): Promise<void> {
    const call = this.activeCall();
    if (!call || this.usesRoomTransport(call)) {
      return;
    }
    for (const userId of this.otherParticipantIds(call)) {
      const peer = this.peers.get(userId);
      if (!peer || peer.connection.connectionState === 'closed') { continue; }
      if (peer.negotiationQueued || peer.iceRestartInFlight || peer.connection.signalingState !== 'stable') {
        this.queuePeerNegotiation(userId, peer.connection);
        continue;
      }
      peer.negotiationQueued = true;
      try {
        // Keep the same offer owner for upgrades. Camera controls from both
        // ends may overlap; making both ends offer creates avoidable glare.
        if (this.shouldCreateOfferTo(userId) && peer.connection.signalingState === 'stable') {
          await this.createAndSendOffer(userId).catch(() => undefined);
        } else {
          await this.sendCallSignal(call, userId, 'renegotiate-request', {}).catch(() => undefined);
        }
      } finally {
        const currentPeer = this.peers.get(userId);
        if (currentPeer === peer) {
          currentPeer.negotiationQueued = false;
          if (peer.negotiationPending) this.queuePeerNegotiation(userId, peer.connection);
        }
      }
    }
  }

  private handlePeerIceState(userId: string, connection: RTCPeerConnection): void {
    if (this.peers.get(userId)?.connection !== connection) return;
    const state = connection.iceConnectionState;
    if ((state === 'connected' || state === 'completed') && this.peerConnectionLooksConnected(connection)) {
      this.resetPeerRecovery(userId);
      this.publishRemoteStreamIfConnected(userId, connection);
      return;
    }
    if (state === 'disconnected') {
      this.schedulePeerDisconnectRecovery(userId, connection);
      return;
    }
    if (state === 'failed') {
      void this.restartIceForPeer(userId);
    }
    if (state === 'closed') {
      this.removeRemoteStream(userId);
    }
  }

  private schedulePeerDisconnectRecovery(userId: string, connection: RTCPeerConnection): void {
    const peer = this.peers.get(userId);
    if (!peer || peer.connection !== connection || peer.disconnectTimer !== null) return;
    const call = this.activeCall();
    if (call && this.hadDirectConnection && this.canRequestRelay(call)) {
      // Browsers fire both connection and ICE disconnect events. A second
      // timer here would roll back the restart offer just before its deadline.
      if (this.relayTimer === null) void this.restartIceForPeer(userId);
      return;
    }
    peer.disconnectTimer = window.setTimeout(() => {
      peer.disconnectTimer = null;
      if (this.peers.get(userId) === peer &&
        (connection.connectionState === 'disconnected' || connection.iceConnectionState === 'disconnected')) {
        void this.restartIceForPeer(userId);
      }
    }, 4_000);
  }

  private async restartIceForPeer(userId: string, forceRestart = false): Promise<void> {
    const call = this.activeCall();
    const peer = this.peers.get(userId);
    if (!call || this.usesRoomTransport(call) || !peer || peer.iceRestartInFlight ||
        peer.connection.connectionState === 'closed' || this.phase() === 'ringing') {
      return;
    }
    const connection = peer.connection;
    const healthy = this.peerConnectionLooksConnected(connection);
    if (healthy && !forceRestart) {
      this.reconcileHealthyConnection(call);
      return;
    }
    if (!healthy) {
      this.clearPeerDisconnectTimer(peer);
      this.setConnectingPhase(true);
      if (connection.iceConnectionState === 'failed' || connection.connectionState === 'failed') this.scheduleDirectRelay(true);
    }
    const createsOffer = this.shouldCreateOfferTo(userId);
    if (createsOffer && (peer.makingOffer || peer.isSettingRemoteAnswerPending ||
        !['stable', 'have-local-offer'].includes(connection.signalingState))) {
      // Allow the pending negotiation to finish. The call watchdog can retry
      // it without replacing an answer already being applied by the browser.
      return;
    }
    if (navigator.onLine === false) return;
    if (peer.iceRestartAttempts >= MAX_ICE_RESTART_ATTEMPTS) {
      if (healthy) return;
      this.clearConnectionWatchdog();
      this.phase.set('failed');
      this.stopRingingTone();
      this.setConnectionError('No se pudo recuperar la conexión de la llamada. Revisa tu red y toca Reintentar.');
      return;
    }
    const callCurrent = this.currentCallGuard(call);
    const isCurrent = () => callCurrent() && !this.usesRoomTransport(this.activeCall()) && this.peers.get(userId) === peer;
    peer.iceRestartAttempts += 1;
    peer.iceRestartInFlight = true;
    try {
      if (createsOffer) {
        // A lost or unanswered offer cannot be answered on the recovered path.
        // Discard its pending description before generating fresh ICE candidates.
        if (connection.signalingState === 'have-local-offer') {
          await connection.setLocalDescription({ type: 'rollback' });
          if (!isCurrent() || !forceRestart && this.reconcileHealthyConnection(call)) return;
        }
        await this.createAndSendOffer(userId, true);
      } else {
        await this.sendCallSignal(call, userId, 'ice-restart-request', { attempt: peer.iceRestartAttempts });
      }
    } catch {
      // A short outage can also interrupt signaling. The watchdog and the
      // network-change handler can retry without discarding local media.
    } finally {
      peer.iceRestartInFlight = false;
      if (isCurrent() && peer.negotiationPending && connection.signalingState === 'stable') {
        this.queuePeerNegotiation(userId, connection);
      }
    }
  }

  private resetPeerRecovery(userId: string): void {
    const peer = this.peers.get(userId);
    if (!peer) {
      return;
    }
    this.clearPeerDisconnectTimer(peer);
    peer.iceRestartAttempts = 0;
  }

  private clearPeerDisconnectTimer(peer: PeerState): void {
    if (peer.disconnectTimer !== null) {
      window.clearTimeout(peer.disconnectTimer);
      peer.disconnectTimer = null;
    }
  }

  private async handleWebRtcSignal(signal: CallSignalEvent): Promise<void> {
    const call = this.activeCall();
    if (!call || signal.callId !== call.id) return;
    const sameCall = this.currentCallGuard(call);
    const callCurrent = () => {
      const latest = this.activeCall();
      const owner = latest?.participantSessions?.[signal.fromUserId];
      return sameCall() && !!latest && !this.usesRoomTransport(latest) &&
        this.otherParticipantIds(latest).includes(signal.fromUserId) &&
        (!signal.fromClientSessionId || !owner || signal.fromClientSessionId === owner.clientSessionId);
    };
    const signalType = (signal.signalType || '').toLowerCase();
    const payload = (await this.decodeCallSignalPayload(signal))?.payload as { description?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit } | undefined;
    if (!callCurrent() || !signal.fromUserId || !payload) {
      return;
    }
    if (!this.peers.has(signal.fromUserId)) await this.loadIceConfiguration();
    if (!callCurrent()) return;
    if (!this.localStream() && call) {
      await this.prepareMedia(call.type === 'Video');
    }
    if (!callCurrent()) return;
    const connection = this.ensurePeerConnection(signal.fromUserId);
    const peer = this.peers.get(signal.fromUserId);
    if (!connection || !peer || !call) {
      return;
    }
    const isCurrent = () => callCurrent() && this.peers.get(signal.fromUserId) === peer;

    if (signalType === 'offer' && payload.description) {
      const readyForOffer = !peer.makingOffer &&
        (connection.signalingState === 'stable' || peer.isSettingRemoteAnswerPending);
      const offerCollision = !readyForOffer;
      peer.ignoreOffer = !this.isPolitePeer(signal.fromUserId) && offerCollision;
      if (peer.ignoreOffer) {
        return;
      }
      if (offerCollision) {
        await connection.setLocalDescription({ type: 'rollback' } as RTCSessionDescriptionInit).catch(() => undefined);
        if (!isCurrent()) return;
      }
      await this.setRemoteDescriptionAndFlush(signal.fromUserId, connection, payload.description);
      if (!isCurrent()) return;
      const answer = await connection.createAnswer();
      if (!isCurrent()) return;
      await connection.setLocalDescription(answer);
      if (!isCurrent()) return;
      await this.sendCallSignal(call, signal.fromUserId, 'answer', { description: connection.localDescription });
      if (!isCurrent()) return;
      this.setConnectingPhase();
      this.clearRingTimeout();
      this.scheduleConnectedUiReconcile(call.id);
      return;
    }

    if (signalType === 'answer' && payload.description) {
      peer.ignoreOffer = false;
      peer.isSettingRemoteAnswerPending = true;
      try {
        if (connection.signalingState !== 'stable') {
          await this.setRemoteDescriptionAndFlush(signal.fromUserId, connection, payload.description);
          if (!isCurrent()) return;
          this.setConnectingPhase();
          this.clearRingTimeout();
          this.scheduleConnectedUiReconcile(call.id);
        }
      } finally {
        peer.isSettingRemoteAnswerPending = false;
      }
      return;
    }

    if (signalType === 'ice' && payload.candidate) {
      if (peer.ignoreOffer) {
        return;
      }
      await this.addOrQueueRemoteIceCandidate(signal.fromUserId, payload.candidate);
      if (isCurrent()) this.scheduleConnectedUiReconcile(call.id);
    }
  }

  private isPolitePeer(userId: string): boolean {
    const currentUserId = this.currentUserId();
    return Boolean(currentUserId && String(currentUserId) > String(userId));
  }

  private async setRemoteDescriptionAndFlush(
    userId: string,
    connection: RTCPeerConnection,
    description: RTCSessionDescriptionInit,
  ): Promise<void> {
    await connection.setRemoteDescription(new RTCSessionDescription(description));
    if (this.peers.get(userId)?.connection !== connection) return;
    this.publishRemoteStreamIfConnected(userId, connection);
    await this.flushPeerIce(userId);
  }

  private async addOrQueueRemoteIceCandidate(userId: string, candidateInit: RTCIceCandidateInit): Promise<void> {
    const peer = this.peers.get(userId);
    if (!peer?.connection || !candidateInit) {
      return;
    }
    await this.applyOrQueueIceCandidate(peer, new RTCIceCandidate(candidateInit));
  }

  private async applyOrQueueIceCandidate(peer: PeerState, candidate: RTCIceCandidate): Promise<void> {
    const description = peer.connection.remoteDescription;
    // After an ICE restart a description from the previous transport can
    // still be active while candidates from the new one arrive first.
    const fragment = candidate.usernameFragment || /(?:^|\s)ufrag\s+(\S+)/.exec(candidate.candidate)?.[1];
    const currentSdp = peer.connection.currentRemoteDescription?.sdp;
    const remoteSdps = new Set([description?.sdp, currentSdp]);
    const remoteFragments = Array.from([...remoteSdps].join('\n').matchAll(/^a=ice-ufrag:(\S+)/gm), match => match[1]);
    if (!description?.type || fragment && remoteFragments.length > 0 && !remoteFragments.includes(fragment)) {
      if (peer.pendingIce.length >= MAX_PENDING_ICE_CANDIDATES) peer.pendingIce.shift();
      peer.pendingIce.push(candidate);
    } else {
      await peer.connection.addIceCandidate(candidate).catch(() => undefined);
    }
  }

  private async flushPeerIce(userId: string): Promise<void> {
    const peer = this.peers.get(userId);
    if (!peer?.pendingIce.length || !peer.connection.remoteDescription?.type) {
      return;
    }
    const candidates = peer.pendingIce.splice(0);
    for (const candidate of candidates) {
      if (this.peers.get(userId) !== peer) return;
      await this.applyOrQueueIceCandidate(peer, candidate);
    }
  }

  private async flushPendingCallSignals(): Promise<void> {
    const pending = this.pendingSignals.splice(0);
    const generation = this.callGeneration;
    for (const signal of pending) {
      if (generation !== this.callGeneration) break;
      await this.handleCallSignal(signal).catch(() => undefined);
    }
  }

  private startSignalPolling(callId: string): void {
    if (this.signalPollCallId === callId && this.signalPollTimer !== null) return;
    this.stopSignalPolling();
    this.signalPollCallId = callId;
    this.signalPollTimer = window.setInterval(() => {
      void this.pollPersistedSignals(callId);
    }, CALL_SIGNAL_POLL_MS);
    void this.pollPersistedSignals(callId);
  }

  private stopSignalPolling(): void {
    this.signalPollCallId = null;
    if (this.signalPollTimer !== null) {
      window.clearInterval(this.signalPollTimer);
      this.signalPollTimer = null;
    }
    this.signalPollInFlight = false;
  }

  private async pollPersistedSignals(callId: string): Promise<void> {
    if (this.signalPollInFlight || this.activeCall()?.id !== callId) {
      return;
    }
    const call = this.activeCall()!;
    const isCurrent = this.currentCallGuard(call);
    this.signalPollInFlight = true;
    try {
      const state = await firstValueFrom(this.api.get<CallSession>(`/calls/${encodeURIComponent(callId)}`).pipe(timeout(CALL_READ_BUDGET_MS)));
      if (!isCurrent()) return;
      if (state.endedAt || state.status === 'Ended') {
        this.forgetGroupRoom(state);
        this.cleanup({ remember: false });
        this.addHistory(state);
        return;
      }
      if (this.ownedElsewhere(state)) { this.dismissCallLocally(state); return; }
      await this.applyActiveCallUpdate(state);
      if (!isCurrent()) return;
      if (this.phase() === 'ringing') { return; }
      const signals = await firstValueFrom(
        this.api.get<CallSignalEvent[]>(`/calls/${encodeURIComponent(callId)}/signals?clientSessionId=${encodeURIComponent(this.callSignalSessionId)}`).pipe(timeout(CALL_READ_BUDGET_MS)),
      );
      for (const signal of signals ?? []) {
        if (!isCurrent()) {
          break;
        }
        await this.handleCallSignal({
          ...signal,
          signalId: signal.signalId || signal.id,
        }).catch(() => undefined);
      }
    } catch {
      // SignalR remains the fast path. Polling retries while the call is active.
    } finally {
      if (isCurrent()) this.signalPollInFlight = false;
    }
  }

  private callSignalId(signal: CallSignalEvent | null | undefined): string {
    return String(signal?.signalId || signal?.id || '').trim();
  }

  private rememberProcessedSignal(signalId: string): void {
    this.processedSignalIds.add(signalId);
    if (this.processedSignalIds.size <= 1_000) {
      return;
    }
    const oldest = this.processedSignalIds.values().next().value as string | undefined;
    if (oldest) {
      this.processedSignalIds.delete(oldest);
    }
  }

  private async sendCallSignal(call: CallSession, targetUserId: string, signalType: string, payload: unknown): Promise<unknown> {
    if (!call?.id || !targetUserId || targetUserId === this.currentUserId()) {
      return Promise.resolve(null);
    }
    const scope = this.callAccountScope();
    const generation = this.callGeneration;
    const isCurrent = () => scope === this.callAccountScope() && generation === this.callGeneration
      && (signalType === 'left' || this.activeCall()?.id === call.id)
      && (!DIRECT_SIGNAL_TYPES.has(signalType) || !this.usesRoomTransport(this.activeCall()));
    if (!isCurrent()) return null;
    // A cold answer may select a newly linked device. Send the negotiation
    // to that installation, even if our earlier snapshot predates the claim.
    const latest = this.activeCall();
    const owner = latest?.id === call.id ? latest.participantSessions?.[targetUserId] : undefined;
    const targetDeviceId = (owner ?? call.participantSessions?.[targetUserId])?.deviceId;
    if (this.groupCrypto.isMediaKeySignal(signalType) && !targetDeviceId) throw new Error('El participante aún no confirmó su sesión.');
    const payloadCiphertext = await this.encryptCallSignalForUser(targetUserId, {
      type: signalType,
      payload,
      at: new Date().toISOString(),
      sourceDeviceId: this.currentDeviceId(),
      sourceSessionId: this.callSignalSessionId,
    }, targetDeviceId);
    if (!isCurrent()) return null;
    return firstValueFrom(this.api.post(`/calls/${encodeURIComponent(call.id)}/signal`, {
      targetUserId,
      signalType,
      payloadCiphertext,
      clientSessionId: this.callSignalSessionId,
    }));
  }

  private async broadcastControl(signalType: 'muted' | 'camera' | 'screen' | 'media-mode', payload: unknown): Promise<void> {
    const call = this.activeCall();
    if (!call) {
      return;
    }
    await Promise.all(this.otherParticipantIds(call).map((userId) =>
      this.sendCallSignal(call, userId, signalType, payload).catch(() => undefined)));
  }

  private async encryptCallSignalForUser(targetUserId: string, value: DecodedCallSignalPayload, targetDeviceId?: string): Promise<string> {
    const current = this.auth.session();
    if (!current) {
      throw new Error('No hay sesion local para cifrar la llamada.');
    }
    const scope = this.callAccountScope(), generation = this.callGeneration;
    const sameCall = () => scope === this.callAccountScope() && generation === this.callGeneration;
    const own = await this.crypto.currentKeyMaterial(current.user.alias, current.device.id).catch(error => {
      // Share the login's identity reconciliation on a cold answer. Never
      // launch a repair on behalf of another session or a finished call.
      if (!sameCall() || !this.activeCall()) throw error;
      return this.auth.ensureDeviceIdentity();
    });
    if (!sameCall() || (own.userId && own.userId !== current.user.id) || own.deviceId !== current.device.id) {
      throw new Error('La llamada cambió.');
    }
    const directory = await this.directoryForUser(targetUserId, targetDeviceId);
    const recipients: RecipientCipherRequest[] = [];
    const usedDeviceIds = new Set<string>();
    for (const device of directory?.devices ?? []) {
      if (targetDeviceId && device.deviceId !== targetDeviceId) continue;
      const publicKey = this.crypto.parsePublicJwk(device.keyBundle?.identityKey);
      if (!device.deviceId || !publicKey || usedDeviceIds.has(device.deviceId)) {
        continue;
      }
      const sealed = await this.crypto.encryptForPublicKey(own, publicKey, value);
      recipients.push({
        userId: targetUserId,
        deviceId: device.deviceId,
        ciphertext: sealed.ciphertext,
        header: sealed.header,
      });
      usedDeviceIds.add(device.deviceId);
    }
    if (!recipients.length) {
      throw new Error('No hay llaves publicas para senalizar la llamada.');
    }
    return this.crypto.base64UrlJson({
      v: 2,
      type: 'nivra-call-signal',
      recipients,
    } satisfies SecureCallSignalEnvelope);
  }

  private async decodeCallSignalPayload(signal: CallSignalEvent): Promise<DecodedCallSignalPayload | null> {
    const raw = signal.payloadCiphertext || '';
    const envelope = this.tryDecodeSecureEnvelope(raw);
    if (envelope?.v === 2 && envelope.type === 'nivra-call-signal') {
      const current = this.auth.session();
      if (!current || !Array.isArray(envelope.recipients)) return null;
      const recipient = envelope.recipients.find(item => item?.userId === current.user.id && item.deviceId === current.device.id);
      if (!recipient?.ciphertext) return null;
      // The first offer can beat key restoration on a cold launch. Propagate
      // a local key error so polling can replay the same signal after unlock.
      const own = await this.crypto.currentKeyMaterial(current.user.alias, current.device.id);
      return this.crypto.decryptEnvelope<DecodedCallSignalPayload>(own, recipient.header, recipient.ciphertext);
    }
    try {
      const binary = atob(raw);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
      }
      return JSON.parse(this.textDecoder.decode(bytes)) as { type?: string; payload?: unknown; at?: string };
    } catch {
      return null;
    }
  }

  private tryDecodeSecureEnvelope(raw: string): SecureCallSignalEnvelope | null {
    if (!raw) {
      return null;
    }
    try {
      return raw.trim().startsWith('{')
        ? JSON.parse(raw) as SecureCallSignalEnvelope
        : this.crypto.jsonFromBase64Url<SecureCallSignalEnvelope>(raw);
    } catch {
      return null;
    }
  }

  private updateRemoteCallState(userId: string, key: string, value: unknown): void {
    this.remoteStates.update((items) => ({
      ...items,
      [userId]: {
        ...(items[userId] ?? {}),
        [key]: value,
      },
    }));
  }

  private prepareLocalTracks(stream: MediaStream): void {
    stream.getTracks().forEach((track) => {
      if (track.kind === 'video') {
        track.contentHint = 'motion';
      } else if (track.kind === 'audio') {
        track.contentHint = 'speech';
      }
      track.onended = () => {
        if (!this.activeCall() || !this.localStream()?.getTracks().includes(track)) {
          return;
        }
        if (track.kind === 'video') {
          this.cameraOff.set(true);
          this.error.set('La camara se detuvo. Puedes activarla otra vez desde la llamada.');
        } else {
          this.muted.set(true);
          this.error.set('El microfono se detuvo. Puedes activarlo otra vez desde la llamada.');
        }
      };
    });
  }

  private async restoreDirectMediaTrack(kind: 'audio' | 'video', renegotiate = true): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Este dispositivo no permite recuperar audio o video.');
    }
    const generation = this.mediaGeneration;
    const callId = this.activeCall()?.id;
    const isCurrent = () => generation === this.mediaGeneration && Boolean(callId) && this.activeCall()?.id === callId && !this.usesRoomTransport(this.activeCall());
    if (!isCurrent()) throw new Error('La llamada terminó antes de activar el dispositivo.');
    const existing = this.localStream()?.getTracks().find(item => item.kind === kind && item.readyState === 'live' && !item.muted);
    let captured: MediaStream;
    if (existing) {
      // Reopening an owned camera can fail on Safari or suspend its first feed.
      // A tap to turn it on should reuse the permitted capture instead.
      existing.enabled = true;
      captured = new MediaStream([existing]);
    } else {
      if (kind === 'video') {
        const previous = this.localStream();
        previous?.getVideoTracks().forEach(item => {
          previous.removeTrack(item);
          item.onended = null;
          item.stop();
        });
        if (previous) this.localStream.set(new MediaStream(previous.getTracks()));
      }
      captured = await captureCallMedia(constraints => navigator.mediaDevices.getUserMedia(constraints), {
        audio: kind === 'audio' ? CALL_AUDIO_CONSTRAINTS : false,
        video: kind === 'video' ? CALL_CAMERA_PREFERENCES : false,
      }, isCurrent);
    }
    if (generation !== this.mediaGeneration || !callId || this.activeCall()?.id !== callId || this.usesRoomTransport(this.activeCall())) {
      captured.getTracks().forEach((item) => item.stop());
      throw new Error('La llamada terminó antes de activar el dispositivo.');
    }
    const track = kind === 'audio' ? captured.getAudioTracks()[0] : captured.getVideoTracks()[0];
    if (!track) {
      captured.getTracks().forEach((item) => item.stop());
      throw new Error(kind === 'audio' ? 'No se encontro el microfono.' : 'No se encontro la camara.');
    }
    this.prepareLocalTracks(captured);
    const stream = new MediaStream(this.localStream()?.getTracks() ?? []);
    stream.getTracks()
      .filter((item) => item.kind === kind && item.id !== track.id)
      .forEach((item) => {
        stream.removeTrack(item);
        item.onended = null;
        item.stop();
      });
    stream.addTrack(track);
    this.localStream.set(stream);

    let requiresNegotiation = false;
    for (const peer of this.peers.values()) {
      requiresNegotiation = await this.setOutgoingTrack(peer.connection, kind, track, stream)
        || requiresNegotiation;
      if (generation !== this.mediaGeneration || this.activeCall()?.id !== callId) {
        track.onended = null;
        track.stop();
        throw new Error('La llamada terminó antes de publicar el dispositivo.');
      }
    }
    if (requiresNegotiation && renegotiate) {
      await this.renegotiateDirectPeers();
    }
  }

  private async removeDirectVideoTrack(): Promise<void> {
    const generation = this.mediaGeneration;
    const callId = this.activeCall()?.id;
    const stream = this.localStream();
    const videoTracks = stream?.getVideoTracks() ?? [];
    videoTracks.forEach((track) => {
      stream?.removeTrack(track);
      track.onended = null;
      track.stop();
    });
    await Promise.all([...this.peers.values()].map(async (peer) => {
      const sender = this.senderForKind(peer.connection, 'video');
      if (sender?.track) {
        await sender.replaceTrack(null).catch(() => undefined);
      }
    }));
    // Sender replacement can finish after hangup and a new call's capture.
    // Never restore the old microphone stream over that newer local media.
    if (generation !== this.mediaGeneration || this.activeCall()?.id !== callId || this.localStream() !== stream) return;
    const remainingTracks = stream?.getTracks() ?? [];
    this.localStream.set(remainingTracks.length ? new MediaStream(remainingTracks) : null);
  }

  private senderForKind(connection: RTCPeerConnection, kind: 'audio' | 'video'): RTCRtpSender | null {
    return connection.getSenders().find((sender) => sender.track?.kind === kind)
      ?? this.transceiverForKind(connection, kind)?.sender
      ?? null;
  }

  private transceiverForKind(connection: RTCPeerConnection, kind: 'audio' | 'video'): RTCRtpTransceiver | null {
    return connection.getTransceivers().find((transceiver) =>
      String(transceiver.direction) !== 'stopped' && (transceiver.sender.track?.kind === kind || transceiver.receiver.track.kind === kind)) ?? null;
  }

  private async setOutgoingTrack(
    connection: RTCPeerConnection,
    kind: 'audio' | 'video',
    track: MediaStreamTrack,
    stream: MediaStream,
  ): Promise<boolean> {
    const transceiver = this.transceiverForKind(connection, kind);
    const sender = connection.getSenders().find((candidate) => candidate.track?.kind === kind)
      ?? transceiver?.sender
      ?? null;
    if (!sender) {
      const created = connection.addTrack(track, stream);
      await this.tuneOutgoingSender(created);
      return true;
    }

    await sender.replaceTrack(track);
    await this.tuneOutgoingSender(sender);
    if (!transceiver) {
      return false;
    }

    if (['recvonly', 'sendonly', 'inactive'].includes(transceiver.direction)) {
      // Older clients may have negotiated sendonly while still marked Voice.
      // Publishing a camera must enable the reverse path as well.
      transceiver.direction = 'sendrecv';
      return true;
    }
    return false;
  }

  private attachLocalTracks(connection: RTCPeerConnection): void {
    const stream = this.localStream();
    if (!stream) {
      return;
    }
    const existingTrackIds = new Set(connection.getSenders().map((sender) => sender.track?.id).filter(Boolean));
    stream.getTracks().forEach((track) => {
      if (!existingTrackIds.has(track.id)) {
        const sender = connection.addTrack(track, stream);
        void this.tuneOutgoingSender(sender);
      }
    });
  }

  private async tuneOutgoingSenders(connection: RTCPeerConnection): Promise<void> {
    await Promise.all(connection.getSenders().map((sender) => this.tuneOutgoingSender(sender)));
  }

  private async tuneOutgoingSender(sender: RTCRtpSender): Promise<void> {
    const track = sender.track;
    if (!track || typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') {
      return;
    }
    const parameters = sender.getParameters();
    if (!parameters.encodings?.length) {
      return;
    }
    const bandwidth = callBandwidth(this.networkInformation());
    const video = track.kind === 'video';
    const screen = video && this.screenShareStream?.getVideoTracks().some(item => item.id === track.id);
    const maxBitrate = video ? (screen ? bandwidth.screen : bandwidth.camera) : bandwidth.audio;
    const maxFramerate = screen ? bandwidth.screenFps : bandwidth.cameraFps;
    if (parameters.encodings.every(encoding => encoding.maxBitrate === maxBitrate &&
        (!video || encoding.maxFramerate === maxFramerate)) &&
        (!video || (parameters as { degradationPreference?: string }).degradationPreference === 'balanced')) return;
    parameters.encodings.forEach((encoding) => {
      encoding.maxBitrate = maxBitrate;
      if (video) encoding.maxFramerate = maxFramerate;
    });
    if (track.kind === 'video') {
      (parameters as RTCRtpSendParameters & { degradationPreference?: RTCDegradationPreference }).degradationPreference = 'balanced';
    }
    await sender.setParameters(parameters).catch(() => undefined);
  }

  private hasTurnServer(): boolean {
    return this.iceServers.some((server) =>
      (Array.isArray(server.urls) ? server.urls : [server.urls])
        .some((url) => /^turns?:/i.test(String(url || ''))));
  }

  private networkInformation(): (EventTarget & { effectiveType?: string; type?: string; saveData?: boolean }) | null {
    if (typeof navigator === 'undefined') {
      return null;
    }
    return ((navigator as Navigator & {
      connection?: EventTarget & { effectiveType?: string; type?: string };
      mozConnection?: EventTarget & { effectiveType?: string; type?: string };
      webkitConnection?: EventTarget & { effectiveType?: string; type?: string };
    }).connection
      ?? (navigator as Navigator & { mozConnection?: EventTarget }).mozConnection
      ?? (navigator as Navigator & { webkitConnection?: EventTarget }).webkitConnection
      ?? null) as (EventTarget & { effectiveType?: string; type?: string }) | null;
  }

  private async recoverAfterNetworkChange(newPath = false): Promise<void> {
    const call = this.activeCall();
    if (!call || ['ringing', 'calling', 'idle', 'ended', 'rejected'].includes(this.phase()) || navigator.onLine === false) {
      return;
    }
    if (this.usesRoomTransport(call)) {
      await this.recoverInterruptedRoom();
      return;
    }
    if (newPath) {
      if (this.networkRecoveryInFlight) {
        this.directPathChangedDuringRetry = true;
        return;
      }
      for (const peer of this.peers.values()) peer.iceRestartAttempts = 0;
      // NetworkInformation can report Wi-Fi -> cellular before the browser
      // reports ICE loss. Start one fresh offer even if the old path still
      // looks connected. Only an actual loss should start the relay timer.
      if (this.hadDirectConnection && this.phase() === 'connected' && this.peers.size) {
        await Promise.all([...this.peers.keys()].map(userId => this.restartIceForPeer(userId, true)));
        return;
      }
    }
    await this.retryConnection(false);
  }

  private publishRemoteStreamIfConnected(userId: string, connection: RTCPeerConnection): void {
    if (this.peers.get(userId)?.connection !== connection || this.usesRoomTransport(this.activeCall())) return;
    const stream = this.pendingRemoteStreams.get(userId) ?? this.remoteStreams()[userId] ?? new MediaStream();
    // Reused transceivers need not emit another ontrack during an audio/video upgrade.
    for (const receiver of connection.getReceivers()) {
      const track = receiver.track;
      if (track && track.readyState !== 'ended' && !stream.getTracks().some(item => item.id === track.id)) stream.addTrack(track);
    }
    this.pendingRemoteStreams.set(userId, stream);
    if (this.remoteStates()[userId]?.['camera'] !== 'off' &&
        stream.getVideoTracks().some((track) => track.readyState === 'live' && track.enabled && !track.muted)) {
      this.finishAwaitingVideoResponse(true);
      this.mediaUpgradeNotice.set('');
    }
    if (!stream || this.peers.get(userId)?.connection !== connection || !this.peerConnectionLooksConnected(connection)) {
      return;
    }
    this.zone.run(() => {
      // A new reference also updates a mounted <video> after an audio-only call.
      const snapshot = new MediaStream(stream.getTracks().filter(track => track.readyState !== 'ended'));
      this.remoteStreams.update((items) => ({ ...items, [userId]: snapshot }));
      this.setConnectedPhase();
    });
  }

  private setConnectingPhase(recovering = false): void {
    if (this.phase() === 'connected') {
      if (!recovering) return;
      this.reconnectingState.set(true);
    }
    this.phase.set('connecting');
    if (this.reconnecting()) this.stopRingingTone();
    else this.startRingingTone('connecting');
    this.scheduleConnectionWatchdog(this.activeCall()?.id);
    this.scheduleDirectRelay();
  }

  private setConnectedPhase(): void {
    if (!this.activeCall()) {
      return;
    }
    this.clearRelayTimer();
    if (!this.usesRoomTransport(this.activeCall())) this.hadDirectConnection = true;
    if (this.phase() !== 'connected') {
      this.phase.set('connected');
    }
    this.reconnectingState.set(false);
    this.cancelRoomRecovery();
    this.clearConnectedUiReconcileTimers();
    this.clearConnectionWatchdog();
    this.clearRingTimeout();
    this.stopRingingTone();
    if (this.connectionError && this.error() === this.connectionError) this.error.set('');
    this.connectionError = '';
  }

  private setConnectionError(message: string): void {
    this.connectionError = message;
    this.error.set(message);
  }

  private reconcileHealthyConnection(call: CallSession): boolean {
    if (this.activeCall()?.id !== call.id) return false;
    const healthy = this.usesRoomTransport(call) ? this.readyLiveKitRoom === this.liveKitRoom &&
      this.liveKitRoom?.state === 'connected' && this.liveKitRoom.isE2EEEnabled
      : this.otherParticipantIds(call).length > 0 && this.otherParticipantIds(call).every(userId => {
        const peer = this.peers.get(userId);
        return Boolean(peer && this.peerConnectionLooksConnected(peer.connection));
      });
    if (!healthy) return false;
    this.setConnectedPhase();
    return true;
  }

  private roomIsReconnecting(): boolean {
    const state = this.liveKitRoom?.state;
    return state === 'reconnecting' || state === 'signalReconnecting';
  }

  private scheduleConnectionWatchdog(callId: string | null | undefined): void {
    if (!callId || this.connectionRecoveryTimer !== null || this.connectionFailureTimer !== null) {
      return;
    }
    const call = this.activeCall();
    if (!call || call.id !== callId) return;
    const isCurrent = this.currentCallGuard(call);
    const watchdogGeneration = this.connectionWatchdogGeneration;
    this.connectionRecoveryTimer = window.setTimeout(() => {
      if (watchdogGeneration !== this.connectionWatchdogGeneration) return;
      this.connectionRecoveryTimer = null;
      if (!isCurrent() || this.phase() !== 'connecting' || this.reconcileHealthyConnection(call)) return;
      if (this.optimizingConnection() || this.callActionInFlight || this.mediaPreparation || this.acceptedPeerInFlight.size) {
        // A first-time permission prompt or slow key lookup can outlast the
        // only automatic retry. Give negotiation another window once ready.
        this.clearConnectionWatchdog();
        this.scheduleConnectionWatchdog(callId);
        return;
      }
      if (navigator.onLine !== false && !this.roomIsReconnecting()) void this.retryConnection(false);
    }, CONNECTION_RECOVERY_DELAY_MS);
    this.connectionFailureTimer = window.setTimeout(() => {
      if (watchdogGeneration !== this.connectionWatchdogGeneration) return;
      this.connectionFailureTimer = null;
      if (isCurrent() && this.phase() === 'connecting') {
        if (this.reconcileHealthyConnection(call)) return;
        if (this.optimizingConnection() || this.callActionInFlight || this.mediaPreparation || this.networkRecoveryInFlight ||
            this.acceptedPeerInFlight.size || this.roomIsReconnecting()) {
          this.clearConnectionWatchdog();
          this.scheduleConnectionWatchdog(callId);
          return;
        }
        this.phase.set('failed');
        this.setConnectionError('No se pudo conectar la llamada. Toca Reintentar o prueba con otra red.');
      }
    }, CONNECTION_FAILURE_DELAY_MS);
  }

  private clearConnectionWatchdog(): void {
    this.connectionWatchdogGeneration += 1;
    if (this.connectionRecoveryTimer !== null) {
      window.clearTimeout(this.connectionRecoveryTimer);
      this.connectionRecoveryTimer = null;
    }
    if (this.connectionFailureTimer !== null) {
      window.clearTimeout(this.connectionFailureTimer);
      this.connectionFailureTimer = null;
    }
  }

  private scheduleConnectedUiReconcile(callId: string | null | undefined): void {
    if (!callId) {
      return;
    }
    const call = this.activeCall();
    if (!call || call.id !== callId) return;
    const isCurrent = this.currentCallGuard(call);
    this.clearConnectedUiReconcileTimers();
    [0, 80, 220, 600, 1200, 2400].forEach((delay) => {
      const timer = window.setTimeout(() => { if (isCurrent()) this.reconcileConnectedUi(callId); }, delay);
      this.connectedUiReconcileTimers.push(timer);
    });
  }

  private reconcileConnectedUi(callId: string): void {
    const call = this.activeCall();
    if (!call || call.id !== callId) {
      return;
    }
    for (const [userId, peer] of this.peers.entries()) {
      if (this.peerConnectionLooksConnected(peer.connection)) {
        this.publishRemoteStreamIfConnected(userId, peer.connection);
      }
    }
    this.reconcileHealthyConnection(call);
  }

  private peerConnectionLooksConnected(connection: RTCPeerConnection): boolean {
    if (['disconnected', 'failed', 'closed'].includes(connection.connectionState)
      || ['disconnected', 'failed', 'closed'].includes(connection.iceConnectionState)) return false;
    return connection.connectionState === 'connected'
      || connection.iceConnectionState === 'connected'
      || connection.iceConnectionState === 'completed';
  }

  private streamHasLiveTracks(stream: MediaStream | null | undefined): boolean {
    return Boolean(stream?.getTracks().some((track) => track.readyState === 'live'));
  }

  private hasRemoteGroupParticipants(): boolean {
    if (this.remoteEntries().length > 0) {
      return true;
    }
    const participants = (this.liveKitRoom as unknown as {
      remoteParticipants?: { size?: number; forEach?: (callback: (value: unknown) => void) => void };
    } | null)?.remoteParticipants;
    if (!participants) {
      return false;
    }
    if (typeof participants.size === 'number') {
      return participants.size > 0;
    }
    let count = 0;
    participants.forEach?.(() => {
      count += 1;
    });
    return count > 0;
  }

  private clearConnectedUiReconcileTimers(): void {
    this.connectedUiReconcileTimers.forEach((timer) => window.clearTimeout(timer));
    this.connectedUiReconcileTimers = [];
  }

  private async leaveGroupCallLocally(call: CallSession): Promise<void> {
    const endedAt = new Date().toISOString();
    const scope = this.callAccountScope();
    const current = () => scope === this.callAccountScope() && this.activeCall()?.id !== call.id;
    this.rememberDismissal(call.id);
    this.cleanup({ remember: false });
    try {
      await Promise.all(this.otherParticipantIds(call).map((userId) =>
        this.sendCallSignal(call, userId, 'left', { left: true, at: endedAt }).catch(() => undefined)));
      if (!current()) return;
      const updated = await firstValueFrom(this.api.post<CallSession>(`/calls/${encodeURIComponent(call.id)}/leave`, {
        clientSessionId: this.callSignalSessionId,
      }));
      if (!current() || updated.id !== call.id) return;
      if (isTerminalCall(updated)) { this.forgetGroupRoom(updated); }
      else { this.rememberGroupRoom(updated); }
      this.addHistory({ ...call, status: 'Ended', endedAt });
    } catch {
      if (current() && !this.activeCall()) {
        this.error.set('Saliste de la llamada, pero no se pudo avisar al servidor. Puedes volver a entrar cuando tengas conexión.');
      }
    }
  }

  private cleanup(options: { remember?: boolean; historyStatus?: string; preserveNativeCall?: boolean; returnToPrevious?:boolean } = {}): void {
    this.quickRepliesOpen.set(false);
    this.quickReplyBusy.set(false);
    this.silentCallId.set('');
    this.callGeneration += 1;
    this.callActionInFlight = false;
    this.cancelRoomRecovery();
    if (this.iceConfigInFlight) {
      this.iceConfigPromise = null;
      this.iceConfigInFlight = false;
    }
    this.networkRecoveryInFlight = false;
    this.directPathChangedDuringRetry = false;
    this.rejoinInFlight = null;
    this.acceptedPeerInFlight.clear();
    this.directories.clear();
    this.directoryRequests.clear();
    this.connectionError = '';
    const call = this.activeCall();
    const location=this.returnLocation;
    const generation=this.callGeneration;
    if (call && location && options.returnToPrevious !== false && !options.preserveNativeCall) {
      queueMicrotask(() => {
        if (location !== this.returnLocation || location.scope !== this.callAccountScope() || generation !== this.callGeneration || this.activeCall()) return;
        if (this.lastResult()?.call.id === call.id && !this.lastResult()?.incoming && this.router.url?.split(/[?#]/,1)[0] === '/app/calls') return;
        this.returnLocation=null;
        if (this.router.url?.split(/[?#]/,1)[0] === '/app/calls') void Promise.resolve(this.router.navigateByUrl(location.path)).catch(() => undefined);
      });
    }
    if (call?.id) {
      void this.nativeDevice.clearIncomingCall(call.id);
      if (!options.preserveNativeCall) {
        void this.nativeDevice.setActiveCall({ callId: call.id, video: false, active: false });
      }
    }
    this.clearRingTimeout();
    this.stopRingingTone();
    this.clearConnectedUiReconcileTimers();
    this.finishAwaitingVideoResponse();
    this.incomingVideoRequestId = '';
    this.clearConnectionWatchdog();
    this.stopSignalPolling();
    this.clearRelayTimer();
    this.hadDirectConnection = false;
    this.relayRequested = false;
    this.optimizingConnection.set(false);
    this.groupMigrationCallId = null;
    this.groupMigrationPromise = null;
    // Cleanup is synchronous: an old screen-share promise must never detach the
    // camera or screen stream belonging to a subsequent call.
    const screenStream = this.screenShareStream;
    const previousCamera = this.cameraTrackBeforeScreenShare;
    this.screenShareStream = null;
    void this.nativeScreen.stop();
    this.screenShareBusy = false;
    this.cameraTrackBeforeScreenShare = null;
    this.screenShareAudioTrackIds.clear();
    screenStream?.getTracks().forEach((track) => { track.onended = null; track.stop(); });
    previousCamera?.stop();
    this.disconnectLiveKitRoom();
    if (call?.id) this.groupCrypto.clear(call.id);
    this.games.reset();
    if (call && options.remember !== false) {
      this.addHistory({
        ...call,
        status: options.historyStatus || 'Ended',
        endedAt: call.endedAt || new Date().toISOString(),
      });
    }
    this.stopLocalMedia();
    this.closePeerConnections();
    this.stopPendingRemoteMedia();
    this.stopRemoteMedia();
    this.audioOutput.sync({}, false);
    this.audioOutput.setCallSession?.(null);
    this.pendingSignals.splice(0);
    this.processedSignalIds.clear();
    this.activeCall.set(null);
    this.phase.set('idle');
    this.reconnectingState.set(false);
    this.remoteStates.set({});
    this.muted.set(false);
    this.cameraOff.set(false);
    this.screenSharing.set(false);
    this.mediaUpgradeInFlight.set(false);
    this.mediaUpgradeRequested.set(false);
    this.mediaUpgradeAwaitingPeer.set(false);
    this.mediaUpgradeNotice.set('');
    this.activeScreenShareStreamId.set(null);
    this.speaker.set(true);
    this.error.set('');
    if (!this.auth.session()?.user.id) {
      this.activeGroupRooms.set({});
      this.resumableCall.set(null);
      this.dismissedCallIds.clear();
    }
  }

  private syncNativeCall(): void {
    const call = this.activeCall();
    const stream = this.localStream();
    if (!call || !stream?.getAudioTracks().some((track) => track.readyState === 'live') || this.phase() === 'ringing') { return; }
    // Start while visible and only after the microphone permission is granted.
    void this.nativeDevice.setActiveCall({
      callId: call.id,
      active: true,
      video: stream.getVideoTracks().some((track) => track.readyState === 'live'),
    });
  }

  private stopLocalMedia(): void {
    this.mediaGeneration++;
    const stream = this.localStream();
    stream?.getTracks().forEach((track) => {
      track.onended = null;
      track.enabled = false;
      track.stop();
    });
    this.localStream.set(null);
  }

  private closePeerConnections(): void {
    for (const [userId, peer] of this.peers) {
      this.games.transport.detachPeer(userId);
      this.clearPeerDisconnectTimer(peer);
      this.closePeerConnection(peer.connection);
      peer.pendingIce.splice(0);
    }
    this.peers.clear();
  }

  private closePeerConnectionForUser(userId: string): void {
    this.games.transport.detachPeer(userId);
    const peer = this.peers.get(userId);
    if (peer) {
      this.clearPeerDisconnectTimer(peer);
      this.closePeerConnection(peer.connection);
      peer.pendingIce.splice(0);
    }
    this.peers.delete(userId);
    this.removeRemoteStream(userId);
  }

  private removeRemoteStream(userId: string): void {
    this.pendingRemoteStreams.get(userId)?.getTracks().forEach((track) => track.stop());
    this.pendingRemoteStreams.delete(userId);
    const streamIds = [userId, this.screenShareStreamId(userId)];
    streamIds.forEach((streamId) => {
      this.remoteStreams()[streamId]?.getTracks().forEach((track) => track.stop());
    });
    this.zone.run(() => {
      this.remoteStreams.update((items) => {
        const next = { ...items };
        streamIds.forEach((streamId) => delete next[streamId]);
        return next;
      });
      if (this.activeScreenShareStreamId() && streamIds.includes(this.activeScreenShareStreamId()!)) {
        this.activeScreenShareStreamId.set(null);
      }
    });
  }

  private closePeerConnection(connection: RTCPeerConnection): void {
    connection.onicecandidate = null;
    connection.onicecandidateerror = null;
    connection.onnegotiationneeded = null;
    connection.ontrack = null;
    connection.onsignalingstatechange = null;
    connection.onconnectionstatechange = null;
    connection.oniceconnectionstatechange = null;
    connection.getReceivers?.().forEach((receiver) => receiver.track?.stop());
    connection.close();
  }

  private stopRemoteMedia(): void {
    Object.values(this.remoteStreams()).forEach((stream) => {
      stream.getTracks().forEach((track) => track.stop());
    });
    this.remoteStreams.set({});
    this.activeScreenShareStreamId.set(null);
  }

  private stopPendingRemoteMedia(): void {
    for (const stream of this.pendingRemoteStreams.values()) {
      stream.getTracks().forEach((track) => track.stop());
    }
    this.pendingRemoteStreams.clear();
  }

  private isNativePlatform(): boolean {
    return Capacitor.isNativePlatform?.() === true;
  }

  private async withTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    let timer: number | null = null;
    try {
      return await Promise.race([
        operation,
        new Promise<T>((_resolve, reject) => {
          timer = window.setTimeout(() => reject(new Error(message)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    }
  }

  private otherParticipantIds(call: CallSession): string[] {
    const currentUserId = this.currentUserId();
    return (call.participantUserIds ?? []).filter((userId) => userId && userId !== currentUserId);
  }

  private callParticipantIds(call: CallSession): string[] {
    const currentUserId = this.currentUserId();
    return [...new Set([call.initiatorUserId, ...(call.participantUserIds ?? [])])]
      .filter((userId) => userId && userId !== currentUserId);
  }

  private initials(value: string | null | undefined): string {
    return (value || 'Nivra')
      .split(/\s|,|-/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase())
      .join('') || 'N';
  }

  private currentUserId(): string | null {
    return this.auth.session()?.user.id ?? null;
  }

  private currentDeviceId(): string | null {
    return this.auth.session()?.device.id ?? null;
  }

  private conversationForCall(call: CallSession | null | undefined) {
    if (!call?.conversationId) {
      return null;
    }
    return this.chat.conversations().find((conversation) => conversation.id === call.conversationId) ?? null;
  }

  private addHistory(call: CallSession): void {
    if (!call?.id) {
      return;
    }
    if (isTerminalCall(call)) {
      this.rememberDismissal(call.id);
      if (this.resumableCall()?.id === call.id) this.resumableCall.set(null);
      try {
        const hint = JSON.parse(localStorage.getItem(CALL_RECOVERY_HINT_KEY) || 'null') as { callId?: string } | null;
        if (hint?.callId === call.id) localStorage.removeItem(CALL_RECOVERY_HINT_KEY);
      } catch { /* Storage may be disabled while a call is still usable. */ }
    }
    this.history.update((items) => {
      const previous = items.find(item => item.id === call.id);
      if (previous && !isTerminalCall(call) && this.activeCall()?.id !== call.id &&
          (isTerminalCall(previous) || (previous.status === 'Active' && call.status === 'Ringing'))) return items;
      const next = [call, ...items.filter((item) => item.id !== call.id)].slice(0, 80);
      this.saveHistory(next);
      return next;
    });
  }

  private callHistoryStorageKey(): string | null {
    const userId = this.auth.session()?.user.id;
    return userId ? `nivra.callHistory.${userId}` : null;
  }

  private loadHistory(): CallSession[] {
    // Older global snapshots have no owner. Never import them into a fresh
    // account on a shared device. The scoped persistent store loads separately.
    const key = this.callHistoryStorageKey();
    if (!key) return [];
    try {
      const scoped = JSON.parse(localStorage.getItem(key) || 'null') as CallSession[] | null;
      return Array.isArray(scoped) ? this.uniqueHistory(scoped) : [];
    } catch {
      return [];
    }
  }

  private saveHistory(items: CallSession[]): void {
    const key = this.callHistoryStorageKey();
    const accountKey = this.localAccountKey();
    if (!key || !accountKey) return;
    const snapshot = items.slice(0, 80);
    try { localStorage.setItem(key, JSON.stringify(snapshot)); }
    catch { /* A full or disabled preview cache must not interrupt a call. */ }
    void this.historyStore.putCalls(accountKey, snapshot).catch(() => undefined);
  }

  private async loadPersistentHistory(): Promise<void> {
    const scope = this.callAccountScope();
    const accountKeys = await this.localAccountKeys();
    if (this.callAccountScope() !== scope || !accountKeys.length) {
      return;
    }
    const groups = await Promise.all(accountKeys.map((accountKey) => this.historyStore.calls(accountKey).catch(() => [])));
    if (this.callAccountScope() !== scope) return;
    const merged = this.uniqueHistory([...this.history(), ...groups.flat()]);
    if (merged.length) {
      this.history.set(merged);
      this.saveHistory(merged);
    }
  }

  private uniqueHistory(items: CallSession[]): CallSession[] {
    const map = new Map<string, CallSession>();
    const rank = (call: CallSession) => isTerminalCall(call) ? 2 : call.status === 'Active' ? 1 : 0;
    for (const item of items) {
      if (!item?.id) {
        continue;
      }
      const previous = map.get(item.id);
      // startedAt is the start of the call, not the revision of the snapshot.
      // Memory comes first. A delayed disk read may advance its state, never
      // downgrade it or override a room we explicitly rejoined on this device.
      if (!previous || (this.activeCall()?.id !== item.id && rank(item) > rank(previous))) {
        map.set(item.id, item);
      }
    }
    return [...map.values()]
      .sort((left, right) => Date.parse(right.startedAt || '') - Date.parse(left.startedAt || ''))
      .slice(0, 80);
  }

  private localAccountKey(): string | null {
    return this.auth.session()?.user.id ?? null;
  }

  private callAccountScope(): string {
    const session = this.auth.session();
    return JSON.stringify([session?.user.id ?? '', session?.device?.id ?? '', this.auth.sessionGeneration?.() ?? 0]);
  }

  private currentCallGuard(call: CallSession): () => boolean {
    const scope = this.callAccountScope();
    const generation = this.callGeneration;
    return () => this.callAccountScope() === scope && generation === this.callGeneration
      && this.activeCall()?.id === call.id;
  }

  private async localAccountKeys(): Promise<string[]> {
    const userId = this.auth.session()?.user.id;
    if (!userId) {
      return [];
    }
    return this.historyStore.accountKeysForUser(userId).catch(() => [userId]);
  }

  silenceRinging(): void {
    const callId = this.activeCall()?.id;
    if (!callId || this.phase() !== 'ringing' || this.ringSilenced()) return;
    this.silentCallId.set(callId);
    this.stopRingingTone();
    const userId = this.currentUserId();
    const deviceId = this.currentDeviceId();
    if (userId && deviceId) void this.nativeDevice.silenceIncomingCall?.(callId, { userId, deviceId });
  }

  private startRingingTone(phase: CallPhase): void {
    const call = this.activeCall();
    if (!call || this.phase() !== phase || this.reconnecting() ||
        (phase !== 'calling' && phase !== 'ringing' && phase !== 'connecting')) return;
    if (this.tone?.callId === call.id && this.tone.phase === phase) return;
    this.stopRingingTone();
    // Android's call channel owns the ringer, including DND and the system volume.
    if (phase === 'ringing' && (this.ringSilenced() || Capacitor.getPlatform() === 'android')) return;
    const deadline = phase === 'connecting' ? Date.now() + 20_000 : callRingDeadline(call.startedAt);
    try {
      const player = playLocalCue(phase, deadline, () => {
        if (this.tone?.callId !== call.id || this.tone.phase !== phase) return;
        this.tone = null;
        this.ringToneStream.set(null);
      });
      if (player) {
        this.tone = { callId: call.id, phase, stop: player.stop };
        this.ringToneStream.set(player.stream);
      }
    } catch {
      // A blocked audio context must never prevent accepting a call.
    }
  }

  private stopRingingTone(): void {
    const previous = this.tone;
    this.tone = null;
    previous?.stop();
    this.ringToneStream.set(null);
  }

  private discardExpiredInvitation(call: CallSession): boolean {
    const deadline = callRingDeadline(call.startedAt);
    if (deadline > Date.now()) return false;
    this.addHistory({ ...call, status: 'Missed', endedAt: new Date(deadline).toISOString() });
    void this.nativeDevice.clearIncomingCall(call.id).catch(() => undefined);
    return true;
  }

  private scheduleRingTimeout(call: CallSession): void {
    this.clearRingTimeout();
    if (!call?.id || !this.isWaitingForAnswer()) {
      return;
    }
    const current = this.currentCallGuard(call);
    const timer = window.setTimeout(() => {
      if (current() && this.ringTimeout === timer) void this.handleRingTimeout(call.id);
    }, Math.max(0, callRingDeadline(call.startedAt) - Date.now()));
    this.ringTimeout = timer;
  }

  private clearRingTimeout(): void {
    if (this.ringTimeout !== null) {
      window.clearTimeout(this.ringTimeout);
      this.ringTimeout = null;
    }
  }

  private async handleRingTimeout(callId: string): Promise<void> {
    const call = this.activeCall();
    if (!call || call.id !== callId || !this.isWaitingForAnswer()) {
      return;
    }

    const current = this.currentCallGuard(call);
    this.stopRingingTone();
    const endedAt = new Date().toISOString();
    // Only the originating session times out the whole direct call. An
    // unanswered invitation on another device expires locally.
    if (this.isGroupCall(call) || call.initiatorUserId !== this.currentUserId()) {
      this.addHistory({ ...call, status: 'Missed', endedAt });
      this.cleanup({ remember: false });
      this.showCallResult({call,kind:'missed',incoming:call.initiatorUserId !== this.currentUserId()});
      return;
    }
    this.timedOutCallIds.add(call.id);
    try {
      const ended = await this.withTimeout(firstValueFrom(this.api.post<CallSession>(`/calls/${encodeURIComponent(call.id)}/end`, {
        clientSessionId: this.callSignalSessionId, reason: 'timeout',
      })), 15000, 'No se pudo confirmar el cierre de la llamada.');
      if (!current()) return;
      if (!ended.endedAt && ended.status !== 'Ended') {
        this.timedOutCallIds.delete(call.id);
        if (this.activeCall()?.id === call.id) {
          this.activeCall.set(ended);
          this.setConnectingPhase();
          this.clearRingTimeout();
        }
        return;
      }
      const missedCall = {
        ...ended,
        status: 'Missed',
        endedAt: ended.endedAt || endedAt,
      };
      await this.recordCallSystemOnce(missedCall, 'missed-call');
      if (current()) this.addHistory(missedCall);
    } catch {
      // A live answer can beat a lost timeout acknowledgement. Marking it
      // missed would also suppress every subsequent offer and ICE candidate.
      if (!current() || !this.isWaitingForAnswer()) {
        this.timedOutCallIds.delete(call.id);
        return;
      }
      const missedCall = {
        ...call,
        status: 'Missed',
        endedAt,
      };
      await this.recordCallSystemOnce(missedCall, 'missed-call');
      if (current() && this.isWaitingForAnswer()) this.addHistory(missedCall);
    } finally {
      if (current() && this.activeCall()?.id === callId && this.isWaitingForAnswer()) {
        this.cleanup({ remember: false });
        this.showCallResult({call,kind:'missed',incoming:false});
      }
    }
  }

  private durationMsForCall(call: Pick<CallSession, 'startedAt' | 'endedAt'>): number {
    const started = Date.parse(call.startedAt || '');
    const ended = Date.parse(call.endedAt || '') || Date.now();
    if (!Number.isFinite(started) || !Number.isFinite(ended)) {
      return 0;
    }
    return Math.max(0, ended - started);
  }

  private async receiveGroupCallStarted(payload: unknown): Promise<void> {
    const value = payload as Partial<GroupCallRoom> & Partial<CallSession> & { call?: CallSession };
    const baseCall = value.call ?? (value.id ? value as CallSession : null);
    if (!baseCall?.id) {
      return;
    }
    const conversationId = value.conversationId || value.groupId || baseCall.conversationId || baseCall.groupId || null;
    const call = this.withGroupRoomMetadata({
      ...baseCall,
      conversationId: baseCall.conversationId || conversationId,
      groupId: baseCall.groupId || value.groupId || conversationId,
      roomId: baseCall.roomId || value.roomId || baseCall.id,
      participantUserIds: baseCall.participantUserIds || value.participantUserIds || [],
      isGroupRoom: true,
    }, conversationId, true);
    await this.receiveIncoming(call);
  }

  private withGroupRoomMetadata(call: CallSession, conversationId: string | null, groupCall: boolean): CallSession {
    if (!groupCall) {
      return call;
    }
    const resolvedConversationId = call.conversationId || conversationId || call.groupId || null;
    return {
      ...call,
      conversationId: resolvedConversationId,
      groupId: call.groupId || resolvedConversationId,
      roomId: call.roomId || call.id,
      isGroupRoom: true,
    };
  }

  private rememberGroupRoom(call: CallSession | null | undefined): void {
    if (!call || !this.isGroupCall(call) || !call.conversationId) {
      return;
    }
    if (isTerminalCall(call)) { this.forgetGroupRoom(call); return; }
    const previous = this.activeGroupRoomForConversation(call.conversationId);
    if (previous && previous.call.id !== call.id && Date.parse(previous.startedAt) > Date.parse(call.startedAt)) return;
    this.groupRoomRevisions.set(call.conversationId, (this.groupRoomRevisions.get(call.conversationId) ?? 0) + 1);
    const room: GroupCallRoom = {
      roomId: call.roomId || call.id,
      groupId: call.groupId || call.conversationId,
      conversationId: call.conversationId,
      call,
      participantUserIds: call.participantUserIds ?? [],
      joinedParticipantIds: call.joinedParticipantIds ?? Object.keys(call.participantSessions ?? {}),
      startedAt: call.startedAt || new Date().toISOString(),
      endedAt: call.endedAt ?? null,
    };
    this.activeGroupRooms.update((rooms) => ({ ...rooms, [room.conversationId]: room }));
  }

  private forgetGroupRoom(call: CallSession | null | undefined): void {
    const conversationId = call?.conversationId || call?.groupId;
    if (!conversationId) {
      return;
    }
    const known = this.activeGroupRoomForConversation(conversationId);
    if (call?.id && known && known.call.id !== call.id) return;
    this.groupRoomRevisions.set(conversationId, (this.groupRoomRevisions.get(conversationId) ?? 0) + 1);
    this.activeGroupRooms.update((rooms) => {
      if (!rooms[conversationId]) {
        return rooms;
      }
      const next = { ...rooms };
      delete next[conversationId];
      return next;
    });
  }

  private isGroupConversationId(conversationId: string | null | undefined): boolean {
    if (!conversationId) {
      return false;
    }
    const conversation = this.chat.conversations().find((item) => item.id === conversationId);
    return String(conversation?.type || '').toLowerCase() === 'group';
  }

  private async recordCallSystemOnce(
    call: CallSession,
    event: 'call-rejected' | 'call-ended' | 'missed-call' | 'call-failed',
    durationMs = 0,
  ): Promise<void> {
    if (!call?.id || this.systemLoggedCallIds.has(`${call.id}:${event}`)) {
      return;
    }
    const key = `${call.id}:${event}`;
    this.systemLoggedCallIds.add(key);
    await this.chat.recordCallSystemMessage(call, event, durationMs).catch(() => {
      this.systemLoggedCallIds.delete(key);
    });
  }

  private async directoryForUser(userId: string, deviceId?: string): Promise<PublicKeyDirectory | null> {
    const call = this.activeCall();
    const scope = this.callAccountScope(), generation = this.callGeneration;
    const current = () => scope === this.callAccountScope() && generation === this.callGeneration &&
      call?.id === this.activeCall()?.id;
    const key = JSON.stringify([scope, generation, call?.id, userId, deviceId]);
    const cached = this.directories.get(key);
    if (cached) return cached;
    const pending = this.directoryRequests.get(key);
    if (pending) return pending;

    // The SDP and the initial burst of ICE candidates share a single read.
    // New accounts can answer before their first key publication is visible.
    const request = (async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt) await firstValueFrom(timer(750));
        if (!current()) return null;
        try {
          const rows = await firstValueFrom(this.api.post<PublicKeyDirectory[]>('/keys/batch',
            { userIds: [userId], aliases: [] }).pipe(timeout(8_000)));
          if (!current()) return null;
          const directory = Array.isArray(rows) ? rows.find(row => row.userId === userId) : null;
          if (directory?.devices?.some(device => device.deviceId && (!deviceId || device.deviceId === deviceId)
              && device.keyBundle?.identityKey)) {
            if (call) this.directories.set(key, directory);
            return directory;
          }
        } catch (error) {
          const failure = error as { status?: number; name?: string } | null;
          if (![0, 408, 502, 503, 504].includes(failure?.status ?? -1) && failure?.name !== 'TimeoutError') return null;
        }
        if (!current() || navigator.onLine === false) return null;
      }
      return null;
    })();
    this.directoryRequests.set(key, request);
    try { return await request; }
    finally { if (this.directoryRequests.get(key) === request) this.directoryRequests.delete(key); }
  }

  private isWaitingForAnswer(): boolean {
    return this.phase() === 'ringing' || this.phase() === 'calling';
  }
}
