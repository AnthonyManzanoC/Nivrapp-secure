import { Component, EventEmitter, Output, computed, inject, signal } from '@angular/core';
import { IonIcon } from '@ionic/angular/standalone';
import { addIcons } from 'ionicons';
import {
  chatbubbleEllipsesOutline, chevronForwardOutline, closeOutline, eyeOffOutline,
  folderOpenOutline, helpCircleOutline, languageOutline, lockClosedOutline,
  notificationsOutline, optionsOutline, personOutline, phonePortraitOutline, qrCodeOutline,
  searchOutline, shareSocialOutline, shieldCheckmarkOutline, sparklesOutline, sunnyOutline, warningOutline,
} from 'ionicons/icons';
import { TranslatePipe } from '../../core/pipes/translate.pipe';
import { TranslateService } from '../../core/services/translate.service';

const SECTION_GROUPS = [
  [
    {
      id: 'account-privacy', icon: 'shield-checkmark-outline', labelKey: 'ACCOUNT.PRIVACY', label: 'Privacidad',
      hintKey: 'ACCOUNT.MENU_PRIVACY', hint: 'Lectura, capturas y reenvíos',
      keywords: 'reenviar panico caducidad mensajes temporales privacy read receipts screenshot forwarding panic',
    },
    {
      id: 'account-lock', icon: 'lock-closed-outline', labelKey: 'ACCOUNT.SAFE_MODE', label: 'Modo Seguro',
      hintKey: 'ACCOUNT.MENU_LOCK', hint: 'Bloqueo con PIN o biometría',
      keywords: 'huella rostro seguridad fingerprint face lock security',
    },
    {
      id: 'account-identity', icon: 'eye-off-outline', labelKey: 'ACCOUNT.IDENTITY_GHOST', label: 'Fantasma',
      hintKey: 'ACCOUNT.MENU_IDENTITY', hint: 'Quién puede encontrarte en Nivra',
      keywords: 'identidad publico visibilidad buscar identity public visibility discovery ghost',
    },
    {
      id: 'account-devices', icon: 'phone-portrait-outline', labelKey: 'ACCOUNT.DEVICES', label: 'Dispositivos',
      hintKey: 'ACCOUNT.MENU_DEVICES', hint: 'Sesiones activas y accesos',
      keywords: 'equipos vinculados sessions linked devices',
    },
    {
      id: 'account-link', icon: 'qr-code-outline', labelKey: 'ACCOUNT.LINK_QR', label: 'Vincular por QR',
      hintKey: 'ACCOUNT.MENU_LINK', hint: 'Autorizar un nuevo dispositivo',
      keywords: 'camara escanear link authorize scan camera qr',
    },
  ],
  [
    {
      id: 'account-chats', icon: 'chatbubble-ellipses-outline', labelKey: 'TABS.CHATS', label: 'Chats',
      hintKey: 'ACCOUNT.MENU_CHATS', hint: 'Fondo, color y tamaño del texto',
      keywords: 'mensajes enter stickers intro animaciones messages wallpaper font size',
    },
    {
      id: 'account-notifications', icon: 'notifications-outline', labelKey: 'ACCOUNT.NOTIFICATIONS', label: 'Notificaciones',
      hintKey: 'ACCOUNT.MENU_NOTIFICATIONS', hint: 'Probar y gestionar los avisos',
      keywords: 'alertas sonido push llamadas notifications sound calls alerts',
    },
    {
      id: 'account-appearance', icon: 'sunny-outline', labelKey: 'ACCOUNT.APPEARANCE', label: 'Apariencia',
      hintKey: 'ACCOUNT.MENU_APPEARANCE', hint: 'Tema e icono de la aplicación',
      keywords: 'oscuro claro launcher color tamaño theme dark light icon font size',
    },
    {
      id: 'account-storage', icon: 'folder-open-outline', labelKey: 'settings.data.title', label: 'Datos y almacenamiento',
      hintKey: 'ACCOUNT.MENU_STORAGE', hint: 'Espacio, descargas y borradores',
      keywords: 'galeria archivos data storage gallery files drafts',
    },
    {
      id: 'account-language', icon: 'language-outline', labelKey: 'settings.language.title', label: 'Idioma',
      hintKey: 'ACCOUNT.MENU_LANGUAGE', hint: 'Elegir el idioma de Nivra',
      keywords: 'traducir traduccion language translate translation',
    },
    {
      id: 'account-behavior', icon: 'options-outline', labelKey: 'settings.behavior.title', label: 'Otros ajustes',
      hintKey: 'ACCOUNT.MENU_BEHAVIOR', hint: 'Notas de voz y pausa de música',
      keywords: 'levantar escuchar hablar pausar audio raise listen speak pause music behavior',
    },
  ],
  [
    {
      id: 'account-plan', icon: 'sparkles-outline', labelKey: 'ACCOUNT.PLAN', label: 'Plan',
      hintKey: 'ACCOUNT.MENU_PLAN', hint: 'Ventajas y límites de tu plan',
      keywords: 'suscripcion premium limits subscription',
    },
    {
      id: 'account-share', icon: 'share-social-outline', labelKey: 'ACCOUNT.SHARE_NIVRA', label: 'Compartir Nivra',
      hintKey: 'ACCOUNT.MENU_SHARE', hint: 'Invitar por enlace o código QR',
      keywords: 'pase share invite pass',
    },
    {
      id: 'account-help', icon: 'help-circle-outline', labelKey: 'settings.diagnostics.title', label: 'Ayuda y depuración',
      hintKey: 'ACCOUNT.MENU_HELP', hint: 'Diagnóstico y restauración de ajustes',
      keywords: 'registros restaurar help diagnostics logs restore',
    },
  ],
  [
    {
      id: 'account-danger', icon: 'warning-outline', labelKey: 'ACCOUNT.DANGER_ZONE', label: 'Zona sensible',
      hintKey: 'ACCOUNT.MENU_DANGER', hint: 'Solicitar el borrado de tu cuenta',
      keywords: 'borrar eliminar desactivar delete deactivate account',
    },
  ],
] as const;

