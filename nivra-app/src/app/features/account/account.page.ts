import { TransientNoticeDirective } from '../../shared/transient-notice.directive';
import { CommonModule } from '@angular/common';
import { Component, ElementRef, HostListener, NgZone, OnDestroy, OnInit, ViewChild, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NotificationCheckComponent } from '../guide/notification-check.component';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Subject, Subscription, from, of } from 'rxjs';
import { catchError, debounceTime, map, switchMap } from 'rxjs/operators';
import {
  type BackButtonEvent,
  IonButton,
  IonContent,
  IonIcon,
  IonInput,
  LoadingController,
  IonModal,
  IonSpinner,
  IonTextarea,
  IonToggle,
} from '@ionic/angular/standalone';
import { addIcons } from 'ionicons';
import { arrowBackOutline, bookOutline, cloudDownloadOutline, swapHorizontalOutline, backspaceOutline, cameraOutline, checkmarkCircleOutline, checkmarkOutline, chevronForwardOutline, closeOutline, copyOutline, createOutline, fingerPrintOutline, imageOutline, keypadOutline, lockClosedOutline, logOutOutline, moonOutline, notificationsOffOutline, notificationsOutline, personAddOutline, phonePortraitOutline, qrCodeOutline, refreshOutline, scanOutline, shareSocialOutline, shieldCheckmarkOutline, sunnyOutline, trashOutline, warningOutline } from 'ionicons/icons';
import { AccountService, accountMessageDuration } from '../../core/services/account.service';
import { AuthService } from '../../core/services/auth.service';
import { LiveDeviceLinkComponent } from './live-device-link.component';
import { CallsService } from '../../core/services/calls.service';
import { NivraDevice, PrivacySettings } from '../../core/models/nivra.models';
import { AppLockService } from '../../core/services/app-lock.service';
import { AppSettingsService, NivraAppSettings, NivraChatWallpaper, NivraThemeMode, NivraVisibility } from '../../core/services/app-settings.service';
import { TranslatePipe } from '../../core/pipes/translate.pipe';
import { LocalizedDatePipe } from '../../core/pipes/localized-date.pipe';
import { TranslateService } from '../../core/services/translate.service';
import { PanicPinService } from '../../core/services/panic-pin.service';
import { PushService } from '../../core/services/push.service';
import { NativeDeviceService } from '../../core/services/native-device.service';
import { AndroidUpdateService } from '../../core/services/android-update.service';
import { DesktopUpdateService } from '../../core/services/desktop-update.service';
import { ImageCropperComponent } from '../image-cropper/image-cropper.component';
import { formatNivraNumber } from '../../core/utils/nivra-number';
import { identityDisplayName, isLegacyPrivateAlias, isNivraIdAccount, suggestNivraAlias } from '../../core/utils/nivra-identity';
import { RecoveryEmailComponent, RecoveryEmailState } from '../../shared/recovery-email.component';
import { LauncherAppearanceComponent } from '../../shared/launcher-appearance.component';
import { AccountSwitcherComponent } from '../../shared/account-switcher.component';
import { NIVRA_PUBLIC_SITE_URL } from '../../core/release';
import { ACCOUNT_SEARCH_SECTIONS, AccountNavigationComponent, type AccountSectionId } from './account-navigation.component';
import { AccountIdentityRecoveryComponent } from './account-identity-recovery.component';
import { DeviceAuthorityComponent } from './device-authority.component';
import { DeviceAuthorityService } from '../../core/services/device-authority.service';

const ALIAS_PATTERN = /^[a-zA-Z0-9_.-]{3,32}$/;
const PIN_LENGTH = 4;

type AliasStatus = 'idle' | 'checking' | 'available' | 'taken' | 'invalid' | 'error';
interface ProfileDraft {
  alias: string; displayName: string; bio: string; profilePhotoDataUrl: string;
  isDiscoverable: boolean; allowStoryReposts: boolean;
}

type SettingsScreen = AccountSectionId | 'account-switch' | 'account-recovery' | 'account-updates';

@Component({
  selector: 'app-account',
  standalone: true,
  imports: [NotificationCheckComponent, RouterLink, TransientNoticeDirective, LocalizedDatePipe, CommonModule, FormsModule, TranslatePipe, IonButton, IonContent, IonIcon, IonInput, IonModal, IonSpinner, IonTextarea, IonToggle, ImageCropperComponent, RecoveryEmailComponent, LauncherAppearanceComponent, AccountSwitcherComponent, AccountNavigationComponent, LiveDeviceLinkComponent,AccountIdentityRecoveryComponent, DeviceAuthorityComponent],
  templateUrl: './account.page.html',
  styleUrls: ['./account.page.scss', './account-security.scss'],
})
export class AccountPage implements OnInit, OnDestroy {
  @ViewChild('accountSurface') private accountSurface?: ElementRef<HTMLElement>;
  readonly auth = inject(AuthService);
  readonly account = inject(AccountService);
  private readonly privacyDraft = signal<{ scope: string; generation?: number; patch: PrivacySettings } | null>(null);
  readonly privacyForm = computed(() => {
    const saved = this.account.privacy();
    const draft = this.currentPrivacyDraft();
    return saved && draft ? { ...saved, ...draft.patch } : saved;
  });
  readonly privacyMessageDuration = computed(() => accountMessageDuration(this.privacyForm()));
  readonly hasPrivacyChanges = computed(() => this.currentPrivacyDraft() !== null);
  readonly deviceAuthority = inject(DeviceAuthorityService);
  readonly appLock = inject(AppLockService);
  readonly appSettings = inject(AppSettingsService);
  readonly calls = inject(CallsService);
  readonly translate = inject(TranslateService);
  readonly panicPin = inject(PanicPinService);
  readonly push = inject(PushService);
  readonly nativeDevice = inject(NativeDeviceService);
  readonly androidUpdates = inject(AndroidUpdateService);
  readonly desktopUpdates = inject(DesktopUpdateService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute, { optional: true });
  private readonly loadingController = inject(LoadingController);
  private readonly ngZone = inject(NgZone);
  alias = '';
  private originalAlias = '';
  displayName = '';
  email = '';
  recoveryEmailVerified = false;
  phone = '';
  bio = '';
  profilePhotoDataUrl = '';
  profilePhotoDirty = false;
  profileCropFile: File | null = null;
  profilePhotoViewerOpen = false;
  isDiscoverable = true;
  allowStoryReposts = true;
  saving = false;
  profileLoading = false;
  profileError = '';
  private profileBaseline: ProfileDraft | null = null;
  private profileOwnerScope = '';
  private photoCropScope = '';
  private active = true;
  private fragmentSub?: Subscription;
  private reloadInFlight: Promise<void> | null = null;
  private aliasRevision = 0;
  private noticeValue = '';
  private noticeTimer: number | null = null;
  error = '';
  deleteConfirmation = '';
  pendingDeviceRevocation: { deviceId: string; scope: string } | null = null;
  qrText = '';
  qrScannerOpen = false;
  qrScannerBusy = false;
  qrScannerStatus = 'Listo para escanear.';
  shareModalOpen = false;
  shareQrDataUrl = '';
  shareBusy = false;
  pinSetupModalOpen = false;
  setupPin = '';
  setupPinConfirm = '';
  pinSetupPurpose: 'enable' | 'platform' = 'enable';
  pinSetupError = '';
  panicPinValue = '';
  panicPinConfirm = '';
  contactScannerOpen = false;
  contactScannerBusy = false;
  contactScannerStatus = 'Listo para escanear contacto.';
  lightTheme = false;
  storageUsageBytes = 0;
  storageQuotaBytes = 0;
  readonly themeModeOptions: Array<{ label: string; labelKey: string; value: NivraThemeMode }> = [
    { label: 'Sistema', labelKey: 'settings.theme.system', value: 'system' },
    { label: 'Oscuro', labelKey: 'settings.theme.dark', value: 'dark' },
    { label: 'Claro', labelKey: 'settings.theme.light', value: 'light' },
  ];
  readonly accentChoices = [
    { label: 'Nivra', value: 'nivra', color: '#18d6a2', second: '#72f0ca' },
    { label: 'Azul', value: 'blue', color: '#2f8cff', second: '#7cc7ff' },
    { label: 'Verde', value: 'green', color: '#34c759', second: '#8ee99f' },
    { label: 'Ambar', value: 'amber', color: '#f59f00', second: '#ffd166' },
    { label: 'Rosa', value: 'rose', color: '#e04f85', second: '#ff9fbd' },
    { label: 'Violeta', value: 'violet', color: '#8b5cf6', second: '#c4a5ff' },
    { label: 'Cian', value: 'cyan', color: '#12b5cb', second: '#75e6f2' },
    { label: 'Slate', value: 'slate', color: '#64748b', second: '#b6c2d1' },
  ];
  readonly wallpaperChoices: Array<{ label: string; labelKey: string; value: NivraChatWallpaper }> = [
    { label: 'Nivra', labelKey: 'settings.wallpaper.nivra', value: 'nivra' },
    { label: 'Seda', labelKey: 'settings.wallpaper.silk', value: 'silk' },
    { label: 'Limpio', labelKey: 'settings.wallpaper.clean', value: 'clean' },
    { label: 'Botanico', labelKey: 'settings.wallpaper.botanic', value: 'botanic' },
    { label: 'Nocturno', labelKey: 'settings.wallpaper.midnight', value: 'midnight' },
    { label: 'Papel', labelKey: 'settings.wallpaper.paper', value: 'paper' },
  ];

