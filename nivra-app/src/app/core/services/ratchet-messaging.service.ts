import { Injectable, InjectionToken, Injector, OnDestroy, effect, inject, untracked } from '@angular/core';
import { firstValueFrom, timeout } from 'rxjs';
import { environment } from '../../../environments/environment';
import { ChatPayload, MessageHistoryRecoveryResponse, MessageResponse, PublicKeyDirectory, RecipientCipherRequest } from '../models/nivra.models';
import { AuthService } from './auth.service';
import { CryptoService } from './crypto.service';
import { IdentityTrustService } from './identity-trust.service';
import { LocalHistoryService } from './local-history.service';
import { NivraApiService } from './nivra-api.service';
import { SignalrService } from './signalr.service';
import { AppLockService } from './app-lock.service';
import { RatchetBundle, RatchetDeviceRuntime, RatchetEnvelope, RatchetRuntimeFactory, openRatchetRuntime, ratchetBase64, ratchetBinary, ratchetHash, ratchetMessageId, ratchetArchiveContext } from './ratchet-runtime';
import { verifyDeviceContinuity } from './ratchet-runtime';
import { CheckedDeviceContinuity, checkedDeviceContinuities, continuityStatement } from '../utils/device-continuity';
import { checkedAccountDevices } from '../utils/account-device-trust';
import { AccountIdentityService, AccountIdentityContext } from './account-identity.service';

export const RATCHET_RUNTIME = new InjectionToken<RatchetRuntimeFactory>('Nivra ratchet runtime', { providedIn: 'root', factory: () => openRatchetRuntime });
// Allow a verified standby to answer before classifying directory keys as absent.
const DIRECTORY_READ_TIMEOUT_MS = 45_000;
const ALGORITHM = 'NIVRA-HYBRID-RATCHET-MESSAGE-1';
export interface RatchetTarget { userId: string; deviceId: string; publicJwk: JsonWebKey; }
interface DirectoryEntry { userId: string; deviceId: string; signalDeviceNumber: number; registrationId: number; identityKey: string; bindingHeader?: string; bindingCiphertext?: string; }
interface Binding { header: string; ciphertext: string; }
interface Peer { userId: string; identityKey: string; registrationId: number; legacy: string; }
interface ContentFrame { key: string; iv: string; ciphertext: string; }
interface PendingSend { conversationId: string; payloadHash: string; payload: ChatPayload; body: ContentFrame; targetsHash?: string; recipients?: RecipientCipherRequest[]; }
interface ApplicationState { v: 1; registrationId: number; peers: Record<string, Peer>; outgoing: Record<string, PendingSend>; confirmed: Record<string, { conversationId: string; serverId: string }>; reservations?: Record<string, { conversationId: string; requestId: string }>; }
interface MessageHeader { v: 4; alg: typeof ALGORITHM; senderDeviceId: string; recipientDeviceId: string; identityKey: string; registrationId: number; binding?: Binding; local?: boolean; payloadIv?: string; payloadCiphertext?: string; payloadRef?: 'message'; }
type PendingRatchetCode = 'ratchet_preparing' | 'ratchet_protocol_unavailable' | 'ratchet_queue_full' | 'recipient_keys_unavailable' | 'ratchet_locked';
// A local encryption prerequisite is not an HTTP 503 from the message server.
const pendingRatchet = (message: string, code: PendingRatchetCode = 'ratchet_preparing'): Error =>
  Object.assign(new Error(message), { retryable: true, code });

/** One independently persisted hybrid ratchet session per actual device. */
@Injectable({ providedIn: 'root' })
export class RatchetMessagingService implements OnDestroy {
  private readonly api = inject(NivraApiService);
  private readonly auth = inject(AuthService);
  private readonly crypto = inject(CryptoService);
  private readonly history = inject(LocalHistoryService);
  private readonly trust = inject(IdentityTrustService);
  private readonly signalr = inject(SignalrService);
  private readonly factory = inject(RATCHET_RUNTIME);
  private readonly appLock = inject(AppLockService);
  private readonly injector = inject(Injector);
  private runtime: RatchetDeviceRuntime | null = null;
  private runtimeScope = '';
  private opening: Promise<RatchetDeviceRuntime> | null = null;
  private serial: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private primedScope = '';
  private publishedUntil = 0;
  private readonly bindingRequestAttempts = new Map<string, number>();
  private readonly bindingGrace = new Map<string, { at: number; ready: Promise<void> }>();
  private bindingWakePending = false;
  private readonly wake = () => {
    if (document.visibilityState !== 'hidden' && navigator.onLine !== false) void this.pump().catch(() => undefined);
  };
  private enabledCache: { scope: string; at: number; enabled: boolean } | null = null;
  private readonly events = this.signalr.events$.subscribe(event => {
    if (event.type === 'ratchet.binding.requested') this.answerBindingRequest();
    else if (['connected', 'reconnected', 'device.listChanged'].includes(event.type)) this.wake();
  });
  private readonly timer = window.setInterval(() => { if (document.visibilityState !== 'hidden') void this.pump().catch(() => undefined); }, 60000);

  constructor() {
    window.addEventListener('online', this.wake);
    document.addEventListener('visibilitychange', this.wake);
    effect(() => {
      const session = this.auth.session();
      const scope = session && !this.appLock.isContentLocked() ? JSON.stringify([session.user.id, session.device.id]) : '';
      if (this.runtimeScope && scope !== this.runtimeScope) {
        this.generation++; const previous = this.runtime; this.runtime = null; this.runtimeScope = ''; this.opening = null;
        void previous?.close().catch(() => undefined);
      }
      if(scope!==this.primedScope){
        this.primedScope = scope;
        this.publishedUntil = 0;
        this.bindingRequestAttempts.clear();
        this.bindingGrace.clear();
        if (scope) untracked(this.wake);
      }
    });
  }
  ngOnDestroy(): void {
    this.generation++;
    this.events.unsubscribe();
    window.clearInterval(this.timer);
    window.removeEventListener('online', this.wake);
    document.removeEventListener('visibilitychange', this.wake);
    void this.runtime?.close().catch(() => undefined);
  }

