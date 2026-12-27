import { ChangeDetectionStrategy, Component, DestroyRef, NgZone, computed, inject, input, signal } from '@angular/core';

export function elapsedCallTime(startedAt: string, now: number): string {
  const start = Date.parse(startedAt);
  const seconds = Number.isFinite(start) ? Math.max(0, Math.floor((now - start) / 1000)) : 0;
  const hours = Math.floor(seconds / 3600);
  const minutes = String(Math.floor(seconds / 60) % 60).padStart(2, '0');
  return (hours ? hours + ':' : '') + minutes + ':' + String(seconds % 60).padStart(2, '0');
}

// Keep the clock independent of the participant gallery and the live status announcement.
@Component({
  selector: 'app-call-elapsed',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { role: 'timer', 'aria-live': 'off' },
  template: '{{ elapsed() }}',
  styles: [':host { font-variant-numeric: tabular-nums; white-space: nowrap; }'],
})
export class CallElapsedComponent {
  readonly startedAt = input.required<string>();
  private readonly now = signal(Date.now());
  readonly elapsed = computed(() => elapsedCallTime(this.startedAt(), this.now()));

  constructor() {
    const timer = inject(NgZone).runOutsideAngular(() => window.setInterval(() => {
      if (document.visibilityState !== 'hidden') this.now.set(Date.now());
    }, 1000));
    inject(DestroyRef).onDestroy(() => window.clearInterval(timer));
  }
}
