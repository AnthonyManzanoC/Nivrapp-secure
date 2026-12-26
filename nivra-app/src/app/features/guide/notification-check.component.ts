import { AfterViewInit, Component, DestroyRef, ElementRef, HostListener, computed, effect, inject, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Capacitor } from '@capacitor/core';
import { IonIcon } from '@ionic/angular/standalone';
import { addIcons } from 'ionicons';
import { desktopOutline, refreshOutline } from 'ionicons/icons';
import { PushService } from '../../core/services/push.service';
import { AuthService } from '../../core/services/auth.service';
import { NativeDeviceService } from '../../core/services/native-device.service';
import { TranslatePipe } from '../../core/pipes/translate.pipe';

@Component({ selector: 'app-notification-check', standalone: true, imports: [RouterLink, TranslatePipe, IonIcon],
  templateUrl: './notification-check.component.html', styleUrl: './notification-check.component.scss' })
export class NotificationCheckComponent implements AfterViewInit {
  readonly push = inject(PushService);
  private readonly auth = inject(AuthService);
  private readonly native = inject(NativeDeviceService);
  private readonly destroy = inject(DestroyRef);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef, { optional: true });
  readonly android = Capacitor.getPlatform() === 'android';
  readonly desktop = typeof window !== 'undefined' && 'nivraSecureVault' in window;
  private readonly webPushUnsupported = !this.desktop && !Capacitor.isNativePlatform() && !this.android
    && (typeof window === 'undefined' || !window.isSecureContext || !('serviceWorker' in navigator) || !('PushManager' in window));
  readonly permission = computed(() => this.webPushUnsupported ? 'unsupported'
    : this.android && this.push.settingsBlocked() === 'app' ? 'denied' : this.push.permission());
  readonly permissionOk = computed(() => this.permission() === 'granted' && (!this.android
    || (!this.push.settingsBlocked() && this.push.callChannelEnabled() === true)));
  readonly blocked = computed(() => this.permission() === 'denied' || this.permission() === 'unsupported'
    || (this.android && this.permission() === 'granted' && (!!this.push.settingsBlocked() || this.push.callChannelEnabled() === false)));
  readonly busy = signal(false);
  readonly checked = signal(false);
  readonly reachable = signal(false);
  readonly checkedAt = signal<{ iso: string; time: string } | null>(null);
  readonly registered = computed(() => !this.desktop && this.checked() && this.reachable() ? this.push.registeredOnServer() : null);
  readonly notice = signal('');
  private readonly sessionScope = computed(() => {
    const session = this.auth.session();
    return session ? JSON.stringify([session.user.id, session.device.id, this.auth.sessionGeneration()]) : '';
  });
  private generation = 0;
  private settingsAttempt = 0;
  private refreshTimer: number | null = null;
  private refreshPending = false;

  permissionLabel(): string {
    return { granted: 'Permitido', denied: 'Bloqueado en el sistema', default: 'Pendiente de autorización', unsupported: 'No disponible en este entorno' }[this.permission()];
  }
  constructor() {
    addIcons({ desktopOutline, refreshOutline });
    this.destroy.onDestroy(() => this.cancelRefresh());
    effect(() => {
      const scope = this.sessionScope();
      untracked(() => {
        this.invalidate();
        if (scope && !this.panelHidden()) void this.check();
      });
    });
  }

  ngAfterViewInit(): void {
    // Account keeps the deferred panel mounted after the disclosure closes.
    // Ionic also caches entire pages. Neither transition fires window:focus.
    const host = this.host?.nativeElement;
    if (!host) return;
    let hidden = this.panelHidden();
    const visibilityChanged = () => {
      const next = this.panelHidden();
      if (next === hidden || this.destroy.destroyed) return;
      hidden = next;
      if (next) this.invalidate();
      else this.scheduleRefresh();
    };
    const observer = new MutationObserver(visibilityChanged);
    for (let node: HTMLElement | null = host; node; node = node.parentElement) {
      const attributes = ['hidden', 'inert'];
      if (node instanceof HTMLDetailsElement) {
        const disclosure = node;
        attributes.push('open');
        disclosure.addEventListener('toggle', visibilityChanged);
        this.destroy.onDestroy(() => disclosure.removeEventListener('toggle', visibilityChanged));
      }
      if (node.classList.contains('ion-page') || node.parentElement?.tagName === 'ION-ROUTER-OUTLET') attributes.push('class');
      observer.observe(node, { attributes: true, attributeFilter: attributes });
    }
    this.destroy.onDestroy(() => observer.disconnect());
  }

  private panelHidden(): boolean {
    return !!this.host?.nativeElement.closest('.ion-page-hidden, [hidden], [inert], details:not([open])');
  }

  private invalidate(): void {
    ++this.generation;
    ++this.settingsAttempt;
    this.cancelRefresh();
    this.checked.set(false);
    this.reachable.set(false);
    this.checkedAt.set(null);
    this.busy.set(false);
    this.notice.set('');
  }

  @HostListener('window:offline')
  connectionLost(): void {
    if (this.destroy.destroyed || !this.sessionScope()) return;
    // A previous successful HTTP response may arrive after the offline event.
    this.invalidate();
    this.checked.set(true);
  }

  private cancelRefresh(): void {
    if (this.refreshTimer !== null) window.clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    this.refreshPending = false;
  }

  @HostListener('window:focus')
  @HostListener('window:online')
  @HostListener('window:pageshow')
  @HostListener('document:visibilitychange')
  scheduleRefresh(): void {
    if (this.destroy.destroyed || document.visibilityState === 'hidden') return;
    this.cancelRefresh();
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      if (this.destroy.destroyed || document.visibilityState === 'hidden' || this.panelHidden()) return;
      if (this.busy()) this.refreshPending = true;
      else void this.check();
    }, 300);
  }

  async check(register = false): Promise<void> {
    const scope = this.sessionScope();
    if (!scope || this.busy() || this.destroy.destroyed || this.panelHidden()) return;
    this.cancelRefresh();
    ++this.settingsAttempt;
    const generation = ++this.generation;
    const current = () => generation === this.generation && !this.destroy.destroyed && scope === this.sessionScope();
    this.busy.set(true); this.checked.set(false); this.reachable.set(false); this.checkedAt.set(null); this.notice.set('');
    try {
      let failed = false;
      if (register && !this.blocked() && !this.push.registering()) {
        try { failed = !await this.push.requestPermissionAndRegister(); }
        catch { failed = true; }
      }
      if (!current()) return;
      const reachable = await this.push.refreshStatus();
      if (!current()) return;
      this.reachable.set(reachable);
      this.checked.set(true);
      if (reachable) {
        const now = new Date();
        this.checkedAt.set({ iso: now.toISOString(), time: now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) });
      }
      if (failed && reachable && !this.blocked() && (this.desktop || this.push.serverReady())) {
        this.notice.set('COMMON.ACTION_ERROR');
      }
    } catch {
      if (current()) { this.checked.set(true); this.reachable.set(false); }
    } finally {
      if (current()) {
        this.busy.set(false);
        if (this.refreshPending) this.scheduleRefresh();
      }
    }
  }

  async settings(section: 'app' | 'calls' | 'full-screen' = 'app'): Promise<void> {
    const scope = this.sessionScope();
    if (!this.android || !scope || this.destroy.destroyed) return;
    const attempt = ++this.settingsAttempt;
    this.notice.set('');
    try { await this.native.openNotificationSettings(section); }
    catch {
      if (!this.destroy.destroyed && scope === this.sessionScope() && attempt === this.settingsAttempt) {
        this.notice.set('NOTIFY.SETTINGS_ERROR');
      }
    }
  }
}
