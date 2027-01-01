import { signal } from '@angular/core';
import { fakeAsync, flushMicrotasks, TestBed, tick } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of, Subject, throwError } from 'rxjs';
import { CallsService } from './calls.service';
import { AuthService } from './auth.service';
import { CallAudioOutputService } from './call-audio-output.service';
import { CallGameSessionService } from './call-game-session.service';
import { GroupCallCryptoService } from './group-call-crypto.service';
import { NativeScreenShareService } from './native-screen-share.service';
import { ChatService } from './chat.service';
import { CryptoService } from './crypto.service';
import { LocalHistoryService } from './local-history.service';
import { NativeDeviceService } from './native-device.service';
import { NivraApiService } from './nivra-api.service';
import { SignalrService } from './signalr.service';
import { CallSession } from '../models/nivra.models';

describe('call session isolation', () => {
  let service: CallsService;
  let api: { post: jasmine.Spy; get: jasmine.Spy; patch: jasmine.Spy };
  const invitation: CallSession = {
    id: 'incoming', initiatorUserId: 'peer', participantUserIds: ['me', 'peer'],
    type: 'Voice', status: 'Ringing', startedAt: new Date().toISOString(),
  };

  function peer(state: RTCPeerConnectionState = 'connected') {
    const connection = { connectionState: state, iceConnectionState: state,
      signalingState: 'stable', remoteDescription: null,
      getReceivers: () => [], getSenders: () => [], close: jasmine.createSpy('close') };
    return { connection, pendingIce: [], iceRestartAttempts: 0, disconnectTimer: null,
      makingOffer: false, ignoreOffer: false, isSettingRemoteAnswerPending: false, negotiationQueued: false };
  }

  beforeEach(() => {
    invitation.startedAt = new Date().toISOString();
    api = {
      post: jasmine.createSpy().and.returnValue(of(invitation)),
      get: jasmine.createSpy().and.callFake((path: string) => of(path === '/calls/ice-config' ? { iceServers: [], relayOnly: false } : invitation)),
      patch: jasmine.createSpy().and.returnValue(of({ ...invitation, type: 'Video', status: 'Active' })),
    };
    TestBed.configureTestingModule({ providers: [
      CallsService,
      { provide: AuthService, useValue: { session: signal({ user: { id: 'me' }, device: { id: 'shared-device' } }) } },
      { provide: NivraApiService, useValue: api },
      { provide: Router, useValue: { navigateByUrl: jasmine.createSpy() } },
      { provide: ChatService, useValue: { conversations: signal([]), participantDisplayName: (id: string) => id } },
      { provide: CryptoService, useValue: {} },
      { provide: LocalHistoryService, useValue: { accountKeysForUser: async () => [], calls: async () => [], putCalls: async () => undefined } },
      { provide: NativeDeviceService, useValue: {
        onNativeCallAction: () => Promise.resolve(null), clearIncomingCall: () => Promise.resolve(),
        showIncomingCall: () => Promise.resolve(),
        setActiveCall: () => Promise.resolve(false),
      } },
      { provide: SignalrService, useValue: { events$: new Subject() } },
      { provide: CallAudioOutputService, useValue: { sync: jasmine.createSpy(), setCallSession: jasmine.createSpy(), resume: jasmine.createSpy().and.resolveTo(), playbackBlocked: signal(false) } },
      { provide: CallGameSessionService, useValue: { configure: jasmine.createSpy(), reset: jasmine.createSpy(), transport: { detachPeer: jasmine.createSpy(), attachDirect: jasmine.createSpy() } } },
      { provide: GroupCallCryptoService, useValue: { updateRoster: jasmine.createSpy().and.resolveTo(), clear: jasmine.createSpy(), isMediaKeySignal: () => false } },
      { provide: NativeScreenShareService, useValue: { stop: jasmine.createSpy().and.resolveTo(), supported: () => false } },
    ] });
    service = TestBed.inject(CallsService);
    spyOn<any>(service, 'addHistory');
    spyOn<any>(service, 'startRingingTone');
    spyOn<any>(service, 'scheduleRingTimeout');
  });

  afterEach(() => service.ngOnDestroy());

  it('silences only the displayed invitation and leaves answer, session and speaker intact', () => {
    const native = TestBed.inject(NativeDeviceService);
    const silence = native.silenceIncomingCall = jasmine.createSpy().and.resolveTo();
    service.activeCall.set(invitation);
    service.phase.set('ringing');
    const stop = spyOn<any>(service, 'stopRingingTone');
    service.silenceRinging();
    service.silenceRinging();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(silence).toHaveBeenCalledOnceWith('incoming', {userId:'me', deviceId:'shared-device'});
    expect(service.ringSilenced()).toBeTrue();
    expect(service.phase()).toBe('ringing');
    expect(service.speaker()).toBeTrue();
    expect(api.post).not.toHaveBeenCalled();
    service.activeCall.set({ ...invitation, id: 'different' });
    expect(service.ringSilenced()).toBeFalse();
  });

  it('sends the native alert the recipient scope and original deadline on late delivery', async () => {
    const show = spyOn(TestBed.inject(NativeDeviceService), 'showIncomingCall').and.resolveTo();
    const start = Date.now() - 20_000;
    await (service as any).receiveIncoming({ ...invitation, type: 'Video', startedAt: new Date(start).toISOString() });
    expect(show).toHaveBeenCalledWith(jasmine.objectContaining({
      callId: invitation.id, callType: 'Video', isGroup: false, recipientUserId: 'me',
      recipientDeviceId: 'shared-device', expiresAt: String(start + 45_000),
    }));
  });

  function directRelayFixture(initiator = 'me', upgraded = false): CallSession {
    return {
      ...invitation, initiatorUserId: initiator, status: 'Active', mediaEncryption: 'livekit-e2ee-v1',
      participantSessions: {
        me: { deviceId: 'shared-device', clientSessionId: (service as any).callSignalSessionId, supportsEncryptedRelay: true, encryptedRelayActive: upgraded },
        peer: { deviceId: 'phone', clientSessionId: 'other', supportsEncryptedRelay: true, encryptedRelayActive: upgraded },
      },
    };
  }

  function connectPair(initiator = 'me') {
    spyOn<any>(service, 'pollPersistedSignals').and.resolveTo();
    (service as any).groupCrypto.supported = () => true;
    const direct = directRelayFixture(initiator);
    const activePeer = peer('connecting');
    service.activeCall.set(direct);
    (service as any).peers.set('peer', activePeer);
    (service as any).setConnectingPhase();
    return activePeer;
  }

  it('allows only the caller to switch to the same direct encrypted room after 5s and ignores a late P2P poll', fakeAsync(() => {
    const migration = spyOn<any>(service, 'migrateDirectCallToGroupRoom').and.resolveTo();
    api.post.and.returnValue(of(directRelayFixture('me', true)));
    connectPair();
    (service as any).scheduleDirectRelay();
    tick(4_999);
    expect(api.post).not.toHaveBeenCalled();
    tick(1);
    expect(api.post).toHaveBeenCalledOnceWith('/calls/incoming/upgrade-to-livekit', {clientSessionId: (service as any).callSignalSessionId});
    void (service as any).applyActiveCallUpdate(directRelayFixture());
    void (service as any).applyActiveCallUpdate(directRelayFixture('me', true));
    flushMicrotasks();
    expect(migration).toHaveBeenCalledTimes(1);
    expect(service.isGroupCall(service.activeCall())).toBeFalse();
    expect((service as any).usesRoomTransport(service.activeCall())).toBeTrue();
    (service as any).cleanup({ remember: false });
  }));

  it('keeps the recipient on direct transport until a committed update arrives', fakeAsync(() => {
    const migration = spyOn<any>(service, 'migrateDirectCallToGroupRoom').and.resolveTo();
    connectPair('peer');
    tick(5_100);
    expect(api.post).not.toHaveBeenCalled();
    void (service as any).applyActiveCallUpdate(directRelayFixture('peer', true));
    flushMicrotasks();
    expect(migration).toHaveBeenCalledTimes(1);
    (service as any).cleanup({ remember: false });
  }));

  it('cancels the relay for a healthy peer, gives ICE 5s after path loss and stops on hangup', fakeAsync(() => {
    const remote = connectPair();
    tick(4_800);
    remote.connection.connectionState = 'connected';
    remote.connection.iceConnectionState = 'connected';
    (service as any).setConnectedPhase();
    tick(1_000);
    expect(api.post).not.toHaveBeenCalled();
    remote.connection.connectionState = 'failed';
    remote.connection.iceConnectionState = 'failed';
    const restart = spyOn<any>(service, 'createAndSendOffer').and.resolveTo();
    spyOn<any>(service, 'shouldCreateOfferTo').and.returnValue(true);
    void (service as any).restartIceForPeer('peer');
    tick(4_900);
    expect(restart).toHaveBeenCalledWith('peer', true);
    expect(api.post).not.toHaveBeenCalled();
    (service as any).cleanup({ remember: false });
    tick(700);
    expect(api.post).not.toHaveBeenCalled();
  }));

  it('moves the initial deadline forward when ICE fails, without switching for an older client', fakeAsync(() => {
    connectPair();
    (service as any).scheduleDirectRelay(true);
    tick(1);
    expect(api.post).toHaveBeenCalledTimes(1);
    const legacy = directRelayFixture();
    legacy.participantSessions!['peer'].supportsEncryptedRelay = false;
    service.activeCall.set(legacy);
    (service as any).scheduleDirectRelay(true);
    tick(5_001);
    expect(api.post).toHaveBeenCalledTimes(1);
    (service as any).cleanup({ remember: false });
  }));

  it('keeps healthy direct media off LiveKit even if the connected event is late', fakeAsync(() => {
    const remote = connectPair();
    const credentials = spyOn<any>(service, 'liveKitCredentialsForCall');
    const connect = spyOn<any>(service, 'connectLiveKitRoom');
    tick(4_999);
    remote.connection.iceConnectionState = 'connected';
    tick(15_000);
    expect(service.phase()).toBe('connected');
    expect(api.post).not.toHaveBeenCalled();
    expect(credentials).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    (service as any).cleanup({ remember: false });
  }));

  it('reconciles a lost upgrade response from polling without repeating the POST', fakeAsync(() => {
    const migrate = spyOn<any>(service, 'migrateDirectCallToGroupRoom').and.resolveTo();
    api.post.and.returnValue(throwError(() => ({ status: 0 })));
    connectPair();
    tick(5_000);
    void (service as any).applyActiveCallUpdate(directRelayFixture());
    (service as any).scheduleDirectRelay(true);
    tick(50);
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(migrate).not.toHaveBeenCalled();
    void (service as any).applyActiveCallUpdate(directRelayFixture('me', true));
    flushMicrotasks();
    expect(migrate).toHaveBeenCalledTimes(1);
    (service as any).cleanup({ remember: false });
  }));

  for (const recovers of [true, false]) {
    it(`restarts ICE once on a double disconnect and ${recovers ? 'stays direct on recovery' : 'upgrades after 5s'}`, fakeAsync(() => {
      const remote = connectPair();
      const restart = spyOn<any>(service, 'createAndSendOffer').and.resolveTo();
      spyOn<any>(service, 'migrateDirectCallToGroupRoom').and.resolveTo();
      api.post.and.returnValue(of(directRelayFixture('me', true)));
      (service as any).setConnectedPhase();
      remote.connection.connectionState = remote.connection.iceConnectionState = 'disconnected';
      (service as any).schedulePeerDisconnectRecovery('peer', remote.connection);
      (service as any).handlePeerIceState('peer', remote.connection);
      tick(4_999);
      expect(restart).toHaveBeenCalledOnceWith('peer', true);
      expect(api.post).not.toHaveBeenCalled();
      if (recovers) {
        remote.connection.connectionState = remote.connection.iceConnectionState = 'connected';
        (service as any).handlePeerIceState('peer', remote.connection);
      }
      tick(1);
      expect(api.post).toHaveBeenCalledTimes(recovers ? 0 : 1);
      expect((service as any).usesRoomTransport(service.activeCall())).toBe(!recovers);
      (service as any).cleanup({ remember: false });
    }));
  }

  it('restarts ICE on a new network before a disconnect event without charging for a healthy path', fakeAsync(() => {
    const remote = connectPair();
    const restart = spyOn<any>(service, 'createAndSendOffer').and.resolveTo();
    remote.connection.connectionState = remote.connection.iceConnectionState = 'connected';
    (service as any).setConnectedPhase();
    void (service as any).recoverAfterNetworkChange(true);
    tick(5_001);
    expect(restart).toHaveBeenCalledOnceWith('peer', true);
    expect(service.phase()).toBe('connected');
    expect(api.post).not.toHaveBeenCalled();
    (service as any).cleanup({ remember: false });
  }));

  it('drops a pending direct offer if the encrypted room takes over before delivery', async () => {
    const direct = directRelayFixture();
    service.activeCall.set(direct);
    let finish!: (value: string) => void;
    spyOn<any>(service, 'encryptCallSignalForUser').and.returnValue(new Promise<string>(resolve => finish = resolve));
    const pending = (service as any).sendCallSignal(direct, 'peer', 'offer', {});
    service.activeCall.set(directRelayFixture('me', true));
    finish('delayed-offer');
    await pending;
    expect(api.post).not.toHaveBeenCalled();
  });

  it('keeps direct tracks through a failed room join and retires the peer only after a successful retry', async () => {
    const remote = connectPair();
    const local = document.createElement('canvas').captureStream();
    const camera = local.getVideoTracks()[0];
    const pending = document.createElement('canvas').captureStream();
    const pendingCamera = pending.getVideoTracks()[0];
    service.localStream.set(local);
    (service as any).pendingRemoteStreams.set('peer', pending);
    const relay = directRelayFixture('me', true);
    relay.type = 'Video';
    const connect = spyOn<any>(service, 'connectLiveKitRoom').and.rejectWith(new Error('offline'));
    await (service as any).applyActiveCallUpdate(relay);
    await (service as any).groupMigrationPromise;
    expect(service.phase()).toBe('failed');
    expect(remote.connection.close).not.toHaveBeenCalled();
    expect(camera.readyState).toBe('live');
    expect(pendingCamera.readyState).toBe('live');
    const disconnect = jasmine.createSpy().and.resolveTo();
    connect.and.callFake(async () => {
      expect(service.optimizingConnection()).toBeTrue();
      expect(remote.connection.close).not.toHaveBeenCalled();
      (service as any).liveKitRoom = { disconnect, removeAllListeners: jasmine.createSpy() };
      (service as any).setConnectedPhase();
    });
    await service.retryConnection();
    expect(remote.connection.close).toHaveBeenCalledTimes(1);
    expect((service as any).pendingRemoteStreams.size).toBe(0);
    expect(pendingCamera.readyState).toBe('ended');
    expect(camera.readyState).toBe('live');
    expect(service.optimizingConnection()).toBeFalse();
    service.releaseLocalResources();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(camera.readyState).toBe('ended');
  });

  it('publishes the existing direct microphone and camera without reacquiring either', async () => {
    const call = directRelayFixture('me', true);
    call.type = 'Video';
    service.activeCall.set(call);
    (service as any).peers.set('peer', peer('connecting'));
    const audio = {kind: 'audio', readyState:'live', enabled:true, stop: jasmine.createSpy()};
    const video = {kind: 'video', readyState:'live', enabled:true, stop: jasmine.createSpy()};
    service.localStream.set({getAudioTracks:()=>[audio],getVideoTracks:()=>[video],getTracks:()=>[audio,video]} as unknown as MediaStream);
    const publishTrack = jasmine.createSpy().and.resolveTo();
    const room = {localParticipant:{publishTrack}};
    (service as any).liveKitRoom = room;
    await (service as any).publishLiveKitLocalMedia(room, call, true);
    expect(publishTrack).toHaveBeenCalledWith(audio, {source: 'microphone'});
    expect(publishTrack).toHaveBeenCalledWith(video, {source: 'camera', simulcast:false});
    expect(video.stop).not.toHaveBeenCalled();
    (service as any).liveKitRoom = null;
  });

  function ownedGroup(): CallSession {
    return {
      ...invitation, status: 'Active', type: 'Video', isGroupRoom: true, mediaEncryption: 'livekit-e2ee-v1',
      participantSessions: { me: { deviceId: 'shared-device', clientSessionId: (service as any).callSignalSessionId } },
    };
  }

  it('does not turn state snapshots into immediate recursive polling or overlap an in-flight read', fakeAsync(() => {
    const poll = spyOn<any>(service, 'pollPersistedSignals').and.resolveTo();
    const call = { ...invitation, status: 'Active' };
    service.activeCall.set(call);
    TestBed.flushEffects();
    expect(poll).toHaveBeenCalledTimes(1);
    (service as any).signalPollInFlight = true;
    tick(500);
    service.activeCall.set({ ...call, joinedParticipantIds: ['me', 'peer'] });
    TestBed.flushEffects();
    expect((service as any).signalPollInFlight).toBeTrue();
    tick(999);
    expect(poll).toHaveBeenCalledTimes(1);
    tick(1);
    expect(poll).toHaveBeenCalledTimes(2);
    service.releaseLocalResources();
  }));

  it('does not persist identical API snapshots again but applies a changed roster', async () => {
    const call = { ...invitation, status: 'Active' };
    service.activeCall.set(call);
    service.phase.set('connected');
    await (service as any).applyActiveCallUpdate({ ...call, participantUserIds: [...call.participantUserIds] });
    expect(service.activeCall()).toBe(call);
    expect((service as any).addHistory).not.toHaveBeenCalled();
    await (service as any).applyActiveCallUpdate({ ...call, joinedParticipantIds: ['peer'] });
    expect(service.activeCall()?.joinedParticipantIds).toEqual(['peer']);
    expect((service as any).addHistory).toHaveBeenCalledTimes(1);
  });

  it('retries a transient ICE read once after a radio handover without sending another call start', fakeAsync(() => {
    api.get.and.returnValues(throwError(() => ({ status: 503 })), of({ relayOnly: false, iceServers: [] }));
    let ready = false;
    void (service as any).loadIceConfiguration().then(() => ready = true);
    tick(749);
    expect(api.get).toHaveBeenCalledTimes(1);
    tick(1);
    expect(ready).toBeTrue();
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(api.post).not.toHaveBeenCalled();
  }));

  it('cancels a delayed ICE read after hangup and never retries a denial', fakeAsync(() => {
    api.get.and.returnValues(throwError(() => ({ status: 0 })), throwError(() => ({ status: 403 })));
    void (service as any).loadIceConfiguration().catch(() => undefined);
    service.releaseLocalResources();
    let denied = false;
    void (service as any).loadIceConfiguration().catch(() => denied = true);
    tick(1_500);
    expect(denied).toBeTrue();
    expect(api.get).toHaveBeenCalledTimes(2);
  }));

  it('does not start direct capture when an old acceptance crosses a group migration', async () => {
    const call = { ...invitation, status: 'Active' };
    service.activeCall.set(call);
    service.phase.set('connecting');
    let finish!: () => void;
    const ice = spyOn<any>(service, 'loadIceConfiguration').and.returnValue(new Promise<void>(resolve => finish = resolve));
    const capture = spyOn<any>(service, 'prepareMedia');
    const accepted = { callId: call.id, signalType: 'accepted', fromUserId: 'peer' };
    const pending = (service as any).handleCallSignal(accepted);
    service.activeCall.set(ownedGroup());
    finish(); await pending;
    await (service as any).handleCallSignal(accepted);
    expect(ice).toHaveBeenCalledTimes(1);
    expect(capture).not.toHaveBeenCalled();
  });

  it('limits an interrupted encrypted room to one retry and retains the camera and mute intent', fakeAsync(() => {
    const call = ownedGroup();
    (service as any).livekit = { DisconnectReason: { SIGNAL_CLOSE: 9 } };
    service.activeCall.set(call);
    service.phase.set('connected');
    service.cameraOff.set(false);
    service.muted.set(true);
    const retryRoom = spyOn(service, 'retryConnection').and.resolveTo();
    (service as any).handleRoomDisconnect(9);
    void (service as any).applyActiveCallUpdate({ ...call, joinedParticipantIds: ['me', 'peer'] });
    tick(1_499);
    expect(retryRoom).not.toHaveBeenCalled();
    tick(1);
    void (service as any).recoverAfterNetworkChange(true);
    expect(retryRoom).toHaveBeenCalledOnceWith(false);
    expect(service.cameraOff()).toBeFalse();
    expect(service.muted()).toBeTrue();
  }));

  it('recovers an interrupted encrypted room if the radio returns without an online event', fakeAsync(() => {
    const online = spyOnProperty(navigator, 'onLine', 'get').and.returnValue(false);
    (service as any).livekit = { DisconnectReason: { UNKNOWN_REASON: 0 } };
    service.activeCall.set(ownedGroup());
    service.phase.set('connected');
    (service as any).reconnectingState.set(true);
    const retry = spyOn(service, 'retryConnection').and.resolveTo();
    (service as any).handleRoomDisconnect(0);
    tick(3500);
    expect(retry).not.toHaveBeenCalled();
    online.and.returnValue(true);
    tick(2000);
    expect(retry).toHaveBeenCalledOnceWith(false);
    expect((service as any).pendingRoomRecovery).toBeNull();
  }));

  it('stops checking an offline room at its deadline and never rejoins it late', fakeAsync(() => {
    const online = spyOnProperty(navigator, 'onLine', 'get').and.returnValue(false);
    (service as any).livekit = { DisconnectReason: { SIGNAL_CLOSE: 9 } };
    service.activeCall.set(ownedGroup());
    service.phase.set('connected');
    const retry = spyOn(service, 'retryConnection').and.resolveTo();
    (service as any).handleRoomDisconnect(9);
    tick(30000);
    expect(service.reconnecting()).toBeFalse();
    online.and.returnValue(true);
    void (service as any).recoverAfterNetworkChange(true);
    expect(retry).not.toHaveBeenCalled();
  }));

  it('never automatically reopens a removed or unencrypted room on network or visibility changes', fakeAsync(() => {
    (service as any).livekit = { DisconnectReason: { PARTICIPANT_REMOVED: 4, SIGNAL_CLOSE: 9 } };
    const retryRoom = spyOn(service, 'retryConnection').and.resolveTo();
    service.activeCall.set(ownedGroup());
    service.phase.set('connected');
    (service as any).handleRoomDisconnect(4);
    expect(service.activeCall()).toBeNull();
    service.activeCall.set({ ...ownedGroup(), id: 'next-call' });
    service.phase.set('connected');
    (service as any).failLiveKitRoom('Se perdió el cifrado.');
    void (service as any).recoverAfterNetworkChange(true);
    void (service as any).recoverAfterNetworkChange();
    tick(2_000);
    expect(retryRoom).not.toHaveBeenCalled();
  }));

  it('invalidates automatic room recovery if another tab took ownership', fakeAsync(() => {
    (service as any).livekit = { DisconnectReason: { CONNECTION_TIMEOUT: 14 } };
    service.activeCall.set(ownedGroup());
    service.phase.set('connected');
    const retryRoom = spyOn(service, 'retryConnection').and.resolveTo();
    (service as any).handleRoomDisconnect(14);
    service.activeCall.set({ ...ownedGroup(), participantSessions: { me: { deviceId: 'shared-device', clientSessionId: 'different-tab' } } });
    tick(2_000);
    expect(retryRoom).not.toHaveBeenCalled();
  }));

  it('retries only the exact encrypted room grant once after a radio handover', fakeAsync(() => {
    const call = ownedGroup();
    service.activeCall.set(call);
    const grant = { token: 'test-grant', serverUrl: 'wss://room.invalid' };
    api.get.and.returnValues(throwError(() => ({ status: 503 })), of(grant));
    let received: unknown;
    void (service as any).liveKitCredentialsForCall(call, false).then((result: unknown) => received = result);
    tick(749);
    expect(api.get).toHaveBeenCalledTimes(1);
    tick(1);
    expect(received).toEqual(grant);
    expect(api.get.calls.allArgs()).toEqual(Array(2).fill([
      '/calls/incoming/room-token?clientSessionId=' + encodeURIComponent((service as any).callSignalSessionId),
    ]));
    expect(api.post).not.toHaveBeenCalled();
  }));

  it('bounds room retries and never falls back after a second failure', fakeAsync(() => {
    const call = ownedGroup();
    service.activeCall.set(call);
    api.get.and.returnValue(throwError(() => ({ status: 0 })));
    let failed = false;
    void (service as any).liveKitCredentialsForCall(call, false).catch(() => failed = true);
    tick(2_000);
    expect(failed).toBeTrue();
    expect(api.get).toHaveBeenCalledTimes(2);
  }));

  for (const change of ['hangup', 'account', 'ownership']) {
    it('cancels the pending room grant retry after a change of ' + change, fakeAsync(() => {
      const call = ownedGroup();
      service.activeCall.set(call);
      api.get.and.returnValue(throwError(() => ({ status: 502 })));
      let failed = false;
      void (service as any).liveKitCredentialsForCall(call, false).catch(() => failed = true);
      if (change === 'hangup') service.releaseLocalResources();
      if (change === 'account') (TestBed.inject(AuthService).session as any).set({ user: { id: 'other' }, device: { id: 'shared-device' } });
      if (change === 'ownership') service.activeCall.set({ ...call, participantSessions: {
        me: { deviceId: 'shared-device', clientSessionId: 'another-tab' },
      } });
      tick(800);
      expect(failed).toBeTrue();
      expect(api.get).toHaveBeenCalledTimes(1);
    }));
  }

  it('never recovers via an unrelated active room if the exact call grant disappeared', async () => {
    spyOn<any>(service, 'isGroupConversationId').and.returnValue(true);
    api.get.and.returnValue(throwError(() => ({ status: 404 })));
    await expectAsync((service as any).liveKitCredentialsForCall({ ...ownedGroup(), groupId: 'group' }, false))
      .toBeRejectedWithError(/acceso a la sala/);
    expect(api.get).toHaveBeenCalledOnceWith(jasmine.stringMatching(/^\/calls\/incoming\/room-token\?clientSessionId=/));
  });

  it('coalesces a live offer with its replay and retries a failed delivery exactly once', async () => {
    service.activeCall.set(invitation);
    service.phase.set('connecting');
    const offer = { callId: invitation.id, signalId: 's1', signalType: 'offer', fromUserId: 'peer' };
    const apply = spyOn<any>(service, 'handleWebRtcSignal').and.rejectWith(new Error('offline'));
    const deliver = () => (service as any).handleCallSignal(offer);
    await expectAsync(Promise.all([deliver(), deliver()])).toBeRejected();
    expect(apply).toHaveBeenCalledTimes(1);
    apply.and.resolveTo();
    await Promise.all([deliver(), deliver()]);
    await deliver();
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it('replays the first encrypted candidate when local keys finish restoring after a cold launch', async () => {
    service.activeCall.set(invitation);
    service.phase.set('connecting');
    service.localStream.set(new MediaStream());
    (service as any).peers.set('peer', peer('connecting'));
    const add = spyOn<any>(service, 'addOrQueueRemoteIceCandidate').and.resolveTo();
    spyOn<any>(service, 'scheduleConnectedUiReconcile');
    const keys = jasmine.createSpy().and.rejectWith(new Error('Restoring'));
    Object.assign(TestBed.inject(CryptoService), {
      currentKeyMaterial: keys,
      decryptEnvelope: jasmine.createSpy().and.resolveTo({ payload: { candidate: { candidate: 'test' } } }),
    });
    const signal = { callId: invitation.id, signalId: 'cold', signalType: 'ice', fromUserId: 'peer',
      payloadCiphertext: JSON.stringify({ v: 2, type: 'nivra-call-signal',
        recipients: [{ userId: 'me', deviceId: 'shared-device', ciphertext: 'candidate' }] }) };
    const deliver = () => (service as any).handleCallSignal(signal);
    await expectAsync(deliver()).toBeRejectedWithError('Restoring');
    expect((service as any).processedSignalIds.has('cold')).toBeFalse();
    keys.and.resolveTo({});
    await deliver();
    await deliver();
    expect(add).toHaveBeenCalledOnceWith('peer', { candidate: 'test' });
    expect(keys).toHaveBeenCalledTimes(2);
  });

  it('shares the first lookup and waits for the answering installation instead of using another device', fakeAsync(() => {
    service.activeCall.set({ ...invitation, participantSessions: { peer: { deviceId: 'new' } } });
    const older = { deviceId: 'old', keyBundle: { identityKey: 'old-key' } };
    const current = { deviceId: 'new', keyBundle: { identityKey: 'new-key' } };
    const complete = [{ userId: 'peer', devices: [older, current] }];
    api.post.and.returnValues(of([{ userId: 'peer', devices: [older] }]), of(complete), of({}), of({}));
    const own = { userId: 'me', deviceId: 'shared-device' };
    const ensureIdentity = jasmine.createSpy().and.resolveTo(own);
    Object.assign(TestBed.inject(AuthService), { ensureDeviceIdentity: ensureIdentity });
    Object.assign(TestBed.inject(CryptoService), {
      currentKeyMaterial: jasmine.createSpy().and.callFake(async () => {
        if (!ensureIdentity.calls.any()) throw new Error('Restoring');
        return own;
      }),
      parsePublicJwk: (key: string) => key,
      encryptForPublicKey: jasmine.createSpy().and.resolveTo({ ciphertext: 'sealed' }),
      base64UrlJson: (data: unknown) => JSON.stringify(data),
    });
    for (const type of ['offer', 'ice']) void (service as any).sendCallSignal(invitation, 'peer', type, {});
    tick(749);
    expect(api.post).toHaveBeenCalledOnceWith('/keys/batch', { userIds: ['peer'], aliases: [] });
    tick(1);
    expect(api.post).toHaveBeenCalledTimes(4);
    expect(ensureIdentity).toHaveBeenCalled();
    for (const [, body] of api.post.calls.allArgs().slice(2)) {
      expect(JSON.parse(body.payloadCiphertext).recipients.map((item: any) => item.deviceId)).toEqual(['new']);
    }
    service.releaseLocalResources();
    service.activeCall.set({ ...invitation, id: 'second' });
    api.post.and.returnValue(of(complete));
    void (service as any).directoryForUser('peer', 'new');
    flushMicrotasks();
    expect(api.post).toHaveBeenCalledTimes(5);
    service.releaseLocalResources();
  }));

  it('never sends a signal when cold restoration resolves with a different device', async () => {
    service.activeCall.set(invitation);
    Object.assign(TestBed.inject(CryptoService), { currentKeyMaterial: jasmine.createSpy().and.rejectWith(new Error('Restoring')) });
    Object.assign(TestBed.inject(AuthService), { ensureDeviceIdentity: jasmine.createSpy().and.resolveTo({ userId: 'me', deviceId: 'other' }) });
    await expectAsync((service as any).sendCallSignal(invitation, 'peer', 'offer', {})).toBeRejectedWithError(/llamada cambió/);
    expect(api.post).not.toHaveBeenCalled();
  });

  it('cancels a pending device lookup on hangup and does not retry authorization failures', fakeAsync(() => {
    service.activeCall.set(invitation);
    api.post.and.returnValues(of([]), throwError(() => ({ status: 403 })));
    void (service as any).directoryForUser('peer', 'new');
    flushMicrotasks();
    service.releaseLocalResources();
    tick(800);
    expect(api.post).toHaveBeenCalledTimes(1);
    service.activeCall.set({ ...invitation, id: 'next' });
    void (service as any).directoryForUser('peer', 'new');
    tick(1000);
    expect(api.post).toHaveBeenCalledTimes(2);
    service.releaseLocalResources();
  }));

  it('retains an automatic retry after slow first-call microphone preparation on the caller', fakeAsync(() => {
    const outgoing = { ...invitation, initiatorUserId: 'me' };
    service.activeCall.set(outgoing);
    service.phase.set('calling');
    let ready!: () => void;
    spyOn<any>(service, 'prepareMedia').and.returnValue(new Promise<void>(resolve => ready = resolve));
    spyOn<any>(service, 'establishAcceptedCallPeer').and.resolveTo();
    spyOn<any>(service, 'scheduleConnectedUiReconcile');
    const retry = spyOn(service, 'retryConnection').and.resolveTo();
    void (service as any).handleAcceptedCallPeer(outgoing, 'peer');
    tick(12_000);
    expect(retry).not.toHaveBeenCalled();
    ready();
    tick(8_000);
    expect(retry).toHaveBeenCalledOnceWith(false);
    expect(service.phase()).toBe('connecting');
    service.releaseLocalResources();
    tick(40_000);
    expect(retry).toHaveBeenCalledTimes(1);
  }));

  it('ignores foreign signals and late direct offers after moving to a group room', async () => {
    service.activeCall.set(invitation);
    service.phase.set('connecting');
    const apply = spyOn<any>(service, 'handleWebRtcSignal').and.resolveTo();
    const offer = { callId: invitation.id, signalType: 'offer', fromUserId: 'stranger' };
    await (service as any).handleCallSignal(offer);
    service.activeCall.set({ ...invitation, participantUserIds: ['me', 'peer', 'third'] });
    await (service as any).handleCallSignal({ ...offer, fromUserId: 'peer' });
    expect(apply).not.toHaveBeenCalled();
  });

  it('restores the restart budget only for a new path, not on every foreground event', async () => {
    const current = peer('failed');
    current.iceRestartAttempts = 3;
    service.activeCall.set(invitation);
    service.phase.set('failed');
    (service as any).peers.set('peer', current);
    const retry = spyOn(service, 'retryConnection').and.resolveTo();
    await (service as any).recoverAfterNetworkChange();
    expect(current.iceRestartAttempts).toBe(3);
    await (service as any).recoverAfterNetworkChange(true);
    expect(current.iceRestartAttempts).toBe(0);
    expect(retry).toHaveBeenCalledTimes(2);
  });

  it('opens the call screen when redialing and keeps the original media type', async () => {
    (TestBed.inject(ChatService).conversations as any).set([{id:'chat',type:'Direct',participants:[{userId:'me'},{userId:'peer'}]}]);
    service.lastResult.set({call:{...invitation,conversationId:'chat',type:'Video'},kind:'missed',incoming:false});
    const start=spyOn(service,'start').and.callFake(async()=>{service.activeCall.set(invitation);return invitation;});
    const open=spyOn(service,'openCallView').and.resolveTo(true);
    await service.redialLast(); expect(start).toHaveBeenCalledWith('Video','chat',['peer']); expect(open).toHaveBeenCalledTimes(1);
  });

  it('ignores a stale reject tap after the call was answered', async () => {
    service.activeCall.set({...invitation,status:'Active'}); service.phase.set('connected');
    const claim=spyOn<any>(service,'claimCall').and.resolveTo(true);
    await service.decline();
    expect(claim).not.toHaveBeenCalled(); expect(service.phase()).toBe('connected'); expect(service.activeCall()).not.toBeNull();
  });

  it('does not adopt an already answered direct call from a stale reject notification', async () => {
    api.get.and.returnValue(of({...invitation,status:'Active'}));
    await (service as any).rejectIncomingCallById(invitation.id);
    expect(service.activeCall()).toBeNull(); expect(api.post).not.toHaveBeenCalled();
  });

  it('saves an allowlisted quick reply in the encrypted text queue before rejecting', async () => {
    service.activeCall.set({...invitation,conversationId:'chat'}); service.phase.set('ringing');
    (TestBed.inject(ChatService).conversations as any).set([{id:'chat',type:'Direct',participants:[{userId:'me'},{userId:'peer'}]}]);
    const enqueue=jasmine.createSpy().and.resolveTo({}); (service as any).chat.enqueueText=enqueue;
    spyOn<any>(service,'claimCall').and.resolveTo(true);
    spyOn<any>(service,'sendCallSignal').and.resolveTo();
    spyOn<any>(service,'recordCallSystemOnce').and.resolveTo();
    await service.decline('busy');
    expect(enqueue).toHaveBeenCalledOnceWith(jasmine.objectContaining({id:'chat'}),'Estoy ocupado, te llamo más tarde.');
    expect(service.activeCall()).toBeNull(); expect(service.lastResult()?.replied).toBeTrue();
  });

  it('keeps reception available if private-chat access or durable reply storage fails', async () => {
    service.activeCall.set({...invitation,conversationId:'chat'}); service.phase.set('ringing');
    (TestBed.inject(ChatService).conversations as any).set([{id:'chat',type:'Direct',participants:[{userId:'me'},{userId:'peer'}]}]);
    (service as any).chat.enqueueText=jasmine.createSpy().and.rejectWith(new Error('Desbloquea el chat'));
    spyOn<any>(service,'claimCall').and.resolveTo(true);
    const signal=spyOn<any>(service,'sendCallSignal').and.resolveTo();
    await service.decline('soon');
    expect(service.activeCall()?.id).toBe(invitation.id); expect(service.error()).toBe('Desbloquea el chat');
    expect(service.quickReplyBusy()).toBeFalse(); expect(signal).not.toHaveBeenCalled();
  });

  it('rejects unknown quick replies and never sends a direct reply into a group', async () => {
    service.activeCall.set({...invitation,conversationId:'chat',isGroupRoom:true}); service.phase.set('ringing');
    const claim=spyOn<any>(service,'claimCall').and.resolveTo(true);
    await service.decline('arbitrary-text'); await service.decline('busy');
    expect(claim).not.toHaveBeenCalled(); expect(service.activeCall()).not.toBeNull();
  });

  it('never closes a replacement call after a delayed rejection signal', async () => {
    service.activeCall.set(invitation); service.phase.set('ringing');
    spyOn<any>(service,'claimCall').and.resolveTo(true);
    let finish!:()=>void;
    spyOn<any>(service,'sendCallSignal').and.returnValue(new Promise<void>(resolve=>finish=resolve));
    const pending=service.decline(); await Promise.resolve(); await Promise.resolve();
    service.activeCall.set({...invitation,id:'next'}); service.phase.set('connected');
    finish(); await pending;
    expect(service.activeCall()?.id).toBe('next'); expect(service.phase()).toBe('connected');
  });

  it('returns to the preceding screen when the call ends, preserving deliberate navigation', async () => {
    const router=TestBed.inject(Router) as any;
    router.url='/app/world'; router.navigateByUrl.and.callFake(async (path:string)=>{router.url=path;return true;});
    await service.openCallView(); service.activeCall.set(invitation);
    (service as any).cleanup({remember:false}); await Promise.resolve();
    expect(router.url).toBe('/app/world');
    await service.openCallView(); service.activeCall.set(invitation);
    router.url='/app/contacts'; (service as any).cleanup({remember:false}); await Promise.resolve();
    expect(router.url).toBe('/app/contacts');
  });

  it('refuses external return URLs restored from local settings', async () => {
    const router=TestBed.inject(Router) as any;
    router.url='/app/calls'; router.navigateByUrl.and.callFake(async (path:string)=>{router.url=path;return true;});
    localStorage.setItem('nivra.callReturn.me.shared-device','https://untrusted.test');
    await service.openCallView(); service.activeCall.set(invitation);
    (service as any).cleanup({remember:false}); await Promise.resolve();
    expect(router.url).toBe('/app/chats'); localStorage.removeItem('nivra.callReturn.me.shared-device');
  });

  it('keeps an outgoing result visible and restores the original community after autoclose', fakeAsync(() => {
    TestBed.flushEffects();
    const router=TestBed.inject(Router) as any;
    router.url='/app/communities?id=one&from=chats';
    router.navigateByUrl.and.callFake(async(path:string)=>{router.url=path;return true;});
    void service.openCallView(); flushMicrotasks();
    service.activeCall.set(invitation);service.phase.set('calling');
    (service as any).cleanup({remember:false});
    (service as any).showCallResult({call:invitation,kind:'missed',incoming:false});
    flushMicrotasks();
    expect(router.url).toBe('/app/calls');
    tick(11999);expect(service.lastResult()).not.toBeNull();
    tick(1);flushMicrotasks();
    expect(service.lastResult()).toBeNull();
    expect(router.url).toBe('/app/communities?id=one&from=chats');
  }));

  it('clears terminal realtime snapshots before they can render an active ended-call card', async () => {
    TestBed.flushEffects();
    service.activeCall.set(invitation);service.phase.set('calling');
    await (service as any).applyActiveCallUpdate({...invitation,status:'Missed',endedAt:new Date().toISOString()});
    expect(service.activeCall()).toBeNull();
    expect(service.phase()).toBe('idle');
    expect(service.lastResult()?.kind).toBe('missed');
  });

  it('applies a weak-link video budget to the sender without changing microphone or camera consent', async () => {
    spyOn<any>(service, 'networkInformation').and.returnValue({ effectiveType: '2g' });
    const parameters = { encodings: [{}] };
    const sender = { track: { kind: 'video', id: 'camera' }, getParameters: () => parameters, setParameters: jasmine.createSpy().and.resolveTo() };
    await (service as any).tuneOutgoingSender(sender);
    expect(sender.setParameters).toHaveBeenCalledWith(jasmine.objectContaining({ encodings: [jasmine.objectContaining({ maxBitrate: 180000, maxFramerate: 12 })] }));
    expect(service.localStream()).toBeNull();
  });

  it('discards a delayed participant invite response after account ownership changes', async () => {
    service.activeCall.set(invitation);
    const response = new Subject<CallSession>(); api.post.and.returnValue(response);
    const apply = spyOn<any>(service, 'applyActiveCallUpdate').and.resolveTo();
    const pending = service.inviteToCall('new-peer');
    (service as any).auth.session.set({ user: { id: 'other' }, device: { id: 'other-device' } });
    response.next({ ...invitation, participantUserIds: ['new-peer'] }); await pending;
    expect(apply).not.toHaveBeenCalled();
  });

  it('discards invitation errors from a former call rather than covering the new call', async () => {
    service.activeCall.set(invitation);
    const response = new Subject<CallSession>(); api.post.and.returnValue(response);
    const pending = service.inviteToCall('new-peer');
    service.activeCall.set({ ...invitation, id: 'next' }); service.error.set('');
    response.error(new Error('old-call-error')); await pending;
    expect(service.error()).toBe(''); expect(service.activeCall()?.id).toBe('next');
  });

  it('preserves an existing screen-capture grant while replacing a disconnected room', async () => {
    const call={...invitation,isGroupRoom:true,status:'Active'};
    service.activeCall.set(call); service.phase.set('connected');
    const screen=document.createElement('canvas').captureStream().getVideoTracks()[0];
    const camera=document.createElement('canvas').captureStream().getVideoTracks()[0];
    const capture=new MediaStream([screen]);
    (service as any).screenShareStream=capture;service.screenSharing.set(true);
    const old={removeAllListeners:jasmine.createSpy(),disconnect:jasmine.createSpy().and.resolveTo(),localParticipant:{trackPublications:new Map([
      ['screen',{source:'screen_share',track:{mediaStreamTrack:screen}}],['camera',{source:'camera',track:{mediaStreamTrack:camera}}]])}};
    (service as any).liveKitRoom=old;
    await (service as any).disconnectLiveKitRoomForReconnect();
    expect(old.disconnect).toHaveBeenCalledOnceWith(false);expect(screen.readyState).toBe('live');expect(camera.readyState).toBe('ended');
    const publish=jasmine.createSpy().and.resolveTo();
    const next={localParticipant:{setMicrophoneEnabled:jasmine.createSpy().and.resolveTo(),publishTrack:publish}};
    (service as any).liveKitRoom=next;
    await (service as any).publishLiveKitLocalMedia(next,call,true);
    expect(publish.calls.first().args[0]).toBe(screen);expect(service.screenSharing()).toBeTrue();
    expect(service.activeCall()?.id).toBe(call.id);(service as any).liveKitRoom=null;
  });

  it('does not adopt a delayed resume response after switching accounts', async () => {
    TestBed.flushEffects();const reply=new Subject<CallSession>();api.post.and.returnValue(reply);
    service.resumableCall.set(invitation);const pending=service.resumeHere();
    (service as any).auth.session.set({user:{id:'other'},device:{id:'other-phone'}});TestBed.flushEffects();
    const own={...invitation,id:'other-active'};service.activeCall.set(own);(service as any).callActionInFlight=true;
    reply.next(invitation);reply.complete();await pending;
    expect(service.activeCall()?.id).toBe(own.id);expect((service as any).callActionInFlight).toBeTrue();
  });

  it('shows transport failure instead of the old server Active status while retry is available', () => {
    const call = { ...invitation, status: 'Active' };
    service.activeCall.set(call); service.phase.set('failed');
    expect(service.callStatusLabel(call)).toBe('Sin conexión');
  });

  it('discards a delayed local call history instead of merging it into the next account', async () => {
    TestBed.flushEffects(); await Promise.resolve();
    const history = TestBed.inject(LocalHistoryService);
    spyOn(history, 'accountKeysForUser').and.resolveTo(['me']);
    let finish!: (calls: CallSession[]) => void;
    spyOn(history, 'calls').and.returnValue(new Promise(resolve => { finish = resolve; }));
    const write = spyOn(history, 'putCalls').and.resolveTo();
    const pending = (service as any).loadPersistentHistory();
    await Promise.resolve(); await Promise.resolve();
    (service as any).auth.session.set({ user: { id: 'other-account' }, device: { id: 'other-device' } });
    const own = { ...invitation, id: 'other-account-call' };
    service.history.set([own]);
    finish([invitation]); await pending;
    expect(service.history()).toEqual([own]);
    expect(write).not.toHaveBeenCalled();
  });

  it('rejects an old history read after leaving and returning to the same account', async () => {
    TestBed.flushEffects(); await Promise.resolve();
    const generation = signal(1);
    (service as any).auth.sessionGeneration = generation;
    const history = TestBed.inject(LocalHistoryService);
    spyOn(history, 'accountKeysForUser').and.resolveTo(['me']);
    let finish!: (calls: CallSession[]) => void;
    spyOn(history, 'calls').and.returnValue(new Promise(resolve => { finish = resolve; }));
    const write = spyOn(history, 'putCalls').and.resolveTo();
    const pending = (service as any).loadPersistentHistory();
    await Promise.resolve(); await Promise.resolve();
    generation.set(3);
    service.history.set([]);
    finish([invitation]); await pending;
    expect(service.history()).toEqual([]); expect(write).not.toHaveBeenCalled();
  });

  it('releases the former account call and recovery state when logout activates another saved account', () => {
    TestBed.flushEffects();
    const old = { ...invitation, id: 'old-account-call' };
    service.activeCall.set(old); service.resumableCall.set(old); service.history.set([old]);
    (service as any).auth.session.set({ user: { id: 'other-account' }, device: { id: 'other-device' } });
    TestBed.flushEffects();
    expect(service.activeCall()).toBeNull(); expect(service.resumableCall()).toBeNull();
    expect(service.history().some(call => call.id === old.id)).toBeFalse();
    expect(localStorage.getItem('nivra.callRecoveryHint') || '').not.toContain('old-account-call');
  });

  it('owns communication routing only after capture and releases it when the call ends', () => {
    const audio = TestBed.inject(CallAudioOutputService);
    service.activeCall.set(invitation);
    service.phase.set('ringing');
    TestBed.flushEffects();
    expect(audio.setCallSession).not.toHaveBeenCalledWith(invitation.id, false);
    const track = { readyState: 'live', enabled: true, stop: jasmine.createSpy() };
    service.localStream.set({ getAudioTracks: () => [track], getVideoTracks: () => [], getTracks: () => [track] } as unknown as MediaStream);
    service.phase.set('connected');
    TestBed.flushEffects();
    expect(audio.setCallSession).toHaveBeenCalledWith(invitation.id, false);
    service.activeCall.set({ ...invitation, type: 'Video' });
    TestBed.flushEffects();
    expect(audio.setCallSession).toHaveBeenCalledWith(invitation.id, true);
    (service as any).cleanup({ remember: false });
    expect(audio.setCallSession).toHaveBeenCalledWith(null);
  });

  it('prepares routing while the outgoing call rings, before microphone capture completes', () => {
    TestBed.flushEffects();
    service.activeCall.set({...invitation,initiatorUserId:'me'});
    service.phase.set('calling');
    TestBed.flushEffects();
    expect(service.localStream()).toBeNull();
    expect(TestBed.inject(CallAudioOutputService).setCallSession).toHaveBeenCalledWith(invitation.id,false);
  });

  it('keeps listen mute independent from microphone mute and communication route ownership', () => {
    const track = { readyState: 'live', enabled: true, stop: jasmine.createSpy() };
    service.localStream.set({ getAudioTracks: () => [track], getVideoTracks: () => [], getTracks: () => [track] } as unknown as MediaStream);
    service.activeCall.set(invitation);
    service.phase.set('connected');
    TestBed.flushEffects();
    const audio = TestBed.inject(CallAudioOutputService);
    (audio.setCallSession as jasmine.Spy).calls.reset();
    service.toggleOutputMute();
    TestBed.flushEffects();
    expect(service.speaker()).toBeFalse();
    expect(service.muted()).toBeFalse();
    expect(track.enabled).toBeTrue();
    expect(audio.setCallSession).not.toHaveBeenCalled();
    expect(audio.sync).toHaveBeenCalledWith({}, true);
  });

  it('reloads active rooms and call state after reconnecting on a replacement API', () => {
    const rooms = spyOn(service, 'refreshActiveGroupRooms').and.resolveTo();
    const state = spyOn<any>(service, 'pollPersistedSignals').and.resolveTo();
    service.activeCall.set(invitation);
    const realtime = TestBed.inject(SignalrService).events$;
    realtime.next({ type: 'connected', payload: null });
    realtime.next({ type: 'reconnected', payload: null });
    expect(rooms).toHaveBeenCalledTimes(2);
    expect(state.calls.allArgs()).toEqual([[invitation.id], [invitation.id]]);
  });

  it('clears a late transport failure when the real peer connects without hanging up its media', fakeAsync(() => {
    service.activeCall.set(invitation); service.phase.set('connecting');
    spyOn(service, 'retryConnection').and.resolveTo();
    (service as any).scheduleConnectionWatchdog(invitation.id);
    tick(30_000); flushMicrotasks();
    expect(service.phase()).toBe('failed'); expect(service.error()).toContain('No se pudo conectar');
    const connected = peer(); (service as any).peers.set('peer', connected);
    (service as any).reconcileHealthyConnection(invitation);
    expect(service.phase()).toBe('connected'); expect(service.error()).toBe('');
    expect(connected.connection.close).not.toHaveBeenCalled();
  }));

  it('keeps a camera-permission warning when healthy audio supersedes a connection warning', () => {
    service.activeCall.set(invitation); service.phase.set('failed');
    (service as any).setConnectionError('Transport failed');
    service.error.set('Permite la cámara; el audio continúa.');
    (service as any).peers.set('peer', peer());
    (service as any).reconcileHealthyConnection(invitation);
    expect(service.phase()).toBe('connected');
    expect(service.error()).toBe('Permite la cámara; el audio continúa.');
  });

  it('checks a healthy transport before either watchdog retries or fails a stale connecting label', fakeAsync(() => {
    service.activeCall.set(invitation); service.phase.set('connecting');
    const reconnect = spyOn(service, 'retryConnection').and.resolveTo();
    (service as any).peers.set('peer', peer());
    (service as any).scheduleConnectionWatchdog(invitation.id);
    tick(30_000); flushMicrotasks();
    expect(reconnect).not.toHaveBeenCalled();
    expect(service.phase()).toBe('connected'); expect(service.error()).toBe('');
  }));

  it('does not mistake a cached live video track for a connected transport', () => {
    service.activeCall.set(invitation); service.phase.set('connecting');
    const stream = document.createElement('canvas').captureStream();
    service.remoteStreams.set({ peer: stream });
    (service as any).peers.set('peer', peer('failed'));
    (service as any).reconcileConnectedUi(invitation.id);
    expect(service.phase()).toBe('connecting');
  });

  it('starts the connection deadline after slow answer preparation instead of timing out a permission prompt', fakeAsync(() => {
    service.activeCall.set(invitation); service.phase.set('ringing');
    let grant!: () => void;
    spyOn<any>(service, 'prepareMedia').and.callFake(async () => {
      await new Promise<void>(resolve => grant = resolve);
      const stream = new MediaStream(); service.localStream.set(stream); return stream;
    });
    spyOn<any>(service, 'loadIceConfiguration').and.resolveTo();
    spyOn<any>(service, 'broadcastControl').and.resolveTo();
    spyOn<any>(service, 'sendCallSignal').and.resolveTo();
    spyOn<any>(service, 'establishCallPeers').and.resolveTo();
    spyOn<any>(service, 'flushPendingCallSignals').and.resolveTo();
    spyOn<any>(service, 'scheduleConnectedUiReconcile');
    const retry = spyOn(service, 'retryConnection').and.resolveTo();
    void service.accept(); flushMicrotasks(); tick(31_000); flushMicrotasks();
    expect(service.phase()).toBe('connecting'); expect(service.error()).toBe('');
    expect(retry).not.toHaveBeenCalled();
    grant(); flushMicrotasks();
    tick(29_999); flushMicrotasks(); expect(service.phase()).toBe('connecting');
    tick(1); flushMicrotasks(); expect(service.phase()).toBe('failed');
  }));

  it('coalesces forced ICE refreshes while credentials are already loading', async () => {
    const response = new Subject<any>(); api.get.and.returnValue(response);
    const first = (service as any).loadIceConfiguration();
    expect((service as any).loadIceConfiguration(true)).toBe(first);
    expect((service as any).loadIceConfiguration(true)).toBe(first);
    expect(api.get).toHaveBeenCalledOnceWith('/calls/ice-config');
    response.next({ iceServers: [{ urls: 'turn:relay.example.test', username: 'fresh', credential: 'key' }], relayOnly: false }); response.complete();
    await first;
    expect((service as any).iceServers[0].username).toBe('fresh');
  });

  it('keeps relay-only privacy on a configuration failure and allows a later authenticated retry', async () => {
    api.get.and.returnValue(of({ relayOnly: true, iceServers: [{ urls: 'turns:relay.example.test:443', username: 'temporary', credential: 'secret' }] }));
    await (service as any).loadIceConfiguration();
    api.get.and.returnValue(throwError(() => new Error('offline')));
    await expectAsync((service as any).loadIceConfiguration(true)).toBeRejected();
    expect((service as any).iceTransportPolicy).toBe('relay');
    expect((service as any).iceServers[0].username).toBe('temporary');
    api.get.and.returnValue(of({ relayOnly: true, iceServers: [{ urls: 'turns:relay.example.test:443', username: 'renewed', credential: 'renewed-secret' }] }));
    await (service as any).loadIceConfiguration();
    expect((service as any).iceServers[0].username).toBe('renewed');
  });

  it('rejects relay-only configuration without an authenticated relay instead of exposing a direct connection', async () => {
    api.get.and.returnValue(of({ relayOnly: true, iceServers: [{ urls: 'stun:stun.example.test' }] }));
    await expectAsync((service as any).loadIceConfiguration()).toBeRejected();
    expect((service as any).iceConfigPromise).toBeNull();
  });

  it('does not start an A call with B credentials when connection preparation resolves after switching accounts', async () => {
    TestBed.flushEffects();
    let finish!: () => void;
    spyOn<any>(service, 'loadIceConfiguration').and.returnValue(new Promise<void>(resolve => { finish = resolve; }));
    const pending = service.start('Voice', null, ['peer']);
    (service as any).auth.session.set({ user: { id: 'B' }, device: { id: 'B-phone' } }); TestBed.flushEffects();
    finish(); await expectAsync(pending).toBeRejectedWithError(/cuenta/);
    expect(api.post).not.toHaveBeenCalled();
  });

  it('does not erase a B call or its action lock when an A start response arrives late', async () => {
    TestBed.flushEffects(); spyOn<any>(service, 'loadIceConfiguration').and.resolveTo();
    const response = new Subject<CallSession>(); api.post.and.returnValue(response);
    const pending = service.start('Voice', null, ['peer']); await Promise.resolve();
    (service as any).auth.session.set({ user: { id: 'B' }, device: { id: 'B-phone' } }); TestBed.flushEffects();
    const current = { ...invitation, id: 'B-active' }; service.activeCall.set(current); service.phase.set('connected'); (service as any).callActionInFlight = true;
    response.next(invitation); response.complete(); await expectAsync(pending).toBeRejectedWithError(/cuenta/);
    expect(service.activeCall()).toBe(current); expect(service.phase()).toBe('connected'); expect((service as any).callActionInFlight).toBeTrue();
  });

  it('does not install ICE credentials returned for the previous account', async () => {
    const previous = new Subject<any>(); const current = new Subject<any>();
    api.get.and.returnValues(previous, current);
    const oldRequest = (service as any).loadIceConfiguration();
    (service as any).auth.session.set({ user: { id: 'other' }, device: { id: 'other-device' } });
    const newRequest = (service as any).loadIceConfiguration();
    previous.next({ relayOnly: false, iceServers: [{ urls: 'turn:old.example.test', username: 'old' }] }); previous.complete();
    await oldRequest;
    expect((service as any).iceServers.some((server: RTCIceServer) => server.username === 'old')).toBeFalse();
    current.next({ relayOnly: false, iceServers: [{ urls: 'turn:new.example.test', username: 'new' }] }); current.complete();
    await newRequest; expect((service as any).iceServers[0].username).toBe('new');
  });

  it('coalesces repeated accepted events during preparation into one peer negotiation', async () => {
    service.activeCall.set(invitation); service.phase.set('connecting'); service.localStream.set(new MediaStream());
    let finish!: () => void;
    const ice = spyOn<any>(service, 'loadIceConfiguration').and.returnValue(new Promise<void>(resolve => finish = resolve));
    const establish = spyOn<any>(service, 'establishAcceptedCallPeer').and.resolveTo();
    spyOn<any>(service, 'scheduleConnectedUiReconcile');
    const events = Array.from({ length: 10 }, (_, index) => (service as any).handleCallSignal({
      callId: invitation.id, fromUserId: 'peer', signalId: `accepted-${index}`, signalType: 'accepted' }));
    expect(ice).toHaveBeenCalledTimes(1); finish(); await Promise.all(events);
    expect(establish).toHaveBeenCalledTimes(1);
  });

  it('does not replace the pending offer again when acceptance is delivered more than once', async () => {
    service.activeCall.set(invitation); service.phase.set('connecting'); service.localStream.set(new MediaStream());
    const original = peer('connecting'); const negotiated = peer('connecting');
    (service as any).peers.set('peer', original);
    spyOn<any>(service, 'establishCallPeers').and.callFake(async () => (service as any).peers.set('peer', negotiated));
    await (service as any).establishAcceptedCallPeer('peer');
    await (service as any).establishAcceptedCallPeer('peer');
    expect(original.connection.close).toHaveBeenCalledTimes(1);
    expect(negotiated.connection.close).not.toHaveBeenCalled();
    expect((service as any).peers.get('peer')).toBe(negotiated);
  });

  it('ignores acceptance recovery and exhausted-restart alarms once its peer is healthy', async () => {
    service.activeCall.set(invitation); service.phase.set('connected');
    const connected = peer(); connected.iceRestartAttempts = 3; (service as any).peers.set('peer', connected);
    const ice = spyOn<any>(service, 'loadIceConfiguration');
    await (service as any).handleCallSignal({ callId: invitation.id, fromUserId: 'peer', signalType: 'accepted' });
    await (service as any).restartIceForPeer('peer');
    expect(ice).not.toHaveBeenCalled(); expect(connected.connection.close).not.toHaveBeenCalled();
    expect(service.phase()).toBe('connected'); expect(service.error()).toBe('');
  });

  it('coalesces Wi-Fi to mobile handover while the previous direct recovery fails', async () => {
    service.activeCall.set(invitation); service.phase.set('connecting');
    let fail!: (error: Error) => void;
    const ice = spyOn<any>(service,'loadIceConfiguration').and.callFake(() => new Promise<void>((_, reject) => { fail = reject; }));
    const retry = service.retryConnection(false);
    await (service as any).recoverAfterNetworkChange(true);
    await (service as any).recoverAfterNetworkChange(true);
    expect(ice).toHaveBeenCalledTimes(1);
    ice.and.callFake(async () => { (service as any).peers.set('peer', peer('connected')); });
    fail(new Error('Red anterior sin conexión'));
    await retry;
    expect(ice).toHaveBeenCalledTimes(2);
    expect(service.phase()).toBe('connected');
  });

  it('keeps a peer that recovers while a manual retry is awaiting ICE credentials', async () => {
    service.activeCall.set(invitation); service.phase.set('connecting'); service.localStream.set(new MediaStream());
    let finish!: () => void;
    spyOn<any>(service, 'loadIceConfiguration').and.returnValue(new Promise<void>(resolve => finish = resolve));
    const restart = spyOn<any>(service, 'restartIceForPeer').and.resolveTo();
    const retry = service.retryConnection();
    const connected = peer(); (service as any).peers.set('peer', connected);
    finish(); await retry;
    expect(restart).not.toHaveBeenCalled(); expect(connected.connection.close).not.toHaveBeenCalled();
    expect(service.phase()).toBe('connected'); expect(service.error()).toBe('');
  });

  it('releases a pending direct retry without capturing media after a same-ID room migration', async () => {
    service.activeCall.set({ ...invitation, status: 'Active' });
    service.phase.set('connecting');
    let finish!: () => void;
    spyOn<any>(service, 'loadIceConfiguration').and.returnValue(new Promise<void>(resolve => finish = resolve));
    const capture = spyOn<any>(service, 'prepareMedia');
    const signal = spyOn<any>(service, 'sendCallSignal');
    const pending = service.retryConnection(false);
    service.activeCall.set(ownedGroup());
    finish();
    await pending;
    expect(capture).not.toHaveBeenCalled();
    expect(signal).not.toHaveBeenCalled();
    expect((service as any).networkRecoveryInFlight).toBeFalse();
    expect(service.phase()).toBe('connecting');
  });

  it('replaces an unanswered local offer with a fresh ICE offer when retrying the same call', async () => {
    const connection = new RTCPeerConnection();
    connection.addTransceiver('audio');
    await connection.setLocalDescription(await connection.createOffer());
    const before = connection.localDescription?.sdp;
    const createOffer = spyOn(connection, 'createOffer').and.callThrough() as jasmine.Spy;
    const setLocalDescription = spyOn(connection, 'setLocalDescription').and.callThrough() as jasmine.Spy;
    const sendSignal = spyOn<any>(service, 'sendCallSignal').and.resolveTo();
    spyOn<any>(service, 'loadIceConfiguration').and.resolveTo();
    spyOn<any>(service, 'pollPersistedSignals').and.resolveTo();
    service.activeCall.set({ ...invitation, status: 'Active' });
    service.phase.set('connected');
    service.localStream.set(new MediaStream());
    (service as any).peers.set('peer', { ...peer('disconnected'), connection });

    await service.retryConnection();

    expect(setLocalDescription).toHaveBeenCalledWith({ type: 'rollback' });
    expect(createOffer).toHaveBeenCalledOnceWith({ iceRestart: true });
    expect(connection.localDescription?.type).toBe('offer');
    expect(connection.localDescription?.sdp).not.toBe(before);
    expect(sendSignal).toHaveBeenCalledWith(jasmine.objectContaining({ id: invitation.id }), 'peer', 'offer',
      jasmine.objectContaining({ description: jasmine.objectContaining({ type: 'offer' }) }));
    expect(sendSignal.calls.allArgs().some(args => args[2] === 'ice-restart-request')).toBeFalse();
    expect(service.reconnecting()).toBeTrue();
    expect(service.phase()).toBe('connecting');
  });

  it('coalesces concurrent ICE alarms and returns to connected without playing ringback', async () => {
    const active = peer('failed');
    (service as any).peers.set('peer', active);
    service.activeCall.set({ ...invitation, status: 'Active' });
    service.phase.set('connected');
    let finish!: () => void;
    const offer = spyOn<any>(service, 'createAndSendOffer').and.returnValue(new Promise<void>(resolve => finish = resolve));
    const first = (service as any).restartIceForPeer('peer');
    await (service as any).restartIceForPeer('peer');
    expect(offer).toHaveBeenCalledOnceWith('peer', true);
    expect(active.iceRestartAttempts).toBe(1);
    expect(service.reconnecting()).toBeTrue();
    expect((service as any).startRingingTone).not.toHaveBeenCalled();
    active.connection.connectionState = 'connected';
    active.connection.iceConnectionState = 'connected';
    (service as any).handlePeerIceState('peer', active.connection);
    finish();
    await first;
    expect(service.reconnecting()).toBeFalse();
    expect(service.phase()).toBe('connected');
  });

  it('starts a fresh offer when the remote phone loses ICE but the local connection still looks healthy', async () => {
    service.activeCall.set({ ...invitation, status: 'Active' });
    service.phase.set('connected');
    const connected = peer();
    (service as any).peers.set('peer', connected);
    spyOn<any>(service, 'loadIceConfiguration').and.resolveTo();
    const offer = spyOn<any>(service, 'createAndSendOffer').and.resolveTo();
    await (service as any).handleCallSignal({ callId: invitation.id, fromUserId: 'peer', signalType: 'ice-restart-request' });
    expect(offer).toHaveBeenCalledOnceWith('peer', true);
    expect(service.phase()).toBe('connected');
    expect(connected.connection.close).not.toHaveBeenCalled();
  });

  it('recovers a disconnected peer even when only the aggregate transport reports disconnection', fakeAsync(() => {
    service.activeCall.set({ ...invitation, status: 'Active' });
    service.phase.set('connected');
    const disconnected = peer('disconnected');
    disconnected.connection.iceConnectionState = 'connected';
    (service as any).peers.set('peer', disconnected);
    const restart = spyOn<any>(service, 'restartIceForPeer').and.resolveTo();
    (service as any).schedulePeerDisconnectRecovery('peer', disconnected.connection);
    (service as any).schedulePeerDisconnectRecovery('peer', disconnected.connection);
    tick(3_999);
    expect(restart).not.toHaveBeenCalled();
    tick(1);
    expect(restart).toHaveBeenCalledOnceWith('peer');
  }));

  it('preserves ICE candidates delivered ahead of the restart SDP in a real peer connection', async () => {
    const sender = new RTCPeerConnection(), receiver = new RTCPeerConnection();
    try {
      sender.addTransceiver('audio');
      await sender.setLocalDescription(await sender.createOffer());
      await receiver.setRemoteDescription(sender.localDescription!);
      await receiver.setLocalDescription(await receiver.createAnswer());
      await sender.setRemoteDescription(receiver.localDescription!);
      const restart = await sender.createOffer({ iceRestart: true });
      const fragment = /^a=ice-ufrag:(\S+)/m.exec(restart.sdp!)![1];
      expect(receiver.remoteDescription!.sdp).not.toContain(`a=ice-ufrag:${fragment}`);
      const candidate = { candidate: 'candidate:1 1 udp 2122260223 192.0.2.1 12345 typ host', sdpMid: '0', usernameFragment: fragment };
      const add = spyOn(receiver, 'addIceCandidate').and.callThrough();
      const state = { ...peer(), connection: receiver };
      (service as any).peers.set('peer', state);
      await (service as any).addOrQueueRemoteIceCandidate('peer', candidate);
      expect(add).not.toHaveBeenCalled();
      expect(state.pendingIce.length).toBe(1);
      await receiver.setRemoteDescription(restart);
      await (service as any).flushPeerIce('peer');
      expect(add).toHaveBeenCalledTimes(1);
      expect(add.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ usernameFragment: fragment }));
      expect(state.pendingIce).toEqual([]);
      await add.calls.mostRecent().returnValue;
    } finally {
      sender.close();
      receiver.close();
    }
  });

  it('does not publish a recovered microphone against the next call after an asynchronous capture', async () => {
    service.activeCall.set({ ...invitation, status: 'Active' });
    service.phase.set('connected');
    service.muted.set(true);
    let complete!: () => void;
    spyOn<any>(service, 'restoreDirectMediaTrack').and.returnValue(new Promise<void>(resolve => complete = resolve));
    const broadcast = spyOn<any>(service, 'broadcastControl');
    const pending = service.toggleMute();
    service.activeCall.set({ ...invitation, id: 'next-call', status: 'Active' });
    complete();
    await pending;
    expect(service.muted()).toBeTrue();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('does not restart the replacement peer when an old recovery signal finishes loading ICE configuration', async () => {
    service.activeCall.set({ ...invitation, status: 'Active' });
    service.phase.set('connected');
    let finish!: () => void;
    spyOn<any>(service, 'loadIceConfiguration').and.returnValue(new Promise<void>(resolve => finish = resolve));
    const restart = spyOn<any>(service, 'restartIceForPeer').and.resolveTo();
    const delayed = (service as any).handleCallSignal({ callId: invitation.id, fromUserId: 'peer', signalType: 'ice-restart-request' });
    service.releaseLocalResources();
    service.activeCall.set({ ...invitation, id: 'new-call', status: 'Active' });
    service.phase.set('connected');
    finish();
    await delayed;
    expect(restart).not.toHaveBeenCalled();
    expect(service.phase()).toBe('connected');
  });

  it('does not apply an old retry failure or clear the next call recovery flag', async () => {
    service.activeCall.set(invitation); service.phase.set('connecting'); service.localStream.set(new MediaStream());
    let fail!: (reason: unknown) => void;
    spyOn<any>(service, 'loadIceConfiguration').and.returnValue(new Promise<void>((_resolve, reject) => fail = reject));
    const retry = service.retryConnection();
    service.releaseLocalResources();
    service.activeCall.set({ ...invitation, id: 'next-call' }); service.phase.set('connected');
    service.error.set('Next camera notice'); (service as any).networkRecoveryInFlight = true;
    fail(new Error('Old request failed')); await retry;
    expect(service.phase()).toBe('connected'); expect(service.error()).toBe('Next camera notice');
    expect((service as any).networkRecoveryInFlight).toBeTrue();
  });

  it('does not dismiss the new account call when an old claim later reports an ownership conflict', async () => {
    TestBed.flushEffects();
    const response = new Subject<CallSession>(); api.post.and.returnValue(response);
    const capture = spyOn<any>(service, 'prepareMedia');
    service.activeCall.set(invitation); service.phase.set('ringing');
    const answer = service.accept();
    (service as any).auth.session.set({ user: { id: 'other-account' }, device: { id: 'other-device' } });
    TestBed.flushEffects();
    const next = { ...invitation, id: 'new-account-call' };
    service.activeCall.set(next); service.phase.set('ringing'); service.resumableCall.set(next);
    response.error({ status: 409, error: { code: 'call_owned_elsewhere' } }); await answer;
    expect(service.activeCall()).toBe(next); expect(service.resumableCall()).toBe(next);
    expect(service.phase()).toBe('ringing'); expect(capture).not.toHaveBeenCalled();
  });

  it('coalesces cold answer lookup and preserves the ownership returned by its claim', async () => {
    const response = new Subject<CallSession>(); api.get.and.returnValue(response);
    const owner = { deviceId: 'shared-device', clientSessionId: (service as any).callSignalSessionId };
    api.post.and.returnValue(of({ ...invitation, status: 'Active', participantSessions: { me: owner } }));
    spyOn<any>(service, 'loadIceConfiguration').and.resolveTo();
    spyOn<any>(service, 'prepareMedia').and.resolveTo(new MediaStream());
    spyOn<any>(service, 'sendCallSignal').and.resolveTo();
    spyOn<any>(service, 'establishCallPeers').and.resolveTo();
    spyOn<any>(service, 'flushPendingCallSignals').and.resolveTo();
    spyOn<any>(service, 'scheduleConnectedUiReconcile');
    const first = service.rejoin(invitation.id, true);
    expect(service.rejoin(invitation.id, true)).toBe(first);
    response.next(invitation); response.complete(); await first;
    expect(api.get).toHaveBeenCalledOnceWith('/calls/incoming'); expect(api.post).toHaveBeenCalledTimes(1);
    expect(service.activeCall()?.participantSessions?.['me']).toEqual(owner);
  });

  for (const action of ['answer', 'reject'] as const) {
    it(`completes a native ${action} when the same invitation arrives during the lookup`, fakeAsync(() => {
      const lookup = new Subject<CallSession>();
      api.get.and.returnValue(lookup);
      const accept = spyOn(service, 'accept').and.resolveTo();
      const decline = spyOn(service, 'decline').and.resolveTo();
      const call = { ...invitation, startedAt: new Date().toISOString() };
      void service.handleNotificationCallAction({ action, callId: call.id });
      flushMicrotasks();
      expect(api.get).toHaveBeenCalledWith('/calls/incoming');
      void (service as any).receiveIncoming(call);
      expect(service.phase()).toBe('ringing');
      lookup.next(call);
      flushMicrotasks();
      expect(accept).toHaveBeenCalledTimes(action === 'answer' ? 1 : 0);
      expect(decline).toHaveBeenCalledTimes(action === 'reject' ? 1 : 0);
      expect(api.post).not.toHaveBeenCalled();
    }));
  }

  it('cancels a cold video answer while the camera prompt is open and releases the late track', fakeAsync(() => {
    const call: CallSession = { ...invitation, type: 'Video', startedAt: new Date().toISOString() };
    api.get.and.returnValue(of(call));
    api.post.and.returnValue(of({ ...call, status: 'Active' }));
    spyOn<any>(service, 'loadIceConfiguration').and.resolveTo();
    const signal = spyOn<any>(service, 'sendCallSignal').and.resolveTo();
    let grant!: (stream: MediaStream) => void;
    spyOn(navigator.mediaDevices, 'getUserMedia').and.returnValue(new Promise(resolve => grant = resolve));
    void service.rejoin(call.id, true);
    flushMicrotasks();
    expect(service.activeCall()?.id).toBe(call.id);
    expect(service.phase()).toBe('connecting');
    const events = TestBed.inject(SignalrService).events$ as Subject<any>;
    events.next({ type: 'call.ended', payload: { ...call, status: 'Ended' } });
    const camera = document.createElement('canvas').captureStream().getVideoTracks()[0];
    grant(new MediaStream([camera]));
    flushMicrotasks();
    expect(camera.readyState).toBe('ended');
    expect(service.localStream()).toBeNull();
    expect(service.activeCall()).toBeNull();
    expect(service.phase()).toBe('idle');
    expect(signal).not.toHaveBeenCalled();
  }));

  it('ignores a queued connection callback from a peer replaced in the same call', () => {
    service.activeCall.set(invitation); service.phase.set('connecting');
    const old = (service as any).ensurePeerConnection('peer') as RTCPeerConnection;
    const callback = old.onconnectionstatechange!;
    (service as any).closePeerConnectionForUser('peer');
    (service as any).peers.set('peer', peer('connecting'));
    Object.defineProperty(old, 'connectionState', { get: () => 'connected' });
    Object.defineProperty(old, 'iceConnectionState', { get: () => 'connected' });
    callback.call(old, new Event('connectionstatechange'));
    expect(service.phase()).toBe('connecting');
  });

  it('discards decrypted SDP that finishes after the same call is reopened', async () => {
    service.activeCall.set(invitation); service.phase.set('connecting');
    let finish!: (decoded: unknown) => void;
    spyOn<any>(service, 'decodeCallSignalPayload').and.returnValue(new Promise(resolve => finish = resolve));
    const ensure = spyOn<any>(service, 'ensurePeerConnection');
    const pending = (service as any).handleWebRtcSignal({ callId: invitation.id, fromUserId: 'peer', signalType: 'offer' });
    service.releaseLocalResources(); service.activeCall.set(invitation); service.phase.set('connected');
    finish({ payload: { description: { type: 'offer', sdp: 'old' } } }); await pending;
    expect(ensure).not.toHaveBeenCalled(); expect(service.phase()).toBe('connected');
  });

  it('opens the exact incoming notification as ringing without claiming or capturing media', async () => {
    const capture = spyOn<any>(service, 'prepareMedia');
    await service.handleNotificationCallAction({ action: 'open', callId: invitation.id,
      recipientUserId: 'me', recipientDeviceId: 'shared-device' });
    expect(api.get).toHaveBeenCalledOnceWith('/calls/incoming');
    expect(service.activeCall()?.id).toBe(invitation.id); expect(service.phase()).toBe('ringing');
    expect(api.post).not.toHaveBeenCalled(); expect(capture).not.toHaveBeenCalled();
  });

  it('does not accept a caller-self notification as an incoming call on its second installation', async () => {
    api.get.and.returnValue(of({ ...invitation, initiatorUserId: 'me' }));
    const capture = spyOn<any>(service, 'prepareMedia');
    await service.handleNotificationCallAction({ action: 'answer', callId: invitation.id,
      recipientUserId: 'me', recipientDeviceId: 'shared-device' });
    expect(service.activeCall()).toBeNull(); expect(api.post).not.toHaveBeenCalled(); expect(capture).not.toHaveBeenCalled();
  });

  it('does not post signaling encrypted before an account transition', async () => {
    service.activeCall.set(invitation);
    let finish!: (ciphertext: string) => void;
    spyOn<any>(service, 'encryptCallSignalForUser').and.returnValue(new Promise<string>(resolve => finish = resolve));
    const sending = (service as any).sendCallSignal(invitation, 'peer', 'offer', { description: {} });
    (service as any).auth.session.set({ user: { id: 'other-account' }, device: { id: 'other-device' } });
    finish('synthetic-ciphertext'); await sending;
    expect(api.post).not.toHaveBeenCalled();
  });

  it('ignores a native answer addressed to a different account before clearing or loading the call', async () => {
    const clear = spyOn(TestBed.inject(NativeDeviceService), 'clearIncomingCall').and.resolveTo();
    const answer = spyOn(service, 'accept').and.resolveTo();
    const rejoin = spyOn(service, 'rejoin').and.resolveTo();
    await (service as any).handleNativeCallAction({ action: 'answer', callId: invitation.id,
      recipientUserId: 'previous-account', recipientDeviceId: 'shared-device' });
    expect(clear).not.toHaveBeenCalled();
    expect(TestBed.inject(Router).navigateByUrl).not.toHaveBeenCalled();
    expect(api.get).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
    expect(rejoin).not.toHaveBeenCalled();
  });

  it('ignores a native answer addressed to another device of the same account', async () => {
    const clear = spyOn(TestBed.inject(NativeDeviceService), 'clearIncomingCall').and.resolveTo();
    await (service as any).handleNativeCallAction({ action: 'answer', callId: invitation.id,
      recipientUserId: 'me', recipientDeviceId: 'previous-device' });
    expect(clear).not.toHaveBeenCalled();
    expect(TestBed.inject(Router).navigateByUrl).not.toHaveBeenCalled();
    expect(api.get).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('still answers a matching native invitation and supports earlier events without recipient fields', async () => {
    service.activeCall.set(invitation);
    const answer = spyOn(service, 'accept').and.resolveTo();
    await (service as any).handleNativeCallAction({ action: 'answer', callId: invitation.id,
      recipientUserId: 'me', recipientDeviceId: 'shared-device' });
    await (service as any).handleNativeCallAction({ action: 'answer', callId: invitation.id });
    expect(answer).toHaveBeenCalledTimes(2);
  });

  it('abandons a native action if the account changes while dismissing its notification', async () => {
    let dismiss!: () => void;
    spyOn(TestBed.inject(NativeDeviceService), 'clearIncomingCall').and.returnValue(new Promise<void>(resolve => dismiss = resolve));
    const answer = spyOn(service, 'accept').and.resolveTo();
    const rejoin = spyOn(service, 'rejoin').and.resolveTo();
    const action = (service as any).handleNativeCallAction({ action: 'answer', callId: invitation.id,
      recipientUserId: 'me', recipientDeviceId: 'shared-device' });
    (service as any).auth.session.set({ user: { id: 'other-account' }, device: { id: 'other-device' } });
    dismiss();
    await action;
    expect(TestBed.inject(Router).navigateByUrl).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
    expect(rejoin).not.toHaveBeenCalled();
    expect(api.get).not.toHaveBeenCalled();
  });

  it('does not claim a shared group after the native answer lookup crosses an account change', fakeAsync(() => {
    const response = new Subject<CallSession>();
    api.get.and.returnValue(response);
    const action = (service as any).handleNativeCallAction({ action: 'answer', callId: invitation.id,
      recipientUserId: 'me', recipientDeviceId: 'shared-device' });
    flushMicrotasks();
    expect(api.get).toHaveBeenCalledWith('/calls/incoming');
    (service as any).auth.session.set({ user: { id: 'other-account' }, device: { id: 'other-device' } });
    response.next({ ...invitation, conversationId: 'shared-group', isGroupRoom: true });
    response.complete();
    flushMicrotasks();
    expect(api.post).not.toHaveBeenCalled();
    expect(service.activeCall()).toBeNull();
    void action;
  }));

  it('does not reject a previous device invitation after its call lookup finishes', async () => {
    const response = new Subject<CallSession>();
    api.get.and.returnValue(response);
    const reject = (service as any).rejectIncomingCallById(invitation.id);
    (service as any).auth.session.set({ user: { id: 'me' }, device: { id: 'new-device' } });
    response.next(invitation);
    response.complete();
    await reject;
    expect(api.post).not.toHaveBeenCalled();
    expect(service.activeCall()).toBeNull();
  });

  it('refreshes ICE credentials without changing immutable negotiated configuration', async () => {
    const connection = new RTCPeerConnection({ iceCandidatePoolSize: 4, bundlePolicy: 'max-bundle' });
    connection.addTransceiver('audio');
    await connection.setLocalDescription(await connection.createOffer());
    // This is the exact browser exception seen after a network recovery on 1.2.8.
    expect(() => connection.setConfiguration({ iceServers: [], iceTransportPolicy: 'all' }))
      .toThrowError(/configuration/i);
    const original = connection.getConfiguration();
    service.activeCall.set({ ...invitation, status: 'Active' });
    service.phase.set('connected');
    service.localStream.set(new MediaStream());
    (service as any).peers.set('peer', { connection, iceRestartAttempts: 1, pendingIce: [], disconnectTimer: null });
    (service as any).iceServers = [{ urls: 'turn:relay.example.test:3478', username: 'renewed', credential: 'renewed-key' }];
    (service as any).iceTransportPolicy = 'relay';
    spyOn<any>(service, 'loadIceConfiguration').and.resolveTo();
    spyOn<any>(service, 'sendCallSignal').and.resolveTo();
    spyOn<any>(service, 'establishCallPeers').and.resolveTo();
    spyOn<any>(service, 'pollPersistedSignals').and.resolveTo();
    spyOn<any>(service, 'scheduleConnectedUiReconcile');
    const restart = spyOn<any>(service, 'restartIceForPeer').and.resolveTo();
    await service.retryConnection();
    const refreshed = connection.getConfiguration();
    expect(service.error()).toBe('');
    expect(refreshed.iceCandidatePoolSize).toBe(4);
    expect(refreshed.bundlePolicy).toBe(original.bundlePolicy);
    expect(refreshed.certificates).toEqual(original.certificates);
    expect(refreshed.iceTransportPolicy).toBe('relay');
    expect(refreshed.iceServers?.[0].username).toBe('renewed');
    expect(restart).toHaveBeenCalledWith('peer');
  });

  it('restores sendrecv when replacing a track on a receive-only transceiver', async () => {
    const sender = { track: { kind: 'video' }, replaceTrack: jasmine.createSpy().and.resolveTo() };
    const transceiver = { sender, receiver: { track: { kind: 'video' } }, direction: 'recvonly' };
    const connection = { getSenders: () => [sender], getTransceivers: () => [transceiver] };
    spyOn<any>(service, 'tuneOutgoingSender').and.resolveTo();
    const renegotiate = await (service as any).setOutgoingTrack(connection, 'video', {}, new MediaStream());
    expect(renegotiate).toBeTrue();
    expect(transceiver.direction).toBe('sendrecv');
  });

  it('restores incoming video when a legacy camera transceiver was send-only', async () => {
    const sender = { track: { kind: 'video' }, replaceTrack: jasmine.createSpy().and.resolveTo() };
    const transceiver = { sender, receiver: { track: { kind: 'video' } }, direction: 'sendonly' };
    const connection = { getSenders: () => [sender], getTransceivers: () => [transceiver] };
    spyOn<any>(service, 'tuneOutgoingSender').and.resolveTo();
    expect(await (service as any).setOutgoingTrack(connection, 'video', {}, new MediaStream())).toBeTrue();
    expect(transceiver.direction).toBe('sendrecv');
  });

  it('reuses an owned live camera when upgrading voice instead of opening it twice', async () => {
    service.activeCall.set({ ...invitation, status: 'Active' });
    service.phase.set('connected');
    const stream = document.createElement('canvas').captureStream();
    const video = stream.getVideoTracks()[0];
    video.enabled = false;
    service.localStream.set(stream);
    const capture = spyOn(navigator.mediaDevices, 'getUserMedia');
    spyOn<any>(service, 'broadcastControl').and.resolveTo();
    spyOn<any>(service, 'renegotiateDirectPeers').and.resolveTo();
    await service.enableVideo();
    expect(capture).not.toHaveBeenCalled();
    expect(service.localStream()?.getVideoTracks()[0]).toBe(video);
    expect(video.enabled).toBeTrue();
    expect(video.readyState).toBe('live');
    expect(service.cameraOff()).toBeFalse();
  });

  it('stops a newly acquired camera after publication fails while retaining microphone audio', async () => {
    service.activeCall.set({ ...invitation, type: 'Video', status: 'Active' });
    service.phase.set('connected');
    service.cameraOff.set(true);
    const context = new AudioContext();
    const microphone = context.createMediaStreamDestination().stream.getAudioTracks()[0];
    const camera = document.createElement('canvas').captureStream().getVideoTracks()[0];
    service.localStream.set(new MediaStream([microphone]));
    spyOn<any>(service, 'restoreDirectMediaTrack').and.callFake(async () => {
      service.localStream.set(new MediaStream([microphone, camera]));
      throw new DOMException('publication failed', 'InvalidModificationError');
    });
    const broadcast = spyOn<any>(service, 'broadcastControl').and.resolveTo();
    spyOn(console, 'warn');
    try {
      await service.toggleCamera();
      expect(camera.readyState).toBe('ended');
      expect(microphone.readyState).toBe('live');
      expect(service.localStream()?.getAudioTracks()).toEqual([microphone]);
      expect(service.localStream()?.getVideoTracks()).toEqual([]);
      expect(service.phase()).toBe('connected');
      expect(broadcast).toHaveBeenCalledWith('camera', 'off');
    } finally {
      await context.close();
    }
  });

  it('keeps a newly attached camera bidirectional before the voice type update reaches the server', async () => {
    service.activeCall.set({ ...invitation, status: 'Active' });
    service.phase.set('connected');
    const capture = document.createElement('canvas').captureStream();
    service.localStream.set(capture);
    (service as any).iceServers = [];
    spyOn<any>(service, 'sendCallSignal').and.resolveTo();
    const connection = (service as any).ensurePeerConnection('peer') as RTCPeerConnection;
    await (service as any).createAndSendOffer('peer');
    expect(connection.getTransceivers()[0].direction).toBe('sendrecv');
    expect(connection.localDescription?.sdp).toContain('a=sendrecv');
    expect(connection.localDescription?.sdp).not.toContain('a=sendonly');
  }, 15_000);

  it('still negotiates a video receiver when a video call has no local camera', async () => {
    service.activeCall.set({ ...invitation, type: 'Video', status: 'Active' });
    service.phase.set('connected');
    service.localStream.set(new MediaStream());
    (service as any).iceServers = [];
    spyOn<any>(service, 'sendCallSignal').and.resolveTo();
    const connection = (service as any).ensurePeerConnection('peer') as RTCPeerConnection;
    await (service as any).createAndSendOffer('peer');
    expect(connection.getTransceivers()[0].direction).toBe('recvonly');
    expect(connection.localDescription?.sdp).toContain('m=video');
    expect(connection.localDescription?.sdp).toContain('a=recvonly');
  });

  it('publishes a new remote stream reference when video arrives during a voice call', () => {
    const canvas = document.createElement('canvas');
    const video = canvas.captureStream().getVideoTracks()[0];
    const stream = new MediaStream();
    let receivers: Array<{track: MediaStreamTrack}> = [];
    const connection = { connectionState: 'connected', getReceivers: () => receivers };
    (service as any).peers.set('peer', { connection });
    (service as any).pendingRemoteStreams.set('peer', stream);
    spyOn<any>(service, 'setConnectedPhase');
    (service as any).publishRemoteStreamIfConnected('peer', connection);
    const initial = service.remoteStreams()['peer'];
    receivers = [{track: video}]; // No new ontrack event: reused receiver after renegotiation.
    (service as any).publishRemoteStreamIfConnected('peer', connection);
    expect(service.remoteStreams()['peer']).not.toBe(initial);
    expect(service.remoteStreams()['peer'].getVideoTracks()).toEqual([video]);
    video.stop();
    (service as any).peers.clear();
  });

  it('retains renegotiation requested while an earlier offer is pending', async () => {
    service.activeCall.set({ ...invitation, status: 'Active' });
    service.phase.set('connected');
    const connection = { connectionState: 'connected', signalingState: 'have-local-offer' };
    const peer = { connection, negotiationQueued: false, makingOffer: false, negotiationPending: false };
    (service as any).peers.set('peer', peer);
    const offer = spyOn<any>(service, 'createAndSendOffer').and.resolveTo();
    (service as any).queuePeerNegotiation('peer', connection);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(peer.negotiationPending).toBeTrue();
    expect(offer).not.toHaveBeenCalled();
    connection.signalingState = 'stable';
    (service as any).queuePeerNegotiation('peer', connection);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(offer).toHaveBeenCalledTimes(1);
    expect(peer.negotiationPending).toBeFalse();
    (service as any).peers.clear();
  });

  it('keeps a finished video room closed when duplicate start events arrive after the end', async () => {
    service.history.set([]);
    (service as any).addHistory.and.callThrough();
    spyOn<any>(service, 'saveHistory');
    spyOn<any>(service, 'recordCallSystemOnce').and.resolveTo();
    const events = TestBed.inject(SignalrService).events$ as Subject<any>;
    const call: CallSession = { ...invitation, id: 'closed-room', conversationId: 'group', isGroupRoom: true, type: 'Video' };
    service.resumableCall.set(call);
    events.next({ type: 'call.ended', payload: { ...call, status: 'Ended', endedAt: new Date().toISOString() } });
    events.next({ type: 'group.call.started', payload: { call } });
    events.next({ type: 'call.started', payload: call });
    await Promise.resolve();
    expect(service.activeCall()).toBeNull();
    expect(service.resumableCall()).toBeNull();
    expect(service.activeGroupRoomForConversation('group')).toBeNull();
    expect((service as any).startRingingTone).not.toHaveBeenCalled();
    expect(service.history()[0].status).toBe('Ended');
  });

  it('suppresses only the invitation already answered on the phone before delivery to this tab', async () => {
    service.history.set([]);
    const clear = spyOn(TestBed.inject(NativeDeviceService), 'clearIncomingCall').and.callThrough();
    (service as any).handleAnsweredElsewhere({ callId: invitation.id, answeredByUserId: 'me',
      answeredByDeviceId: 'phone', answeredBySessionId: 'phone-session' });
    await (service as any).receiveIncoming(invitation);
    expect(clear).toHaveBeenCalledWith(invitation.id);
    expect(service.activeCall()).toBeNull();
    expect((service as any).startRingingTone).not.toHaveBeenCalled();
    await (service as any).receiveIncoming({ ...invitation, id: 'fresh-call' });
    expect(service.activeCall()?.id).toBe('fresh-call');
    expect(service.phase()).toBe('ringing');
  });

  it('does not claim a stale native answer if a second device answers during the lookup', async () => {
    service.history.set([]);
    const lookup = new Subject<CallSession>();
    api.get.and.returnValue(lookup);
    const pending = service.rejoin(invitation.id, true);
    (service as any).handleAnsweredElsewhere({ callId: invitation.id, answeredByUserId: 'me',
      answeredByDeviceId: 'shared-device', answeredBySessionId: 'another-tab' });
    lookup.next(invitation);
    lookup.complete();
    await pending;
    expect(api.post).not.toHaveBeenCalled();
    expect(service.activeCall()).toBeNull();
  });

  it('merges history by call state even with identical start times and keeps explicit rejoins live', async () => {
    const active: CallSession = { ...invitation, status: 'Active' };
    const finished: CallSession = { ...active, status: 'Ended', endedAt: new Date().toISOString() };
    expect((service as any).uniqueHistory([finished, invitation, active])).toEqual([finished]);
    expect((service as any).uniqueHistory([invitation, active, finished])).toEqual([finished]);
    service.history.set([finished]);
    (service as any).addHistory.and.callThrough();
    spyOn<any>(service, 'saveHistory');
    (service as any).addHistory(invitation);
    await (service as any).receiveIncoming(invitation);
    expect(service.history()).toEqual([finished]);
    expect(service.activeCall()).toBeNull();
    const live = ownedGroup();
    service.activeCall.set(live);
    expect((service as any).uniqueHistory([live, finished])).toEqual([live]);
  });

  it('does not rewind a connected call when its original ringing snapshot is delivered twice', async () => {
    const live: CallSession = { ...invitation, status: 'Active', type: 'Video' };
    service.activeCall.set(live);
    service.phase.set('connected');
    await (service as any).receiveIncoming(invitation);
    expect(service.activeCall()).toBe(live);
    expect(service.phase()).toBe('connected');
  });

  it('does not open a second outgoing call from a broadcast to the same device', async () => {
    await (service as any).receiveIncoming({ ...invitation, initiatorUserId: 'me', initiatorDeviceId: 'shared-device' });
    expect(service.activeCall()).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('closes a losing tab locally even when its device id matches', () => {
    service.activeCall.set(invitation);
    service.phase.set('connected');
    (service as any).handleAnsweredElsewhere({ callId: invitation.id, answeredByUserId: 'me',
      answeredByDeviceId: 'shared-device', answeredBySessionId: 'another-tab' });
    expect(service.activeCall()).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('never starts media after an answer ownership conflict', async () => {
    api.post.and.returnValue(throwError(() => ({ status: 409, error: { code: 'call_owned_elsewhere' } })));
    const media = spyOn<any>(service, 'prepareMedia');
    service.activeCall.set(invitation);
    service.phase.set('ringing');
    await service.accept();
    expect(media).not.toHaveBeenCalled();
    expect(service.activeCall()).toBeNull();
    expect(api.post.calls.count()).toBe(1);
    expect(api.post.calls.first().args[0]).toContain('/claim');
  });

  it('does not terminate a room when an unanswered device times out', async () => {
    service.activeCall.set(invitation);
    service.phase.set('ringing');
    await (service as any).handleRingTimeout(invitation.id);
    expect(api.post).not.toHaveBeenCalled();
    expect(service.activeCall()).toBeNull();
  });

  it('rings only for the remaining invitation lifetime even after duplicate delivery', fakeAsync(() => {
    (service as any).scheduleRingTimeout.and.callThrough();
    const call = { ...invitation, startedAt: new Date(Date.now() - 42_000).toISOString() };
    void (service as any).receiveIncoming(call);
    tick(2_000);
    void (service as any).receiveIncoming(call);
    tick(999);
    expect(service.phase()).toBe('ringing');
    tick(1);
    expect(service.activeCall()).toBeNull();
    expect(service.lastResult()?.kind).toBe('missed');
    expect(api.post).not.toHaveBeenCalled();
    service.dismissCallResult(false);
  }));

  it('keeps an expired group invitation silent and the live room available for an explicit join', async () => {
    const call = { ...invitation, conversationId: 'group', isGroupRoom: true, startedAt: new Date(Date.now() - 60_000).toISOString() };
    const incoming = spyOn(TestBed.inject(NativeDeviceService), 'showIncomingCall');
    await (service as any).receiveIncoming(call);
    expect(service.activeGroupRoomForConversation('group')?.call.id).toBe(call.id);
    expect(service.activeCall()).toBeNull();
    expect((service as any).startRingingTone).not.toHaveBeenCalled();
    expect(incoming).not.toHaveBeenCalled();
    expect((service as any).addHistory).toHaveBeenCalledWith(jasmine.objectContaining({ id: call.id, status: 'Missed' }));
  });

  it('does not claim a late answer for an already expired notification', async () => {
    api.get.and.returnValue(of({ ...invitation, startedAt: new Date(Date.now() - 46_000).toISOString() }));
    await service.rejoin(invitation.id, true);
    expect(api.post).not.toHaveBeenCalled();
    expect(service.activeCall()).toBeNull();
  });

  it('defers incoming SDP until accepting without marking it consumed', async () => {
    service.activeCall.set(invitation);
    service.phase.set('ringing');
    const offer = { callId: invitation.id, fromUserId: 'peer', signalId: 'offer-1', signalType: 'offer' };
    await (service as any).handleCallSignal(offer);
    await (service as any).handleCallSignal(offer);
    expect((service as any).pendingSignals.length).toBe(1);
    expect((service as any).processedSignalIds.has('offer-1')).toBeFalse();
    const handle = spyOn<any>(service, 'handleWebRtcSignal').and.resolveTo();
    service.phase.set('connecting');
    await (service as any).flushPendingCallSignals();
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it('ignores media signaling addressed to another tab', async () => {
    service.activeCall.set(invitation);
    service.phase.set('connecting');
    const handle = spyOn<any>(service, 'handleWebRtcSignal');
    await (service as any).handleCallSignal({ callId: invitation.id, fromUserId: 'peer', signalType: 'offer', targetClientSessionId: 'other-tab' });
    expect(handle).not.toHaveBeenCalled();
  });

  it('stops local resources immediately even if hanging up cannot reach the server', async () => {
    const response = new Subject<CallSession>();
    api.post.and.returnValue(response);
    service.activeCall.set(invitation);
    service.phase.set('connected');
    const ending = service.end();
    expect(service.activeCall()).toBeNull();
    response.error({ status: 0 });
    await ending;
    expect(service.phase()).toBe('idle');
    expect(service.error()).toContain('No se pudo confirmar');
  });

  it('does not log a delayed hangup in the next session, including returning to the same account', async () => {
    const generation = signal(1);
    (service as any).auth.sessionGeneration = generation;
    const summary = spyOn<any>(service, 'recordCallSystemOnce').and.resolveTo();
    for (const failed of [false, true]) {
      const response = new Subject<CallSession>();
      api.post.and.returnValue(response);
      service.activeCall.set(invitation);
      const pending = service.end();
      generation.update(value => value + 2);
      if (failed) response.error({ status: 0 });
      else response.next({ ...invitation, status: 'Ended' });
      await pending;
      expect(service.error()).toBe('');
    }
    expect(summary).not.toHaveBeenCalled();
    expect((service as any).addHistory).not.toHaveBeenCalled();
  });

  it('never releases a new call action when an old room end response arrives', async () => {
    const response = new Subject<CallSession>();
    api.post.and.returnValue(response);
    const group = { ...invitation, isGroupRoom: true, status: 'Active', initiatorUserId: 'me' };
    service.activeCall.set(group); service.phase.set('connected');
    const summary = spyOn<any>(service, 'recordCallSystemOnce').and.resolveTo();
    const pending = service.endGroupForEveryone();
    expect(api.post).toHaveBeenCalledTimes(1);
    (service as any).cleanup({ remember: false });
    service.activeCall.set({ ...invitation, id: 'new-call' });
    (service as any).callActionInFlight = true;
    response.next({ ...group, status: 'Ended' }); await pending;
    expect(service.activeCall()?.id).toBe('new-call');
    expect((service as any).callActionInFlight).toBeTrue();
    expect(summary).not.toHaveBeenCalled();
    expect((service as any).addHistory).not.toHaveBeenCalled();
  });

  it('does not send a delayed group leave from a different account', async () => {
    service.activeCall.set({ ...invitation, isGroupRoom: true, status: 'Active' });
    let finish!: () => void;
    spyOn<any>(service, 'sendCallSignal').and.returnValue(new Promise<void>(resolve => finish = resolve));
    const pending = service.end();
    (service as any).auth.session.set({ user: { id: 'other' }, device: { id: 'other-device' } });
    finish(); await pending;
    expect(api.post).not.toHaveBeenCalled();
    expect((service as any).addHistory).not.toHaveBeenCalled();
  });

  it('isolates fresh call history from unowned global entries and keeps the durable store on cache failure', () => {
    const read = spyOn(Storage.prototype, 'getItem').and.callFake(key => key === 'nivra.callHistory' ? JSON.stringify([invitation]) : null);
    expect((service as any).loadHistory()).toEqual([]);
    expect(read).not.toHaveBeenCalledWith('nivra.callHistory');
    spyOn(Storage.prototype, 'setItem').and.throwError('QuotaExceededError');
    const durable = spyOn(TestBed.inject(LocalHistoryService), 'putCalls').and.resolveTo();
    expect(() => (service as any).saveHistory([invitation])).not.toThrow();
    expect(durable).toHaveBeenCalledWith('me', [invitation]);
  });

  it('does not ring, claim or resume a missed or rejected call when endedAt was omitted', async () => {
    const claim = spyOn<any>(service, 'claimCall').and.resolveTo(true);
    const hint = JSON.stringify({ userId: 'me', callId: invitation.id });
    spyOn(Storage.prototype, 'getItem').and.callFake(key => key === 'nivra.callRecoveryHint' ? hint : null);
    spyOn(Storage.prototype, 'removeItem');
    for (const status of ['Missed', 'Rejected', 'Busy', 'Failed', 'Canceled', 'Cancelled']) {
      const stale = { ...invitation, status };
      api.get.and.returnValue(of(stale));
      await (service as any).receiveIncoming(stale);
      await (service as any).restoreCallRecoveryHint('me');
      await service.rejoin(stale.id);
      expect(service.activeCall()).toBeNull();
      expect(service.resumableCall()).toBeNull();
    }
    expect(claim).not.toHaveBeenCalled();
  });

  it('keeps a just-answered call when the server refuses its late ring timeout', async () => {
    const outgoing = { ...invitation, initiatorUserId: 'me' };
    api.post.and.returnValue(of({ ...outgoing, status: 'Active' }));
    service.activeCall.set(outgoing);
    service.phase.set('calling');
    await (service as any).handleRingTimeout(invitation.id);
    expect(service.activeCall()?.id).toBe(invitation.id);
    expect(service.phase()).toBe('connecting');
    expect(api.post.calls.first().args[1].reason).toBe('timeout');
  });

  it('keeps accepting signals when the peer answers before a timeout request fails', async () => {
    const outgoing = { ...invitation, initiatorUserId: 'me' };
    const response = new Subject<CallSession>();
    api.post.and.returnValue(response);
    const record = spyOn<any>(service, 'recordCallSystemOnce').and.resolveTo();
    service.activeCall.set(outgoing);
    service.phase.set('calling');
    const timeout = (service as any).handleRingTimeout(outgoing.id);
    service.phase.set('connecting');
    response.error(new Error('offline'));
    await timeout;
    expect(service.activeCall()).toBe(outgoing);
    expect((service as any).timedOutCallIds.has(outgoing.id)).toBeFalse();
    expect((service as any).addHistory).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('does not reopen a direct invitation rejected before its start response arrives', fakeAsync(() => {
    const response = new Subject<CallSession>();
    const outgoing = { ...invitation, initiatorUserId: 'me' };
    api.post.and.returnValue(response);
    spyOn<any>(service, 'loadIceConfiguration').and.resolveTo();
    (service as any).addHistory.and.callThrough();
    spyOn<any>(service, 'saveHistory');
    const failed = jasmine.createSpy('failed');
    void service.start('Voice', null, ['peer']).catch(failed);
    flushMicrotasks();
    const events = TestBed.inject(SignalrService).events$ as Subject<any>;
    events.next({ type: 'call.rejected', payload: { ...outgoing, status: 'Rejected' } });
    response.next(outgoing);
    flushMicrotasks();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(service.activeCall()).toBeNull();
    expect(service.history()[0].status).toBe('Rejected');
    expect((service as any).startRingingTone).not.toHaveBeenCalled();
  }));

  it('discards microphone permission results that arrive after hanging up', async () => {
    let grant!: (stream: MediaStream) => void;
    spyOn(navigator.mediaDevices, 'getUserMedia').and.returnValue(new Promise<MediaStream>((resolve) => { grant = resolve; }));
    const stop = jasmine.createSpy('stop');
    const capture = (service as any).prepareMedia(false) as Promise<MediaStream>;
    service.releaseLocalResources();
    grant({ getTracks: () => [{ stop }] } as unknown as MediaStream);
    await expectAsync(capture).toBeRejected();
    expect(stop).toHaveBeenCalled();
    expect(service.localStream()).toBeNull();
  });

  it('transfers a call only after the explicit continue-here action', async () => {
    service.resumableCall.set(invitation);
    expect(api.post).not.toHaveBeenCalled();
    const reconnect = spyOn(service, 'retryConnection').and.resolveTo();
    await service.resumeHere();
    expect(api.post.calls.first().args[0]).toBe('/calls/incoming/resume');
    expect(service.activeCall()?.id).toBe(invitation.id);
    expect(reconnect).toHaveBeenCalled();
  });

  it('asks for receiver consent when a direct voice call upgrades to video', async () => {
    service.activeCall.set({ ...invitation, status: 'Active' });
    service.phase.set('connected');
    const capture = spyOn(navigator.mediaDevices, 'getUserMedia');
    spyOn<any>(service, 'decodeCallSignalPayload').and.resolveTo({ payload: { type: 'Video', action: 'request', requestId: 'upgrade-1' } });
    await (service as any).handleCallSignal({ callId: invitation.id, fromUserId: 'peer', signalType: 'media-mode' });
    expect(service.activeCall()?.type).toBe('Video');
    expect(service.mediaUpgradeRequested()).toBeTrue();
    expect(service.cameraOff()).toBeTrue();
    expect(capture).not.toHaveBeenCalled();
  });

  it('publishes the receiver camera and renegotiates after accepting video', async () => {
    service.activeCall.set({ ...invitation, type: 'Video', status: 'Active' });
    service.phase.set('connected');
    service.cameraOff.set(true);
    service.mediaUpgradeRequested.set(true);
    (service as any).incomingVideoRequestId = 'upgrade-1';
    const stream = document.createElement('canvas').captureStream();
    const capture = spyOn<any>(service, 'restoreDirectMediaTrack').and.callFake(async () => service.localStream.set(stream));
    const renegotiate = spyOn<any>(service, 'renegotiateDirectPeers').and.resolveTo();
    const broadcast = spyOn<any>(service, 'broadcastControl');
    await service.acceptVideoUpgrade();
    expect(capture).toHaveBeenCalledWith('video', false);
    expect(renegotiate).toHaveBeenCalledWith();
    expect(service.cameraOff()).toBeFalse();
    expect(service.mediaUpgradeRequested()).toBeFalse();
    expect(broadcast).toHaveBeenCalledWith('media-mode', { type: 'Video', video: true, action: 'accepted', requestId: 'upgrade-1' });
    expect(broadcast).toHaveBeenCalledWith('camera', 'on');
  });

  it('declines a video request without ending audio or capturing a camera', () => {
    const call = { ...invitation, type: 'Video', status: 'Active' };
    service.activeCall.set(call);
    service.phase.set('connected');
    service.mediaUpgradeRequested.set(true);
    const stream = new MediaStream();
    service.localStream.set(stream);
    const capture = spyOn(navigator.mediaDevices, 'getUserMedia');
    const broadcast = spyOn<any>(service, 'broadcastControl');
    service.declineVideoUpgrade();
    expect(service.activeCall()).toBe(call);
    expect(service.localStream()).toBe(stream);
    expect(service.phase()).toBe('connected');
    expect(service.mediaUpgradeRequested()).toBeFalse();
    expect(capture).not.toHaveBeenCalled();
    expect(broadcast).toHaveBeenCalledWith('media-mode', jasmine.objectContaining({ action: 'declined' }));
  });

  for (const name of ['NotAllowedError', 'NotReadableError', 'InvalidModificationError']) {
    it(`keeps audio active and explains a ${name} camera failure without exposing a browser exception`, async () => {
      service.activeCall.set({ ...invitation, type: 'Video', status: 'Active' });
      service.phase.set('connected');
      service.mediaUpgradeRequested.set(true);
      service.localStream.set(new MediaStream());
      spyOn<any>(service, 'restoreDirectMediaTrack').and.rejectWith(new DOMException('Internal browser details', name));
      spyOn(console, 'warn');
      await service.acceptVideoUpgrade();
      expect(service.phase()).toBe('connected');
      expect(service.activeCall()?.id).toBe(invitation.id);
      expect(service.cameraOff()).toBeTrue();
      expect(service.error()).toContain('audio continúa');
      expect(service.error()).not.toContain('Internal browser details');
      expect(service.error()).not.toContain('RTCPeerConnection');
    });
  }

  it('bounds video-response waiting without failing the active audio call', fakeAsync(() => {
    service.activeCall.set({ ...invitation, status: 'Active' });
    service.phase.set('connected');
    (service as any).beginAwaitingVideoResponse(invitation.id, 'upgrade-1');
    tick(30_000);
    expect(service.mediaUpgradeAwaitingPeer()).toBeFalse();
    expect(service.mediaUpgradeNotice()).toContain('audio');
    expect(service.phase()).toBe('connected');
    expect(service.activeCall()?.id).toBe(invitation.id);
    expect(service.error()).toBe('');
    service.releaseLocalResources();
  }));

  it('ignores a late response belonging to a different video request', async () => {
    service.activeCall.set({ ...invitation, status: 'Active', type: 'Video' });
    service.phase.set('connected');
    (service as any).beginAwaitingVideoResponse(invitation.id, 'current-request');
    spyOn<any>(service, 'decodeCallSignalPayload').and.resolveTo({ payload: { type: 'Video', action: 'declined', requestId: 'old-request' } });
    await (service as any).handleCallSignal({ callId: invitation.id, fromUserId: 'peer', signalType: 'media-mode' });
    expect(service.mediaUpgradeAwaitingPeer()).toBeTrue();
    expect(service.mediaUpgradeNotice()).toBe('');
  });

  it('recognizes an accepted video response even after the waiting notice expires', fakeAsync(() => {
    service.activeCall.set({ ...invitation, status: 'Active', type: 'Video' });
    service.phase.set('connected');
    (service as any).beginAwaitingVideoResponse(invitation.id, 'upgrade-1');
    tick(30_000);
    expect(service.mediaUpgradeNotice()).not.toBe('');
    spyOn<any>(service, 'decodeCallSignalPayload').and.resolveTo({ payload: { type: 'Video', action: 'accepted', requestId: 'upgrade-1' } });
    void (service as any).handleCallSignal({ callId: invitation.id, fromUserId: 'peer', signalType: 'media-mode' });
    flushMicrotasks();
    expect(service.mediaUpgradeNotice()).toBe('');
    expect(service.remoteStates()['peer']['camera']).toBe('on');
    expect(service.phase()).toBe('connected');
    service.releaseLocalResources();
  }));

  it('discards an upgrade camera permission granted after the call ends', async () => {
    service.activeCall.set({ ...invitation, status: 'Active' });
    let grant!: (stream: MediaStream) => void;
    spyOn(navigator.mediaDevices, 'getUserMedia').and.returnValue(new Promise<MediaStream>((resolve) => { grant = resolve; }));
    const stop = jasmine.createSpy('stop');
    const capture = (service as any).restoreDirectMediaTrack('video', false) as Promise<void>;
    service.releaseLocalResources();
    grant({ getTracks: () => [{ stop }] } as unknown as MediaStream);
    await expectAsync(capture).toBeRejected();
    expect(stop).toHaveBeenCalled();
    expect(service.localStream()).toBeNull();
  });

  it('does not overwrite a new call stream when old camera sender removal finishes late', async () => {
    service.activeCall.set({ ...invitation, type: 'Video', status: 'Active' });
    const camera = document.createElement('canvas').captureStream().getVideoTracks()[0];
    service.localStream.set(new MediaStream([camera]));
    let removed!: () => void;
    const replace = jasmine.createSpy().and.returnValue(new Promise<void>(resolve => { removed = resolve; }));
    const connection = { getSenders: () => [{ track: camera, replaceTrack: replace }], getTransceivers: () => [] };
    (service as any).peers.set('peer', { connection });
    const removing = (service as any).removeDirectVideoTrack();
    expect(camera.readyState).toBe('ended');
    (service as any).mediaGeneration++;
    (service as any).peers.clear();
    const nextStream = document.createElement('canvas').captureStream();
    service.activeCall.set({ ...invitation, id: 'next-call', type: 'Video', status: 'Active' });
    service.localStream.set(nextStream);
    removed();
    await removing;
    expect(service.localStream()).toBe(nextStream);
    expect(nextStream.getVideoTracks()[0].readyState).toBe('live');
    expect(service.activeCall()?.id).toBe('next-call');
  });

  it('does not publish old camera feedback when a microphone fallback is granted after a new call starts', async () => {
    let granted!: (stream: MediaStream) => void;
    const fallback = new Promise<MediaStream>(resolve => { granted = resolve; });
    spyOn(navigator.mediaDevices, 'getUserMedia').and.returnValues(
      Promise.reject(new DOMException('camera absent', 'NotFoundError')), fallback);
    const pending = (service as any).prepareMedia(true);
    await Promise.resolve(); await Promise.resolve();
    (service as any).mediaGeneration++;
    const nextStream = document.createElement('canvas').captureStream();
    service.activeCall.set({ ...invitation, id: 'next-call', type: 'Video', status: 'Active' });
    service.localStream.set(nextStream);
    service.cameraOff.set(false);
    service.error.set('Next call status');
    const stopped = jasmine.createSpy('stopLateMicrophone');
    granted({ getTracks: () => [{ stop: stopped }] } as unknown as MediaStream);
    await expectAsync(pending).toBeRejected();
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(service.localStream()).toBe(nextStream);
    expect(service.cameraOff()).toBeFalse();
    expect(service.error()).toBe('Next call status');
  });

  it('does not restore an ended call when the video type update arrives late', async () => {
    service.activeCall.set({ ...invitation, status: 'Active' });
    service.phase.set('connected');
    spyOn<any>(service, 'restoreDirectMediaTrack').and.resolveTo();
    const response = new Subject<CallSession>();
    api.patch.and.returnValue(response);
    const upgrading = service.enableVideo();
    await Promise.resolve();
    service.releaseLocalResources();
    response.next({ ...invitation, type: 'Video', status: 'Active' });
    response.complete();
    await upgrading;
    expect(service.activeCall()).toBeNull();
    expect(service.mediaUpgradeAwaitingPeer()).toBeFalse();
  });

  it('publishes group video locally without asking every room member to enable cameras', async () => {
    service.activeCall.set({ ...invitation, isGroupRoom: true, status: 'Active' });
    service.phase.set('connected');
    const camera = jasmine.createSpy().and.resolveTo();
    (service as any).liveKitRoom = { localParticipant: { setCameraEnabled: camera } };
    spyOn<any>(service, 'syncLiveKitLocalTracks');
    const broadcast = spyOn<any>(service, 'broadcastControl');
    await service.enableVideo();
    expect(camera).toHaveBeenCalledWith(true);
    expect(service.activeCall()?.type).toBe('Video');
    expect(service.mediaUpgradeAwaitingPeer()).toBeFalse();
    expect(broadcast).not.toHaveBeenCalled();
    (service as any).liveKitRoom = null;
  });

  it('recovers a group camera with a modest resolution without replacing the microphone or room', async () => {
    const call = { ...invitation, type: 'Video', isGroupRoom: true, status: 'Active' };
    service.activeCall.set(call);
    service.phase.set('connected');
    const camera = jasmine.createSpy().and.returnValues(
      Promise.reject(new DOMException('capture unavailable', 'NotReadableError')), Promise.resolve());
    const microphone = jasmine.createSpy();
    const room = { localParticipant: { setCameraEnabled: camera, setMicrophoneEnabled: microphone } };
    (service as any).liveKitRoom = room;
    await (service as any).setLiveKitCameraEnabled(room, true, call.id);
    expect(camera.calls.count()).toBe(2);
    expect(camera.calls.mostRecent().args).toEqual([true, { resolution: { width: 640, height: 360, frameRate: 24 } }]);
    expect(microphone).not.toHaveBeenCalled();
    expect((service as any).liveKitRoom).toBe(room);
    expect(service.phase()).toBe('connected');
    (service as any).liveKitRoom = null;
  });

  it('does not retry a denied group camera permission', async () => {
    const call = { ...invitation, type: 'Video', isGroupRoom: true, status: 'Active' };
    service.activeCall.set(call);
    const camera = jasmine.createSpy().and.rejectWith(new DOMException('permission denied', 'NotAllowedError'));
    const room = { localParticipant: { setCameraEnabled: camera } };
    (service as any).liveKitRoom = room;
    await expectAsync((service as any).setLiveKitCameraEnabled(room, true, call.id)).toBeRejected();
    expect(camera.calls.count()).toBe(1);
    (service as any).liveKitRoom = null;
  });

  it('restarts an interrupted group camera publication before enabling it', async () => {
    const call = { ...invitation, type: 'Video', isGroupRoom: true, status: 'Active' };
    service.activeCall.set(call);
    const restart = jasmine.createSpy().and.resolveTo();
    const camera = jasmine.createSpy().and.resolveTo();
    const microphone = jasmine.createSpy();
    const room = { localParticipant: {
      setCameraEnabled: camera, setMicrophoneEnabled: microphone,
      getTrackPublication: () => ({ track: { mediaStreamTrack: { readyState: 'ended' }, restartTrack: restart } }),
    } };
    (service as any).liveKitRoom = room;
    await (service as any).setLiveKitCameraEnabled(room, true, call.id);
    expect(restart).toHaveBeenCalledTimes(1);
    expect(camera).toHaveBeenCalledWith(true);
    expect(microphone).not.toHaveBeenCalled();
    (service as any).liveKitRoom = null;
  });

  it('turns off a late camera grant on its old group room without changing the next room', async () => {
    const call = { ...invitation, type: 'Video', isGroupRoom: true, status: 'Active' };
    service.activeCall.set(call);
    let grant!: () => void;
    const camera = jasmine.createSpy().and.returnValues(new Promise<void>(resolve => { grant = resolve; }), Promise.resolve());
    const oldRoom = { localParticipant: { setCameraEnabled: camera } };
    (service as any).liveKitRoom = oldRoom;
    const publication = (service as any).setLiveKitCameraEnabled(oldRoom, true, call.id);
    const nextCamera = jasmine.createSpy();
    const nextRoom = { localParticipant: { setCameraEnabled: nextCamera } };
    service.activeCall.set({ ...call, id: 'next-call' });
    (service as any).liveKitRoom = nextRoom;
    grant();
    await publication;
    expect(camera).toHaveBeenCalledWith(false);
    expect(nextCamera).not.toHaveBeenCalled();
    expect((service as any).liveKitRoom).toBe(nextRoom);
    expect(service.activeCall()?.id).toBe('next-call');
    (service as any).liveKitRoom = null;
  });

  it('stops the connecting sound when the connection fails', () => {
    const tone = (service as any).startRingingTone as jasmine.Spy;
    const stop = spyOn<any>(service, 'stopRingingTone');
    TestBed.tick();
    service.activeCall.set({ ...invitation, status: 'Active' });
    service.phase.set('connecting');
    TestBed.tick();
    expect(tone).toHaveBeenCalledWith('connecting');
    stop.calls.reset();
    service.phase.set('failed');
    TestBed.tick();
    expect(stop).toHaveBeenCalled();
  });

  for (const decision of ['pending', 'declined']) {
    it(`keeps the camera off when a ${decision} direct video request migrates to a group`, async () => {
      const direct = { ...invitation, type: 'Video', status: 'Active' };
      service.activeCall.set(direct);
      service.phase.set('connected');
      service.cameraOff.set(true);
      service.mediaUpgradeRequested.set(true);
      spyOn<any>(service, 'broadcastControl');
      if (decision === 'declined') service.declineVideoUpgrade();
      const camera = jasmine.createSpy().and.resolveTo();
      const room = { localParticipant: { setCameraEnabled: camera, setMicrophoneEnabled: jasmine.createSpy().and.resolveTo() } };
      const connect = spyOn<any>(service, 'connectLiveKitRoom').and.callFake(async (call: CallSession, preserve: boolean) => {
        (service as any).liveKitRoom = room;
        await (service as any).publishLiveKitLocalMedia(room, call, preserve);
      });
      await (service as any).applyActiveCallUpdate({ ...direct, isGroupRoom: true, conversationId: 'group-1' });
      expect(connect).toHaveBeenCalledWith(jasmine.objectContaining({ isGroupRoom: true }), true);
      expect(camera).not.toHaveBeenCalled();
      expect(service.cameraOff()).toBeTrue();
      expect(service.mediaUpgradeRequested()).toBeFalse();
      (service as any).liveKitRoom = null;
    });
  }

  it('serializes repeated camera taps while the camera permission is pending', async () => {
    service.activeCall.set({ ...invitation, type: 'Video', status: 'Active' });
    service.phase.set('connected');
    service.cameraOff.set(true);
    let finishCapture!: () => void;
    const capture = spyOn<any>(service, 'restoreDirectMediaTrack').and.returnValue(new Promise<void>((resolve) => { finishCapture = resolve; }));
    spyOn<any>(service, 'broadcastControl');
    const firstTap = service.toggleCamera();
    await service.toggleCamera();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(service.mediaUpgradeInFlight()).toBeTrue();
    finishCapture();
    await firstTap;
    expect(service.mediaUpgradeInFlight()).toBeFalse();
    expect(service.cameraOff()).toBeFalse();
  });

  it('continues the connecting tone when acceptance follows an earlier active-call update', async () => {
    service.activeCall.set({ ...invitation, status: 'Active' });
    service.phase.set('connecting');
    service.localStream.set(new MediaStream());
    spyOn<any>(service, 'loadIceConfiguration').and.resolveTo();
    spyOn<any>(service, 'establishAcceptedCallPeer').and.resolveTo();
    spyOn<any>(service, 'scheduleConnectedUiReconcile');
    const stop = spyOn<any>(service, 'stopRingingTone');
    await (service as any).handleCallSignal({ callId: invitation.id, fromUserId: 'peer', signalType: 'accepted' });
    expect((service as any).startRingingTone).toHaveBeenCalledWith('connecting');
    expect(stop).not.toHaveBeenCalled();
    expect(service.phase()).toBe('connecting');
  });

  it('shows the camera as enabled after explicitly starting or answering a group video call', async () => {
    const call = { ...invitation, type: 'Video', isGroupRoom: true, status: 'Active' };
    service.activeCall.set(call);
    service.cameraOff.set(true); // A server refresh arrived before local publication.
    const camera = jasmine.createSpy().and.resolveTo();
    const room = { localParticipant: { setCameraEnabled: camera, setMicrophoneEnabled: jasmine.createSpy().and.resolveTo() } };
    (service as any).liveKitRoom = room;
    await (service as any).publishLiveKitLocalMedia(room, call, false);
    expect(camera).toHaveBeenCalledWith(true);
    expect(service.cameraOff()).toBeFalse();
    (service as any).liveKitRoom = null;
  });

  it('shows the camera as disabled when joining an audio-only group', async () => {
    const call = { ...invitation, type: 'Voice', isGroupRoom: true, status: 'Active' };
    service.activeCall.set(call);
    service.cameraOff.set(false);
    const camera = jasmine.createSpy().and.resolveTo();
    const room = { localParticipant: { setCameraEnabled: camera, setMicrophoneEnabled: jasmine.createSpy().and.resolveTo() } };
    (service as any).liveKitRoom = room;
    await (service as any).publishLiveKitLocalMedia(room, call, false);
    expect(camera).not.toHaveBeenCalled();
    expect(service.cameraOff()).toBeTrue();
    (service as any).liveKitRoom = null;
  });

  it('joins a group as a listener if the microphone is denied', async () => {
    const call = { ...invitation, isGroupRoom: true, status: 'Active' };
    service.activeCall.set(call);
    const microphone = jasmine.createSpy().and.rejectWith(new DOMException('Permission denied', 'NotAllowedError'));
    const room = { state: 'connected', localParticipant: { setMicrophoneEnabled: microphone } };
    (service as any).liveKitRoom = room;
    await (service as any).publishLiveKitLocalMedia(room, call, false);
    expect(service.muted()).toBeTrue();
    expect(service.error()).toContain('Puedes escuchar');
    (service as any).liveKitRoom = null;
  });

  it('keeps a connected group transport in the connecting state until media encryption is ready', () => {
    const call = { ...invitation, isGroupRoom: true, status: 'Active' };
    const room = { state: 'connected', isE2EEEnabled: false };
    service.activeCall.set(call);
    service.phase.set('connecting');
    (service as any).liveKitRoom = room;
    expect((service as any).reconcileHealthyConnection(call)).toBeFalse();
    (service as any).readyLiveKitRoom = room;
    expect((service as any).reconcileHealthyConnection(call)).toBeFalse();
    expect(service.phase()).toBe('connecting');
    room.isE2EEEnabled = true;
    expect((service as any).reconcileHealthyConnection(call)).toBeTrue();
    expect(service.phase()).toBe('connected');
    (service as any).liveKitRoom = null;
  });

  it('shares one encrypted group join attempt across concurrent recovery requests', async () => {
    const call = { ...invitation, isGroupRoom: true, status: 'Active' };
    let joined!: () => void;
    const connect = spyOn<any>(service, 'connectLiveKitRoomCore').and.callFake(() => new Promise<void>(resolve => { joined = resolve; }));
    const attempt = (service as any).connectLiveKitRoom(call);
    expect((service as any).connectLiveKitRoom(call, true)).toBe(attempt);
    expect(connect).toHaveBeenCalledTimes(1);
    joined();
    await attempt;
  });

  it('does not try another group token endpoint after access is forbidden', async () => {
    const call = { ...invitation, groupId: 'group-1', isGroupRoom: true };
    api.get.and.returnValue(throwError(() => ({ status: 403 })));
    await expectAsync((service as any).liveKitCredentialsForCall(call)).toBeRejectedWithError(/acceso a la sala/);
    expect(api.get).toHaveBeenCalledOnceWith(jasmine.stringMatching(/^\/calls\/incoming\/room-token\?clientSessionId=/));
  });

  it('keeps other participant streams stable and hides a muted group camera', () => {
    const alice = document.createElement('canvas').captureStream().getVideoTracks()[0];
    const bob = document.createElement('canvas').captureStream().getVideoTracks()[0];
    const camera = (track: MediaStreamTrack) => ({ source: 'camera', isMuted: false, track: { mediaStreamTrack: track } });
    const aliceCamera = camera(alice);
    (service as any).liveKitRoom = { remoteParticipants: new Map([
      ['alice', { identity: 'alice', trackPublications: new Map([['camera', aliceCamera]]) }],
      ['bob', { identity: 'bob', trackPublications: new Map([['camera', camera(bob)]]) }],
    ]) };
    try {
      (service as any).refreshLiveKitRemoteStreams();
      const bobStream = service.remoteStreams()['bob'];
      expect(service.remoteStreams()['alice'].getVideoTracks()).toEqual([alice]);
      aliceCamera.isMuted = true;
      (service as any).refreshLiveKitRemoteStreams();
      expect(service.remoteStreams()['alice'].getVideoTracks()).toEqual([]);
      expect(service.remoteStreams()['bob']).toBe(bobStream);
    } finally {
      (service as any).liveKitRoom = null;
      alice.stop();
      bob.stop();
    }
  });

  it('reconciles a late third participant, departure and rejoin without replacing the other group camera', () => {
    const cameras = Array.from({ length: 3 }, () => document.createElement('canvas').captureStream().getVideoTracks()[0]);
    const participant = (identity: string, camera: MediaStreamTrack) => ({
      identity, trackPublications: new Map([['camera', { source: 'camera', track: { mediaStreamTrack: camera } }]]),
    });
    const participants = new Map([['alice', participant('alice', cameras[0])]]);
    (service as any).liveKitRoom = { remoteParticipants: participants };
    try {
      (service as any).refreshLiveKitRemoteStreams();
      const alice = service.remoteStreams()['alice'];
      participants.set('bob', participant('bob', cameras[1]));
      (service as any).refreshLiveKitRemoteStreams();
      expect(service.remoteStreams()['bob'].getVideoTracks()).toEqual([cameras[1]]);
      participants.delete('bob');
      (service as any).refreshLiveKitRemoteStreams();
      expect(Object.keys(service.remoteStreams())).toEqual(['alice']);
      participants.set('bob', participant('bob', cameras[2]));
      (service as any).refreshLiveKitRemoteStreams();
      (service as any).removeLiveKitRemoteTrack('bob', { mediaStreamTrack: cameras[1] });
      expect(service.remoteStreams()['bob'].getVideoTracks()).toEqual([cameras[2]]);
      expect(service.remoteStreams()['alice']).toBe(alice);
    } finally {
      (service as any).liveKitRoom = null;
      cameras.forEach(camera => camera.stop());
    }
  });

  it('coalesces an answer and early offer capture and reconciles camera state after a claim update', async () => {
    const call = { ...invitation, type: 'Video', status: 'Active' };
    service.activeCall.set(call);
    service.phase.set('connecting');
    let resolveCapture!: (stream: MediaStream) => void;
    const capture = spyOn(navigator.mediaDevices, 'getUserMedia').and.returnValue(new Promise<MediaStream>(resolve => resolveCapture = resolve));
    const camera = document.createElement('canvas').captureStream().getVideoTracks()[0];
    const context = new AudioContext();
    const microphone = context.createMediaStreamDestination().stream.getAudioTracks()[0];
    const stream = new MediaStream([microphone, camera]);
    try {
      const answerCapture = (service as any).prepareMedia(true);
      const earlyOfferCapture = (service as any).prepareMedia(true);
      expect(earlyOfferCapture).toBe(answerCapture);
      await (service as any).applyActiveCallUpdate(call);
      resolveCapture(stream);
      await Promise.all([answerCapture, earlyOfferCapture]);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(service.cameraOff()).toBeFalse();
      expect(service.localStream()?.getVideoTracks()).toEqual([camera]);
      expect(camera.readyState).toBe('live');
      expect(service.muted()).toBeFalse();
    } finally { await context.close(); }
  });

  it('preserves camera intent when a group microphone publication temporarily changes local UI state', async () => {
    const call = { ...invitation, type: 'Video', isGroupRoom: true, status: 'Active' };
    service.activeCall.set(call);
    service.cameraOff.set(false);
    const camera = jasmine.createSpy().and.resolveTo();
    const room = { localParticipant: {
      setCameraEnabled: camera,
      setMicrophoneEnabled: jasmine.createSpy().and.callFake(async () => service.cameraOff.set(true)),
    } };
    (service as any).liveKitRoom = room;
    await (service as any).publishLiveKitLocalMedia(room, call, true);
    expect(camera).toHaveBeenCalledWith(true);
    expect(service.cameraOff()).toBeFalse();
    (service as any).liveKitRoom = null;
  });

  it('reconciles local room camera UI with muted and unmuted publications', () => {
    const track = document.createElement('canvas').captureStream().getVideoTracks()[0];
    const publication = { source: 'camera', isMuted: false, track: { mediaStreamTrack: track } };
    (service as any).liveKitRoom = { localParticipant: { trackPublications: new Map([['camera', publication]]) } };
    service.cameraOff.set(true);
    (service as any).syncLiveKitLocalTracks();
    expect(service.cameraOff()).toBeFalse();
    publication.isMuted = true;
    (service as any).syncLiveKitLocalTracks();
    expect(service.cameraOff()).toBeTrue();
    publication.isMuted = false;
    (service as any).syncLiveKitLocalTracks();
    expect(service.cameraOff()).toBeFalse();
    (service as any).liveKitRoom = null;
  });

  it('leaves an initiated group without ending the room or writing a final chat log', async () => {
    const call = { ...invitation, conversationId: 'group', initiatorUserId: 'me', isGroupRoom: true, status: 'Active' };
    service.activeCall.set(call);
    service.phase.set('connected');
    const continuing = { ...call, participantSessions: { peer: { deviceId: 'peer-device', clientSessionId: 'peer-tab' } } };
    api.post.and.returnValue(of(continuing));
    spyOn<any>(service, 'sendCallSignal').and.resolveTo();
    const summary = spyOn<any>(service, 'recordCallSystemOnce').and.resolveTo();
    await service.end();
    expect(api.post).toHaveBeenCalledWith('/calls/incoming/leave', jasmine.any(Object));
    expect(api.post.calls.allArgs().some(args => args[0].endsWith('/end'))).toBeFalse();
    expect(service.activeCall()).toBeNull();
    expect(service.activeGroupRoomForConversation('group')?.call.status).toBe('Active');
    expect(summary).not.toHaveBeenCalled();
  });

  it('only explicitly ends a group for everyone from its initiating session', async () => {
    const call = { ...invitation, conversationId: 'group', initiatorUserId: 'peer', isGroupRoom: true, status: 'Active' };
    service.activeCall.set(call);
    service.phase.set('connected');
    await service.endGroupForEveryone();
    expect(api.post).not.toHaveBeenCalled();
    const ownCall = { ...call, initiatorUserId: 'me' };
    service.activeCall.set(ownCall);
    const ended = { ...ownCall, status: 'Ended', endedAt: new Date().toISOString(), participantSessions: {} };
    api.post.and.returnValue(of(ended));
    spyOn<any>(service, 'recordCallSystemOnce').and.resolveTo();
    await service.endGroupForEveryone();
    expect(api.post).toHaveBeenCalledWith('/calls/incoming/end', jasmine.objectContaining({ reason: 'end-for-all' }));
    expect(service.activeCall()).toBeNull();
    expect(service.activeGroupRoomForConversation('group')).toBeNull();
  });

  it('keeps the local room active if ending it for everyone fails', async () => {
    const call = { ...invitation, conversationId: 'group', initiatorUserId: 'me', isGroupRoom: true, status: 'Active' };
    service.activeCall.set(call);
    service.phase.set('connected');
    api.post.and.returnValue(throwError(() => new Error('Server unavailable')));
    await service.endGroupForEveryone();
    expect(service.activeCall()?.id).toBe(call.id);
    expect(service.phase()).toBe('connected');
    expect(service.error()).toContain('Server unavailable');
  });

  it('does not remove a newer group room when an older ended event arrives late', () => {
    const older = { ...invitation, conversationId: 'group', isGroupRoom: true, startedAt: '2026-10-09T10:00:00Z' };
    const newer = { ...older, id: 'newer', startedAt: '2026-10-09T10:05:00Z' };
    (service as any).rememberGroupRoom(newer);
    (service as any).forgetGroupRoom({ ...older, status: 'Ended' });
    (service as any).rememberGroupRoom(older);
    expect(service.activeGroupRoomForConversation('group')?.call.id).toBe('newer');
  });

  it('discards an active-room lookup after the account or device changes', async () => {
    spyOn<any>(service, 'isGroupConversationId').and.returnValue(true);
    const response = new Subject<CallSession>();
    api.get.and.returnValue(response);
    const lookup = service.refreshActiveGroupRoom('group');
    (service as any).auth.session.set({ user: { id: 'other-account' }, device: { id: 'other-device' } });
    response.next({ ...invitation, conversationId: 'group', isGroupRoom: true });
    response.complete();
    expect(await lookup).toBeNull();
    expect(service.activeGroupRoomForConversation('group')).toBeNull();
  });

  it('does not restore a room from an HTTP snapshot after a newer ended event', async () => {
    spyOn<any>(service, 'isGroupConversationId').and.returnValue(true);
    const call = { ...invitation, conversationId: 'group', isGroupRoom: true };
    (service as any).rememberGroupRoom(call);
    const response = new Subject<CallSession>();
    api.get.and.returnValue(response);
    const lookup = service.refreshActiveGroupRoom('group');
    (service as any).forgetGroupRoom(call);
    response.next(call); response.complete();
    expect(await lookup).toBeNull();
    expect(service.activeGroupRoomForConversation('group')).toBeNull();
  });

  it('invalidates an initial room lookup when its end arrives before it was cached', async () => {
    spyOn<any>(service, 'isGroupConversationId').and.returnValue(true);
    const call = { ...invitation, conversationId: 'group', isGroupRoom: true };
    const response = new Subject<CallSession>();
    api.get.and.returnValue(response);
    const lookup = service.refreshActiveGroupRoom('group');
    (service as any).forgetGroupRoom({ ...call, status: 'Ended' });
    response.next(call); response.complete();
    expect(await lookup).toBeNull();
    expect(service.activeGroupRoomForConversation('group')).toBeNull();
  });

  it('does not claim a group room that ended between displaying and tapping Join', async () => {
    spyOn<any>(service, 'isGroupConversationId').and.returnValue(true);
    api.get.and.returnValue(of(null));
    const call = { ...invitation, conversationId: 'group', isGroupRoom: true };
    await service.joinGroupRoom({ roomId: call.id, groupId: 'group', conversationId: 'group', call, participantUserIds: call.participantUserIds, startedAt: call.startedAt });
    expect(api.post).not.toHaveBeenCalled();
    expect(service.activeCall()).toBeNull();
  });

  it('uses the membership returned by the group claim even without a realtime update', async () => {
    spyOn<any>(service, 'isGroupConversationId').and.returnValue(true);
    const call = { ...invitation, conversationId: 'group', isGroupRoom: true };
    const claimed = { ...ownedGroup(), conversationId: 'group' };
    api.get.and.returnValue(of(call));
    api.post.and.returnValue(of(claimed));
    const connect = spyOn<any>(service, 'connectLiveKitRoom').and.resolveTo();
    await service.joinGroupRoom({ roomId: call.id, groupId: 'group', conversationId: 'group', call,
      participantUserIds: call.participantUserIds, startedAt: call.startedAt });
    expect(connect).toHaveBeenCalledOnceWith(jasmine.objectContaining({ participantSessions: claimed.participantSessions }));
    expect((service as any).ownsEncryptedRoom(service.activeCall())).toBeTrue();
    expect(service.activeGroupRoomForConversation('group')?.joinedParticipantIds).toContain('me');
  });

  it('never joins a replacement room from an older group banner', async () => {
    spyOn<any>(service, 'isGroupConversationId').and.returnValue(true);
    const call = { ...invitation, conversationId: 'group', isGroupRoom: true };
    api.get.and.returnValue(of({ ...call, id: 'replacement' }));
    await service.joinGroupRoom({ roomId: call.id, groupId: 'group', conversationId: 'group', call,
      participantUserIds: call.participantUserIds, startedAt: call.startedAt });
    expect(api.post).not.toHaveBeenCalled();
    expect(service.activeCall()).toBeNull();
    expect(service.activeGroupRoomForConversation('group')?.call.id).toBe('replacement');
  });

  it('does not revive a group closed during its in-flight claim', fakeAsync(() => {
    spyOn<any>(service, 'isGroupConversationId').and.returnValue(true);
    const call = { ...invitation, conversationId: 'group', isGroupRoom: true };
    const claim = new Subject<CallSession>();
    api.get.and.returnValue(of(call));
    api.post.and.returnValue(claim);
    const connect = spyOn<any>(service, 'connectLiveKitRoom').and.resolveTo();
    void service.joinGroupRoom({ roomId: call.id, groupId: 'group', conversationId: 'group', call,
      participantUserIds: call.participantUserIds, startedAt: call.startedAt });
    flushMicrotasks();
    expect(api.post).toHaveBeenCalledTimes(1);
    void (service as any).applyActiveCallUpdate({ ...call, status: 'Ended' });
    claim.next({ ...call, status: 'Active' });
    flushMicrotasks();
    expect(connect).not.toHaveBeenCalled();
    expect(service.activeCall()).toBeNull();
    expect(service.activeGroupRoomForConversation('group')).toBeNull();
  }));

  it('does not let an abandoned group lookup claim or release the next call action', fakeAsync(() => {
    spyOn<any>(service, 'isGroupConversationId').and.returnValue(true);
    const call = { ...invitation, conversationId: 'group', isGroupRoom: true };
    const lookup = new Subject<CallSession>();
    api.get.and.returnValue(lookup);
    void service.joinGroupRoom({ roomId: call.id, groupId: 'group', conversationId: 'group', call,
      participantUserIds: call.participantUserIds, startedAt: call.startedAt });
    service.releaseLocalResources();
    (service as any).callActionInFlight = true;
    lookup.next(call);
    flushMicrotasks();
    expect(api.post).not.toHaveBeenCalled();
    expect(service.activeCall()).toBeNull();
    expect((service as any).callActionInFlight).toBeTrue();
  }));

  it('ignores group camera publication results belonging to a call that already closed', async () => {
    const call = { ...invitation, type: 'Video', isGroupRoom: true, status: 'Active' };
    service.activeCall.set(call);
    service.cameraOff.set(true);
    let finishCapture!: () => void;
    const camera = jasmine.createSpy().and.returnValue(new Promise<void>((resolve) => { finishCapture = resolve; }));
    const room = { localParticipant: { setCameraEnabled: camera, setMicrophoneEnabled: jasmine.createSpy().and.resolveTo() } };
    (service as any).liveKitRoom = room;
    const publication = (service as any).publishLiveKitLocalMedia(room, call, false);
    await Promise.resolve();
    service.activeCall.set(null);
    (service as any).liveKitRoom = null;
    finishCapture();
    await publication;
    expect(service.cameraOff()).toBeTrue();
  });
});