  isEnvelope(header: string | null | undefined): boolean {
    try { const value = JSON.parse(header || '{}'); return value.v === 4 && value.alg === ALGORITHM; } catch { return false; }
  }
  private run<T>(work: () => Promise<T>): Promise<T> {
    const operation = this.serial.then(work).catch(async error => {
      // A failed disk commit can be ambiguous. Reopen from the last durable
      // revision before another operation; never continue a poisoned engine.
      const previous = this.runtime; this.runtime = null;
      this.publishedUntil = 0;
      await previous?.close().catch(() => undefined);
      throw error;
    });
    this.serial = operation.catch(() => undefined); return operation;
  }
  private owner() {
    const session = this.auth.session();
    if (!session) throw Error('Desbloquea Nivra para abrir el cifrado del dispositivo.');
    const locked = () => pendingRatchet('Desbloquea Nivra para abrir el cifrado del dispositivo.', 'ratchet_locked');
    if (this.appLock.isContentLocked()) throw locked();
    const generation = this.generation;
    const sessionGeneration = this.auth.sessionGeneration?.();
    const scope = JSON.stringify([session.user.id, session.device.id]);
    const assert = () => {
      const now = this.auth.session();
      if (sessionGeneration !== this.auth.sessionGeneration?.() || now?.user.id !== session.user.id || now.device.id !== session.device.id) throw Error('La cuenta o el dispositivo cambió.');
      if (generation !== this.generation || this.appLock.isContentLocked()) throw locked();
    };
    return { userId: session.user.id, deviceId: session.device.id, alias: session.user.alias, scope, assert };
  }
  async signDeviceContinuity(targetIdentity:string):Promise<string>{
    const owner=this.owner();
    return this.run(async()=>{
      owner.assert();const engine=await this.open(false);owner.assert();
      if(!engine.signDeviceContinuity)throw Error('Actualiza Nivra para autorizar otro equipo.');
      const signature=await engine.signDeviceContinuity(continuityStatement(owner.userId,owner.deviceId,targetIdentity));
      owner.assert();return ratchetBase64(signature);
    });
  }
  async deviceContinuities(directory:PublicKeyDirectory):Promise<CheckedDeviceContinuity[]>{
    return (await this.deliveryContinuities([directory])).get(directory.userId) ?? [];
  }
  async deliveryContinuities(directories: readonly PublicKeyDirectory[]): Promise<Map<string, CheckedDeviceContinuity[]>> {
    const result = new Map<string, CheckedDeviceContinuity[]>();
    const pending = directories.filter(directory => directory.accountIdentity || directory.devices.some(device => device.continuity));
    if (!pending.length) return result;
    const owner=this.owner();
    // Use one read-only snapshot of known peers per send, never a directory
    // cached from an earlier message. Keep checks outside the write queue.
    const peers = await this.run(async (): Promise<ApplicationState['peers']> => {
      try {
        owner.assert();
        const engine = await this.open(false);
        owner.assert();
        return (await this.state(engine)).peers;
      } catch {
        // Existing root pins can validate account certificates during local
        // ratchet recovery. No device can endorse a new root without its pin.
        owner.assert();
        return {};
      }
    });
    for (let offset = 0; offset < pending.length; offset += 4) {
      owner.assert();
      await Promise.all(pending.slice(offset, offset + 4).map(async directory => {
        const checks = await Promise.all([
          checkedDeviceContinuities(directory, peers, verifyDeviceContinuity),
          checkedAccountDevices(directory, peers, verifyDeviceContinuity),
        ]).catch(() => []);
        result.set(directory.userId, checks.flat());
      }));
    }
    owner.assert();
    return result;
  }
  private async enabled(): Promise<boolean> {
    if (!environment.ratchetEnabled) return false;
    const owner = this.owner();
    if (this.enabledCache?.scope === owner.scope && Date.now() - this.enabledCache.at < 30000) return this.enabledCache.enabled;
    let enabled: boolean;
    try { const value = await firstValueFrom(this.api.get<{ enabled: boolean; protocol: number }>('/ratchet/olm/config').pipe(timeout(DIRECTORY_READ_TIMEOUT_MS))); enabled = value.enabled === true && value.protocol === 5; }
    catch (error) { if ((error as { status?: number }).status !== 404) throw error; enabled = false; }
    owner.assert(); this.enabledCache = { scope: owner.scope, at: Date.now(), enabled }; return enabled;
  }
  private async open(create: boolean): Promise<RatchetDeviceRuntime> {
    const owner = this.owner();
    if (this.runtime && this.runtimeScope === owner.scope) return this.runtime;
    if (this.opening && this.runtimeScope === owner.scope) return this.opening;
    this.runtimeScope = owner.scope;
    const operation = (async () => {
      const saved = await this.history.readRatchetState(owner.userId, owner.deviceId); owner.assert();
      if (!saved && create) {
        const registered = await this.directory([owner.deviceId]); owner.assert();
        // Missing private state must never silently replace a published identity.
        if (registered.length) throw Error('Falta la sesión cifrada de este dispositivo. Vincúlalo de nuevo desde un equipo autorizado.');
      }
      const expected = JSON.stringify([owner.deviceId, 1]);
      const engine = await this.factory(owner.deviceId, {
        read: async scope => { owner.assert(); if (scope !== expected) throw Error('Ámbito de cifrado inválido.'); const value = await this.history.readRatchetState(owner.userId, owner.deviceId); owner.assert(); return value; },
        commit: async (scope, revision, state) => { owner.assert(); if (scope !== expected) throw Error('Ámbito de cifrado inválido.'); const result = await this.history.commitRatchetState(owner.userId, owner.deviceId, revision, state); owner.assert(); return result; },
      }, create);
      try { owner.assert(); this.runtime = engine; return engine; } catch (error) { await engine.close(); throw error; }
    })();
    this.opening = operation;
    try { return await operation; } finally { if (this.opening === operation) this.opening = null; }
  }
  private async state(engine: RatchetDeviceRuntime): Promise<ApplicationState> {
    const value = await engine.applicationState() as Partial<ApplicationState>;
    if (value.v === 1 && value.registrationId && value.peers && value.outgoing && value.confirmed) return value as ApplicationState;
    if (Object.keys(value).length) throw Error('Estado de mensajes cifrados incompatible.');
    const bundle = (await engine.pendingBundles())[0] ?? await engine.bundle();
    const result: ApplicationState = { v: 1, registrationId: bundle.registrationId, peers: {}, outgoing: {}, confirmed: {} };
    await engine.updateApplicationState(result); return result;
  }
  private async directory(ids: string[]): Promise<DirectoryEntry[]> {
    const result: DirectoryEntry[] = [];
    for (let index = 0; index < ids.length; index += 128) result.push(...await firstValueFrom(this.api.post<DirectoryEntry[]>('/ratchet/olm/directory', { deviceIds: ids.slice(index, index + 128) }).pipe(timeout(DIRECTORY_READ_TIMEOUT_MS))));
    if (result.some(entry => !ids.includes(entry.deviceId) || entry.signalDeviceNumber !== 1 || ratchetBinary(entry.identityKey, 64).length !== 64)) throw Error('Directorio de cifrado inválido.');
    return result;
  }
  private async publish(engine: RatchetDeviceRuntime): Promise<void> {
    await this.state(engine);
    const consumed = await engine.pendingConsumedPreKeys();
    for (let index = 0; index < consumed.length; index += 256) {
      const preKeyIds = consumed.slice(index, index + 256);
      await firstValueFrom(this.api.post('/ratchet/olm/prekeys/consumed', { preKeyIds }).pipe(timeout(15000)));
      await engine.acknowledgeConsumedPreKeys(preKeyIds);
    }
    let pending = await engine.pendingBundles();
    const status = await firstValueFrom(this.api.get<{ available: number }>('/ratchet/olm/prekeys/status').pipe(timeout(15000)));
    if (!Number.isInteger(status.available) || status.available < 0 || status.available > 256) throw Error('Reserva de preclaves inválida.');
    if (status.available + pending.length < 8) {
      for (let index = status.available + pending.length; index < 24; index++) await engine.bundle();
      pending = await engine.pendingBundles();
    }
    for (let index = 0; index < pending.length; index += 32) {
      const batch = pending.slice(index, index + 32);
      await firstValueFrom(this.api.post('/ratchet/olm/prekeys', { bundles: batch }).pipe(timeout(15000)));
      await engine.acknowledgeBundles(batch.map(bundle => bundle.preKeyId));
    }
    this.publishedUntil = Date.now() + 30_000;
  }
  private async accountIdentityContext(engine:RatchetDeviceRuntime):Promise<AccountIdentityContext>{
    const owner=this.owner(),own=await this.auth.ensureDeviceIdentity();owner.assert();
    return {hybridIdentity:ratchetBase64(engine.publicIdentity),legacyIdentity:this.coordinates(own.publicJwk),endorse:async bytes=>{
      if(!engine.signDeviceContinuity)throw Error('Actualiza este dispositivo para activar la recuperación.');
      const signature=await engine.signDeviceContinuity(bytes);owner.assert();return ratchetBase64(signature);
    }};
  }
  async activateAccountIdentity(password:string,recoveryPhrase?:string):Promise<void>{
    // Bind the login before waiting in the device queue. A different account
    // may become active while another operation is publishing its keys.
    const owner = this.owner();
    return this.run(async () => {
      owner.assert();
      const engine = await this.open(true);
      owner.assert();
      if (!(this.publishedUntil > Date.now())) await this.publish(engine);
      owner.assert();
      const context = await this.accountIdentityContext(engine);
      owner.assert();
      await this.injector.get(AccountIdentityService).activate(password, context, recoveryPhrase);
      owner.assert();
    });
  }
  async pump(): Promise<void> {
    return this.run(async () => {
      if (!this.auth.session() || !await this.enabled()) return;
      const owner = this.owner(), engine = await this.open(true); await this.publish(engine); owner.assert();
      const pending = await firstValueFrom(this.api.get<Array<{ userId: string; deviceId: string; identityKey: string }>>('/ratchet/olm/bindings/pending').pipe(timeout(15000)));
      if (!Array.isArray(pending) || pending.length > 128) throw Error('Solicitud de dispositivos inválida.');
      const uploads = [];
      for (const target of pending) {
        const publicJwk = this.crypto.parsePublicJwk(target.identityKey); if (!publicJwk) throw Error('Identidad de destino inválida.');
        const binding = await this.makeBinding(engine, { ...target, publicJwk }); owner.assert();
        uploads.push({ targetDeviceId: target.deviceId, targetIdentity: this.coordinates(publicJwk), ...binding });
      }
      for (let index = 0; index < uploads.length; index += 64) await firstValueFrom(this.api.post('/ratchet/olm/bindings', { bindings: uploads.slice(index, index + 64) }).pipe(timeout(15000)));
      owner.assert();
      // Optional account recovery cannot delay registering transport keys or serving pending peers.
      await this.accountIdentityContext(engine).then(context => this.injector.get(AccountIdentityService).certify(context)).catch(() => undefined);
      owner.assert();
    });
  }
  // An unlocked PC can be receiving its first message in a background tab.
  // Coalesce bursts, but don't wait for a click to publish its proof.
  private answerBindingRequest(): void {
    if (this.bindingWakePending || !this.auth.session() || this.appLock.isContentLocked() || navigator.onLine === false) return;
    this.bindingWakePending = true;
    queueMicrotask(() => {
      this.bindingWakePending = false;
      if (this.auth.session() && !this.appLock.isContentLocked()) void this.pump().catch(() => undefined);
    });
  }