export const ACCOUNT_SECTION_LINKS = SECTION_GROUPS.flat();
export const ACCOUNT_SEARCH_SECTIONS = [
  // The profile is already the first entry on the account page.
  {
    id: 'account-profile', icon: 'person-outline', labelKey: 'ACCOUNT.PROFILE', label: 'Perfil',
    hintKey: 'ACCOUNT.MENU_PROFILE', hint: 'Foto, nombre, alias y recuperación',
    keywords: 'avatar contraseña recuperar name photo password recovery',
  },
  ...ACCOUNT_SECTION_LINKS,
] as const;
export type AccountSectionId = typeof ACCOUNT_SEARCH_SECTIONS[number]['id'];

@Component({
  selector: 'app-account-navigation', standalone: true, imports: [IonIcon, TranslatePipe],
  templateUrl: './account-navigation.component.html',
  styleUrl: './account-navigation.component.scss',
})
export class AccountNavigationComponent {
  private readonly translate = inject(TranslateService);
  readonly query = signal('');
  readonly searching = computed(() => !!this.query().trim());
  readonly results = computed(() => {
    const terms = this.normalize(this.query()).split(/\s+/).filter(Boolean);
    return ACCOUNT_SEARCH_SECTIONS.filter(section => {
      const label = this.translate.instant(section.labelKey, section.label);
      const hint = this.translate.instant(section.hintKey, section.hint);
      const searchable = this.normalize(`${label} ${hint} ${section.label} ${section.hint} ${section.keywords}`);
      return terms.every(term => searchable.includes(term));
    });
  });
  readonly groups = computed(() => this.searching() ? [this.results()] : SECTION_GROUPS);

  @Output() openSection = new EventEmitter<AccountSectionId>();

  constructor() {
    addIcons({
      chatbubbleEllipsesOutline, chevronForwardOutline, closeOutline, eyeOffOutline,
      folderOpenOutline, helpCircleOutline, languageOutline, lockClosedOutline,
      notificationsOutline, optionsOutline, personOutline, phonePortraitOutline, qrCodeOutline,
      searchOutline, shareSocialOutline, shieldCheckmarkOutline, sparklesOutline, sunnyOutline, warningOutline,
    });
  }

  openFirst(event: Event): void {
    event.preventDefault();
    if (this.searching() && this.results().length) this.openSection.emit(this.results()[0].id);
  }

  private normalize(value: string): string {
    return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase().trim();
  }
}