  wallpaperSettings(wallpaper: NivraChatWallpaper): NivraAppSettings {
    return { ...this.appSettings.settings(), chatWallpaper: wallpaper };
  }

  readonly densityOptions = [
    { label: 'Dos lineas', labelKey: 'settings.chat.twoLines', value: 'two-line' },
    { label: 'Tres lineas', labelKey: 'settings.chat.threeLines', value: 'three-line' },
  ];
  readonly languageOptions = [
    { native: 'Español', label: 'Spanish', labelKey: 'LANGUAGE.ES', value: 'es' },
    { native: 'English', label: 'English', labelKey: 'LANGUAGE.EN', value: 'en' },
    { native: '简体中文', label: 'Chinese (Simplified)', labelKey: 'LANGUAGE.ZH_HANS', value: 'zh-Hans' },
    { native: 'हिन्दी', label: 'Hindi', labelKey: 'LANGUAGE.HI', value: 'hi' },
    { native: 'العربية', label: 'Arabic', labelKey: 'LANGUAGE.AR', value: 'ar' },
    { native: 'Português', label: 'Portuguese', labelKey: 'LANGUAGE.PT', value: 'pt' },
    { native: 'Русский', label: 'Russian', labelKey: 'LANGUAGE.RU', value: 'ru' },
    { native: '日本語', label: 'Japanese', labelKey: 'LANGUAGE.JA', value: 'ja' },
    { native: 'Français', label: 'French', labelKey: 'LANGUAGE.FR', value: 'fr' },
    { native: 'Deutsch', label: 'German', labelKey: 'LANGUAGE.DE', value: 'de' },
  ];
  readonly lowDataOptions = [
    { label: 'Nunca', labelKey: 'settings.lowData.never', value: 'never' },
    { label: 'Datos moviles', labelKey: 'settings.lowData.mobile', value: 'mobile' },
    { label: 'En roaming', labelKey: 'settings.lowData.roaming', value: 'roaming' },
    { label: 'Siempre', labelKey: 'settings.lowData.always', value: 'always' },
  ];
  readonly visibilityOptions: Array<{ label: string; labelKey: string; value: NivraVisibility }> = [
    { label: 'Todos', labelKey: 'ACCOUNT.EVERYONE', value: 'everyone' },
    { label: 'Mis contactos', labelKey: 'ACCOUNT.CONTACTS', value: 'contacts' },
    { label: 'Nadie', labelKey: 'ACCOUNT.NOBODY', value: 'nobody' },
  ];
  readonly visibilityRows: Array<{ label: string; labelKey: string; key: keyof NivraAppSettings }> = [
    { label: 'Numero de telefono', labelKey: 'ACCOUNT.PHONE_NUMBER', key: 'phoneVisibility' },
    { label: 'Ultima vez y en linea', labelKey: 'ACCOUNT.LAST_SEEN', key: 'lastSeenVisibility' },
    { label: 'Mensajes reenviados', labelKey: 'ACCOUNT.FORWARDED_MESSAGES', key: 'forwardedMessagesVisibility' },
    { label: 'Llamadas', labelKey: 'TABS.CALLS', key: 'callsVisibility' },
    { label: 'Mensajes de voz', labelKey: 'ACCOUNT.VOICE_MESSAGES', key: 'voiceMessagesVisibility' },
    { label: 'Mensajes', labelKey: 'ACCOUNT.MESSAGES', key: 'messagesVisibility' },
    { label: 'Cumpleanos', labelKey: 'ACCOUNT.BIRTHDAY', key: 'birthdayVisibility' },
    { label: 'Regalos', labelKey: 'ACCOUNT.GIFTS', key: 'giftsVisibility' },
    { label: 'Biografia', labelKey: 'ACCOUNT.BIO', key: 'bioVisibility' },
    { label: 'Musica guardada', labelKey: 'ACCOUNT.SAVED_MUSIC', key: 'savedMusicVisibility' },
    { label: 'Invitaciones', labelKey: 'ACCOUNT.INVITES', key: 'invitesVisibility' },
  ];
  readonly defaultTtlOptions = [
    { label: 'Sin expiracion', labelKey: 'ACCOUNT.NO_EXPIRATION', value: 0 },
    { label: '1 hora', labelKey: 'COMMON.1_HOUR', value: 3600 },
    { label: '24 horas', labelKey: 'COMMON.24_HOURS', value: 86400 },
    { label: '7 dias', labelKey: 'COMMON.7_DAYS', value: 604800 },
  ];
  private qrScanner: import('html5-qrcode').Html5Qrcode | null = null;
  private contactScanner: import('html5-qrcode').Html5Qrcode | null = null;
  private qrScannerEpoch = 0;
  private contactScannerEpoch = 0;
  private qrScanInFlight = false;
  private readonly aliasChecks = new Subject<{ alias: string; scope: string; revision: number }>();
  private aliasCheckSub?: Subscription;
  aliasStatus: AliasStatus = 'idle';
  private profileSaveFailed = false;
  readonly setupPinKeys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'backspace'];
  readonly pinSlots = [0, 1, 2, 3];

  constructor() {
    addIcons({ arrowBackOutline, bookOutline, cloudDownloadOutline, swapHorizontalOutline, backspaceOutline, cameraOutline, checkmarkCircleOutline, checkmarkOutline, chevronForwardOutline, closeOutline, copyOutline, createOutline, fingerPrintOutline, imageOutline, keypadOutline, lockClosedOutline, logOutOutline, moonOutline, notificationsOffOutline, notificationsOutline, personAddOutline, phonePortraitOutline, qrCodeOutline, refreshOutline, scanOutline, shareSocialOutline, shieldCheckmarkOutline, sunnyOutline, trashOutline, warningOutline });
    effect(() => {
      const scope = this.currentScope();
      const draft = this.privacyDraft();
      if (draft && (draft.scope !== scope || draft.generation !== this.auth.sessionGeneration?.())) this.privacyDraft.set(null);
      if (this.profileOwnerScope && scope !== this.profileOwnerScope) {
        this.aliasRevision += 1;
        this.profileBaseline = null;
        this.profileOwnerScope = '';
        this.photoCropScope = '';
        this.alias = this.originalAlias = this.displayName = this.bio = this.email = this.phone = this.profilePhotoDataUrl = '';
        this.profilePhotoDirty = this.recoveryEmailVerified = false;
        this.aliasStatus = 'idle';
        this.profilePhotoViewerOpen = this.shareModalOpen = this.pinSetupModalOpen = false;
        this.pendingDeviceRevocation = null;
        this.profileCropFile = null;
        this.shareQrDataUrl = '';
        this.profileLoading = false;
        this.saving = false;
        this.reloadInFlight = null;
        this.notice = this.error = this.profileError = '';
        void this.stopQrScanner();
        void this.stopContactScanner();
      }
    });
  }

  async ngOnInit(): Promise<void> {
    this.fragmentSub = this.route?.fragment?.subscribe(fragment => this.showSection(fragment));
    this.initializeTheme();
    this.listenForAliasChecks();
    await this.reload();
  }

  ngOnDestroy(): void {
    this.active = false;
    this.fragmentSub?.unsubscribe();
    if (this.settingsFrame !== undefined) cancelAnimationFrame(this.settingsFrame);
    this.aliasCheckSub?.unsubscribe();
    if (this.noticeTimer !== null) {
      window.clearTimeout(this.noticeTimer);
    }
    void this.stopQrScanner();
    void this.stopContactScanner();
  }

  get notice(): string {
    return this.noticeValue;
  }

  set notice(value: string) {
    this.noticeValue = value;
    if (this.noticeTimer !== null) {
      window.clearTimeout(this.noticeTimer);
      this.noticeTimer = null;
    }
    if (value) {
      this.noticeTimer = window.setTimeout(() => {
        if (this.noticeValue === value) {
          this.noticeValue = '';
        }
      }, 2500);
    }
  }

  reload(): Promise<void> {
    if (this.reloadInFlight) return this.reloadInFlight;
    const promise = this.reloadProfile();
    this.reloadInFlight = promise;
    void promise.finally(() => { if (this.reloadInFlight === promise) this.reloadInFlight = null; }).catch(() => undefined);
    return promise;
  }

  private async reloadProfile(): Promise<void> {
    const scope = this.currentScope();
    if (!scope || !this.active) return;
    this.profileLoading = true;
    this.profileError = '';
    this.profileSaveFailed = false;
    const keepDraft = this.hasProfileChanges();
    try {
      await this.account.load();
      if (!this.isCurrent(scope)) return;
      const user = this.auth.session()?.user;
      if (user && !keepDraft) {
        const previousAlias = this.originalAlias;
        this.alias = user.alias ?? '';
        this.originalAlias = this.normalizeAlias(user.alias);
        this.aliasStatus = 'idle';
        this.displayName = user.displayName ?? '';
        if (!this.recoveryEmailVerified) {
          this.email = user.email ?? '';
        }
        this.phone = user.phone ?? '';
        this.bio = user.bio ?? '';
        this.profilePhotoDataUrl = user.profilePhotoDataUrl ?? '';
        this.profilePhotoDirty = false;
        this.isDiscoverable = user.isDiscoverable;
        this.allowStoryReposts = user.allowStoryReposts !== false;
        this.profileOwnerScope = scope;
        this.profileBaseline = this.readProfileDraft();
        if (previousAlias !== this.originalAlias) this.shareQrDataUrl = '';
      }
      if (user) {
        this.appSettings.set(
          'profilePhotoVisibility',
          this.normalizeVisibility(user.privacySettings?.profilePhotoVisibility),
        );
      }
      if (keepDraft) this.notice = this.t('ACCOUNT.PROFILE_DRAFT_KEPT', 'Cuenta actualizada. Conservamos tus cambios pendientes.');
    } catch {
      if (this.isCurrent(scope)) this.profileError = this.t('ACCOUNT.PROFILE_LOAD_ERROR', 'No se pudo actualizar tu perfil. Revisa la conexión y reintenta.');
    } finally {
      if (this.isCurrent(scope)) this.profileLoading = false;
    }
    await this.refreshStorageEstimate();
  }

  onRecoveryEmailState(state: RecoveryEmailState): void {
    this.recoveryEmailVerified = state.verified;
    // Recovery email is deliberately managed by its own verified flow.  Keep
    // the profile field in sync without letting an unverified edit reach the
    // general /me profile endpoint.
    this.email = state.verified ? state.email ?? '' : this.auth.session()?.user?.email ?? '';
  }

  async saveProfile(): Promise<void> {
    if (this.saving || this.profileLoading || !this.isCurrent(this.profileOwnerScope)) return;
    if (!this.canSaveProfile()) {
      this.profileError = this.aliasStatus === 'taken'
        ? this.t('ACCOUNT.ALIAS_TAKEN_DOT', 'Alias no disponible.')
        : this.aliasStatus === 'checking'
          ? this.t('ACCOUNT.WAIT_ALIAS_VALIDATION', 'Espera la validacion del alias.')
          : this.t('ACCOUNT.REVIEW_ALIAS', 'Revisa el alias antes de guardar.');
      return;
    }
    const scope = this.currentScope();
    const draft = this.readProfileDraft();
    const before = this.profileBaseline;
    this.profileError = '';
    this.profileSaveFailed = false;
    await this.run(async () => {
      const alias = draft.alias;
      // PATCH only edited fields. A blank optional name on an ID account must
      // not invalidate an alias change or undo a sibling's new name or bio.
      const name = draft.displayName.trim();
      const changes = {
        ...(alias !== before?.alias ? { alias } : {}),
        ...(name !== before?.displayName.trim() ? { displayName: name || (this.privateIdentity() ? '' : alias) } : {}),
        ...(draft.bio.trim() !== before?.bio.trim() ? { bio: draft.bio.trim() } : {}),
        ...(this.profilePhotoDirty ? { profilePhotoDataUrl: draft.profilePhotoDataUrl } : {}),
        ...(draft.isDiscoverable !== before?.isDiscoverable ? { isDiscoverable: draft.isDiscoverable } : {}),
        ...(draft.allowStoryReposts !== before?.allowStoryReposts ? { allowStoryReposts: draft.allowStoryReposts } : {}),
      };
      let saved;
      try {
        saved = Object.keys(changes).length ? await this.account.updateProfile(changes) : this.auth.session()?.user;
      } catch (failure) {
        if (!this.isCurrent(scope)) return;
        const code = (failure as { error?: { code?: string } } | null)?.error?.code;
        if (code === 'alias_taken' || code === 'profile_conflict') {
          this.aliasRevision++;
          this.aliasStatus = 'taken';
          throw new Error(this.t('ACCOUNT.ALIAS_TAKEN_DOT', 'Alias no disponible.'));
        }
        if (code === 'invalid_alias') {
          this.aliasStatus = 'invalid';
          throw new Error(this.t('ACCOUNT.ALIAS_INVALID', 'Usa de 3 a 32 caracteres.'));
        }
        if ((failure as { status?: number } | null)?.status === 0) {
          throw new Error(this.t('ACCOUNT.PROFILE_LOAD_ERROR', 'Revisa la conexión y vuelve a intentarlo.'));
        }
        throw failure;
      }
      if (!this.isCurrent(scope)) return;
      this.alias = saved?.alias ?? alias;
      if (saved) {
        this.displayName = saved.displayName ?? '';
        this.bio = saved.bio ?? '';
        this.isDiscoverable = saved.isDiscoverable;
        this.allowStoryReposts = saved.allowStoryReposts !== false;
        this.profilePhotoDataUrl = saved.profilePhotoDataUrl ?? '';
      }
      this.originalAlias = this.normalizeAlias(this.alias);
      this.aliasStatus = 'idle';
      this.profilePhotoDirty = false;
      this.shareQrDataUrl = '';
      this.profileBaseline = this.readProfileDraft();
      this.notice = this.t('ACCOUNT.PROFILE_UPDATED', 'Perfil actualizado.');
    });
    if (this.isCurrent(scope) && this.error) {
      this.profileError = this.error;
      this.profileSaveFailed = true;
    }
  }

  async retryProfile(): Promise<void> {
    if (!this.profileSaveFailed) return this.reload();
    if (this.aliasStatus === 'taken' || this.aliasStatus === 'error') return this.retryAliasCheck();
    await this.saveProfile();
  }

  aliasChanged(value: string | number | null | undefined): void {
    if (this.profileSaveFailed) this.profileError = this.error = '';
    this.alias = this.normalizeAlias(String(value ?? ''));
    this.aliasRevision += 1;
    const alias = this.normalizeAlias(this.alias);
    if (alias === this.originalAlias) {
      this.aliasStatus = 'idle';
      return;
    }
    if (!ALIAS_PATTERN.test(alias)) {
      this.aliasStatus = 'invalid';
      return;
    }
    this.aliasStatus = 'checking';
    this.aliasChecks.next({ alias, scope: this.currentScope(), revision: this.aliasRevision });
  }

  retryAliasCheck(): void { this.aliasChanged(this.alias); }

  suggestAlias(): void {
    if (this.saving || this.profileLoading || !this.isCurrent(this.profileOwnerScope)) return;
    this.aliasChanged(suggestNivraAlias(this.alias));
  }

  privateIdentity(): boolean {
    return isNivraIdAccount(this.auth.session()?.user);
  }

  legacyIdentityAlias(): boolean {
    return this.privateIdentity() && isLegacyPrivateAlias(this.alias);
  }

  profileTitle(): string {
    const user = this.auth.session()?.user;
    const displayName = this.profileBaseline ? this.displayName : this.displayName || user?.displayName;
    return identityDisplayName({ ...user, alias: this.alias || user?.alias, displayName }, this.t('ACCOUNT.PROFILE', 'Perfil'));
  }

  profileSubtitle(): string {
    const alias = (this.alias || this.auth.session()?.user?.alias || '').trim().replace(/^@/, '');
    if (!alias || isLegacyPrivateAlias(alias) || this.profileTitle().replace(/^@/, '').toLowerCase() === alias.toLowerCase()) return '';
    return '@' + alias;
  }

  photoVisibilityHelp(): string {
    switch (this.account.privacy()?.profilePhotoVisibility) {
      case 'everyone': return this.t('ACCOUNT.PHOTO_EVERYONE_HELP', 'Quien encuentre tu perfil podrá ver la foto. El modo fantasma limita cómo te encuentran.');
      case 'nobody': return this.t('ACCOUNT.PHOTO_NOBODY_HELP', 'Sólo tú ves tu foto. Tus contactos verán tus iniciales.');
      default: return this.t('ACCOUNT.PHOTO_CONTACTS_HELP', 'Sólo las personas que tú guardaste en Contactos ven tu foto.');
    }
  }

  hasProfileChanges(): boolean {
    const baseline = this.profileBaseline;
    return !!baseline && (this.normalizeAlias(this.alias) !== baseline.alias
      || this.displayName !== baseline.displayName || this.bio !== baseline.bio
      || this.profilePhotoDataUrl !== baseline.profilePhotoDataUrl
      || this.isDiscoverable !== baseline.isDiscoverable || this.allowStoryReposts !== baseline.allowStoryReposts);
  }

  discardProfileChanges(): void {
    if (this.saving || !this.profileBaseline || !this.isCurrent(this.profileOwnerScope)) return;
    Object.assign(this, this.profileBaseline);
    this.originalAlias = this.profileBaseline.alias;
    this.aliasStatus = 'idle';
    this.aliasRevision += 1;
    this.profilePhotoDirty = false;
    this.profileError = this.error = '';
    this.profileCropFile = null;
    this.notice = this.t('ACCOUNT.PROFILE_DRAFT_DISCARDED', 'Cambios descartados.');
  }

  canSaveProfile(): boolean {
    if (this.saving || this.profileLoading || this.displayName.trim().length > 160 || this.bio.trim().length > 500) return false;
    const alias = this.normalizeAlias(this.alias);
    if (!ALIAS_PATTERN.test(alias)) {
      return false;
    }
    if (alias === this.originalAlias) {
      return true;
    }
    return this.aliasStatus === 'available';
  }

  async pickProfilePhoto(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    input.value = '';
    if (!file || this.saving || this.profileLoading || !this.isCurrent(this.profileOwnerScope)) {
      return;
    }
    if (!file.type.startsWith('image/')) {
      this.profileError = this.t('ACCOUNT.SELECT_VALID_IMAGE', 'Selecciona una imagen valida.');
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      this.profileError = this.t('ACCOUNT.PHOTO_SIZE_ERROR', 'Elige una foto de hasta 20 MB.');
      return;
    }
    this.error = '';
    this.profileError = '';
    this.photoCropScope = this.currentScope();
    this.profileCropFile = file;
  }

  applyProfilePhotoCrop(dataUrl: string): void {
    if (!this.isCurrent(this.photoCropScope) || this.saving || !/^data:image\/(png|jpeg|webp);base64,/i.test(dataUrl)) return;
    this.profilePhotoDataUrl = dataUrl;
    this.profilePhotoDirty = true;
    this.profileCropFile = null;
    this.photoCropScope = '';
    this.notice = this.t('ACCOUNT.PHOTO_READY', 'Foto lista. Guarda el perfil para publicarla.');
  }

  cancelProfilePhotoCrop(): void {
    this.profileCropFile = null;
    this.photoCropScope = '';
  }

  openOwnProfilePhoto(): void {
    if (this.profilePhotoDataUrl) {
      this.profilePhotoViewerOpen = true;
    }
  }

  closeOwnProfilePhoto(): void {
    this.profilePhotoViewerOpen = false;
  }

  removeProfilePhoto(): void {
    if (this.saving || this.profileLoading || !this.isCurrent(this.profileOwnerScope)) return;
    this.profilePhotoViewerOpen = false;
    this.profilePhotoDataUrl = '';
    this.profilePhotoDirty = true;
    this.notice = this.t('ACCOUNT.PHOTO_REMOVED', 'Foto quitada. Guarda el perfil para confirmar.');
  }

  async savePrivacy(): Promise<void> {
    const draft = this.currentPrivacyDraft();
    if (!draft) return;
    await this.run(async () => {
      const patch = { ...draft.patch };
      if (Object.hasOwn(patch, 'defaultMessageTtlSeconds')) {
        patch.defaultMessageTtlSeconds ??= 0;
      }
      await this.account.updatePrivacy(patch);
      if (this.privacyDraft() === draft) this.privacyDraft.set(null);
      this.notice = this.t('ACCOUNT.PRIVACY_UPDATED', 'Privacidad actualizada.');
    });
  }

  async setProfilePhotoVisibility(value: string, select?: HTMLSelectElement): Promise<void> {
    const scope = this.currentScope();
    const visibility = this.normalizeVisibility(value);
    if (!this.account.privacy() || this.account.privacy()?.profilePhotoVisibility === visibility) return;
    await this.run(async () => {
      await this.account.updatePrivacy({ profilePhotoVisibility: visibility });
      if (!this.isCurrent(scope)) return;
      this.appSettings.set('profilePhotoVisibility', visibility);
      this.notice = this.t('ACCOUNT.PHOTO_PRIVACY_UPDATED', 'Privacidad de la foto actualizada en todos tus dispositivos.');
    });
    // Keep the control and its explanatory text consistent if saving failed.
    if (select && this.isCurrent(scope)) select.value = this.account.privacy()?.profilePhotoVisibility || 'contacts';
  }

  patchPrivacy(key: keyof PrivacySettings, value: boolean | number | string | null): void {
    this.patchPrivacyDraft({ [key]: value });
  }

  patchPrivacyTtl(seconds: number): void {
    if (this.defaultTtlOptions.some(option => option.value === seconds)) {
      this.patchPrivacy('defaultMessageTtlSeconds', seconds);
    }
  }

  hasStandardPrivacyDuration(seconds: number): boolean {
    return this.defaultTtlOptions.some(option => option.value === seconds);
  }

  private currentPrivacyDraft() {
    const draft = this.privacyDraft();
    return draft && draft.scope === this.currentScope() && draft.generation === this.auth.sessionGeneration?.() ? draft : null;
  }

  private patchPrivacyDraft(patch: PrivacySettings): void {
    const scope = this.currentScope();
    if (!scope || !this.account.privacy() || this.saving) return;
    this.privacyDraft.set({
      scope, generation: this.auth.sessionGeneration?.(),
      patch: { ...this.currentPrivacyDraft()?.patch, ...patch },
    });
  }

  async setSecureMode(enabled: boolean): Promise<void> {
    if (!enabled) {
      await this.run(async () => {
        await this.appLock.disable();
        this.notice = 'Modo Seguro desactivado en tus dispositivos conectados.';
      });
      return;
    }

    this.openPinSetupModal();
  }

  openPinSetupModal(purpose: 'enable' | 'platform' = 'enable'): void {
    this.pinSetupPurpose = purpose;
    this.setupPin = '';
    this.setupPinConfirm = '';
    this.pinSetupError = '';
    this.pinSetupModalOpen = true;
  }

  closePinSetupModal(): void {
    this.pinSetupModalOpen = false;
    this.setupPin = '';
    this.setupPinConfirm = '';
    this.pinSetupError = '';
  }

  pressSetupPinKey(key: string): void {
    if (!key || this.saving) {
      return;
    }
    if (key === 'backspace') {
      if (this.setupPinConfirm) {
        this.setupPinConfirm = this.setupPinConfirm.slice(0, -1);
      } else {
        this.setupPin = this.setupPin.slice(0, -1);
      }
      this.pinSetupError = '';
      return;
    }

    if (this.setupPin.length < PIN_LENGTH) {
      this.setupPin = this.appLock.normalizePin(`${this.setupPin}${key}`);
      return;
    }
    if (this.setupPinConfirm.length < PIN_LENGTH) {
      this.setupPinConfirm = this.appLock.normalizePin(`${this.setupPinConfirm}${key}`);
      if (this.setupPinConfirm.length === PIN_LENGTH && this.setupPinConfirm !== this.setupPin) {
        this.pinSetupError = this.t('ACCOUNT.PINS_DO_NOT_MATCH', 'Los PIN no coinciden.');
      } else {
        this.pinSetupError = '';
      }
    }
  }

  async confirmWebPin(): Promise<void> {
    if (this.pinSetupPurpose === 'platform') {
      if (!this.appLock.isValidPin(this.setupPin)) return;
      await this.run(async () => {
        await this.appLock.enrollPlatformUnlock(this.setupPin);
        this.notice = 'Desbloqueo de este equipo activado. Tu PIN de Nivra sigue disponible.';
        this.closePinSetupModal();
      });
      return;
    }
    if (!this.appLock.isValidPin(this.setupPin) || !this.appLock.isValidPin(this.setupPinConfirm)) {
      this.pinSetupError = this.t('ACCOUNT.CREATE_CONFIRM_PIN_4', 'Crea y confirma un PIN de 4 digitos.');
      return;
    }
    if (this.setupPin !== this.setupPinConfirm) {
      this.pinSetupError = this.t('ACCOUNT.PINS_DO_NOT_MATCH', 'Los PIN no coinciden.');
      return;
    }

    await this.run(async () => {
      await this.appLock.enableSharedPin(this.setupPin);
      this.notice = 'Modo Seguro activado para tu cuenta. El PIN protege también tus otros dispositivos.';
      this.closePinSetupModal();
    });
  }

  async savePanicPin(): Promise<void> {
    const pin = this.panicPin.normalizePin(this.panicPinValue);
    const confirm = this.panicPin.normalizePin(this.panicPinConfirm);
    if (!this.panicPin.isValidPin(pin)) {
      this.error = this.t('ACCOUNT.PANIC_PIN_LENGTH_ERROR', 'El PIN de panico debe tener de 4 a 6 digitos.');
      return;
    }
    if (pin !== confirm) {
      this.error = this.t('ACCOUNT.PANIC_PIN_CONFIRM_ERROR', 'Confirma el mismo PIN de panico.');
      return;
    }

    await this.run(async () => {
      await this.panicPin.configure(pin);
      this.panicPinValue = '';
      this.panicPinConfirm = '';
      this.notice = this.t('ACCOUNT.PANIC_PIN_CONFIGURED', 'PIN de panico configurado localmente.');
    });
  }

  async clearPanicPin(): Promise<void> {
    await this.run(async () => {
      this.panicPin.clear();
      this.panicPinValue = '';
      this.panicPinConfirm = '';
      this.notice = this.t('ACCOUNT.PANIC_PIN_REMOVED', 'PIN de panico quitado.');
    });
  }

  setLightTheme(enabled: boolean): void {
    this.lightTheme = enabled;
    this.appSettings.set('themeMode', enabled ? 'light' : 'dark');
  }

  currentThemeMode(): NivraThemeMode {
    return this.appSettings.settings().themeMode;
  }

  resolvedLightTheme(): boolean {
    return this.appSettings.resolvedLightTheme();
  }

  themeModeIcon(value: NivraThemeMode = this.currentThemeMode()): string {
    if (value === 'system') {
      return 'phone-portrait-outline';
    }
    return value === 'light' ? 'sunny-outline' : 'moon-outline';
  }

  appearanceCopy(): string {
    const mode = this.currentThemeMode();
    if (mode === 'system') {
      return this.resolvedLightTheme()
        ? this.t('settings.theme.systemLightCopy', 'Siguiendo al celular: Nivra esta en claro.')
        : this.t('settings.theme.systemDarkCopy', 'Siguiendo al celular: Nivra esta en oscuro.');
    }
    return mode === 'light'
      ? this.t('ACCOUNT.APPEARANCE_LIGHT_COPY', 'Grises iOS, texto nitido y sombras suaves.')
      : this.t('ACCOUNT.APPEARANCE_DARK_COPY', 'Oscuro Nivra con contraste nocturno.');
  }

  themeModeDescription(value: NivraThemeMode): string {
    if (value === 'system') {
      return this.t('settings.theme.systemDescription', 'Sigue el modo del celular.');
    }
    return value === 'light'
      ? this.t('settings.theme.lightDescription', 'Siempre claro.')
      : this.t('settings.theme.darkDescription', 'Siempre oscuro.');
  }

  resolvedThemeLabel(): string {
    return this.resolvedLightTheme()
      ? this.t('settings.theme.light', 'Claro')
      : this.t('settings.theme.dark', 'Oscuro');
  }

  t(key: string, fallback = ''): string {
    return this.translate.instant(key, fallback);
  }

  setThemeMode(value: string): void {
    if (value === 'system' || value === 'dark' || value === 'light') {
      this.appSettings.set('themeMode', value);
      this.lightTheme = this.appSettings.resolvedLightTheme();
      this.notice = this.t('settings.notice.themeApplied', 'Tema aplicado.');
    }
  }

  setTextSetting(key: keyof NivraAppSettings, value: unknown): void {
    if (key === 'language') {
      this.setLanguage(String(value ?? 'es'));
      return;
    }
    this.appSettings.update({ [key]: String(value ?? '') } as Partial<NivraAppSettings>);
    this.notice = this.t('settings.notice.applied', 'Ajuste aplicado.');
  }

  setNumberSetting(key: keyof NivraAppSettings, value: string | number): void {
    this.appSettings.update({ [key]: Number(value) } as Partial<NivraAppSettings>);
    this.notice = this.t('settings.notice.applied', 'Ajuste aplicado.');
  }

  setBooleanSetting(key: keyof NivraAppSettings, value: boolean): void {
    this.appSettings.update({ [key]: value } as Partial<NivraAppSettings>);
    this.notice = this.t('settings.notice.applied', 'Ajuste aplicado.');
  }

  setAccent(value: string): void {
    this.appSettings.set('accentColor', value);
    this.notice = this.t('settings.notice.colorApplied', 'Color aplicado.');
  }

  setLanguage(value: string): void {
    this.translate.use(value);
    this.notice = this.t('settings.notice.languageApplied', 'Idioma aplicado en tiempo real.');
  }

  setVisibilitySetting(key: keyof NivraAppSettings, value: string): void {
    if (value === 'everyone' || value === 'contacts' || value === 'nobody') {
      this.appSettings.update({ [key]: value } as Partial<NivraAppSettings>);
      this.notice = this.t('ACCOUNT.LOCAL_PRIVACY_SAVED', 'Regla local de privacidad guardada.');
    }
  }

  resetAppSettings(): void {
    this.appSettings.reset();
    this.lightTheme = this.appSettings.resolvedLightTheme();
    this.notice = this.t('ACCOUNT.LOCAL_SETTINGS_RESTORED', 'Ajustes locales restaurados.');
  }

  applyPrivacyPreset(value: string): void {
    const patches: Record<string, PrivacySettings> = {
      private: {
        hideNotificationContent: true,
        allowForwarding: false,
        allowScreenshots: false,
        readReceipts: true,
        defaultMessageTtlSeconds: 86400,
        privacyPreset: 'private',
        profilePhotoVisibility: 'contacts',
      },
      balanced: {
        hideNotificationContent: true,
        allowForwarding: true,
        allowScreenshots: false,
        readReceipts: true,
        defaultMessageTtlSeconds: null,
        privacyPreset: 'balanced',
        profilePhotoVisibility: 'contacts',
      },
      open: {
        hideNotificationContent: false,
        allowForwarding: true,
        allowScreenshots: true,
        readReceipts: true,
        defaultMessageTtlSeconds: null,
        privacyPreset: 'open',
        profilePhotoVisibility: 'everyone',
      },
    };
    this.patchPrivacyDraft(patches[value] ?? patches['balanced']);
    this.notice = this.t('ACCOUNT.PRESET_READY', 'Preset listo. Guarda privacidad para sincronizarlo.');
  }

  async clearDraftsAndPreviews(): Promise<void> {
    await this.run(async () => {
      const keys: string[] = [];
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (key?.startsWith('nivra.draft.') || key?.startsWith('nivra.pendingAttachment.')) {
          keys.push(key);
        }
      }
      keys.forEach((key) => localStorage.removeItem(key));
      this.notice = keys.length ? this.t('ACCOUNT.DRAFTS_DELETED', 'Borradores locales eliminados.') : this.t('ACCOUNT.NO_DRAFTS', 'No habia borradores locales guardados.');
      await this.refreshStorageEstimate();
    });
  }

  async copyDiagnostics(): Promise<void> {
    await this.run(async () => {
      const payload = {
        ...(await this.nativeDevice.diagnostics()),
        pushPermission: this.push.permission(),
        pushServerReady: this.push.serverReady(),
        storage: {
          usage: this.storageUsageBytes,
          quota: this.storageQuotaBytes,
        },
      };
      await this.nativeDevice.copyToClipboard(JSON.stringify(payload, null, 2), 'Nivra diagnostics');
      this.notice = this.t('ACCOUNT.DIAGNOSTICS_COPIED', 'Diagnostico copiado.');
    });
  }

  storageUsageLabel(): string {
    if (!this.storageUsageBytes && !this.storageQuotaBytes) {
      return this.t('COMMON.NOT_AVAILABLE', 'No disponible');
    }
    return `${this.formatBytes(this.storageUsageBytes)} de ${this.formatBytes(this.storageQuotaBytes)}`;
  }

  visibilityLabel(value: NivraVisibility): string {
    return this.visibilityOptions.find((option) => option.value === value)?.label ?? this.t('ACCOUNT.EVERYONE', 'Todos');
  }

  settingValue(key: keyof NivraAppSettings): string {
    return String(this.appSettings.settings()[key] ?? '');
  }

  identityMode(): 'ghost' | 'public' {
    return this.isDiscoverable ? 'public' : 'ghost';
  }

  nivraNumber(): string {
    return formatNivraNumber(this.auth.session()?.user.nivraNumber);
  }

  async copyNivraNumber(): Promise<void> {
    const number = this.auth.session()?.user.nivraNumber;
    if (!number) { return; }
    await this.run(async () => {
      await this.nativeDevice.copyToClipboard(number, 'ID Nivra');
      this.notice = this.t('ACCOUNT.ID_COPIED', 'ID Nivra copiado.');
    });
  }

  shareUrl(): string {
    const alias = this.auth.session()?.user?.alias || '';
    return `${NIVRA_PUBLIC_SITE_URL}/contact?alias=${encodeURIComponent(alias)}`;
  }

  shareMessage(): string {
    const user = this.auth.session()?.user;
    const alias = user?.alias || '';
    const name = identityDisplayName(user, this.nivraNumber() || alias);
    return [
      `${name} ${this.t('ACCOUNT.SHARE_LINE_1_SUFFIX', 'te invita a Nivra, mensajeria privada con chat y boveda cifrada.')}`,
      `${this.t('ACCOUNT.SHARE_LINE_2_PREFIX', 'Buscame como')} @${alias}.`,
      ...(this.nivraNumber() ? [`ID Nivra: ${this.nivraNumber()}`] : []),
      this.t('ACCOUNT.SHARE_LINE_3', 'Si ya tienes Nivra, abre este enlace para iniciar el chat:'),
      this.shareUrl(),
    ].join('\n');
  }

  async copyShareMessage(): Promise<void> {
    await this.run(async () => {
      await this.nativeDevice.copyToClipboard(this.shareMessage(), 'Nivra');
      this.notice = this.t('ACCOUNT.INVITE_COPIED', 'Invitacion copiada.');
    });
  }

  async shareAccount(): Promise<void> {
    await this.run(async () => {
      const payload = {
        title: 'Nivra',
        text: this.shareMessage(),
        url: this.shareUrl(),
      };
      const share = navigator as Navigator & { share?: (data: typeof payload) => Promise<void> };
      if (share.share && this.appSettings.settings().directShare) {
        await share.share(payload);
        this.notice = this.t('ACCOUNT.INVITE_READY', 'Invitacion lista para enviar.');
        return;
      }
      await this.nativeDevice.copyToClipboard(this.shareMessage(), 'Nivra');
      this.notice = this.t('ACCOUNT.SHARE_FALLBACK_COPIED', 'Tu navegador no comparte directo; copie la invitacion.');
    });
  }

  async openShareModal(): Promise<void> {
    await this.run(async () => {
      await this.ensureShareQr();
      if (this.isCurrent(this.profileOwnerScope) && this.shareQrDataUrl) this.shareModalOpen = true;
    });
  }

  closeShareModal(): void {
    this.shareModalOpen = false;
  }

  async startContactScanner(): Promise<void> {
    if (this.contactScannerBusy || !this.active || !this.currentScope()) {
      return;
    }
    this.contactScannerOpen = true;
    this.contactScannerBusy = true;
    const epoch = ++this.contactScannerEpoch;
    const scope = this.currentScope();
    this.contactScannerStatus = this.t('ACCOUNT.PREPARING_CAMERA', 'Preparando camara...');
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      const { Html5Qrcode } = await import('html5-qrcode');
      await this.stopContactScanner({ keepOpen: true });
      if (!this.isCurrent(scope) || epoch !== this.contactScannerEpoch) return;
      this.contactScanner = new Html5Qrcode('contactQrScannerRegion');
      const scanner = this.contactScanner;
      await scanner.start(
        { facingMode: 'environment' },
        {
          fps: 8,
          qrbox: (width, height) => {
            const size = Math.floor(Math.min(width, height) * 0.72);
            return { width: size, height: size };
          },
        },
        (text) => { if (this.isCurrent(scope) && epoch === this.contactScannerEpoch) this.ngZone.run(() => void this.handleContactQr(text)); },
        () => undefined,
      );
      if (!this.isCurrent(scope) || epoch !== this.contactScannerEpoch) {
        await this.disposeScanner(scanner);
        if (this.contactScanner === scanner) this.contactScanner = null;
        return;
      }
      this.contactScannerStatus = this.t('ACCOUNT.POINT_CONTACT_QR', 'Apunta la camara al QR de contacto.');
    } catch (error) {
      if (!this.isCurrent(scope) || epoch !== this.contactScannerEpoch) return;
      this.contactScannerStatus = error instanceof Error ? error.message : this.t('ACCOUNT.CAMERA_OPEN_ERROR', 'No se pudo abrir la camara.');
      await this.stopContactScanner({ keepOpen: true });
    } finally {
      this.contactScannerBusy = false;
    }
  }

  async stopContactScanner(options: { keepOpen?: boolean } = {}): Promise<void> {
    if (!options.keepOpen) this.contactScannerEpoch += 1;
    const scanner = this.contactScanner;
    this.contactScanner = null;
    if (scanner) {
      await scanner.stop().catch(() => undefined);
      try {
        scanner.clear();
      } catch {
        // Contact scanner cleanup is best-effort because html5-qrcode throws when already cleared.
      }
    }
    if (!options.keepOpen) {
      this.contactScannerOpen = false;
    }
  }

  async scanContactQrFile(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    input.value = '';
    if (!file || this.contactScannerBusy || !this.active || !this.currentScope()) {
      return;
    }
    this.contactScannerOpen = true;
    this.contactScannerBusy = true;
    const epoch = ++this.contactScannerEpoch;
    const scope = this.currentScope();
    this.contactScannerStatus = this.t('ACCOUNT.READING_IMAGE', 'Leyendo imagen...');
    let tempScanner: import('html5-qrcode').Html5Qrcode | null = null;
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await this.stopContactScanner({ keepOpen: true });
      const { Html5Qrcode } = await import('html5-qrcode');
      if (!this.isCurrent(scope) || epoch !== this.contactScannerEpoch) return;
      tempScanner = new Html5Qrcode('contactQrScannerRegion');
      const text = await tempScanner.scanFile(file, true);
      if (this.isCurrent(scope) && epoch === this.contactScannerEpoch) await this.ngZone.run(() => this.handleContactQr(text, { allowWhileBusy: true }));
    } catch (error) {
      if (this.isCurrent(scope) && epoch === this.contactScannerEpoch) this.contactScannerStatus = error instanceof Error ? error.message : this.t('ACCOUNT.QR_READ_ERROR', 'No se pudo leer ese QR.');
    } finally {
      if (tempScanner && tempScanner !== this.contactScanner) {
        try {
          tempScanner.clear();
        } catch {
          // Contact scanner cleanup is best-effort because html5-qrcode throws when already cleared.
        }
      }
      this.contactScannerBusy = false;
    }
  }

  accountDevices(): NivraDevice[] {
    const userId = this.auth.session()?.user.id;
    return this.account.devices().filter((device) => device.userId === userId && !device.revokedAt)
      .sort((a, b) => Number(this.isCurrentDevice(b)) - Number(this.isCurrentDevice(a)));
  }

  isCurrentDevice(device: NivraDevice): boolean {
    const current = this.auth.session();
    return !!current && device.userId === current.user.id && (device.id === current.device.id
      || (!!device.hardwareId && device.hardwareId === current.device.hardwareId));
  }

  readonly activeSection = signal<SettingsScreen | null>(null);
  private menuScrollTop = 0;
  private settingsFrame?: number;
  private focusReturn?: HTMLElement;

  private validSection(fragment: string | null): fragment is SettingsScreen {
    return fragment === 'account-switch' || fragment === 'account-recovery'
      || (fragment === 'account-updates' && (this.desktopUpdates.supported || this.androidUpdates.supported))
      || ACCOUNT_SEARCH_SECTIONS.some(section => section.id === fragment);
  }

  sectionTitle(id: SettingsScreen): string {
    if (id === 'account-switch') return this.t('ACCOUNTS.TITLE', 'Tus cuentas');
    if (id === 'account-recovery') return this.t('ACCOUNT.PROFILE_RECOVERY', 'Recuperación de cuenta');
    if (id === 'account-updates') return this.t('UPDATE.ACCOUNT_TITLE', 'Actualizaciones de Nivra');
    if (id === 'account-identity' && this.identityMode() !== 'ghost') return this.t('ACCOUNT.IDENTITY_PUBLIC', 'Público controlado');
    const row = ACCOUNT_SEARCH_SECTIONS.find(item => item.id === id);
    return row ? this.t(row.labelKey, row.label) : this.t('ACCOUNT.TITLE', 'Cuenta');
  }

  private showSection(fragment: string | null): void {
    const next = this.validSection(fragment) ? fragment : null;
    const previous = this.activeSection();
    if (next === previous) return;
    const root = this.accountSurface?.nativeElement;
    if (previous === 'account-link') void this.stopQrScanner();
    if (!previous && root) {
      const focused = document.activeElement;
      this.focusReturn = focused instanceof HTMLElement && root.contains(focused) ? focused : undefined;
      this.menuScrollTop = root.scrollTop;
    }
    this.activeSection.set(next);
    if (this.settingsFrame !== undefined) cancelAnimationFrame(this.settingsFrame);
    this.settingsFrame = requestAnimationFrame(() => {
      this.settingsFrame = undefined;
      if (!this.active || this.activeSection() !== next) return;
      const surface = this.accountSurface?.nativeElement;
      if (!surface) return;
      const y = next ? 0 : this.menuScrollTop;
      if (surface.scrollTop || y) surface.scrollTop = y;
      const target = next ? surface.querySelector<HTMLElement>('#settings-heading')
        : this.focusReturn?.isConnected ? this.focusReturn
        : surface.querySelector<HTMLElement>(`[data-section="${previous}"]`);
      target?.focus({ preventScroll: true });
    });
  }

  openAccountSectionById(id: SettingsScreen): void {
    if (!this.validSection(id) || this.activeSection() === id) return;
    void this.router.navigate(['/app/account'], {
      fragment: id, queryParamsHandling: 'preserve',
      state: { nivraSettings: id },
    });
  }

  backToSettings(): void {
    const current = this.activeSection();
    if (!current) return;
    if (window.history.state?.nivraSettings === current && window.history.length > 1) {
      window.history.back();
    } else {
      // A deep link may have come from Chats, the guide or outside the app.
      void this.router.navigate(['/app/account'], { replaceUrl: true, queryParamsHandling: 'preserve' });
    }
  }

  @HostListener('document:ionBackButton', ['$event'])
  onSettingsBack(event: Event): void {
    if (this.activeSection() && /^\/app\/account\/?(?:[?#]|$)/.test(this.router.url)) {
      (event as BackButtonEvent).detail.register(10, () => this.ngZone.run(() => this.backToSettings()));
    }
  }


  requestDeviceRevocation(device: NivraDevice): void {
    if (this.saving || !this.active || this.isCurrentDevice(device)
      || !this.accountDevices().some((entry) => entry.id === device.id)) return;
    this.pendingDeviceRevocation = { deviceId: device.id, scope: this.currentScope() };
  }

  pendingDeviceName(): string {
    return this.accountDevices().find((device) => device.id === this.pendingDeviceRevocation?.deviceId)?.name ?? '';
  }

  async confirmDeviceRevocation(): Promise<void> {
    const pending = this.pendingDeviceRevocation;
    if (!pending || this.saving) return;
    this.pendingDeviceRevocation = null;
    const device = this.accountDevices().find((entry) => entry.id === pending.deviceId);
    if (!device || !this.isCurrent(pending.scope) || this.isCurrentDevice(device)) return;
    await this.run(async () => {
      await this.account.revokeDevice(device.id);
      if (this.isCurrent(pending.scope)) this.notice = this.t('ACCOUNT.DEVICE_REVOKED', 'Dispositivo revocado.');
    });
  }

  async enablePush(): Promise<void> {
    await this.run(async () => {
      const ok = await this.push.requestPermissionAndRegister();
      if (ok) {
        await this.nativeDevice.ensureBatteryOptimizationExemption({ force: true });
      }
      this.notice = ok ? this.t('ACCOUNT.NOTIFICATIONS_ENABLED', 'Notificaciones activadas.') : this.t('ACCOUNT.NOTIFICATIONS_ENABLE_ERROR', 'No se pudo activar notificaciones en este navegador.');
    });
  }

  async revokePush(): Promise<void> {
    await this.run(async () => {
      await this.push.revokeCurrentToken();
      this.notice = this.t('ACCOUNT.NOTIFICATION_TOKEN_REVOKED', 'Token de notificaciones revocado.');
    });
  }

  async logout(): Promise<void> {
    await this.run(async () => {
      if (this.calls.activeCall()) {
        await this.calls.end().catch(() => undefined);
      }
      this.calls.releaseLocalResources();
      await this.auth.logout();
    });
  }

  async authorizeQr(): Promise<void> {
    const scope = this.currentScope();
    const qrText = this.qrText;
    await this.run(async () => {
      const loading = await this.loadingController.create({
        message: this.t('ACCOUNT.LINKING_SECURE_DEVICE', 'Vinculando dispositivo seguro...'),
        spinner: 'crescent',
        backdropDismiss: false,
      });
      await loading.present();
      try {
        if (!this.isCurrent(scope)) return;
        await this.auth.authorizeQrLoginText(qrText);
        if (!this.isCurrent(scope)) return;
        this.qrText = '';
        await this.stopQrScanner();
        await this.account.load();
        if (this.isCurrent(scope)) this.notice = this.t('ACCOUNT.DEVICE_LINKED_QR', 'Dispositivo vinculado por QR.');
      } finally {
        await loading.dismiss().catch(() => undefined);
      }
    });
  }

  async startQrScanner(): Promise<void> {
    if (this.qrScannerBusy || !this.active || !this.currentScope()) {
      return;
    }
    this.qrScannerOpen = true;
    this.qrScannerBusy = true;
    const epoch = ++this.qrScannerEpoch;
    const scope = this.currentScope();
    this.qrScannerStatus = this.t('ACCOUNT.PREPARING_SECURE_CAMERA', 'Preparando camara segura...');
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      const { Html5Qrcode } = await import('html5-qrcode');
      await this.stopQrScanner({ keepOpen: true });
      if (!this.isCurrent(scope) || epoch !== this.qrScannerEpoch) return;
      this.qrScanner = new Html5Qrcode('qrScannerRegion');
      const scanner = this.qrScanner;
      await scanner.start(
        { facingMode: 'environment' },
        {
          fps: 8,
          qrbox: (width, height) => {
            const size = Math.floor(Math.min(width, height) * 0.72);
            return { width: size, height: size };
          },
        },
        (text) => { if (this.isCurrent(scope) && epoch === this.qrScannerEpoch) this.ngZone.run(() => void this.handleScannedQr(text)); },
        () => undefined,
      );
      if (!this.isCurrent(scope) || epoch !== this.qrScannerEpoch) {
        await this.disposeScanner(scanner);
        if (this.qrScanner === scanner) this.qrScanner = null;
        return;
      }
      this.qrScannerStatus = this.t('ACCOUNT.POINT_NIVRA_QR', 'Apunta la camara al QR de Nivra.');
    } catch (error) {
      if (!this.isCurrent(scope) || epoch !== this.qrScannerEpoch) return;
      this.qrScannerStatus = error instanceof Error ? error.message : this.t('ACCOUNT.CAMERA_OPEN_ERROR', 'No se pudo abrir la camara.');
      await this.stopQrScanner({ keepOpen: true });
    } finally {
      this.qrScannerBusy = false;
    }
  }

  async stopQrScanner(options: { keepOpen?: boolean } = {}): Promise<void> {
    if (!options.keepOpen) this.qrScannerEpoch += 1;
    const scanner = this.qrScanner;
    this.qrScanner = null;
    if (scanner) {
      await scanner.stop().catch(() => undefined);
      try {
        scanner.clear();
      } catch {
        // Scanner cleanup is best-effort because html5-qrcode throws when already cleared.
      }
    }
    if (!options.keepOpen) {
      this.qrScannerOpen = false;
    }
  }

  async scanQrFile(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    input.value = '';
    if (!file || this.qrScannerBusy || !this.active || !this.currentScope()) {
      return;
    }
    this.qrScannerOpen = true;
    this.qrScannerBusy = true;
    const epoch = ++this.qrScannerEpoch;
    const scope = this.currentScope();
    this.qrScannerStatus = this.t('ACCOUNT.READING_IMAGE', 'Leyendo imagen...');
    let tempScanner: import('html5-qrcode').Html5Qrcode | null = null;
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await this.stopQrScanner({ keepOpen: true });
      const { Html5Qrcode } = await import('html5-qrcode');
      if (!this.isCurrent(scope) || epoch !== this.qrScannerEpoch) return;
      tempScanner = new Html5Qrcode('qrScannerRegion');
      const text = await tempScanner.scanFile(file, true);
      if (this.isCurrent(scope) && epoch === this.qrScannerEpoch) await this.ngZone.run(() => this.handleScannedQr(text, { allowWhileBusy: true }));
    } catch (error) {
      if (this.isCurrent(scope) && epoch === this.qrScannerEpoch) this.qrScannerStatus = error instanceof Error ? error.message : this.t('ACCOUNT.QR_READ_ERROR', 'No se pudo leer ese QR.');
    } finally {
      if (tempScanner && tempScanner !== this.qrScanner) {
        try {
          tempScanner.clear();
        } catch {
          // Scanner cleanup is best-effort because html5-qrcode throws when already cleared.
        }
      }
      this.qrScannerBusy = false;
    }
  }

  private async handleScannedQr(text: string, options: { allowWhileBusy?: boolean } = {}): Promise<void> {
    if (!this.active || !this.currentScope() || !text || this.qrScanInFlight || (this.qrScannerBusy && !options.allowWhileBusy)) {
      return;
    }
    this.qrScanInFlight = true;
    this.qrScannerBusy = true;
    this.qrText = text;
    this.qrScannerStatus = this.t('ACCOUNT.QR_DETECTED_AUTHORIZING', 'QR detectado. Autorizando dispositivo...');
    try {
      await this.authorizeQr();
    } finally {
      this.qrScannerBusy = false;
      this.qrScanInFlight = false;
    }
  }

  private async handleContactQr(text: string, options: { allowWhileBusy?: boolean } = {}): Promise<void> {
    if (!this.active || !this.currentScope() || !text || (this.contactScannerBusy && !options.allowWhileBusy)) {
      return;
    }
    this.contactScannerBusy = true;
    this.contactScannerStatus = this.t('ACCOUNT.QR_DETECTED_OPENING_CONTACT', 'QR detectado. Abriendo contacto...');
    try {
      const alias = this.contactAliasFromQr(text);
      if (!alias) {
        throw new Error(this.t('ACCOUNT.INVALID_CONTACT_QR', 'Ese QR no parece ser de contacto Nivra.'));
      }
      await this.stopContactScanner();
      await this.router.navigate(['/contact'], { queryParams: { alias } });
    } catch (error) {
      this.contactScannerStatus = error instanceof Error ? error.message : this.t('ACCOUNT.CONTACT_OPEN_ERROR', 'No se pudo abrir ese contacto.');
    } finally {
      this.contactScannerBusy = false;
    }
  }

  async deleteAccount(): Promise<void> {
    if (this.deleteConfirmation !== 'DELETE' || !window.confirm(this.t('ACCOUNT.DELETE_CONFIRM', 'Esto desactiva la cuenta, revoca sesiones y minimiza datos. Continuar?'))) {
      return;
    }
    const scope = this.currentScope();
    await this.run(async () => {
      await this.account.requestDataDelete(this.deleteConfirmation);
      if (!this.isCurrent(scope)) return;
      await this.auth.logout();
      this.notice = this.t('ACCOUNT.ACCOUNT_DISABLED', 'Cuenta desactivada.');
    });
  }

  private async run(action: () => Promise<void>): Promise<void> {
    if (this.saving || !this.active) return;
    const scope = this.currentScope();
    this.saving = true;
    this.error = '';
    this.notice = '';
    try {
      await action();
    } catch (error) {
      if (this.isCurrent(scope) && !(error instanceof DOMException && error.name === 'AbortError')) {
        this.error = error instanceof Error && error.message !== 'ACCOUNT_SESSION_CHANGED' ? error.message : this.t('COMMON.ACTION_ERROR', 'No se pudo completar la accion.');
      }
    } finally {
      if (this.isCurrent(scope) || !this.currentScope()) this.saving = false;
    }
  }

  private listenForAliasChecks(): void {
    this.aliasCheckSub = this.aliasChecks.pipe(
      debounceTime(500),
      switchMap(({ alias, scope, revision }) => from(this.account.checkAliasAvailable(alias)).pipe(
        map((available) => ({ alias, scope, revision, available, failed: false })),
        catchError(() => of({ alias, scope, revision, available: false, failed: true })),
      )),
    ).subscribe(({ alias, scope, revision, available, failed }) => {
      if (!this.isCurrent(scope) || revision !== this.aliasRevision || alias !== this.normalizeAlias(this.alias) || alias === this.originalAlias) {
        return;
      }
      this.aliasStatus = failed
        ? 'error'
        : available ? 'available' : 'taken';
    });
  }

  private async ensureShareQr(): Promise<void> {
    if (this.shareQrDataUrl) {
      return;
    }
    this.shareBusy = true;
    const scope = this.currentScope();
    const link = this.shareUrl();
    try {
      const QRCode = await import('qrcode');
      const qr = await QRCode.toDataURL(link, {
        margin: 1,
        width: 280,
        color: {
          dark: '#03100d',
          light: '#ffffff',
        },
      });
      if (this.isCurrent(scope) && link === this.shareUrl()) this.shareQrDataUrl = qr;
    } finally {
      this.shareBusy = false;
    }
  }

  private initializeTheme(): void {
    this.lightTheme = this.appSettings.resolvedLightTheme();
  }

  private contactAliasFromQr(text: string): string | null {
    const value = text.trim();
    if (!value) {
      return null;
    }
    try {
      const url = new URL(value);
      const alias = url.searchParams.get('alias') || '';
      return this.normalizeContactAlias(alias);
    } catch {
      return this.normalizeContactAlias(value);
    }
  }

  private normalizeContactAlias(value: string): string | null {
    const alias = value.trim().replace(/^@/, '');
    return /^[a-zA-Z0-9_.-]{3,32}$/.test(alias) ? alias.toLowerCase() : null;
  }

  private normalizeAlias(value: string): string {
    return value.trim().replace(/^@+/, '').toLowerCase();
  }

  private readProfileDraft(): ProfileDraft {
    return { alias: this.normalizeAlias(this.alias), displayName: this.displayName, bio: this.bio, profilePhotoDataUrl: this.profilePhotoDataUrl, isDiscoverable: this.isDiscoverable, allowStoryReposts: this.allowStoryReposts };
  }

  private currentScope(): string {
    const session = this.auth.session();
    return session?.user.id ? `${session.user.id}:${session.device?.id ?? ''}` : '';
  }

  private isCurrent(scope: string): boolean { return this.active && !!scope && scope === this.currentScope(); }

  private async disposeScanner(scanner: import('html5-qrcode').Html5Qrcode): Promise<void> {
    await scanner.stop().catch(() => undefined);
    try { scanner.clear(); } catch { /* Already cleared while a permission prompt was open. */ }
  }

  private normalizeVisibility(value: unknown): NivraVisibility {
    return value === 'everyone' || value === 'nobody' ? value : 'contacts';
  }

  async refreshStorageEstimate(): Promise<void> {
    try {
      const estimate = await navigator.storage?.estimate?.();
      this.storageUsageBytes = Math.round(estimate?.usage ?? 0);
      this.storageQuotaBytes = Math.round(estimate?.quota ?? 0);
    } catch {
      this.storageUsageBytes = 0;
      this.storageQuotaBytes = 0;
    }
  }

  private formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) {
      return '0 B';
    }
    const units = ['B', 'KB', 'MB', 'GB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    return `${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
  }
}