  private async requestPeerBindings(deviceIds: string[]): Promise<void> {
    if (!deviceIds.length) return;
    const owner = this.owner();
    const attempts = this.bindingRequestAttempts ?? new Map<string, number>();
    const now = Date.now();
    for (const [deviceId, at] of attempts) if (now - at >= 5000) attempts.delete(deviceId);
    const missing = [...new Set(deviceIds)].filter(deviceId => !attempts.has(deviceId));
    for (let index = 0; index < missing.length; index += 128) {
      const batch = missing.slice(index, index + 128);
      await firstValueFrom(this.api.post('/ratchet/olm/bindings/request', { deviceIds: batch }).pipe(timeout(15000)));
      owner.assert();
      for (const deviceId of batch) attempts.set(deviceId, now);
      while (attempts.size > 512) attempts.delete(attempts.keys().next().value!);
    }
  }
  private coordinates(key: JsonWebKey): string { if (!key.x || !key.y) throw Error('Identidad incompleta.'); return `${key.x}:${key.y}`; }
  private async makeBinding(engine: RatchetDeviceRuntime, target: RatchetTarget): Promise<Binding> {
    const owner = this.owner(), own = await this.auth.ensureDeviceIdentity(), state = await this.state(engine); owner.assert();
    const sealed = await this.crypto.encryptForPublicKey(own, target.publicJwk, { v: 1, purpose: 'nivra-ratchet-binding-v1',
      userId: owner.userId, deviceId: owner.deviceId, identityKey: ratchetBase64(engine.publicIdentity), registrationId: state.registrationId,
      sourceLegacy: this.coordinates(own.publicJwk), targetUserId: target.userId, targetDeviceId: target.deviceId, targetLegacy: this.coordinates(target.publicJwk) });
    if (!sealed.header) throw Error('Falta el encabezado de la vinculación.');
    return { header: sealed.header, ciphertext: sealed.ciphertext };
  }
  private async bindingMatches(target: RatchetTarget, entry: DirectoryEntry, binding: Binding): Promise<boolean> {
    const owner = this.owner(), own = await this.crypto.currentKeyMaterial(owner.alias, owner.deviceId); owner.assert();
    if (!own) throw Error('Falta la llave local para comprobar el dispositivo.');
    try {
      const header = JSON.parse(binding.header);
      if (header.v !== 1 || header.alg !== 'ECDH-P256-A256GCM' || this.coordinates(header.senderPublicKey) !== this.coordinates(target.publicJwk)) return false;
      const proof = await this.crypto.decryptEnvelope<Record<string, unknown>>(own, binding.header, binding.ciphertext); owner.assert();
      return proof['v'] === 1 && proof['purpose'] === 'nivra-ratchet-binding-v1' && proof['userId'] === target.userId && proof['deviceId'] === target.deviceId
        && proof['identityKey'] === entry.identityKey && proof['registrationId'] === entry.registrationId && proof['sourceLegacy'] === this.coordinates(target.publicJwk)
        && proof['targetUserId'] === owner.userId && proof['targetDeviceId'] === owner.deviceId && proof['targetLegacy'] === this.coordinates(own.publicJwk);
    } catch {
      owner.assert();
      // Older API versions can still serve a proof encrypted to a retired
      // legacy key. Ignore that proof and request a fresh one; never pin it.
      return false;
    }
  }
  private async pin(engine: RatchetDeviceRuntime, target: RatchetTarget, entry: DirectoryEntry, binding?: Binding): Promise<void> {
    const owner = this.owner(), state = await this.state(engine), previous = state.peers[target.deviceId];
    if (entry.userId !== target.userId || entry.deviceId !== target.deviceId || entry.signalDeviceNumber !== 1) throw Error('El dispositivo cifrado no coincide.');
    if (previous) {
      if (previous.userId !== target.userId || previous.identityKey !== entry.identityKey || previous.registrationId !== entry.registrationId || previous.legacy !== this.coordinates(target.publicJwk)) throw Error('La identidad cifrada cambió. Verifica el dispositivo antes de continuar.');
      return;
    }
    if (!binding) {
      if(await this.pinAccountDevice(engine,target,entry,state)){owner.assert();return;}
      await firstValueFrom(this.api.post('/ratchet/olm/bindings/request', { deviceIds: [target.deviceId] }).pipe(timeout(15000)));
      throw pendingRatchet('El otro dispositivo está preparando el cifrado seguro. El mensaje permanece pendiente y se reintentará.');
    }
    const header = JSON.parse(binding.header);
    if (header.v !== 1 || header.alg !== 'ECDH-P256-A256GCM' || this.coordinates(header.senderPublicKey) !== this.coordinates(target.publicJwk)) throw Error('La prueba de identidad no coincide.');
    const own = await this.crypto.currentKeyMaterial(owner.alias, owner.deviceId); owner.assert();
    if (!own) throw Error('Falta la llave local para comprobar el dispositivo.');
    const proof = await this.crypto.decryptEnvelope<Record<string, unknown>>(own, binding.header, binding.ciphertext); owner.assert();
    if (proof['v'] !== 1 || proof['purpose'] !== 'nivra-ratchet-binding-v1' || proof['userId'] !== target.userId || proof['deviceId'] !== target.deviceId
      || proof['identityKey'] !== entry.identityKey || proof['registrationId'] !== entry.registrationId || proof['sourceLegacy'] !== this.coordinates(target.publicJwk)
      || proof['targetUserId'] !== owner.userId || proof['targetDeviceId'] !== owner.deviceId || proof['targetLegacy'] !== this.coordinates(own.publicJwk)) throw Error('La vinculación cifrada no es válida para este dispositivo.');
    state.peers[target.deviceId] = { userId: target.userId, identityKey: entry.identityKey, registrationId: entry.registrationId, legacy: this.coordinates(target.publicJwk) };
    await engine.pinIdentity({ name: target.deviceId, device: 1 }, ratchetBinary(entry.identityKey, 64), state); owner.assert();
  }

