import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom, fromEvent, timeout } from 'rxjs';
import { AuthService } from './auth.service';
import { NivraApiService } from './nivra-api.service';
import { SignalrService } from './signalr.service';

interface ContactBlockSnapshot {
  owner: string;
  ids: string[];
  complete: boolean;
}

@Injectable({ providedIn: 'root' })
export class ContactBlockService {
  private readonly auth = inject(AuthService);
  private readonly api = inject(NivraApiService);
  private readonly realtime = inject(SignalrService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly state = signal<ContactBlockSnapshot>({ owner: '', ids: [], complete: false });
  private scope = '';
  private revision = 0;
  private refreshing: { scope: string; task: Promise<void>; again: boolean } | null = null;
  private writing: { scope: string; task: Promise<void> } | null = null;
  private readonly snapshot = computed(() => {
    const owner = this.auth.session()?.user.id ?? '';
    const state = this.state();
    return state.owner === owner ? state : this.cached(owner);
  });
  readonly blockedUserIds = computed(() => this.snapshot().ids);
  readonly hasAccountSnapshot = computed(() => this.snapshot().complete);

  constructor() {
    effect(() => {
      const session = this.auth.session();
      const scope = session ? `${this.auth.sessionGeneration?.() ?? 0}:${session.user.id}:${session.device.id}` : '';
      untracked(() => {
        if (scope === this.scope) return;
        this.scope = scope;
        this.revision++;
        this.state.set(this.cached(session?.user.id ?? ''));
        if (scope) void this.refresh().catch(() => undefined);
      });
    });
    this.realtime.events$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(event => {
      if (event.type === 'contacts.blocksChanged') {
        this.revision++;
        void this.refresh(true).catch(() => undefined);
      } else if (event.type === 'connected' || event.type === 'reconnected') {
        void this.refresh(event.type === 'reconnected').catch(() => undefined);
      }
    });
    fromEvent(window, 'online').pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => {
      void this.refresh(true).catch(() => undefined);
    });
  }

  isBlocked(userId: string | null | undefined): boolean {
    return !!userId && this.blockedUserIds().includes(userId);
  }

  async refresh(afterPending = false): Promise<void> {
    const session = this.auth.session();
    if (!session) return;
    const scope = `${this.auth.sessionGeneration?.() ?? 0}:${session.user.id}:${session.device.id}`;
    if (this.refreshing?.scope === scope) {
      if (afterPending) this.refreshing.again = true;
      return this.refreshing.task;
    }
    const revision = this.revision;
    const task = firstValueFrom(this.api.get<string[]>('/contacts/blocks').pipe(timeout(20_000))).then(ids => {
      if (!this.current(scope) || this.revision !== revision) return;
      if (!this.validList(ids)) throw new Error('Respuesta de bloqueo no válida.');
      this.apply(session.user.id, ids, true);
    }).finally(() => {
      if (this.refreshing?.task !== task) return;
      const { again } = this.refreshing;
      this.refreshing = null;
      if (again && this.current(scope)) void this.refresh().catch(() => undefined);
    });
    this.refreshing = { scope, task, again: false };
    return task;
  }

  setBlocked(userId: string, blocked: boolean): Promise<void> {
    const session = this.auth.session();
    if (!session || !userId || userId === session.user.id) return Promise.reject(new Error('Selecciona otro contacto.'));
    const scope = `${this.auth.sessionGeneration?.() ?? 0}:${session.user.id}:${session.device.id}`;
    const previous = this.writing?.scope === scope ? this.writing.task.catch(() => undefined) : Promise.resolve();
    const task = previous.then(() => this.write(scope, session.user.id, userId, blocked));
    this.writing = { scope, task };
    return task;
  }

  private async write(scope: string, owner: string, userId: string, blocked: boolean): Promise<void> {
    if (!this.current(scope)) throw new Error('La cuenta cambió. Vuelve al chat para revisar el bloqueo.');
    ++this.revision;
    try {
      const response = await firstValueFrom(this.api.put<{ userId: string; blocked: boolean }>(`/contacts/${encodeURIComponent(userId)}/block`, { blocked }).pipe(timeout(20_000)));
      if (!this.current(scope)) throw new Error('La cuenta cambió. Vuelve al chat para revisar el bloqueo.');
      if (response.userId !== userId || response.blocked !== blocked) throw new Error('No se pudo confirmar el bloqueo. Reintenta.');
      const ids = new Set(this.blockedUserIds());
      blocked ? ids.add(userId) : ids.delete(userId);
      this.apply(owner, [...ids], this.hasAccountSnapshot());
    } finally {
      if (this.current(scope)) {
        this.revision++;
        void this.refresh(true).catch(() => undefined);
      }
    }
  }

  private current(scope: string): boolean {
    const current = this.auth.session();
    return !!current && `${this.auth.sessionGeneration?.() ?? 0}:${current.user.id}:${current.device.id}` === scope;
  }

  private apply(owner: string, ids: string[], complete: boolean): void {
    const unique = [...new Set(ids)];
    this.state.set({ owner, ids: unique, complete });
    if (!complete) return;
    try { localStorage.setItem(`nivra.contactBlocks.v1.${owner}`, JSON.stringify(unique)); } catch { /* Server remains authoritative when storage is full. */ }
  }

  private cached(owner: string): ContactBlockSnapshot {
    try {
      if (owner) {
        const value: unknown = JSON.parse(localStorage.getItem(`nivra.contactBlocks.v1.${owner}`) ?? 'null');
        if (this.validList(value)) return { owner, ids: value, complete: true };
      }
    } catch { /* Keep the first server read eligible to replace legacy state. */ }
    return { owner, ids: [], complete: false };
  }

  private validList(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(id => typeof id === 'string' && id.length > 0 && id.length <= 64);
  }
}
