import { DestroyRef, Injectable, NgZone, effect, inject, signal, untracked } from '@angular/core';
import { AuthService } from './auth.service';
import { LocalHistoryService } from './local-history.service';
import { AppLockService } from './app-lock.service';
import { NetworkPolicyService } from './network-policy.service';
import type { ChatMessageVm, Conversation } from '../models/nivra.models';
import type { MessagePolicyOptions } from './chat.service';
import { MAX_MESSAGE_SCHEDULE_DELAY_MS, scheduledMessageTime } from '../utils/message-schedule';

const MAX_SEND_BACKOFF_MS = 60_000;

export interface QueuedText extends ChatMessageVm {
  abandoning?:boolean;
  scheduledFor?: string;
  scheduledTtlSeconds?: number | null;
  scheduleStartedAt?: string;
  attempts: number;
  retryAt: number;
  blocked: boolean;
  queueOrder: number;
  lastStatus?: number;
  failureSchema?: number;
  lastFailure?: 'recipient-keys' | 'encryption' | 'protocol' | 'queue-full' | 'identity' | 'network' | 'server' | 'rate-limit' | 'authorization' | 'storage' | 'cleanup' | 'confirmation' | 'unknown';
}
@Injectable({ providedIn: 'root' })
export class TextOutboxService {
  private readonly auth = inject(AuthService);
  private readonly history = inject(LocalHistoryService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly appLock = inject(AppLockService);
  private readonly network = inject(NetworkPolicyService);
  private readonly zone = inject(NgZone);
  readonly entries = signal<QueuedText[]>([]);
  readonly storageError = signal('');
  readonly recoveringStorage = signal(false);
  readonly needsStorageRecovery = signal(false);
  private restoreRetryAt = 0;
  private restoreFailures = 0;
  private protectedRows = 0;
  private scope = '';
  private sessionGeneration: number | undefined;
  private epoch = 0;
  private serial: Promise<unknown> = Promise.resolve();
  private restoring: Promise<void> = Promise.resolve();
  private sender?: (entry: QueuedText) => Promise<unknown>;
  private allowed: (entry: QueuedText) => boolean = () => false;
  private prepareEntry?: (entry: QueuedText) => void;
  private abandonEntry?: (entry: QueuedText) => Promise<void>;
  private recoverAccepted?: (entry: QueuedText) => Promise<boolean>;
  private readonly probeAfterRestore = new Set<string>();
  private readonly checkedBlocked = new Set<string>();
  private readonly running = new Map<string, string>();
  private readonly wakeHints = new Map<string, { recipient: boolean; network: boolean }>();
  private readonly tasks = new Map<string, Promise<void>>();
  private readonly paused = new Map<string, number>();
  private readonly acknowledged = new Set<string>();
  private readonly confirming = new Map<string, Promise<void>>();
  private earlyConfirmations?: { scope: string; generation: number | undefined; ids: Set<string> };

  constructor() {
    effect(() => {
      const session = this.auth.session();
      const generation = this.auth.sessionGeneration?.();
      const locked = this.appLock.isContentLocked();
      const scope = session ? `${session.user.id}:text-outbox:v1:${session.device.id}` : '';
      untracked(() => {
        if (scope === this.scope && generation === this.sessionGeneration) {
          if (!locked && this.needsStorageRecovery()) void this.recoverStorage();
          else if (!locked) this.wake();
          return;
        }
        this.sessionGeneration = generation;
        this.scope = scope; const epoch = ++this.epoch;
        this.acknowledged.clear();
        this.probeAfterRestore.clear();
        this.checkedBlocked.clear();
        if (this.earlyConfirmations?.scope !== scope || this.earlyConfirmations.generation !== generation) this.earlyConfirmations = undefined;
        this.entries.set([]);
        this.storageError.set('');
        this.recoveringStorage.set(false);
        this.needsStorageRecovery.set(Boolean(scope));
        this.restoreRetryAt = 0;
        this.restoreFailures = 0;
        this.protectedRows = 0;
        this.restoring = scope && !locked ? this.restore(scope, epoch) : Promise.resolve();
      });
    });
    const wake = () => this.wake();
    const resume = () => this.resumeNetwork();
    window.addEventListener('online', resume);
    document.addEventListener('visibilitychange', resume);
    const connection = (navigator as Navigator & { connection?: EventTarget }).connection;
    connection?.addEventListener?.('change', resume);
    const timer = this.zone.runOutsideAngular(() => window.setInterval(() => {
      if (this.entries().length || this.needsStorageRecovery()) this.zone.run(wake);
    }, 2000));
    this.destroyRef.onDestroy(() => {
      this.sender = undefined;
      ++this.epoch; window.clearInterval(timer);
      window.removeEventListener('online', resume); document.removeEventListener('visibilitychange', resume);
      connection?.removeEventListener?.('change', resume);
    });
  }
  configure(sender: (entry: QueuedText) => Promise<unknown>, allowed: (entry: QueuedText) => boolean, prepareEntry?: (entry: QueuedText) => void,
    abandonEntry?: (entry:QueuedText)=>Promise<void>, recoverAccepted?: (entry: QueuedText) => Promise<boolean>): void {
    this.recoverAccepted = recoverAccepted;
    this.sender = sender; this.allowed = allowed; this.prepareEntry = prepareEntry; this.abandonEntry=abandonEntry; this.wake();
  }
  async enqueue(conversation: Conversation, text: string, policy: MessagePolicyOptions = {}, scheduleAt?: number): Promise<QueuedText> {
    const session = this.auth.session();
    if (!session || !text.trim() || text.length > 64000) throw new Error('No se pudo preparar el mensaje.');
    const generation = this.auth.sessionGeneration?.();
    const scheduledFor = scheduleAt === undefined ? undefined : scheduledMessageTime(scheduleAt);
    if (scheduledFor && policy.ttlSeconds != null && (!Number.isSafeInteger(policy.ttlSeconds) || policy.ttlSeconds < 0 || policy.ttlSeconds > 30 * 86400)) throw Error('La duración del mensaje no es válida.');
    // Capture ownership before waiting for IndexedDB/SQLCipher or another local write.
    const scope = `${session.user.id}:text-outbox:v1:${session.device.id}`;
    const clientMessageId = `web-${crypto.randomUUID()}`;
    const entry: QueuedText = {
      id: `local-${clientMessageId}`, clientMessageId, conversationId: conversation.id,
      senderUserId: session.user.id, senderDeviceId: session.device.id, mine: true,
      at: new Date().toISOString(), status: 'sending', attempts: 0, retryAt: 0, blocked: false, queueOrder: 0,
      expiresAt: !scheduledFor && policy.ttlSeconds ? new Date(Date.now() + policy.ttlSeconds * 1000).toISOString() : null,
      ...(scheduledFor ? { scheduledFor, scheduledTtlSeconds: policy.ttlSeconds || null } : {}),
      deleteAfterRead: Boolean(policy.deleteAfterRead),
      payload: { type: 'text', text: text.trim(), ...(policy.replyTo ? { replyTo: structuredClone(policy.replyTo) } : {}) },
    };
    return this.mutate(async () => {
      if (this.needsStorageRecovery() && this.restoreRetryAt && !this.recoveringStorage()) await this.recoverStorage();
      await this.restoring;
      if (scope !== this.scope || generation !== this.auth.sessionGeneration?.()) throw new Error('La cuenta cambió antes de guardar el mensaje.');
      if (this.paused.has(`${scope}:${conversation.id}`)) throw new Error('Espera a que termine la acción del chat.');
      if (this.needsStorageRecovery()) throw new Error(this.storageError() || 'Desbloquea Nivra para abrir los mensajes pendientes.');
      if (this.entries().length + this.protectedRows >= 200) throw new Error('La cola tiene 200 mensajes pendientes. Espera o elimina uno antes de continuar.');
      if (this.appLock.isContentLocked() || !this.allowed(entry)) throw new Error('Desbloquea el chat y comprueba los permisos antes de enviar.');
      this.prepareEntry?.(entry);
      entry.queueOrder = Math.max(Date.now() * 1000, ...this.entries().map(row => row.queueOrder + 1));
      // Bind routing and privacy metadata inside the already encrypted payload,
      // so moving a database row cannot silently redirect a queued message.
      entry.payload['__nivraOutbox'] = this.binding(entry);
      const epoch = this.epoch;
      await this.persist(scope, entry);
      if (epoch !== this.epoch) throw new Error('La cuenta cambió. El mensaje quedó guardado en su cuenta original.');
      this.entries.update(rows => [...rows, entry]); this.wake(); return entry;
    });
  }
  recipientReady(containsRecipient: (conversationId: string) => boolean): void {
    this.entries.update(rows => rows.map(row => {
      const attempt = this.wakeHints.get(row.id);
      const waiting = !row.blocked && row.retryAt > 0
        && (row.lastFailure === 'recipient-keys' || row.lastFailure === 'encryption');
      if ((!attempt && !waiting) || !containsRecipient(row.conversationId)) return row;
      if (attempt) attempt.recipient = true;
      return waiting ? { ...row, retryAt: 0 } : row;
    }));
    this.wake();
  }

  forConversation(id: string): QueuedText[] { return this.entries().filter(entry => entry.conversationId === id); }

  isRetiring(entry: QueuedText, now = Date.now()): boolean {
    return Boolean(entry.abandoning || (entry.expiresAt && Date.parse(entry.expiresAt) <= now));
  }
  /** Freeze the relative TTL only after encryption is ready, immediately before its first HTTP send. */
  startScheduledDelivery(id: string): Promise<string | null> {
    const scope = this.scope, epoch = this.epoch, generation = this.auth.sessionGeneration?.();
    return this.mutate(async () => {
      const entry = this.entries().find(row => row.id === id);
      if (!entry?.scheduledFor || scope !== this.scope || epoch !== this.epoch || generation !== this.sessionGeneration || this.appLock.isContentLocked()
        || Date.parse(entry.scheduledFor) > Date.now() || !this.allowed(entry)
        || this.running.get(`${scope}:${entry.conversationId}`) !== id) throw Error('El envío programado ya no está disponible.');
      if (entry.scheduleStartedAt) return entry.expiresAt ?? null;
      const startedAt = Date.now();
      const next = { ...entry, payload: { ...entry.payload }, scheduleStartedAt: new Date(startedAt).toISOString(),
        expiresAt: entry.scheduledTtlSeconds ? new Date(startedAt + entry.scheduledTtlSeconds * 1000).toISOString() : null };
      next.payload['__nivraOutbox'] = this.binding(next);
      await this.persist(scope, next);
      if (scope !== this.scope || epoch !== this.epoch || generation !== this.auth.sessionGeneration?.() || this.appLock.isContentLocked() || !this.allowed(next)) throw Error('La sesión cambió antes del envío programado.');
      this.entries.update(rows => rows.map(row => row.id === id ? next : row));
      return next.expiresAt;
    });
  }
  async pauseConversation(id: string): Promise<() => void> {
    const scope = this.scope, epoch = this.epoch, key = `${scope}:${id}`;
    this.paused.set(key, (this.paused.get(key) ?? 0) + 1);
    let released = false;
    const resume = () => {
      if (released) return; released = true;
      const count = (this.paused.get(key) ?? 1) - 1;
      if (count) this.paused.set(key, count); else this.paused.delete(key);
      this.wake();
    };
    try {
      await this.tasks.get(key);
      await this.mutate(async () => {
        await this.history.removeConversationMessages(scope, id);
        const retained = await this.history.outboxMessages(scope);
        if (retained.some(row => row.conversationId === id)) throw new Error('No se pudo vaciar la cola del chat.');
        if (epoch === this.epoch) this.entries.update(rows => rows.filter(row => row.conversationId !== id));
      });
      return resume;
    } catch (error) {
      if (epoch === this.epoch) {
        this.storageError.set('No se pudo cancelar la cola del chat. Los mensajes se conservaron para revisión.');
        this.entries.update(rows => rows.map(row => row.conversationId === id ? { ...row, blocked: true } : row));
      }
      resume(); throw error;
    }
  }
  async retry(id: string): Promise<void> {
    const scope = this.scope, epoch = this.epoch;
    const confirmed = this.entries().find(row => row.id === id && this.acknowledged.has(id));
    if (confirmed) return this.acknowledge(confirmed, scope, epoch);
    await this.mutate(async () => {
      this.assertScope(scope, epoch);
      const entry = this.entries().find(row => row.id === id);
      if (!entry || this.acknowledged.has(id)) return;
      if (this.isRetiring(entry)) {
        if (this.running.get(scope + ':' + entry.conversationId) !== id) await this.retire(entry, scope, epoch);
        return;
      }
      if (entry.lastFailure === 'rate-limit' && entry.retryAt > Date.now()) return;
      this.checkedBlocked.delete(id);
      const next: QueuedText = { ...entry, blocked: false, retryAt: 0, lastFailure: entry.lastFailure === 'confirmation' ? entry.lastFailure : undefined };
      await this.persist(scope, next);
      if (epoch === this.epoch) this.entries.update(rows => rows.map(row => row.id === id ? next : row));
    });
    this.wake();
  }
  async discard(id: string): Promise<void> {
    const scope=this.scope,epoch=this.epoch;
    await this.mutate(async () => {
      this.assertScope(scope,epoch);
      const entry = this.entries().find(row => row.id === id); if (!entry) return;
      if (this.running.get(`${this.scope}:${entry.conversationId}`) === entry.id) throw new Error('Espera a que termine el intento activo.');
      const key=`${scope}:${entry.conversationId}`;
      this.paused.set(key,(this.paused.get(key)??0)+1);
      try{await this.retire(entry,scope,epoch);}
      finally{const count=(this.paused.get(key)??1)-1;if(count)this.paused.set(key,count);else this.paused.delete(key);}
    });
    this.wake();
  }
  reconcile(messages: ChatMessageVm[]): void {
    const session = this.auth.session();
    if (!session) return;
    const scope = `${session.user.id}:text-outbox:v1:${session.device.id}`;
    const generation = this.auth.sessionGeneration?.();
    const confirmed = new Set(messages.filter(row => row.mine && !row.decryptError && row.status !== 'sending' && row.clientMessageId
        && row.senderUserId === session.user.id && row.senderDeviceId === session.device.id)
      .map(row => this.messageIdentity(row)));
    if (!confirmed.size) return;
    if (this.needsStorageRecovery() || this.scope !== scope || this.sessionGeneration !== generation) {
      // SignalR and history can both finish before the encrypted queue opens.
      // Buffer identities only, never plaintext or references to chat payloads.
      if (this.earlyConfirmations?.scope !== scope || this.earlyConfirmations.generation !== generation) {
        this.earlyConfirmations = { scope, generation, ids: new Set() };
      }
      const ids = this.earlyConfirmations.ids;
      for (const id of confirmed) {
        ids.add(id);
        if (ids.size > 2048) ids.delete(ids.values().next().value!);
      }
      return;
    }
    this.applyConfirmations(confirmed);
  }
  private applyConfirmations(confirmed: Set<string>): void {
    for (const entry of this.entries()) if (!this.acknowledged.has(entry.id) && confirmed.has(this.messageIdentity(entry))) {
      void this.acknowledge(entry, this.scope, this.epoch);
    }
  }
  private messageIdentity(message: ChatMessageVm): string {
    return JSON.stringify([message.conversationId, message.senderUserId, message.senderDeviceId, message.clientMessageId]);
  }
  failureMessage(entry: ChatMessageVm): string {
    const queued = this.entries().find(row => row.id === entry.id);
    if (!queued) return '';
    if (this.acknowledged.has(queued.id)) return 'El servidor recibió este mensaje. Falta limpiar su copia en la cola de este equipo.';
    if (this.isRetiring(queued)) return queued.abandoning
      ? 'Cancelación pendiente de limpieza en el almacenamiento cifrado.'
      : 'El mensaje caducó. Nivra lo está retirando de la cola cifrada.';
    if (queued.lastFailure === 'storage') return 'El mensaje sigue guardado. Nivra volverá a comprobar el almacenamiento cifrado.';
    if (queued.scheduledFor && !queued.scheduleStartedAt) return Date.parse(queued.scheduledFor) > Date.now()
      ? 'Programado en este dispositivo. Se enviará con esta cuenta abierta, desbloqueada y con conexión.'
      : 'Hora programada alcanzada. Esperando que esta cuenta y el chat estén abiertos y desbloqueados, con conexión y el cifrado preparado.';
    if (!queued.attempts) return navigator.onLine === false ? 'Sin conexión. El texto quedó guardado en este equipo y se enviará al recuperar la conexión.' : '';
    switch (queued.lastFailure) {
      case 'confirmation': return 'El servidor recibió el mensaje. Estamos sincronizando tu copia cifrada.';
      case 'recipient-keys': return 'Preparando el cifrado en el dispositivo de tu contacto. El texto sigue guardado y se reintentará automáticamente.';
      case 'encryption': return 'Preparando la conversación con tu contacto. El texto está guardado y el envío se reintentará automáticamente.';
      case 'protocol': return 'El servicio necesita una actualización para completar este envío. Tu texto sigue guardado.';
      case 'queue-full': return 'Hay mensajes pendientes. Nivra continuará enviándolos en orden cuando estén preparados.';
      case 'identity': return 'El código de seguridad cambió. Revisa la identidad de tu contacto para continuar.';
      case 'network': return 'Esperando conexión. Nivra volverá a intentar el envío automáticamente.';
      case 'server': return 'El servidor aún no pudo aceptar el mensaje. Nivra volverá a intentarlo automáticamente.';
      case 'rate-limit': return queued.blocked
        ? queued.retryAt > Date.now() ? 'El servidor pidió esperar. Nivra comprobará si recibió este mensaje.' : 'No se pudo confirmar el envío. Revisa el mensaje y vuelve a intentarlo.'
        : 'El servidor pidió esperar. El envío continuará automáticamente.';
      case 'authorization': return 'No se autorizó el envío. Comprueba la sesión y los permisos de este chat.';
      default: return queued.blocked ? 'No se pudo completar el envío. Revisa el mensaje y vuelve a intentarlo.' : 'El mensaje sigue guardado en este equipo y se volverá a intentar.';
    }
  }
  wake(): void {
    if (!this.sender || !this.scope || this.sessionGeneration !== this.auth.sessionGeneration?.() || this.appLock.isContentLocked() || document.visibilityState === 'hidden') return;
    if (this.needsStorageRecovery()) {
      if (this.restoreRetryAt <= Date.now()) void this.recoverStorage();
      return;
    }
    const online = navigator.onLine !== false;
    const heads = new Map<string, QueuedText>();
    const now = Date.now();
    for (const entry of this.entries()) {
      // A future message must not hold up a text the user is sending now.
      if (this.acknowledged.has(entry.id) && !this.confirming.has(entry.id) && entry.retryAt <= now) {
        void this.acknowledge(entry, this.scope, this.epoch);
      }
      if (this.acknowledged.has(entry.id) || this.confirming.has(entry.id)
        || !entry.abandoning && entry.scheduledFor && Date.parse(entry.scheduledFor) > now) continue;
      if (!heads.has(entry.conversationId)) heads.set(entry.conversationId, entry);
    }
    const concurrency = this.network.deliveryConcurrency();
    const scopePrefix = `${this.scope}:`;
    let active = [...this.running.keys()].filter(key => key.startsWith(scopePrefix)).length;
    for (const entry of heads.values()) {
      if (active >= concurrency) break;
      const key = scopePrefix + entry.conversationId;
      const retiring = this.isRetiring(entry, now);
      // A phone clock correction can put a persisted local delay hours ahead.
      // Retry-After is recorded separately as rate-limit, even for a 503.
      const staleBackoff = !entry.blocked && entry.failureSchema === 1 && entry.lastStatus !== 429
        && (entry.lastFailure === 'network' || entry.lastFailure === 'server')
        && entry.retryAt - now > MAX_SEND_BACKOFF_MS;
      const waiting = entry.retryAt > now && !staleBackoff && (!retiring || entry.lastFailure === 'cleanup');
      // A previous build may have classified a failed local commit as permanent.
      // A lookup may clear that row, but must never resend a blocked message.
      const checkOnly = this.recoverAccepted && !entry.deleteAfterRead && (entry.lastFailure === 'unknown' || entry.lastFailure === 'rate-limit')
        && entry.lastStatus === 0 && !this.checkedBlocked.has(entry.id);
      if (this.running.has(key) || this.paused.has(key) || waiting || (!retiring && (!online || (entry.blocked && !checkOnly) || !this.allowed(entry)))) continue;
      this.running.set(key, entry.id);
      active++;
      const task = this.deliver(entry, this.scope, this.epoch).finally(() => this.finishAttempt(key, entry.id));
      this.tasks.set(key, task);
    }
  }
  private finishAttempt(key: string, id: string): void {
    // An exact realtime confirmation can finish the send before HTTP returns.
    // Its late completion must never release the next message's slot.
    if (this.running.get(key) === id) {
      this.running.delete(key);
      this.tasks.delete(key);
      this.wakeHints.delete(id);
    }
    this.wake();
  }
  private async deliver(entry: QueuedText, scope: string, epoch: number): Promise<void> {
    if (this.isRetiring(entry)) {
      await this.mutate(async () => {
        try {
          await this.retire(entry, scope, epoch);
        } catch {
          if (epoch !== this.epoch || this.acknowledged.has(entry.id)) return;
          this.entries.update(rows => rows.map(row => row.id === entry.id ? {
            ...row, blocked: true, lastFailure: 'cleanup', attempts: row.attempts + 1,
            retryAt: Date.now() + this.network.retryDelayMs(row.attempts, 2000, 60000),
          } : row));
        }
      });
      return;
    }
    // A peer can publish its proof (or a phone can reconnect) before the
    // previous request has even returned. Keep that hint through the disk write.
    this.wakeHints.set(entry.id, { recipient: false, network: false });
    try {
      const restored = this.probeAfterRestore.delete(entry.id);
      if (this.recoverAccepted && !entry.deleteAfterRead && (!entry.scheduledFor || entry.scheduleStartedAt)
          // A rate limit may have interrupted the status lookup after the server
          // accepted the original POST. Check the same ID again before any replay.
          && (restored || entry.attempts > 0 && (!entry.lastFailure || ['unknown', 'network', 'server', 'storage', 'confirmation', 'rate-limit'].includes(entry.lastFailure)))) {
        if (entry.blocked) this.checkedBlocked.add(entry.id);
        const accepted = await this.recoverAccepted(structuredClone(entry));
        if (accepted) return await this.acknowledge(entry, scope, epoch);
        if (entry.blocked) return;
        if (epoch !== this.epoch || this.acknowledged.has(entry.id) || !this.entries().some(row => row.id === entry.id)
          || this.appLock.isContentLocked() || !this.allowed(entry) || this.paused.has(scope + ':' + entry.conversationId)
          || this.isRetiring(entry) || this.sessionGeneration !== this.auth.sessionGeneration?.()) return;
      }
      if (entry.blocked) { this.checkedBlocked.add(entry.id); return; }
      await this.sender!(structuredClone(entry));
    } catch (error) {
      if (entry.blocked) {
        // A lookup failure is not evidence to change the original rejection or
        // resend. Retry only this metadata probe, with a bounded background rate.
        const status = Number((error as { status?: number })?.status);
        if (epoch === this.epoch && ([0, 408, 425, 429].includes(status) || status >= 500
            || !Number.isFinite(status) && ['NetworkError', 'AbortError', 'TimeoutError'].includes((error as Error)?.name)
            || (error as { code?: string })?.code === 'send_confirmation_pending')) {
          const wait = this.retryAfterMs(error);
          const retryAt = Date.now() + Math.max(60_000, wait);
          await this.mutate(async () => {
            if (epoch !== this.epoch || this.acknowledged.has(entry.id)) return;
            const current = this.entries().find(row => row.id === entry.id);
            if (!current?.blocked || this.isRetiring(current)) return;
            const next = { ...current, retryAt };
            if (status === 429 || wait > 0) {
              next.lastFailure = 'rate-limit';
              try { await this.persist(scope, next); } catch { /* Keep the wait in memory if storage is unavailable. */ }
              if (epoch !== this.epoch || this.acknowledged.has(entry.id)) return;
            }
            this.checkedBlocked.delete(entry.id);
            this.entries.update(rows => rows.map(row => row.id === entry.id ? next : row));
          });
        }
        return;
      }
      await this.mutate(() => this.recordFailure(entry.id, scope, epoch, error));
      return;
    } finally {
      this.wakeHints.delete(entry.id);
    }
    await this.acknowledge(entry, scope, epoch);
  }
  private retryAfterMs(error: unknown): number {
    const value = (error as { headers?: { get?(name: string): string | null } })?.headers?.get?.('Retry-After')?.trim();
    const delay = value ? (/^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now()) : 0;
    return Number.isSafeInteger(delay) && delay > 0 ? delay : 0;
  }
  private async recordFailure(id: string, scope: string, epoch: number, error: unknown): Promise<void> {
    if (epoch !== this.epoch || this.acknowledged.has(id)) return;
    // The sender may have durably frozen a scheduled TTL before a failed HTTP attempt.
    const entry = this.entries().find(row => row.id === id);
    if (!entry) return;
    // Access was interrupted. The durable original can be rechecked on
    // unlock with the same ID, without touching a locked vault.
    const code = (error as { code?: string })?.code ?? (error as { error?: { code?: string } })?.error?.code;
    if ((code === 'ratchet_locked' || code === 'delivery_locked') && (this.appLock.isContentLocked() || !this.allowed(entry))) return;
    const status = Number((error as { status?: number })?.status);
    const deviceChanged = status === 404 && code === 'ratchet_device_unavailable'
      || status === 409 && code === 'ratchet_registration_required';
    const transient = code !== 'identity_changed' && (deviceChanged || status === 0 || [408, 425, 429, 500, 502, 503, 504].includes(status)
      || !Number.isFinite(status) && ['NetworkError', 'AbortError'].includes((error as Error)?.name)
      || (error as Error)?.name === 'TimeoutError' || (error as { retryable?: boolean })?.retryable === true);
    const serverWait = transient ? this.retryAfterMs(error) : 0;
    const next = { ...entry, attempts: entry.attempts + 1, blocked: !transient,
      failureSchema: 1,
      lastFailure: serverWait ? 'rate-limit' as const : deviceChanged ? 'recipient-keys' as const : this.failureKind(error, status),
      lastStatus: Number.isFinite(status) ? status : 0,
      retryAt: Date.now() + Math.max(serverWait,
        this.network.retryDelayMs(entry.attempts, 2000, MAX_SEND_BACKOFF_MS)) };
    let saved = true;
    try { await this.persist(scope, next); } catch { saved = false; }
    if (epoch !== this.epoch || this.acknowledged.has(id)) return;
    const hint = this.wakeHints.get(id);
    const ready = hint?.recipient && (next.lastFailure === 'recipient-keys' || next.lastFailure === 'encryption');
    const connected = hint?.network && next.lastStatus === 0 && next.lastFailure !== 'identity';
    if (transient && !serverWait && (ready || connected)) next.retryAt = 0;
    if (!saved && next.lastFailure !== 'identity' && next.lastFailure !== 'rate-limit') next.lastFailure = 'storage';
    this.entries.update(rows => rows.map(row => row.id === id ? next : row));
  }
  recoverStorage(): Promise<void> {
    if (!this.scope || this.recoveringStorage() || this.appLock.isContentLocked()
      || this.sessionGeneration !== this.auth.sessionGeneration?.()) return this.restoring;
    if (!this.needsStorageRecovery()) return this.restoring;
    return this.restoring = this.restore(this.scope, this.epoch, true);
  }

  private async restore(scope: string, epoch: number, retry = false): Promise<void> {
    this.recoveringStorage.set(true);
    const current = () => epoch === this.epoch && this.sessionGeneration === this.auth.sessionGeneration?.()
      && !this.appLock.isContentLocked();
    try {
      if (retry && this.history.retryNativeStorage && !await this.history.retryNativeStorage()) throw new Error('Almacenamiento temporalmente inaccesible');
      const rows = await this.history.outboxMessages(scope);
      if (!current()) return;
      const valid = rows.filter((row): row is QueuedText => this.validStoredEntry(row as QueuedText, scope));
      // An unverified record stays on disk and never participates in delivery.
      // Other authenticated rows can still be sent with their original IDs.
      for (const row of valid) {
        if (row.lastFailure === 'identity') row.blocked = true;
        if (row.blocked && row.lastStatus === 0 && row.failureSchema !== 1
          && (row.lastFailure === undefined || row.lastFailure === 'unknown')) {
          row.blocked = false;
          row.retryAt = 0;
          row.lastFailure = 'unknown';
          row.failureSchema = 1;
          await this.persist(scope, row);
          if (!current()) return;
        }
      }
      this.protectedRows = rows.length - valid.length;
      this.storageError.set(this.protectedRows ? 'Hay mensajes pendientes que este dispositivo aún no puede abrir. Se conservaron cifrados.' : '');
      this.entries.set(valid.sort((a, b) => a.queueOrder - b.queueOrder));
      for (const entry of valid) if (!entry.attempts) this.probeAfterRestore.add(entry.id);
      const early = this.earlyConfirmations;
      this.earlyConfirmations = undefined;
      // acknowledge() marks matching rows synchronously and serializes cleanup
      // behind this restore. Never wait on that cleanup from inside restore.
      if (early?.scope === scope && early.generation === this.sessionGeneration) this.applyConfirmations(early.ids);
      this.needsStorageRecovery.set(false);
      this.restoreRetryAt = 0;
      this.restoreFailures = 0;
      this.resumeNetwork();
    } catch {
      if (!current()) return;
      this.restoreRetryAt = Date.now() + this.network.retryDelayMs(this.restoreFailures++, 2000, 60_000);
      this.storageError.set('La cola cifrada está temporalmente inaccesible. Nivra volverá a abrirla automáticamente.');
    } finally {
      if (epoch === this.epoch) this.recoveringStorage.set(false);
    }
  }

  private validStoredEntry(row: QueuedText, scope: string): boolean {
    return !row.decryptError && row.status === 'sending' && row.payload?.type === 'text' && typeof row.payload.text === 'string'
      && !!row.clientMessageId && row.mine && Number.isSafeInteger(row.queueOrder) && Number.isSafeInteger(row.attempts)
      && Number.isFinite(row.retryAt) && typeof row.blocked === 'boolean'
      && (row.abandoning === undefined || typeof row.abandoning === 'boolean')
      && (row.senderUserId + ":text-outbox:v1:" + row.senderDeviceId) === scope
      && this.validSchedule(row) && row.payload['__nivraOutbox'] === this.binding(row);
  }

  private failureKind(error: unknown, status: number): QueuedText['lastFailure'] {
    const code = (error as { code?: string } | null)?.code ?? (error as { error?: { code?: string } })?.error?.code;
    if (code === 'send_confirmation_pending') return 'confirmation';
    if (code === 'recipient_keys_unavailable') return 'recipient-keys';
    if (code === 'ratchet_preparing') return 'encryption';
    if (code === 'ratchet_protocol_unavailable') return 'protocol';
    if (code === 'ratchet_queue_full') return 'queue-full';
    if (code === 'identity_changed') return 'identity';
    if (status === 429) return 'rate-limit';
    if ([401, 403].includes(status)) return 'authorization';
    if ([500, 502, 503, 504].includes(status)) return 'server';
    if (status === 0 || [408, 425].includes(status) || ['TimeoutError', 'NetworkError', 'AbortError'].includes((error as Error)?.name)) return 'network';
    return 'unknown';
  }
  private async persist(scope: string, entry: QueuedText): Promise<void> {
    await this.history.putMessages(scope, [entry]);
    const saved = await this.history.outboxMessageById(scope, entry.conversationId, entry.id) as QueuedText | null;
    if (!saved || saved.decryptError || saved.attempts !== entry.attempts || saved.retryAt !== entry.retryAt ||
        saved.blocked !== entry.blocked || saved.abandoning !== entry.abandoning || saved.lastStatus !== entry.lastStatus ||
        saved.lastFailure !== entry.lastFailure || saved.failureSchema !== entry.failureSchema ||
        JSON.stringify(saved.payload) !== JSON.stringify(entry.payload)) {
      throw new Error('No se pudo confirmar el guardado local cifrado.');
    }
  }
  private binding(entry: QueuedText): string {
    const fields = [entry.scheduledFor ? 2 : 1, entry.senderUserId, entry.senderDeviceId, entry.id, entry.clientMessageId,
      entry.conversationId, entry.at, entry.expiresAt ?? null, Boolean(entry.deleteAfterRead), entry.queueOrder];
    if (entry.scheduledFor) fields.push(entry.scheduledFor, entry.scheduledTtlSeconds ?? null, entry.scheduleStartedAt ?? null);
    return JSON.stringify(fields);
  }
  private validSchedule(entry: QueuedText): boolean {
    if (entry.scheduledFor === undefined) return entry.scheduledTtlSeconds === undefined && entry.scheduleStartedAt === undefined;
    const iso = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
    if (!iso(entry.scheduledFor) || !iso(entry.at) || Date.parse(entry.scheduledFor) < Date.parse(entry.at)
      || Date.parse(entry.scheduledFor) - Date.parse(entry.at) > MAX_MESSAGE_SCHEDULE_DELAY_MS
      || entry.scheduledTtlSeconds !== null && (!Number.isSafeInteger(entry.scheduledTtlSeconds) || entry.scheduledTtlSeconds! <= 0 || entry.scheduledTtlSeconds! > 30 * 86400)) return false;
    if (!entry.scheduleStartedAt) return entry.expiresAt == null;
    return iso(entry.scheduleStartedAt) && Date.parse(entry.scheduleStartedAt) >= Date.parse(entry.scheduledFor)
      && entry.expiresAt === (entry.scheduledTtlSeconds ? new Date(Date.parse(entry.scheduleStartedAt) + entry.scheduledTtlSeconds * 1000).toISOString() : null);
  }
  resumeNetwork(): void {
    if (document.visibilityState === 'hidden') return;
    if (navigator.onLine !== false) {
      for (const attempt of this.wakeHints.values()) attempt.network = true;
      this.entries.update(rows => rows.map(row => !row.blocked && row.lastStatus === 0 && row.lastFailure !== 'rate-limit'
        ? { ...row, retryAt: 0 } : row));
    }
    this.wake();
  }
  private acknowledge(entry: QueuedText, scope: string, epoch: number): Promise<void> {
    if (epoch === this.epoch && !this.entries().some(row => row.id === entry.id)) return Promise.resolve();
    const active = this.confirming.get(entry.id);
    if (active) return active;
    if (scope === this.scope) this.acknowledged.add(entry.id);
    const operation = this.mutate(async () => {
      try {
        // The server may accept an in-flight send while the owning view or session is closing.
        await this.removeStoredEntry(entry, scope);
        if (scope === this.scope) {
          await this.restoring;
          if (scope === this.scope) this.forgetEntry(entry.id);
        }
      } catch {
        if (scope === this.scope) {
          this.acknowledged.add(entry.id);
          this.entries.update(rows => rows.map(row => row.id === entry.id
            ? { ...row, blocked: false, retryAt: Date.now() + this.network.retryDelayMs(row.attempts, 3000, 60000) } : row));
        }
      }
    }).finally(() => {
      this.confirming.delete(entry.id);
      this.finishAttempt(scope + ':' + entry.conversationId, entry.id);
    });
    this.confirming.set(entry.id, operation);
    return operation;
  }
  private async removeStoredEntry(entry: QueuedText, scope: string): Promise<void> {
    await this.history.removeMessage(scope, entry.conversationId, entry.id);
    if (await this.history.outboxMessageById(scope, entry.conversationId, entry.id)) {
      throw new Error('No se pudo confirmar la limpieza de la cola cifrada.');
    }
  }
  private forgetEntry(id: string): void {
    this.checkedBlocked.delete(id);
    this.probeAfterRestore.delete(id);
    this.acknowledged.delete(id);
    this.entries.update(rows => rows.filter(row => row.id !== id));
  }
  private assertScope(scope:string,epoch:number):void{
    if(scope!==this.scope||epoch!==this.epoch||this.sessionGeneration!==this.auth.sessionGeneration?.()||this.appLock.isContentLocked())throw Error('La cuenta cambió o se bloqueó durante la operación.');
  }
  private async retire(entry:QueuedText,scope:string,epoch:number):Promise<void>{
    this.assertScope(scope,epoch);
    if(!this.entries().some(row=>row.id===entry.id))return;
    const next=entry.abandoning?entry:{...entry,abandoning:true,blocked:true};
    if(!entry.abandoning){await this.persist(scope,next);this.assertScope(scope,epoch);this.entries.update(rows=>rows.map(row=>row.id===entry.id?next:row));}
    await this.abandonEntry?.(structuredClone(next));this.assertScope(scope,epoch);
    await this.removeStoredEntry(next, scope);
    if (epoch === this.epoch) this.forgetEntry(next.id);
  }
  private mutate<T>(action: () => Promise<T>): Promise<T> {
    const operation = this.serial.then(action); this.serial = operation.catch(() => undefined); return operation;
  }
}