  private async pinAccountDevice(engine:RatchetDeviceRuntime,target:RatchetTarget,entry:DirectoryEntry,state:ApplicationState,knownDirectory?:PublicKeyDirectory):Promise<boolean>{
    const owner=this.owner();
    const directories=knownDirectory?[knownDirectory]:await firstValueFrom(this.api.post<PublicKeyDirectory[]>('/keys/batch',{userIds:[target.userId],aliases:[]}).pipe(timeout(DIRECTORY_READ_TIMEOUT_MS)));owner.assert();
    const directory=directories.find(item=>item.userId===target.userId),device=directory?.devices.find(item=>item.deviceId===target.deviceId),certificate=device?.accountCertificate;
    if(!directory||!certificate||certificate.hybridKey!==entry.identityKey||certificate.legacyKey!==this.coordinates(target.publicJwk))return false;
    const proofs=await checkedAccountDevices(directory,state.peers,verifyDeviceContinuity);owner.assert();
    if(!proofs.some(proof=>proof.targetDeviceId===target.deviceId))return false;
    const trusted=await this.trust.forDelivery(owner.scope,directory,()=>{try{owner.assert();return true;}catch{return false;}},proofs);owner.assert();
    if(!trusted.devices.some(item=>item.deviceId===target.deviceId))return false;
    state.peers[target.deviceId]={userId:target.userId,identityKey:entry.identityKey,registrationId:entry.registrationId,legacy:this.coordinates(target.publicJwk)};
    await engine.pinIdentity({name:target.deviceId,device:1},ratchetBinary(entry.identityKey,64),state);owner.assert();return true;
  }

