import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import { AuthService } from './auth.service';
import { ChatService } from './chat.service';
import { CryptoService } from './crypto.service';
import { EncryptedDownloadService } from './encrypted-download.service';
import { NivraApiService } from './nivra-api.service';
import { SignalrService } from './signalr.service';
import { VaultService } from './vault.service';
import { RatchetMessagingService } from './ratchet-messaging.service';

describe('vault account and activation isolation', () => {
  const a = { user: { id: 'vault-scope-A', alias: 'vault-A' }, device: { id: 'device-A' } };
  const b = { user: { id: 'vault-scope-B', alias: 'vault-B' }, device: { id: 'device-B' } };
  const keyA = { name: 'fixture-key-A' } as unknown as CryptoKey;
  const keyB = { name: 'fixture-key-B' } as unknown as CryptoKey;
  const itemA: any = { id: 'note-A', kind: 'Note', encryptedMetadata: '{"iv":"i","ciphertext":"c"}', decoded: { title: 'PRIVATE A', body: 'A only' } };
  const roomA: any = { id: 'room-A', name: 'PRIVATE ROOM A', owner: { id: a.user.id }, updatedAt: '2026-10-25T00:00:00Z',
    members: [{ userId: a.user.id, alias: a.user.alias, status: 'Active' }, { userId: 'peer', alias: 'peer', status: 'Invited' }] };
  let session: ReturnType<typeof signal<any>>;
  let generation: ReturnType<typeof signal<number>>;
  let vault: VaultService;
  let api: { get: jasmine.Spy; post: jasmine.Spy; delete: jasmine.Spy; putRaw: jasmine.Spy };
  let cryptography: Record<string, jasmine.Spy>;
  let ratchet: { encrypt: jasmine.Spy; discardEphemeral: jasmine.Spy; forgetConversation: jasmine.Spy };
  let realtime: { events$: Subject<any>; joinVaultRoom: jasmine.Spy; leaveVaultRoom: jasmine.Spy; closeVaultRoomView: jasmine.Spy; sendVaultRoomMessage: jasmine.Spy };
  let chat: { createDirectConversation: jasmine.Spy; sendText: jasmine.Spy; enqueueText: jasmine.Spy };
  let downloads: { file: jasmine.Spy };
  let privacy: { enable: jasmine.Spy; disable: jasmine.Spy };
  const settle = async () => { for (let turn = 0; turn < 30; turn++) await Promise.resolve(); };
  const switchTo = (value: any) => { session.set(value); generation.update(value => value + 1); };
  const activeKey = (value: typeof a) => `nivra.activeVaultRoomId.v2.${encodeURIComponent(JSON.stringify([value.user.id, value.device.id]))}`;
  const prime = () => {
    (vault as any).key = keyA; vault.unlocked.set(true); vault.items.set([itemA]); vault.rooms.set([roomA]);
    vault.messagesByRoom.set({ 'room-A': [{ id: 'message-A', payload: { type: 'text', text: 'PRIVATE MESSAGE A' } } as any] });
    vault.people.set([{ id: 'person-A', displayName: 'PRIVATE PERSON A' } as any]); vault.activeRoomId.set('room-A');
  };

  it('preserves the open room and messages when a refresh loses connectivity', async () => {
    prime(); api.get.and.returnValue(throwError(() => new Error('offline')));
    await vault.load();
    expect(vault.activeRoomId()).toBe('room-A'); expect(vault.rooms().length).toBe(1);
    expect(vault.activeMessages().length).toBe(1); expect(vault.loadError()).toContain('conexión');
  });
  it('never resurrects an incognito room left offline and retries its close after reconnecting', async () => {
    prime(); const temporary: any = { ...roomA, retentionMode: 'BurnOnExit' }; vault.rooms.set([temporary]);
    api.post.and.returnValue(throwError(() => new Error('offline')));
    await vault.leaveRoom('room-A'); expect(vault.activeRoomId()).toBeNull(); expect(vault.activeMessages()).toEqual([]);
    api.get.and.callFake((path: string) => of(path === '/vault/rooms' ? [temporary] : []));
    await vault.load(); expect(vault.rooms()).toEqual([]);
    api.post.and.returnValue(of({})); realtime.events$.next({ type: 'reconnected' }); await settle();
    expect(api.post).toHaveBeenCalledWith('/vault/rooms/room-A/leave', {});
    expect(realtime.joinVaultRoom).not.toHaveBeenCalled();
  });
  it('does not send temporary text before the invited contact joins', async () => {
    prime(); vault.rooms.set([{ ...roomA, retentionMode: 'BurnOnExit' } as any]);
    await expectAsync(vault.sendRoomText('not for offline delivery')).toBeRejectedWithError(/Espera/);
    expect(realtime.sendVaultRoomMessage).not.toHaveBeenCalled(); expect(ratchet.encrypt).not.toHaveBeenCalled();
  });

  it('closes a persistent view without leaving membership, losing retained messages or closing it for everyone', async () => {
    prime(); vault.rooms.set([{ ...roomA, retentionMode: 'Persistent' }]);
    await vault.closeRoomView('room-A');
    expect(vault.activeRoomId()).toBeNull();
    expect(vault.rooms().length).toBe(1);
    expect(vault.messagesByRoom()['room-A'].length).toBe(1);
    expect(api.post).not.toHaveBeenCalled();
    expect(realtime.closeVaultRoomView).toHaveBeenCalledWith('room-A');
    expect(realtime.leaveVaultRoom).not.toHaveBeenCalled();
    expect(ratchet.forgetConversation).not.toHaveBeenCalled();
    await vault.selectRoom('room-A');
    expect(vault.activeRoomId()).toBe('room-A');
    expect(vault.activeMessages().length).toBe(1);
    expect(realtime.joinVaultRoom).toHaveBeenCalledWith('room-A');
  });

  it('does not revive a closed view when a delayed hub join completes', async () => {
    prime();
    let finish!: () => void;
    realtime.joinVaultRoom.and.returnValue(new Promise<void>(resolve => finish = resolve));
    const joining = vault.selectRoom('room-A');
    await vault.closeRoomView('room-A');
    finish(); await joining;
    expect(vault.activeRoomId()).toBeNull();
    expect(vault.joinedRoomId()).toBeNull();
    expect(vault.messagesByRoom()['room-A'].length).toBe(1);
  });

  it('invalidates a pending join on disconnect and accepts the replacement hub', async () => {
    prime();
    let finish!: () => void;
    realtime.joinVaultRoom.and.returnValues(new Promise<void>(resolve => finish = resolve), Promise.resolve());
    const joining = vault.selectRoom('room-A');
    realtime.events$.next({ type: 'disconnected' });
    finish(); await joining;
    expect(vault.joinedRoomId()).toBeNull();
    realtime.events$.next({ type: 'reconnected' }); await settle();
    expect(vault.joinedRoomId()).toBe('room-A');
  });

  it('never rejoins or sends to a room that expired during sleep', async () => {
    prime(); vault.rooms.set([{ ...roomA, expiresAt: new Date(Date.now() - 6000).toISOString() }]);
    realtime.events$.next({ type: 'reconnected' }); await settle();
    await expectAsync(vault.sendRoomText('expired')).toBeRejected();
    expect(realtime.joinVaultRoom).not.toHaveBeenCalled();
    expect(realtime.sendVaultRoomMessage).not.toHaveBeenCalled();
  });

  it('releases decrypted notes, room messages and verified invite PINs on a vault lock', () => {
    prime(); (vault as any).verifiedInvitePins.set('room-A', 'memory-only-pin');
    vault.lock();
    expect(vault.items().every(item => !item.decoded && !item.decodeError)).toBeTrue();
    expect(JSON.stringify(vault.items())).not.toContain('PRIVATE A');
    expect(vault.messagesByRoom()).toEqual({});
    expect((vault as any).verifiedInvitePins.size).toBe(0);
  });

  it('never reopens closed or expired rooms, and closing a burn-on-exit room keeps its destructive rule', async () => {
    prime();
    const expired: any = { ...roomA, expiresAt: new Date(Date.now() - 1).toISOString() };
    vault.rooms.set([expired]);
    expect(vault.canAttemptJoin(expired)).toBeFalse();
    await expectAsync(vault.selectRoom('room-A')).toBeRejectedWithError(/entrar/);
    vault.rooms.set([{ ...roomA, closedAt: new Date().toISOString() }]);
    await expectAsync(vault.selectRoom('room-A')).toBeRejectedWithError(/entrar/);
    vault.rooms.set([{ ...roomA, retentionMode: 'BurnOnExit' }]);
    await vault.closeRoomView('room-A');
    expect(api.post).toHaveBeenCalledWith('/vault/rooms/room-A/leave', {});
    expect(vault.rooms()).toEqual([]);
    expect(vault.activeMessages()).toEqual([]);
    await expectAsync(vault.selectRoom('room-A')).toBeRejected();
  });

  it('verifies an owner-entered PIN before inviting, then shares it only through the encrypted outbox', async () => {
    const room: any = { ...roomA, accessMode: 'PinOnly', requiresPin: true, retentionMode: 'Persistent' };
    vault.rooms.set([room]);
    const added = { ...room, members: [...room.members, { userId: 'new-peer', alias: 'peer2', status: 'Invited' }] };
    api.post.and.callFake((path: string) => of(path.endsWith('/join') ? room : added));
    await vault.inviteUsers(room.id, ['new-peer'], 'verified-pin');
    expect(api.post.calls.argsFor(0)).toEqual(['/vault/rooms/room-A/join', { pin: 'verified-pin' }]);
    expect(api.post.calls.argsFor(1)).toEqual(['/vault/rooms/room-A/invite', { userIds: ['new-peer'] }]);
    expect(chat.enqueueText.calls.first().args[1]).toContain('PIN de la sala: verified-pin');
    expect(vault.needsInvitePin(room)).toBeFalse();
    vault.lock();
    expect(vault.needsInvitePin(room)).toBeTrue();
    expect(localStorage.getItem(activeKey(a)) || '').not.toContain('verified-pin');
  });

  it('does not invite or send a guessed PIN when PIN validation fails', async () => {
    vault.rooms.set([{ ...roomA, accessMode: 'PinOnly', requiresPin: true }]);
    api.post.and.returnValue(throwError(() => new Error('PIN inválido')));
    await expectAsync(vault.inviteUsers('room-A', ['new-peer'], 'wrong-pin')).toBeRejectedWithError('PIN inválido');
    expect(api.post.calls.count()).toBe(1);
    expect(chat.enqueueText).not.toHaveBeenCalled();
    expect(vault.needsInvitePin(vault.rooms()[0])).toBeTrue();
  });

  it('persists the initial PIN invitation before a stalled realtime room join can fail', async () => {
    const room: any = { ...roomA, accessMode: 'PinOnly', requiresPin: true, retentionMode: 'Persistent' };
    api.post.and.returnValue(of(room));
    realtime.joinVaultRoom.and.rejectWith(new Error('Hub unavailable'));
    await expectAsync(vault.createRoom({ name: room.name, pin: 'owner-selected-pin', retentionMode: 'Persistent', invitedUserIds: ['peer'] })).toBeRejectedWithError('Hub unavailable');
    expect(chat.enqueueText).toHaveBeenCalledTimes(1);
    expect(chat.enqueueText.calls.first().args[1]).toContain('PIN de la sala: owner-selected-pin');
    expect(vault.rooms()[0].id).toBe(room.id);
  });

  beforeEach(async () => {
    for (const account of [a, b]) { localStorage.removeItem(`nivra.vault.${account.user.id}`); localStorage.removeItem(activeKey(account)); }
    session = signal<any>(a); generation = signal(1);
    api = { get: jasmine.createSpy().and.returnValue(of([])), post: jasmine.createSpy().and.returnValue(of({})),
      delete: jasmine.createSpy().and.returnValue(of({})), putRaw: jasmine.createSpy().and.returnValue(of({})) };
    cryptography = {
      deriveVaultKey: jasmine.createSpy().and.resolveTo(keyA), randomBytes: jasmine.createSpy().and.returnValue(new Uint8Array(16)),
      encryptWithKey: jasmine.createSpy().and.resolveTo({ iv: 'iv', ciphertext: 'encrypted' }),
      decryptWithKey: jasmine.createSpy().and.resolveTo({ title: 'DECRYPTED A' }),
      b64: jasmine.createSpy().and.returnValue('AA=='), ub64: jasmine.createSpy().and.returnValue(new Uint8Array(16)),
      encryptAttachment: jasmine.createSpy().and.resolveTo({ bytes: new ArrayBuffer(1), key: 'key', iv: 'iv' }),
      decryptAttachment: jasmine.createSpy().and.resolveTo(new ArrayBuffer(1)),
      currentKeyMaterial: jasmine.createSpy().and.resolveTo({ publicJwk: {} }),
      decryptEnvelope: jasmine.createSpy().and.resolveTo({ type: 'text', text: 'DECRYPTED MESSAGE A' }),
      encryptForPublicKey: jasmine.createSpy().and.resolveTo({ ciphertext: 'sealed', header: 'header' }),
      parsePublicJwk: jasmine.createSpy().and.returnValue({ kty: 'EC' }),
    };
    realtime = { events$: new Subject(), joinVaultRoom: jasmine.createSpy().and.resolveTo(), leaveVaultRoom: jasmine.createSpy().and.resolveTo(), closeVaultRoomView: jasmine.createSpy().and.resolveTo(), sendVaultRoomMessage: jasmine.createSpy().and.resolveTo() };
    ratchet = { encrypt: jasmine.createSpy().and.resolveTo([]), discardEphemeral: jasmine.createSpy().and.resolveTo(), forgetConversation:jasmine.createSpy().and.resolveTo() };
    chat = { createDirectConversation: jasmine.createSpy().and.resolveTo({ id: 'conversation-A' }), sendText: jasmine.createSpy().and.resolveTo(), enqueueText: jasmine.createSpy().and.resolveTo() };
    downloads = { file: jasmine.createSpy().and.resolveTo(new ArrayBuffer(1)) };
    privacy = { enable: jasmine.createSpy().and.resolveTo(), disable: jasmine.createSpy().and.resolveTo() };
    TestBed.configureTestingModule({ providers: [VaultService,
      { provide: AuthService, useValue: { session, sessionGeneration: generation, isAuthenticated: () => !!session() } },
      { provide: NivraApiService, useValue: api }, { provide: CryptoService, useValue: cryptography },
      { provide: SignalrService, useValue: realtime }, { provide: ChatService, useValue: chat },
      { provide: RatchetMessagingService, useValue: ratchet },
      { provide: EncryptedDownloadService, useValue: downloads },
    ] });
    vault = TestBed.inject(VaultService);
    spyOn<any>(vault, 'loadPrivacyScreen').and.resolveTo(privacy);
    TestBed.flushEffects(); await settle();
    api.get.calls.reset(); api.post.calls.reset();
  });
  afterEach(async () => {
    TestBed.resetTestingModule(); await settle();
    for (const account of [a, b]) { localStorage.removeItem(`nivra.vault.${account.user.id}`); localStorage.removeItem(activeKey(account)); }
  });

  it('clears an ephemeral room before a slow leave response can return', async () => {
    prime();
    vault.rooms.set([{...roomA, retentionMode:'BurnOnExit'}]);
    const pending = new Subject<unknown>();
    api.post.and.returnValue(pending);
    const leave = vault.leaveRoom(roomA.id);
    expect(vault.activeRoomId()).toBeNull();
    expect(vault.messagesByRoom()[roomA.id]).toBeUndefined();
    expect(ratchet.forgetConversation).toHaveBeenCalledWith(roomA.id);
    pending.next({}); pending.complete();
    await leave;
  });

  it('conceals every old account value synchronously before any scope effect runs', () => {
    prime(); vault.loading.set(true); vault.sending.set(true); vault.uploading.set(true); vault.voicePhase.set('connected');
    vault.voiceRoomId.set('room-A'); vault.voiceError.set('A error'); vault.voiceActiveSpeakers.set(['A']);
    switchTo(b);
    expect(vault.unlocked()).toBeFalse(); expect(vault.items()).toEqual([]); expect(vault.rooms()).toEqual([]);
    expect(vault.messagesByRoom()).toEqual({}); expect(vault.mediaPreviews()).toEqual({}); expect(vault.people()).toEqual([]);
    expect(vault.activeRoomId()).toBeNull(); expect(vault.activeRoom()).toBeNull(); expect(vault.activeMessages()).toEqual([]);
    expect(vault.loading()).toBeFalse(); expect(vault.sending()).toBeFalse(); expect(vault.uploading()).toBeFalse();
    expect(vault.voicePhase()).toBe('idle'); expect(vault.voiceRoomId()).toBeNull(); expect(vault.voiceError()).toBe('');
    expect(vault.voiceActiveSpeakers()).toEqual([]); expect(vault.voiceConnected()).toBeFalse();
  });

  it('does not resurrect an unlocked key during A to B to A without intervening effects', async () => {
    prime(); switchTo(b); switchTo(a);
    expect(vault.unlocked()).toBeFalse(); expect(vault.items()).toEqual([]);
    await expectAsync(vault.createNote('late A', 'body')).toBeRejectedWithError(/Desbloquea/);
    expect((vault as any).key).toBeNull(); expect(cryptography['encryptWithKey']).not.toHaveBeenCalled(); expect(api.post).not.toHaveBeenCalled();
  });

  it('releases old object URLs, tracks, directories and private key on scope reset', async () => {
    prime(); const revoke = spyOn(URL, 'revokeObjectURL'); const stop = jasmine.createSpy();
    vault.mediaPreviews.set({ media: { url: 'blob:private-A' } as any });
    vault.voiceRemoteStreams.set({ peer: { getTracks: () => [{ enabled: true, stop }] } as unknown as MediaStream });
    (vault as any).directories.set('A', { userId: 'A' });
    const disconnect = jasmine.createSpy().and.resolveTo();
    (vault as any).voiceRoom = { removeAllListeners: jasmine.createSpy(), disconnect };
    switchTo(b); TestBed.flushEffects(); await settle();
    expect(revoke).toHaveBeenCalledWith('blob:private-A'); expect(stop).toHaveBeenCalled(); expect(disconnect).toHaveBeenCalled();
    expect((vault as any).key).toBeNull(); expect((vault as any).directories.size).toBe(0);
  });

  it('does not store a verifier or unlock B when A key derivation completes late', async () => {
    let finish!: (key: CryptoKey) => void;
    cryptography['deriveVaultKey'].and.returnValue(new Promise(resolve => { finish = resolve; }));
    const pending = vault.unlock('synthetic-pin'); switchTo(b); finish(keyA);
    await expectAsync(pending).toBeRejectedWithError(/cuenta cambió/);
    expect(vault.unlocked()).toBeFalse(); expect(localStorage.getItem(`nivra.vault.${a.user.id}`)).toBeNull();
    expect(localStorage.getItem(`nivra.vault.${b.user.id}`)).toBeNull(); expect(cryptography['encryptWithKey']).not.toHaveBeenCalled();
  });

  it('does not replace B key with a delayed successful verifier decryption from A', async () => {
    localStorage.setItem(`nivra.vault.${a.user.id}`, JSON.stringify({ salt: 'AA==', verifier: { iv: 'iv', ciphertext: 'cipher' } }));
    let finish!: (value: unknown) => void;
    cryptography['decryptWithKey'].and.returnValue(new Promise(resolve => { finish = resolve; }));
    const pending = vault.unlock('synthetic-pin'); await settle(); switchTo(b);
    (vault as any).captureContext(); (vault as any).key = keyB; vault.unlocked.set(true);
    finish({ ok: true }); await expectAsync(pending).toBeRejectedWithError(/cuenta cambió/);
    expect((vault as any).key).toBe(keyB); expect(vault.items()).toEqual([]);
  });

  it('drops old HTTP items and rooms after B has started its own load', async () => {
    const items = new Subject<any[]>(); const rooms = new Subject<any[]>();
    api.get.and.callFake((path: string) => path === '/vault/items' ? items : rooms);
    const pending = vault.load(); switchTo(b); (vault as any).captureContext(); vault.loading.set(true);
    items.next([itemA]); rooms.next([roomA]); await pending;
    expect(vault.items()).toEqual([]); expect(vault.rooms()).toEqual([]); expect(vault.loading()).toBeTrue();
  });

  it('drops an in-flight item decryption without publishing A plaintext into B', async () => {
    prime(); let finish!: (value: unknown) => void;
    cryptography['decryptWithKey'].and.returnValue(new Promise(resolve => { finish = resolve; }));
    api.get.and.callFake((path: string) => of(path === '/vault/items' ? [itemA] : [roomA]));
    const pending = vault.load(); await settle(); switchTo(b); (vault as any).captureContext();
    finish({ title: 'LATE PRIVATE A' }); await pending;
    expect(vault.items()).toEqual([]); expect(vault.rooms()).toEqual([]); expect(vault.unlocked()).toBeFalse();
  });

  it('does not POST a note under B after encryption started with A key', async () => {
    prime(); let finish!: (value: unknown) => void;
    cryptography['encryptWithKey'].and.returnValue(new Promise(resolve => { finish = resolve; }));
    const pending = vault.createNote('PRIVATE A', 'body'); await settle(); switchTo(b);
    finish({ iv: 'iv', ciphertext: 'A envelope' }); await expectAsync(pending).toBeRejectedWithError(/cuenta cambió/);
    expect(api.post).not.toHaveBeenCalled(); expect(vault.items()).toEqual([]);
  });

  it('does not create a B file record when A attachment encryption finishes after switching', async () => {
    prime(); let finish!: (value: unknown) => void;
    cryptography['encryptAttachment'].and.returnValue(new Promise(resolve => { finish = resolve; }));
    const pending = vault.sendRoomFile(new File(['private'], 'private-A.txt')); await settle(); switchTo(b);
    finish({ bytes: new ArrayBuffer(1), key: 'A-key', iv: 'A-iv' }); await expectAsync(pending).toBeRejectedWithError(/cuenta cambió/);
    expect(api.post).not.toHaveBeenCalled(); expect(api.putRaw).not.toHaveBeenCalled(); expect(vault.mediaPreviews()).toEqual({});
  });

  it('does not create a preview URL from an A file decryption completed under B', async () => {
    prime(); let finish!: (value: ArrayBuffer) => void;
    cryptography['decryptAttachment'].and.returnValue(new Promise(resolve => { finish = resolve; }));
    const create = spyOn(URL, 'createObjectURL').and.returnValue('blob:should-not-exist');
    const pending = vault.ensureMediaPreview({ type: 'file', fileId: 'file-A', fileKey: 'A-key', fileIv: 'iv' });
    await settle(); switchTo(b); finish(new ArrayBuffer(1));
    expect(await pending).toBeNull(); expect(create).not.toHaveBeenCalled(); expect(vault.mediaPreviews()).toEqual({});
  });

  it('does not publish a realtime A envelope after decrypting during an account switch', async () => {
    let finish!: (value: unknown) => void;
    cryptography['decryptEnvelope'].and.returnValue(new Promise(resolve => { finish = resolve; }));
    const pending = (vault as any).ingestRealtimeMessage({ id: 'message-A', vaultRoomId: 'room-A', senderDeviceId: 'peer-device',
      recipients: [{ userId: a.user.id, deviceId: a.device.id, ciphertext: 'cipher' }] });
    await settle(); switchTo(b); finish({ type: 'text', text: 'LATE PRIVATE A' }); await pending;
    expect(vault.messagesByRoom()).toEqual({});
  });

  it('does not send a vault payload with B transport after A recipient encryption resumes', async () => {
    prime(); let finish!: (value: unknown) => void;
    api.post.and.returnValue(of([]));
    ratchet.encrypt.and.returnValue(new Promise(resolve => { finish = resolve; }));
    (vault as any).directories.set(a.user.id, { userId: a.user.id, devices: [{ deviceId: a.device.id, keyBundle: { identityKey: '{}' } }] });
    const pending = vault.sendRoomText('PRIVATE A'); await settle(); switchTo(b);
    finish({ ciphertext: 'A ciphertext', header: 'header' }); await expectAsync(pending).toBeRejectedWithError(/cuenta cambió/);
    expect(realtime.sendVaultRoomMessage).not.toHaveBeenCalled(); expect(vault.messagesByRoom()).toEqual({});
  });

  it('does not send an A room invitation through B chat after a direct conversation awaits', async () => {
    let finish!: (value: unknown) => void; chat.createDirectConversation.and.returnValue(new Promise(resolve => { finish = resolve; }));
    const context = (vault as any).captureContext();
    const pending = (vault as any).notifyVaultInvites(roomA, ['peer'], null, context); await settle(); switchTo(b);
    finish({ id: 'A-conversation' }); await pending; expect(chat.sendText).not.toHaveBeenCalled(); expect(chat.enqueueText).not.toHaveBeenCalled();
  });

  it('includes the owner-authorized PIN only inside the encrypted invitation, never in its URL', async () => {
    const room={...roomA,accessMode:'PinOnly',expiresAt:new Date(Date.now()+3600_000).toISOString()};
    await (vault as any).notifyVaultInvites(room,['peer'],'secret-fixture-pin',(vault as any).captureContext());
    expect(chat.enqueueText).toHaveBeenCalledTimes(1);expect(chat.sendText).not.toHaveBeenCalled();
    const [conversation,text,policy]=chat.enqueueText.calls.first().args;
    expect(conversation.id).toBe('conversation-A');expect(text).toContain('/app/vault?room=room-A');expect(text).toContain('PIN de la sala: secret-fixture-pin');
    expect(text.split('\n').find((line: string) => line.startsWith('https:'))).not.toContain('secret-fixture-pin');
    expect(api.post).not.toHaveBeenCalled();
    expect(policy.ttlSeconds).toBeGreaterThan(3500);expect(policy.ttlSeconds).toBeLessThanOrEqual(3600);
  });

  it('never turns an expired invitation into a permanent direct message', async () => {
    await (vault as any).notifyVaultInvites({...roomA,expiresAt:new Date(Date.now()-1000).toISOString()},['peer'],null,(vault as any).captureContext());
    expect(chat.enqueueText).not.toHaveBeenCalled();
  });

  it('keeps selected room storage per user and device and ignores ownerless legacy selection', () => {
    const legacy = localStorage.getItem('nivra.activeVaultRoomId'); localStorage.setItem('nivra.activeVaultRoomId', 'legacy-A');
    try {
      (vault as any).setActiveRoom('selected-A'); switchTo(b); (vault as any).captureContext();
      expect(vault.activeRoomId()).toBeNull(); (vault as any).setActiveRoom('selected-B');
      switchTo(a); (vault as any).captureContext(); expect(vault.activeRoomId()).toBe('selected-A');
      expect(localStorage.getItem(activeKey(b))).toBe('selected-B'); expect(localStorage.getItem('nivra.activeVaultRoomId')).toBe('legacy-A');
    } finally { if (legacy === null) localStorage.removeItem('nivra.activeVaultRoomId'); else localStorage.setItem('nivra.activeVaultRoomId', legacy); }
  });

  it('serializes a delayed A shield disable before applying B latest enable', async () => {
    await vault.enablePrivacyShield(); let finish!: () => void; let physical = true;
    privacy.disable.and.returnValue(new Promise<void>(resolve => { finish = () => { physical = false; resolve(); }; }));
    privacy.enable.and.callFake(async () => { physical = true; });
    const old = vault.disablePrivacyShield(); await settle(); switchTo(b); (vault as any).captureContext();
    const next = vault.enablePrivacyShield(); await settle(); expect(privacy.enable).toHaveBeenCalledTimes(1);
    finish(); await Promise.all([old, next]); expect(physical).toBeTrue(); expect(privacy.enable).toHaveBeenCalledTimes(2);
    privacy.disable.and.resolveTo();
  });

  it('does not enable a stale A shield when its optional plugin import resolves after switching', async () => {
    let finish!: (value: unknown) => void;
    ((vault as any).loadPrivacyScreen as jasmine.Spy).and.returnValue(new Promise(resolve => { finish = resolve; }));
    const old = vault.enablePrivacyShield(); switchTo(b); (vault as any).captureContext();
    ((vault as any).loadPrivacyScreen as jasmine.Spy).and.resolveTo(privacy);
    finish(privacy); await old; expect(privacy.enable).not.toHaveBeenCalled(); expect(privacy.disable).toHaveBeenCalledTimes(1);
  });
});
