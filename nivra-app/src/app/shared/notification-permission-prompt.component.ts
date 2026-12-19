import { AfterViewInit, Component, DestroyRef, computed, effect, inject, signal } from '@angular/core';
import { NavigationEnd, Router } from '@angular/router';
import { Capacitor } from '@capacitor/core';
import { IonIcon } from '@ionic/angular/standalone';
import { addIcons } from 'ionicons';
import { notificationsOutline } from 'ionicons/icons';
import { AuthService } from '../core/services/auth.service';
import { AppLockService } from '../core/services/app-lock.service';
import { CallsService } from '../core/services/calls.service';
import { NativeDeviceService } from '../core/services/native-device.service';
import { NotificationPermissionPromptService } from '../core/services/notification-permission-prompt.service';
import { PushService } from '../core/services/push.service';
import { TranslatePipe } from '../core/pipes/translate.pipe';

@Component({
  selector: 'app-notification-permission-prompt', standalone: true, imports: [IonIcon, TranslatePipe],
  template: `@if (visible()) {
    <aside [attr.aria-label]="'ACCOUNT.NOTIFICATIONS' | translate:'Notificaciones'" class="notification-reminder" [attr.aria-busy]="busy()">
      <ion-icon name="notifications-outline" aria-hidden="true" />
      <div class="reminder-copy"><strong>{{ 'NOTIFY.CHATS_REMINDER_TITLE' | translate:'No te pierdas tus mensajes' }}</strong>
        @if (needsDiagnostics()) {
          <p role="status">{{ 'NOTIFY.REGISTER_NEEDED' | translate:'Sin confirmar en esta sesión. Pulsa Activar o reparar para registrar este dispositivo.' }}</p>
        } @else if (push.permission() === 'granted' && push.settingsBlocked() === 'messages') {
          <p>{{ 'NOTIFY.MESSAGES_BLOCKED' | translate:'Android tiene desactivados los avisos de mensajes.' }}</p>
        } @else if (settingsTarget() === 'calls') {
          <p>{{ 'NOTIFY.CALLS_BLOCKED' | translate:'Android tiene desactivados los avisos de llamadas entrantes.' }}</p>
        } @else {
          <p>{{ 'NOTIFY.CHATS_REMINDER_COPY' | translate:'Activa las notificaciones para recibir avisos cuando no estés en Nivra.' }}</p>
        }
        @if (notice()) { <p role="status">{{ notice() | translate:'No pudimos abrir los avisos. Puedes revisarlos desde Cuenta → Notificaciones.' }}</p> }
        <div class="reminder-actions">
          <button type="button" class="activate" [disabled]="busy()" (click)="activate()">
            @if (busy()) { {{ 'NOTIFY.CHECKING' | translate:'Comprobando…' }} }
            @else if (needsDiagnostics()) { {{ 'GUIDE.NOTIFICATIONS_ACTION' | translate:'Comprobar notificaciones' }} }
            @else { {{ (needsSettings() ? 'NOTIFY.OPEN_SETTINGS' : 'NOTIFY.CHATS_ENABLE') | translate:(needsSettings() ? 'Abrir ajustes' : 'Activar') }} }
          </button>
          <button type="button" [disabled]="busy()" (click)="dismiss()">{{ 'NOTIFY.NOT_NOW' | translate:'Ahora no' }}</button>
        </div>
      </div>
    </aside>
  }`,
  styles: [`
    :host { display: block; }
    .notification-reminder {
      display: flex; align-items: flex-start; gap: 10px; margin: 0 16px 12px; padding: 12px;
      border: 1px solid var(--nivra-line); border-radius: 16px; color: var(--nivra-text);
      background: color-mix(in srgb, var(--nivra-brand) 7%, var(--nivra-panel-solid));
    }
    ion-icon { flex: none; font-size: 21px; color: var(--nivra-brand-2); margin-top: 1px; }
    .reminder-copy { min-width: 0; overflow-wrap: anywhere; }
    strong { font-size: 14px; line-height: 1.4; }
    p { margin: 4px 0 0; color: var(--nivra-muted); font-size: 13px; line-height: 1.45; }
    .reminder-actions { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 8px; }
    button {
      min-height: 44px; max-width: 100%; padding: 8px 12px; border: 0; border-radius: 11px;
      font: inherit; font-size: 13px; font-weight: 650; cursor: pointer; color: var(--nivra-muted);
      background: transparent; overflow-wrap: anywhere;
    }
    button.activate { color: var(--nivra-on-brand); background: var(--nivra-brand); }
    button:disabled { opacity: .68; cursor: wait; }
    button:focus-visible { outline: 2px solid var(--nivra-brand-2); outline-offset: 3px; }
    @media (max-width: 350px) { ion-icon { display: none; } .notification-reminder { margin-inline: 12px; } }
  `],
})
export class NotificationPermissionPromptComponent implements AfterViewInit {
  readonly push = inject(PushService);
  private readonly auth = inject(AuthService);
  private readonly lock = inject(AppLockService);
  private readonly calls = inject(CallsService);
  private readonly native = inject(NativeDeviceService);
  private readonly policy = inject(NotificationPermissionPromptService);
  private readonly router = inject(Router);
  private readonly destroy = inject(DestroyRef);
  readonly android = Capacitor.getPlatform() === 'android';
  readonly busy = signal(false);
  readonly notice = signal('');
  private readonly failedRegistration = signal(false);
  private readonly scope = computed(() => {
    const session = this.auth.session();
    return session ? JSON.stringify([session.user.id, session.device.id, this.auth.sessionGeneration?.() ?? 0]) : '';
  });
  private observedScope = this.scope();
  private operation = 0;
  private timer: number | null = null;