  // Subscribe before requesting proofs. A fast LAN peer can finish before the
  // request returns. The event only prompts a new authenticated directory read.
  private waitForAdditionalDevices(targets: RatchetTarget[]): Promise<void> | undefined {
    if (!targets.length || !this.signalr?.events$) return undefined;
    const now = Date.now();
    const waits = new Set<Promise<void>>();
    const pending = new Map<string, string>();
    for (const target of targets) {
      const previous = this.bindingGrace.get(target.deviceId);
      if (!previous || now - previous.at >= 60_000) pending.set(target.deviceId, target.userId);
      else if (now - previous.at < 2500) waits.add(previous.ready);
    }
    if (pending.size) {
      const ready = new Promise<void>(resolve => {
        const finish = () => { window.clearTimeout(timer); subscription.unsubscribe(); resolve(); };
        const timer = window.setTimeout(finish, 2500);
        const subscription = this.signalr.events$.subscribe(event => {
          if (event.type !== 'ratchet.binding.ready') return;
          const hint = event.payload as { userId?: string; deviceId?: string } | null;
          if (!hint?.deviceId || !hint.userId || pending.get(hint.deviceId) !== hint.userId) return;
          pending.delete(hint.deviceId);
          if (!pending.size) finish();
        });
      });
      for (const id of pending.keys()) this.bindingGrace.set(id, { at: now, ready });
      while (this.bindingGrace.size > 512) this.bindingGrace.delete(this.bindingGrace.keys().next().value!);
      waits.add(ready);
    }
    return waits.size ? Promise.all(waits).then(() => undefined) : undefined;
  }

