import { DestroyRef, Injectable, NgZone, effect, inject, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AppLockService } from './app-lock.service';
import { AuthService } from './auth.service';
import { LocalHistoryService } from './local-history.service';
import { SignalrService } from './signalr.service';

interface PendingRead {
  conversationId: string;
  messageId: string;
}

const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const READ_BATCH_SIZE = 100;

@Injectable({ providedIn: 'root' })
export class AccountReadOutboxService {
  private readonly auth = inject(AuthService);
  private readonly history = inject(LocalHistoryService);
  private readonly lock = inject(AppLockService);
  private readonly realtime = inject(SignalrService);
  private readonly destroy = inject(DestroyRef);
  private serial: Promise<unknown> = Promise.resolve();
  private running = false;
  private queueVersion = 0;
  private mayHavePending = true;

  constructor() {
    effect(() => {
      const session = this.auth.session();
      const locked = this.lock.isContentLocked();
      this.auth.sessionGeneration?.();
      if (session && !locked) untracked(() => { this.mayHavePending = true; void this.flush(); });
    });
    this.realtime.events$.pipe(takeUntilDestroyed(this.destroy)).subscribe(event => {
      if (event.type === 'connected' || event.type === 'reconnected') {
        this.mayHavePending = true;
        void this.flush();
      }
    });
    const wake = () => { if (document.visibilityState !== 'hidden') { this.mayHavePending = true; void this.flush(); } };
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
    const timer = inject(NgZone).runOutsideAngular(() => window.setInterval(() => void this.flush(), 15_000));
    this.destroy.onDestroy(() => {
      window.clearInterval(timer);
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
    });
  }

  async publish(conversationId: string, ids: string[]): Promise<void> {
    const owner = this.owner();
    const added = [...new Set(ids.filter(validId))].map(messageId => ({ conversationId, messageId }));
    if (!owner?.current() || !validId(conversationId) || !added.length) return;
    try {
      await this.change(owner, pending => {
        const known = new Set(pending.map(row => row.messageId));
        return pending.concat(added.filter(row => !known.has(row.messageId)));
      });
    } catch {
      for (let offset = 0; offset < added.length && owner.current(); offset += READ_BATCH_SIZE) {
        await this.realtime.syncReadReceipts(conversationId, added.slice(offset, offset + READ_BATCH_SIZE).map(row => row.messageId));
      }
      return;
    }
    this.queueVersion++;
    this.mayHavePending = true;
    await this.flush();
  }

  private owner() {
    const session = this.auth.session();
    if (!session) return null;
    const generation = this.auth.sessionGeneration?.();
    const userId = session.user.id;
    const deviceId = session.device.id;
    return {
      userId,
      key: 'account-read-outbox-v1:' + deviceId,
      current: () => this.auth.session()?.user.id === userId && this.auth.session()?.device.id === deviceId
        && this.auth.sessionGeneration?.() === generation && !this.lock.isContentLocked(),
    };
  }

  private async read(owner: NonNullable<ReturnType<AccountReadOutboxService['owner']>>) {
    const saved = await this.history.readRatchetState(owner.userId, owner.key);
    const records = saved?.state ?? [];
    if (!Array.isArray(records) || records.some(row => !validId(row?.conversationId) || !validId(row?.messageId))) {
      throw Error('La cola de lectura no es válida.');
    }
    return { revision: saved?.revision ?? 0, records: records as PendingRead[] };
  }

  private change(owner: NonNullable<ReturnType<AccountReadOutboxService['owner']>>, apply: (records: PendingRead[]) => PendingRead[]): Promise<void> {
    const update = this.serial.then(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!owner.current()) return;
        const saved = await this.read(owner);
        if (!owner.current()) return;
        const next = apply(saved.records);
        if (next.length === saved.records.length) return;
        try {
          await this.history.commitRatchetState(owner.userId, owner.key, saved.revision, next);
          return;
        } catch (error) {
          if (!(error as { retryable?: boolean }).retryable || attempt === 2) throw error;
        }
      }
    });
    this.serial = update.catch(() => undefined);
    return update;
  }

  private async flush(): Promise<void> {
    const owner = this.owner();
    const online = () => document.visibilityState !== 'hidden' && navigator.onLine !== false;
    if (!this.mayHavePending || this.running || !owner?.current() || !online()) return;
    this.running = true;
    const version = this.queueVersion;
    try {
      const pending = (await this.read(owner)).records;
      if (!owner.current()) return;
      const groups = new Map<string, string[]>();
      for (const row of pending) {
        const ids = groups.get(row.conversationId) ?? [];
        ids.push(row.messageId);
        groups.set(row.conversationId, ids);
      }
      const completed = new Set<string>();
      for (const [conversationId, ids] of groups) {
        for (let offset = 0; offset < ids.length; offset += READ_BATCH_SIZE) {
          if (!owner.current()) return;
          if (!online()) break;
          const batch = ids.slice(offset, offset + READ_BATCH_SIZE);
          try {
            await this.realtime.syncReadReceipts(conversationId, batch);
            for (const id of batch) completed.add(id);
          } catch {
            // Keep this chat's remaining IDs, but let independent chats progress.
            break;
          }
        }
      }
      if (completed.size) await this.change(owner, records => records.filter(row => !completed.has(row.messageId)));
      this.mayHavePending = !owner.current() || version !== this.queueVersion || completed.size < pending.length;
    } catch {
      this.mayHavePending = true;
    } finally {
      this.running = false;
      // A second viewport can publish while the previous request is in flight.
      // Drain the new snapshot immediately, without spinning on a failed batch.
      if (version !== this.queueVersion) await this.flush();
    }
  }
}