  constructor() {
    addIcons({ notificationsOutline });
    effect(() => {
      const scope = this.scope();
      if (scope === this.observedScope) return;
      this.observedScope = scope;
      ++this.operation;
      this.notice.set('');
      this.busy.set(false);
      this.failedRegistration.set(false);
      if (this.timer !== null) window.clearTimeout(this.timer);
      this.timer = null;
    });
    const resume = () => this.scheduleCheck();
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
    const navigation = this.router.events.subscribe(event => { if (event instanceof NavigationEnd) this.scheduleCheck(); });
    this.destroy.onDestroy(() => {
      if (this.timer !== null) window.clearTimeout(this.timer);
      window.removeEventListener('focus', resume); document.removeEventListener('visibilitychange', resume); navigation.unsubscribe();
    });
  }
  ngAfterViewInit(): void { this.scheduleCheck(); }
  visible(): boolean {
    return this.android && this.policy.showReminder() && this.push.permission() !== 'unsupported' && this.canPrompt()
      && (this.busy() || this.push.permission() !== 'granted' || this.needsSettings() || this.needsDiagnostics());
  }
  settingsTarget(): 'app' | 'calls' | null {
    if (this.push.permission() === 'denied' || this.push.settingsBlocked?.() === 'app') return 'app';
    if (this.push.permission() !== 'granted') return null;
    if (this.push.settingsBlocked?.() === 'messages') return 'app';
    return this.push.callChannelEnabled?.() === false ? 'calls' : null;
  }
  needsSettings(): boolean { return this.settingsTarget() !== null; }
  needsDiagnostics(): boolean {
    return this.failedRegistration() && this.push.permission() === 'granted'
      && !this.needsSettings() && this.push.registeredOnServer?.() !== true;
  }
  dismiss(): void {
    ++this.operation;
    this.busy.set(false);
    this.notice.set('');
    this.policy.remindTomorrow();
  }

  async activate(): Promise<void> {
    if (this.busy() || !this.visible()) return;
    const scope = this.scope(), operation = ++this.operation;
    const current = () => !this.destroy.destroyed && this.scope() === scope && this.operation === operation;
    this.busy.set(true); this.notice.set('');
    try {
      this.policy.markAttempted();
      const target = this.settingsTarget();
      if (target) await this.native.openNotificationSettings(target);
      else if (this.needsDiagnostics()) await this.router.navigateByUrl('/app/notification-check');
      else {
        const registered = await this.push.requestPermissionAndRegister();
        if (current()) this.failedRegistration.set(!registered);
      }
    } catch {
      if (current()) { this.notice.set('NOTIFY.CHATS_SETTINGS_ERROR'); this.failedRegistration.set(true); }
    } finally { if (current()) this.busy.set(false); }
  }

  private scheduleCheck(): void {
    if (!this.android || this.destroy.destroyed) return;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => { this.timer = null; void this.checkAutomaticPrompt(); }, 1200);
  }
  private canPrompt(): boolean {
    const session = this.auth.session();
    return Boolean(session?.user.id && session?.device?.id) && !this.destroy.destroyed && document.visibilityState !== 'hidden'
      && this.router.url.split(/[?#]/, 1)[0] === '/app/chats' && !this.lock.isContentLocked()
      && !this.calls.activeCall() && !this.calls.resumableCall();
  }
  private async checkAutomaticPrompt(): Promise<void> {
    if (!this.canPrompt() || this.busy()) return;
    const scope = this.scope(), operation = ++this.operation;
    const current = () => !this.destroy.destroyed && this.scope() === scope && this.operation === operation;
    try {
      await this.push.refreshPermission();
      if (!current() || !this.canPrompt() || this.busy() || this.push.permission() !== 'default'
        || document.querySelector('.daily-launch, ion-modal.modal-show, ion-alert:not(.overlay-hidden)')
        || !this.policy.claimAutomaticPrompt()) return;
      this.busy.set(true);
      const registered = await this.push.requestPermissionAndRegister();
      if (current()) this.failedRegistration.set(!registered);
    } catch {
      if (current() && this.busy()) this.failedRegistration.set(true);
    } finally { if (current()) this.busy.set(false); }
  }
}