  /** New messages always use the hybrid ratchet; unavailable peers remain queued. */
  async encrypt(conversationId: string, clientMessageId: string, payload: ChatPayload, targets: RatchetTarget[], fileObjectId: string | null, ephemeral = false): Promise<RecipientCipherRequest[] | null> {
    const owner = this.owner();
    let waiting: Promise<void> | undefined;
    const seal = (allowWait: boolean) => this.run(async () => {
      owner.assert();
      if (!await this.enabled()) {
        throw pendingRatchet('El servidor está preparando el cifrado actualizado. El mensaje queda pendiente y se enviará automáticamente cuando esté disponible.', 'ratchet_protocol_unavailable');
      }
      const engine = await this.open(true); owner.assert();
      let state = await this.state(engine);
      if (state.confirmed[clientMessageId]) throw Error('Este mensaje ya se confirmó; recupera su confirmación antes de reintentar.');
      const clean = { ...payload }; delete clean['_padding'];
      const digest = await ratchetHash([conversationId, clean, fileObjectId]);
      const existing = ephemeral ? undefined : state.outgoing[clientMessageId];
      const targetsHash = await ratchetHash(targets.map(target => [target.userId, target.deviceId, this.coordinates(target.publicJwk)]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
      if (existing && (existing.payloadHash !== digest || existing.conversationId !== conversationId)) throw Error('El identificador del mensaje ya contiene otro contenido.');
      if (existing?.recipients && existing.targetsHash === targetsHash) return this.hydrate(existing.recipients, existing.body);
      if (!(this.publishedUntil > Date.now())) await this.publish(engine);
      owner.assert();
      if (!existing && !ephemeral) {
        if (Object.keys(state.outgoing).length >= 200) throw pendingRatchet('La cola cifrada está llena. Espera a que se envíen los mensajes pendientes.', 'ratchet_queue_full');
        state.outgoing[clientMessageId] = { conversationId, payloadHash: digest, payload, body: await this.contentFrame(payload) };
        await engine.updateApplicationState(state);
      }
      // Padding is random; retries must reuse the originally persisted bytes.
      payload = existing?.payload ?? payload;
      const body = ephemeral ? await this.contentFrame(payload) : state.outgoing[clientMessageId].body;
      if (!body) throw Error('El estado cifrado pendiente necesita una versión compatible.');
      const keyPackage = { type: 'nivra-content-key', key: body.key, bodyHash: await ratchetHash([body.iv, body.ciphertext]) };
      const entries = new Map((await this.directory(targets.map(target => target.deviceId))).map(entry => [entry.deviceId, entry])); owner.assert();
      const local = (target: RatchetTarget) => target.deviceId === owner.deviceId && target.userId === owner.userId;
      const requiredUsers = new Set(targets.map(target => target.userId));
      const coversParticipants = (selected: RatchetTarget[]) => [...requiredUsers].every(userId => selected.some(target => target.userId === userId));
      // A retired browser must not hold up a person whose current phone is ready.
      // Every participant still needs an independently authenticated hybrid target;
      // no participant is omitted and no static-key encryption fallback is used.
      const registeredTargets = targets.filter(target => local(target) || entries.has(target.deviceId));
      if (!coversParticipants(registeredTargets)) {
        const covered = new Set(registeredTargets.map(target => target.userId));
        // The client can be online before finishing prekey publication. Ask
        // the authenticated device to bootstrap as well as retrying later.
        await this.requestPeerBindings(targets.filter(target => !covered.has(target.userId)).map(target => target.deviceId)).catch(() => undefined);
        owner.assert();
        throw pendingRatchet('El dispositivo de tu contacto está preparando sus llaves de cifrado.', 'recipient_keys_unavailable');
      }
      const verifiedBindings = new Map<string, Binding>();
      for (const target of registeredTargets) {
        const entry = entries.get(target.deviceId);
        if (local(target) || state.peers[target.deviceId] || !entry?.bindingHeader || !entry.bindingCiphertext) continue;
        const binding = { header: entry.bindingHeader, ciphertext: entry.bindingCiphertext };
        if (await this.bindingMatches(target, entry, binding)) verifiedBindings.set(target.deviceId, binding);
        owner.assert();
      }
      const candidates=registeredTargets.filter(target=>!local(target)&&!state.peers[target.deviceId]&&!verifiedBindings.has(target.deviceId));
      if(candidates.length){
        const users=[...new Set(candidates.map(target=>target.userId))],directories:PublicKeyDirectory[]=[];
        for(let index=0;index<users.length;index+=128)directories.push(...await firstValueFrom(this.api.post<PublicKeyDirectory[]>('/keys/batch',{userIds:users.slice(index,index+128),aliases:[]}).pipe(timeout(DIRECTORY_READ_TIMEOUT_MS))));owner.assert();
        for(const target of candidates){const directory=directories.find(item=>item.userId===target.userId);if(directory?.accountIdentity)await this.pinAccountDevice(engine,target,entries.get(target.deviceId)!,state,directory);owner.assert();}
      }
      const preparedTargets = registeredTargets.filter(target => local(target) || state.peers[target.deviceId]
        || verifiedBindings.has(target.deviceId));
      const preparedIds = new Set(preparedTargets.map(target => target.deviceId));
      const missing = targets.filter(target => !preparedIds.has(target.deviceId));
      if (allowWait && !ephemeral && coversParticipants(preparedTargets)) waiting = this.waitForAdditionalDevices(missing);
      await this.requestPeerBindings(missing.map(target => target.deviceId));
      owner.assert();
      if (!coversParticipants(preparedTargets)) throw pendingRatchet('El otro dispositivo está preparando el cifrado seguro. El mensaje permanece pendiente y se reintentará.');
      if (allowWait && waiting) return null;
      const recipients: RecipientCipherRequest[] = [], messageId = await ratchetMessageId(clientMessageId), batched: Array<{ index: number; deviceId: string }> = [];
      for (const target of preparedTargets) {
        owner.assert();
        state = await this.state(engine);
        const entry = entries.get(target.deviceId);
        let ciphertext: string, header: string;
        if (target.deviceId === owner.deviceId && target.userId === owner.userId) {
          // A static-key self copy would remove forward secrecy for every message.
          ciphertext = 'local-history-v1';
          header = JSON.stringify({ v: 4, alg: ALGORITHM, senderDeviceId: owner.deviceId, recipientDeviceId: owner.deviceId,
            identityKey: ratchetBase64(engine.publicIdentity), registrationId: state.registrationId, local: true } satisfies MessageHeader);
        } else if (entry) {
          await this.pin(engine, target, entry, verifiedBindings.get(target.deviceId));
          const address = { name: target.deviceId, device: 1 };
          if (!await engine.hasSession(address)) {
            state = await this.state(engine); state.reservations ??= {};
            let claim = state.reservations[target.deviceId];
            if (!claim || claim.conversationId !== conversationId) { claim = { conversationId, requestId: crypto.randomUUID() }; state.reservations[target.deviceId] = claim; await engine.updateApplicationState(state); }
            const reservation = await firstValueFrom(this.api.post<{ bundle: RatchetBundle; deviceId: string }>(`/ratchet/olm/devices/${encodeURIComponent(target.deviceId)}/prekey`, claim).pipe(timeout(15000))); owner.assert();
            if (reservation.deviceId !== target.deviceId || reservation.bundle.identityKey !== entry.identityKey || reservation.bundle.registrationId !== entry.registrationId) throw Error('Las preclaves no corresponden al dispositivo verificado.');
            await engine.establish(address, reservation.bundle);
          }
          const binding = await this.makeBinding(engine, target);
          batched.push({ index: recipients.length, deviceId: target.deviceId }); ciphertext = '';
          header = JSON.stringify({ v: 4, alg: ALGORITHM, senderDeviceId: owner.deviceId, recipientDeviceId: target.deviceId,
            identityKey: ratchetBase64(engine.publicIdentity), registrationId: state.registrationId, binding } satisfies MessageHeader);
        } else throw pendingRatchet('El destinatario necesita completar la actualización del cifrado.');
        recipients.push({ userId: target.userId, deviceId: target.deviceId, ciphertext, header, fileObjectId });
      }
      if (batched.length) {
        const packets = await engine.encryptMany(batched.map(target => ({ peer: { name: target.deviceId, device: 1 }, context: { conversationId, messageId }, payload: keyPackage })));
        batched.forEach((target, index) => { recipients[target.index].ciphertext = JSON.stringify(packets[index]); });
      }
      state = await this.state(engine); owner.assert();
      if (!ephemeral) {
        state.outgoing[clientMessageId].recipients = recipients; state.outgoing[clientMessageId].targetsHash = targetsHash;
        await engine.updateApplicationState(state);
      }
      return this.hydrate(recipients, body);
    });
    const packets = await seal(true);
    if (packets) return packets;
    // Release the serial ratchet queue while waiting. Both sides may be
    // making first contact simultaneously and need to answer one another.
    await waiting;
    owner.assert();
    return seal(false);
  }
  private async contentFrame(payload: ChatPayload): Promise<ContentFrame> {
    const raw = crypto.getRandomValues(new Uint8Array(32)), iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = new TextEncoder().encode(JSON.stringify(payload));
    if (plain.length > 1024 * 1024) { raw.fill(0); plain.fill(0); throw Error('El mensaje cifrado es demasiado grande.'); }
    try {
      const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
      return { key: ratchetBase64(raw), iv: ratchetBase64(iv), ciphertext: ratchetBase64(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain))) };
    } finally { raw.fill(0); plain.fill(0); }
  }
  private hydrate(recipients: RecipientCipherRequest[], body: ContentFrame): RecipientCipherRequest[] {
    return recipients.map(recipient => {
      const header = JSON.parse(recipient.header || '{}');
      return header.local ? { ...recipient } : { ...recipient, header: JSON.stringify({ ...header, payloadIv: body.iv, payloadCiphertext: body.ciphertext }) };
    });
  }

