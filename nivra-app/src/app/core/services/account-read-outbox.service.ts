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
    const added = ids.filter(validId).map(messageId => ({ conversationId, messageId }));
    if (!owner?.current() || !validId(conversationId) || !added.length) return;
    try {
      await this.change(owner, pending => {
        const known = new Set(pending.map(row => row.messageId));
        return pending.concat(added.filter(row => !known.has(row.messageId)));
      });
    } catch {
      if (owner.current()) await this.realtime.syncReadReceipts(conversationId, ids);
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
    if (!this.mayHavePending || this.running || !owner?.current()
      || document.visibilityState === 'hidden' || navigator.onLine === false) return;
    this.running = true;
    try {
      const version = this.queueVersion;
      const pending = (await this.read(owner)).records;
      this.mayHavePending = version !== this.queueVersion || pending.length > 0;
      const groups = new Map<string, string[]>();
      for (const row of pending) {
        const ids = groups.get(row.conversationId) ?? [];
        if (ids.length < 100) ids.push(row.messageId);
        groups.set(row.conversationId, ids);
      }
      for (const [conversationId, ids] of groups) {
        if (!owner.current()) return;
        await this.realtime.syncReadReceipts(conversationId, ids);
        const completed = new Set(ids);
        await this.change(owner, records => records.filter(row => row.conversationId !== conversationId || !completed.has(row.messageId)));
      }
    } catch {
      this.mayHavePending = true;
    } finally {
      this.running = false;
    }
  }
}
