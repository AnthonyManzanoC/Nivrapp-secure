import { Injectable, InjectionToken, inject } from '@angular/core';

export interface NetworkHints { effectiveType?: string; rtt?: number; saveData?: boolean; }
export interface NetworkPolicyRuntime {
  onlineHint(): boolean;
  hints(): NetworkHints;
  now(): number;
  random(): number;
}
export const NETWORK_POLICY_RUNTIME = new InjectionToken<NetworkPolicyRuntime>('NETWORK_POLICY_RUNTIME', {
  providedIn: 'root', factory: () => ({
    onlineHint: () => globalThis.navigator?.onLine !== false,
    hints: () => (globalThis.navigator as Navigator & { connection?: NetworkHints })?.connection ?? {},
    now: () => Date.now(), random: () => Math.random(),
  }),
});

/** Hints extend bounded deadlines; an online event never proves that a link is fast. */
@Injectable({ providedIn: 'root' })
export class NetworkPolicyService {
  private readonly runtime = inject(NETWORK_POLICY_RUNTIME);
  private observedUntil = 0;
  private observedDeadline = 0;

  onlineHint(): boolean { return this.runtime.onlineHint(); }

  deliveryConcurrency(): number {
    const hints = this.runtime.hints();
    return hints.saveData || ['slow-2g', '2g'].includes(hints.effectiveType ?? '') || this.readTimeoutMs() >= 90_000 ? 1 : 3;
  }

  readTimeoutMs(): number {
    const hints = this.runtime.hints();
    const hinted = hints.effectiveType === 'slow-2g' ? 120_000 : hints.effectiveType === '2g' ? 90_000 : hints.effectiveType === '3g' ? 60_000 : 30_000;
    const rtt = Number.isFinite(hints.rtt) && hints.rtt! > 0 ? hints.rtt! * 12 : 0;
    return Math.min(120_000, Math.max(hinted, rtt, this.runtime.now() < this.observedUntil ? this.observedDeadline : 0));
  }

  probeTimeoutMs(): number { return this.readTimeoutMs() > 30_000 ? 10_000 : 5000; }
  requestTimeoutMs(method: string, path: string): number {
    const deadline = this.readTimeoutMs();
    // These small, replayable reads must leave time for a verified standby
    // before the invitation or connection watchdog expires.
    if (method.toUpperCase() === 'GET' &&
        /^\/(?:calls\/[^/]+(?:\/(?:signals|room-token))?|api\/calls\/room-token\/[^/]+)$/.test(path)) {
      return deadline > 30_000 ? 14_000 : 8_000;
    }
    // A cold host may take longer than the normal read deadline. These
    // mutations can rotate credentials and must never be replayed blindly.
    return method.toUpperCase() === 'POST' && /^\/auth\/(credential|login|refresh|register|register-private)$/.test(path)
      ? Math.max(75_000, deadline) : deadline;
  }
  preparationBudgetMs(): number { return this.readTimeoutMs() > 30_000 ? 1500 : 1000; }
  serverTimeoutMs(): number { return Math.min(180_000, Math.max(60_000, this.readTimeoutMs() * 2)); }

  recordResponse(elapsedMs: number): void {
    if (!Number.isFinite(elapsedMs) || elapsedMs < 10_000) return;
    this.observedDeadline = Math.min(120_000, Math.max(30_000, elapsedMs * 3));
    this.observedUntil = this.runtime.now() + 120_000;
  }

  recordTimeout(): void {
    this.observedDeadline = Math.min(120_000, Math.max(90_000, this.readTimeoutMs() * 1.5));
    this.observedUntil = this.runtime.now() + 120_000;
  }

  retryDelayMs(attempt: number, baseMs = 2500, ceilingMs = 120_000): number {
    const exponent = Math.max(0, Math.min(8, Number.isFinite(attempt) ? Math.floor(attempt) : 0));
    const jitter = .75 + Math.max(0, Math.min(1, this.runtime.random())) * .5;
    return Math.min(ceilingMs, Math.round(baseMs * 2 ** exponent * jitter));
  }
}