  async confirmed(conversationId: string, clientMessageId: string): Promise<MessageResponse | null> {
    if (!environment.ratchetEnabled) return null;
    const owner = this.owner();
    const serverId = await this.run(async () => {
      owner.assert();
      if (!await this.history.readRatchetState(owner.userId, owner.deviceId)) return null;
      owner.assert();
      const engine = await this.open(false), entry = (await this.state(engine)).confirmed[clientMessageId]; owner.assert();
      if (!entry) return null;
      if (entry.conversationId !== conversationId) throw Error('Identificador de envío reutilizado.');
      return entry.serverId;
    });
    if (serverId === null) return null;
    // Recovery only reads a committed message. A slow HTTP response must not
    // stall other chats or close a healthy runtime on a network error.
    owner.assert();
    const response = await firstValueFrom(this.api.post<MessageHistoryRecoveryResponse>('/messages/history-recovery', { messageIds: [serverId] }).pipe(timeout(DIRECTORY_READ_TIMEOUT_MS)));
    owner.assert();
    const message = response.messages.find(item => item.id === serverId && item.clientMessageId === clientMessageId &&
      item.conversationId === conversationId && item.senderUserId === owner.userId && item.senderDeviceId === owner.deviceId);
    if (!message) throw Error('El mensaje ya se envió y se retiró del historial. No se enviará otra vez.');
    return message;
  }
  async confirmSent(message: MessageResponse, payload: ChatPayload, isCurrent: () => boolean = () => true): Promise<void> {
    if (!message.recipients.some(recipient => this.isEnvelope(recipient.header))) return;
    const owner = this.owner();
    return this.run(async () => {
      owner.assert();
      const engine = await this.open(false), state = await this.state(engine);
      owner.assert();
      // History must be durable before the only local self-copy is released.
      if (isCurrent() && message.senderUserId === owner.userId && message.senderDeviceId === owner.deviceId && message.recipients.some(recipient => recipient.deviceId === owner.deviceId && this.isEnvelope(recipient.header))) await this.persistDelivery(message, payload, 'sent', isCurrent);
      owner.assert();
      state.confirmed[message.clientMessageId] = { conversationId: message.conversationId, serverId: message.id };
      const ids = Object.keys(state.confirmed); for (const id of ids.slice(0, Math.max(0, ids.length - 8192))) delete state.confirmed[id];
      delete state.outgoing[message.clientMessageId];
      await engine.updateApplicationState(state);
      await engine.releaseOutgoing(message.conversationId, await ratchetMessageId(message.clientMessageId));
    });
  }

  async transferredPayload(message: MessageResponse): Promise<ChatPayload | null> {
    const owner = this.owner();
    if (message.deleteAfterRead || message.expiresAt && Date.parse(message.expiresAt) <= Date.now()) return null;
    const cached = await this.history.messageById(owner.userId, this.receiptConversation(message.conversationId), message.id); owner.assert();
    return cached?.payload.type === 'ratchet-archive-delivery' && cached.payload['archiveContext'] === ratchetArchiveContext(message)
      && cached.payload['content'] && typeof cached.payload['content'] === 'object' ? cached.payload['content'] as ChatPayload : null;
  }
  async discardEphemeral(conversationId: string, clientMessageId: string): Promise<void> {
    return this.run(async () => { const engine = await this.open(false); await engine.releaseOutgoing(conversationId, await ratchetMessageId(clientMessageId)); });
  }
  /** Retire only this unsent wrapper and its retry packet; never rewind the ratchet. */
  discardPending(conversationId:string,clientMessageId:string):Promise<void>{
    const owner=this.owner();
    return this.run(async()=>{
      owner.assert();
      if(!await this.history.readRatchetState(owner.userId,owner.deviceId)){owner.assert();return;}
      owner.assert();const engine=await this.open(false),state=await this.state(engine);owner.assert();
      const pending=state.outgoing[clientMessageId];
      if(!pending)return;
      if(pending.conversationId!==conversationId)throw Error('El mensaje pendiente pertenece a otra conversación.');
      if(state.confirmed[clientMessageId])return;
      // If storage fails, retain the wrapper so cleanup can be retried without
      // deleting a different packet or constructing a replacement identity.
      await engine.releaseOutgoing(conversationId,await ratchetMessageId(clientMessageId));owner.assert();
      delete state.outgoing[clientMessageId];await engine.updateApplicationState(state);owner.assert();
    });
  }
  async decrypt(message: MessageResponse, recipient: RecipientCipherRequest, isCurrent: () => boolean = () => true, ephemeral = false): Promise<ChatPayload> {
    const initialOwner = this.owner();
    const retained = this.history.messageWriteGuard(initialOwner.userId, message.conversationId, message.id);
    const current = () => { initialOwner.assert(); return isCurrent() && retained(); };
    return this.run(async () => {
      if (!current()) throw Error('El historial cambió durante la recepción.');
      const owner = this.owner(), header = JSON.parse(recipient.header || '{}') as MessageHeader;
      if (!this.isEnvelope(recipient.header) || header.senderDeviceId !== message.senderDeviceId || header.recipientDeviceId !== owner.deviceId || recipient.deviceId !== owner.deviceId || recipient.userId !== owner.userId) throw Error('Sobre cifrado destinado a otro dispositivo.');
      if (header.payloadRef) {
        if (header.payloadRef !== 'message' || header.local || header.payloadIv || header.payloadCiphertext || !message.sharedPayloadIv || !message.sharedPayloadCiphertext) throw Error('Falta el cuerpo cifrado del mensaje.');
        header.payloadIv = message.sharedPayloadIv; header.payloadCiphertext = message.sharedPayloadCiphertext;
      }
      const digest = await ratchetHash([recipient.header, recipient.ciphertext, message.sharedPayloadIv ?? null, message.sharedPayloadCiphertext ?? null]);
      const cached = ephemeral ? null : await this.history.messageById(owner.userId, this.receiptConversation(message.conversationId), message.id); owner.assert();
      if (cached?.senderUserId === message.senderUserId && cached.senderDeviceId === message.senderDeviceId && cached.clientMessageId === message.clientMessageId && cached.payload['content'] && (cached.payload['envelopeHash'] === digest ||
        (cached.payload['envelopeHash'] === 'sent' && header.local && message.senderUserId === owner.userId && message.senderDeviceId === owner.deviceId && cached.clientMessageId === message.clientMessageId))) return cached.payload['content'] as ChatPayload;
      const engine = await this.open(false), state = await this.state(engine);
      let payload: ChatPayload, incomingId: string | undefined;
      if (header.local) {
        if (message.senderUserId !== owner.userId || message.senderDeviceId !== owner.deviceId || recipient.ciphertext !== 'local-history-v1') throw Error('Copia local de otro dispositivo.');
        const pending = state.outgoing[message.clientMessageId];
        if (!pending || pending.conversationId !== message.conversationId) throw Error('Este mensaje necesita el historial local o una transferencia aprobada.');
        payload = pending.payload;
      } else {
        const known = state.peers[message.senderDeviceId];
        if (known && (known.userId !== message.senderUserId || known.identityKey !== header.identityKey || known.registrationId !== header.registrationId)) throw Error('La identidad cifrada del mensaje cambió.');
        if (!known) {
        const directories = await firstValueFrom(this.api.post<PublicKeyDirectory[]>('/keys/batch', { userIds: [message.senderUserId], aliases: [] }).pipe(timeout(DIRECTORY_READ_TIMEOUT_MS))); owner.assert();
        const directory = directories.find(item => item.userId === message.senderUserId), device = directory?.devices.find(item => item.deviceId === message.senderDeviceId);
        const publicJwk = this.crypto.parsePublicJwk(device?.keyBundle?.identityKey);
        if (!directory || !device || !publicJwk) throw Error('El dispositivo de origen ya no está autorizado.');
        if (message.senderUserId !== owner.userId) {
          const proofs=[...await checkedDeviceContinuities(directory,state.peers,verifyDeviceContinuity),...await checkedAccountDevices(directory,state.peers,verifyDeviceContinuity)];
          const trusted=await this.trust.forDelivery(owner.scope, directory, () => { try { owner.assert(); return true; } catch { return false; } },proofs);
          if (!trusted.devices.some(value=>value.deviceId===message.senderDeviceId)) throw Error('Este mensaje viene de un dispositivo nuevo pendiente de comprobar.');
        }
        await this.pin(engine, { userId: message.senderUserId, deviceId: message.senderDeviceId, publicJwk },
          { userId: message.senderUserId, deviceId: message.senderDeviceId, signalDeviceNumber: 1, identityKey: header.identityKey, registrationId: header.registrationId }, header.binding);
        }
        const envelope = JSON.parse(recipient.ciphertext) as RatchetEnvelope, context = { conversationId: message.conversationId, messageId: await ratchetMessageId(message.clientMessageId) };
        const pending = (await engine.pendingReceived()).find(item => item.context.conversationId === context.conversationId && item.context.messageId === context.messageId && item.peer.name === message.senderDeviceId);
        if (pending) {
          if (pending.envelopeHash !== await ratchetHash(envelope)) throw Error('El mensaje pendiente cambió.');
          payload = pending.payload as ChatPayload; incomingId = pending.id;
        } else {
          payload = await engine.decrypt({ name: message.senderDeviceId, device: 1 }, context, envelope, ephemeral) as ChatPayload;
          incomingId = (await engine.pendingReceived()).find(item => item.context.conversationId === context.conversationId && item.context.messageId === context.messageId && item.peer.name === message.senderDeviceId)?.id;
        }
        if (payload.type !== 'nivra-content-key' || typeof payload['key'] !== 'string' || payload['bodyHash'] !== await ratchetHash([header.payloadIv, header.payloadCiphertext])) throw Error('El cuerpo cifrado no corresponde al mensaje.');
        const raw = ratchetBinary(payload['key'], 32), iv = ratchetBinary(header.payloadIv!, 12), ciphertext = ratchetBinary(header.payloadCiphertext!, 1024 * 1024 + 16);
        if (raw.length !== 32 || iv.length !== 12) throw Error('Llave del mensaje inválida.');
        let plain: Uint8Array | undefined;
        try {
          const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
          plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext));
          payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
        } finally { raw.fill(0); plain?.fill(0); }
      }
      if (!current()) throw Error('La recepción dejó de estar autorizada.');
      if (!ephemeral) await this.persistDelivery(message, payload, digest, current); owner.assert();
      if (incomingId) await engine.acknowledgeReceived(incomingId);
      return payload;
    });
  }
  private receiptConversation(id: string): string { return `ratchet-receipt:${id}`; }
  private async persistDelivery(message: MessageResponse, payload: ChatPayload, envelopeHash: string, isCurrent: () => boolean = () => true): Promise<void> {
    const owner = this.owner(), conversationId = this.receiptConversation(message.conversationId);
    await this.history.putMessages(owner.userId, [{ id: message.id, conversationId, clientMessageId: message.clientMessageId, mine: message.senderUserId === owner.userId,
      senderUserId: message.senderUserId, senderDeviceId: message.senderDeviceId, at: message.serverReceivedAt,
      expiresAt: message.expiresAt, deleteAfterRead: message.deleteAfterRead, payload: { type: 'ratchet-delivery', envelopeHash, content: payload } }], isCurrent);
    owner.assert();
    const saved = await this.history.messageById(owner.userId, conversationId, message.id);
    if (saved?.payload['envelopeHash'] !== envelopeHash) throw Error('No se pudo guardar el historial cifrado.');
  }
  forgetConversation(conversationId: string): Promise<void> {
    return this.run(async () => {
      const owner = this.owner();
      if (!await this.history.readRatchetState(owner.userId, owner.deviceId)) return;
      const engine = await this.open(false), state = await this.state(engine);
      const outgoing = Object.entries(state.outgoing).filter(([, pending]) => pending.conversationId === conversationId);
      for (const [id] of outgoing) delete state.outgoing[id];
      for (const [id, reservation] of Object.entries(state.reservations ?? {})) if (reservation.conversationId === conversationId) delete state.reservations![id];
      await engine.updateApplicationState(state);
      for (const [id] of outgoing) await engine.releaseOutgoing(conversationId, await ratchetMessageId(id));
      for (const pending of await engine.pendingReceived()) if (pending.context.conversationId === conversationId) await engine.acknowledgeReceived(pending.id);
    });
  }
}
