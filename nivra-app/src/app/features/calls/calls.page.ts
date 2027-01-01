import { TransientNoticeDirective } from '../../shared/transient-notice.directive';
import { CommonModule } from '@angular/common';
import { Component, computed, DestroyRef, effect, inject, NgZone, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { IonButton, IonContent, IonIcon, IonModal, IonSearchbar, IonToast } from '@ionic/angular/standalone';
import { addIcons } from 'ionicons';
import {
  arrowDownLeftBoxOutline,
  chevronDownOutline,
  arrowUpRightBoxOutline,
  callOutline,
  bluetoothOutline,
  headsetOutline,
  closeCircleOutline,
  closeOutline,
  desktopOutline,
  ellipsisHorizontalOutline,
  enterOutline,
  gameControllerOutline,
  lockClosedOutline,
  micOffOutline,
  micOutline,
  peopleOutline,
  personAddOutline,
  phonePortraitOutline,
  refreshOutline,
  searchOutline,
  swapHorizontalOutline,
  videocamOffOutline,
  videocamOutline,
  volumeHighOutline,
  volumeMuteOutline,
} from 'ionicons/icons';
import { CallSession, Contact, Conversation, Participant, UserSummary } from '../../core/models/nivra.models';
import { AuthService } from '../../core/services/auth.service';
import { CallsService } from '../../core/services/calls.service';
import { CALL_CAMERA_FAILURE_MESSAGES } from '../../core/services/call-media-capture';
import { type CallAudioRouteKind } from '../../core/services/call-audio-output.service';
import { ChatService } from '../../core/services/chat.service';
import { TranslatePipe } from '../../core/pipes/translate.pipe';
import { LocalizedDatePipe } from '../../core/pipes/localized-date.pipe';
import { TranslateService } from '../../core/services/translate.service';
import { MediaStreamDirective } from '../../shared/media-stream.directive';
import { CallElapsedComponent } from './call-elapsed.component';
import { CallGamePanelComponent } from '../../shared/call-game-panel.component';
import { CallTranslationPanelComponent } from '../../shared/call-translation-panel.component';

type CallIdentityProfile = {
  userId?: string | null;
  id?: string | null;
  alias?: string | null;
  displayName?: string | null;
  phone?: string | null;
  profilePhotoDataUrl?: string | null;
};

type RemoteEntry = [string, MediaStream];

interface VideoTile {
  id: string;
  stream: MediaStream;
  local: boolean;
}

@Component({
  selector: 'app-calls',
  standalone: true,
  imports: [CallElapsedComponent, RouterLink, TransientNoticeDirective, LocalizedDatePipe, CommonModule, FormsModule, TranslatePipe, IonButton, IonContent, IonIcon, IonModal, IonSearchbar, IonToast, MediaStreamDirective, CallGamePanelComponent, CallTranslationPanelComponent],
  templateUrl: './calls.page.html',
  styleUrls: ['./calls.page.scss', './call-controls.scss'],
})
export class CallsPage {
  readonly calls = inject(CallsService);
  readonly chat = inject(ChatService);
  private readonly translate = inject(TranslateService);
  private readonly auth = inject(AuthService);
  private readonly zone = inject(NgZone);
  private readonly destroyRef = inject(DestroyRef);
  pageActive = true;
  private actionRevision = 0;
  private inviteCallId: string | null = null;
  private controlsFocused = false;
  private micRequest: symbol | null = null;
  get micBusy(): boolean { return this.micRequest !== null; }
  private observedCallScope = '';
  readonly historyFilter = signal<'all' | 'missed' | 'video'>('all');
  readonly historyLimit = signal(40);
  private readonly searchQuery = signal('');
  private readonly sortedContacts = computed(() => this.buildAgendaContacts());
  private readonly currentParticipants = computed(() => {
    const call = this.calls.activeCall();
    // Media and membership updates can arrive before the refreshed call roster.
    return new Set([
      this.auth.session()?.user.id, call?.initiatorUserId,
      ...(call?.participantUserIds ?? []), ...(call?.joinedParticipantIds ?? []),
      ...Object.keys(call?.participantSessions ?? {}),
      ...this.calls.remoteEntries().map(([id]) => this.baseParticipantId(id)),
    ]);
  });
  readonly connectedCount = computed(() => {
    const call = this.calls.activeCall();
    const people = new Set([this.localParticipantId(), ...(call?.joinedParticipantIds ?? [])]);
    for (const [id] of this.calls.remoteEntries()) {
      const person = this.baseParticipantId(id);
      if (person) people.add(person);
    }
    return people.size;
  });
  readonly callInviteContacts = computed(() => {
    const participants = this.currentParticipants();
    return this.sortedContacts().filter(contact => !participants.has(contact.userId));
  });
  private readonly needsCallAttention = computed(() =>
    this.calls.phase() !== 'connected' || !!this.calls.error() || this.calls.audioPlaybackBlocked() ||
    this.calls.mediaUpgradeRequested() || this.calls.mediaUpgradeAwaitingPeer() || this.calls.games.panelOpen()
  );
  private readonly profiles = computed(() => {
    const profiles = new Map<string, CallIdentityProfile>();
    for (const conversation of this.chat.conversations()) {
      for (const participant of conversation.participants) {
        if (!profiles.has(participant.userId)) profiles.set(participant.userId, participant);
      }
    }
    for (const contact of this.chat.contacts()) profiles.set(contact.userId, contact);
    const user = this.auth.session()?.user;
    if (user) profiles.set(user.id, user);
    return profiles;
  });
  readonly filteredHistory = computed(() => {
    const query = this.normalize(this.searchQuery());
    const filter = this.historyFilter();
    return this.calls.history().filter(call =>
      (filter !== 'missed' || String(call.status).toLowerCase() === 'missed') &&
      (filter !== 'video' || call.type === 'Video') &&
      (!query || this.normalize(this.historyTitle(call)).includes(query))
    ).sort((a, b) => (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0));
  });
  readonly visibleHistory = computed(() => this.filteredHistory().slice(0, this.historyLimit()));
  inviteModalOpen = false;
  exitModalOpen = false;
  audioRoutesOpen = false;
  callActionsOpen = false;
  private actionAfterDismiss: { account: string; callId: string; run: () => void } | null = null;
  private audioRouteCallId: string | null = null;
  callExitBusy = false;
  private exitRevision = 0;
  private exitCallId: string | null = null;
  get callQuery(): string { return this.searchQuery(); }
  set callQuery(value: string) { this.searchQuery.set(value); this.historyLimit.set(40); }
  callBusyId = '';
  videoSwapped = false;
  pinnedParticipantId: string | null = null;
  controlsVisible = true;
  private controlsHideTimer: number | null = null;
  private readonly videoTrackRevision = signal(0);

  constructor() {
    addIcons({
      arrowDownLeftBoxOutline,
      chevronDownOutline,
      arrowUpRightBoxOutline,
      callOutline,
      bluetoothOutline,
      headsetOutline,
      closeCircleOutline,
      closeOutline,
      desktopOutline,
      ellipsisHorizontalOutline,
      enterOutline,
      gameControllerOutline,
      lockClosedOutline,
      micOffOutline,
      micOutline,
      peopleOutline,
      personAddOutline,
      phonePortraitOutline,
      refreshOutline,
      searchOutline,
      swapHorizontalOutline,
      videocamOffOutline,
      videocamOutline,
      volumeHighOutline,
      volumeMuteOutline,
    });

    effect(() => {
      const screenShareId = this.calls.activeScreenShareStreamId();
      untracked(() => {
        if (screenShareId && this.calls.activeCall()?.type === 'Video') {
          this.pinnedParticipantId = screenShareId;
          this.revealCallChrome();
          return;
        }
        if (!screenShareId && this.isScreenShareTileId(this.pinnedParticipantId)) {
          this.pinnedParticipantId = null;
          this.revealCallChrome();
        }
      });
    });

    // Track readiness changes on the same MediaStream object. Refresh the tile when
    // the browser starts (or stops) receiving frames, without polling the camera.
    effect((onCleanup) => {
      const streams = [this.calls.localStream(), ...this.calls.remoteEntries().map((entry) => entry[1])]
        .filter((stream): stream is MediaStream => Boolean(stream));
      const listeners: Array<() => void> = [];
      const observed = new Set<MediaStreamTrack>();
      const refresh = () => this.videoTrackRevision.update((revision) => revision + 1);
      const observeTracks = (stream: MediaStream) => {
        for (const track of stream.getVideoTracks()) {
          if (observed.has(track)) continue;
          observed.add(track);
          for (const eventName of ['mute', 'unmute', 'ended']) {
            track.addEventListener(eventName, refresh);
            listeners.push(() => track.removeEventListener(eventName, refresh));
          }
        }
      };
      for (const stream of streams) {
        observeTracks(stream);
        const onTrackChange = () => {
          observeTracks(stream);
          refresh();
        };
        stream.addEventListener('addtrack', onTrackChange);
        stream.addEventListener('removetrack', onTrackChange);
        listeners.push(() => stream.removeEventListener('addtrack', onTrackChange));
        listeners.push(() => stream.removeEventListener('removetrack', onTrackChange));
      }
      onCleanup(() => listeners.forEach((remove) => remove()));
    });

    effect(() => {
      const failed = this.calls.phase() === 'failed';
      const needsAttention = this.needsCallAttention();
      untracked(() => {
        if (failed) this.closeInviteModal();
        // A connection loss can happen after the inactivity timer already ran.
        if (needsAttention) this.revealCallChrome();
        else this.armControlsAutoHide();
      });
    });
    effect(() => {
      const callId = this.calls.activeCall()?.id ?? null;
      const callScope = JSON.stringify([this.accountScope(), callId]);
      if (callScope === this.observedCallScope) return;
      this.observedCallScope = callScope;
      untracked(() => {
        this.actionRevision++;
        this.micRequest = null;
        this.callBusyId = '';
        this.closeInviteModal();
        this.closeCallActions();
        this.actionAfterDismiss = null;
        this.videoSwapped = false;
        this.pinnedParticipantId = this.calls.activeCall()?.type === 'Video' ? this.calls.activeScreenShareStreamId() : null;
        this.callQuery = '';
        this.historyFilter.set('all');
        this.exitRevision++;
        this.callExitBusy = false;
        this.closeExitModal();
        if (this.audioRoutesOpen && callId !== this.audioRouteCallId) this.closeAudioRoutes();
        this.revealCallChrome();
      });
    });
    this.destroyRef.onDestroy(() => {
      this.pageActive = false;
      this.actionRevision++;
      this.clearControlsAutoHide();
    });
  }

  ionViewWillEnter(): void {
    this.pageActive = true;
    this.calls.clearInactiveCallUi();
    if (!this.calls.activeCall()) {
      this.resetIdleUi(false);
    }
    this.revealCallChrome();
  }

  ionViewWillLeave(): void {
    this.pageActive = false;
    this.actionRevision++;
    this.callBusyId = '';
    this.controlsFocused = false;
    this.closeInviteModal();
    this.closeCallActions();
    this.actionAfterDismiss = null;
    this.calls.clearInactiveCallUi();
    this.clearControlsAutoHide();
    this.closeAudioRoutes();
    if (!this.calls.activeCall()) {
      this.resetIdleUi(true);
    }
  }

  async toggleMicrophone(): Promise<void> {
    if (this.micBusy || !this.pageActive || !this.calls.activeCall() || !this.canControlLocalMedia()) return;
    const request = Symbol();
    this.micRequest = request;
    this.revealCallChrome();
    try {
      await this.calls.toggleMute();
    } finally {
      if (this.micRequest === request) this.micRequest = null;
    }
  }

  microphoneMuted(userId: string): boolean {
    const id = this.baseParticipantId(userId);
    return this.isLocalParticipant(id) ? this.calls.muted() : !!id && this.calls.remoteStates()[id]?.['muted'] === true;
  }

  async toggleSpeakerRoute(): Promise<void> {
    if (!await this.calls.audioOutput.toggleSpeakerRoute()) await this.openAudioRoutes();
    else await this.calls.resumeAudioPlayback();
  }

  isSpeakerOutput(): boolean {
    return this.calls.audioOutput.availableRoutes().some(route => route.id === this.calls.audioOutput.selectedRouteId() && route.kind === 'speaker');
  }

  async openAudioRoutes(): Promise<void> {
    const callId = this.calls.activeCall()?.id;
    if (!callId) return;
    this.audioRouteCallId = callId;
    this.audioRoutesOpen = true;
    this.revealCallChrome();
    await this.calls.audioOutput.refreshRoutes();
  }

  closeAudioRoutes(): void {
    this.audioRoutesOpen = false;
    this.audioRouteCallId = null;
  }

  openCallActions(): void {
    if (!this.calls.activeCall()) return;
    this.callActionsOpen = true;
    this.revealCallChrome();
  }

  closeCallActions(): void {
    this.callActionsOpen = false;
  }

  showTranslationFromActions(panel: CallTranslationPanelComponent): void {
    this.queueCallAction(() => { panel.open = true; });
  }

  showInviteFromActions(): void {
    this.queueCallAction(() => this.openInviteModal());
  }

  private queueCallAction(run: () => void): void {
    const callId = this.calls.activeCall()?.id;
    if (!this.callActionsOpen || !callId) return;
    this.actionAfterDismiss = { account: this.accountScope(), callId, run };
    this.closeCallActions();
  }

  onCallActionsDismiss(): void {
    this.closeCallActions();
    const pending = this.actionAfterDismiss;
    this.actionAfterDismiss = null;
    if (pending && this.pageActive && pending.account === this.accountScope()
      && pending.callId === this.calls.activeCall()?.id) pending.run();
  }

  async selectAudioRoute(routeId: string): Promise<void> {
    const callId = this.audioRouteCallId;
    if (!callId || callId !== this.calls.activeCall()?.id) return;
    await this.calls.audioOutput.selectRoute(routeId);
  }

  audioRouteIcon(kind?: CallAudioRouteKind): string {
    const selected = kind || this.calls.audioOutput.availableRoutes().find(route => route.id === this.calls.audioOutput.selectedRouteId())?.kind;
    return selected === 'bluetooth' ? 'bluetooth-outline' : selected === 'wired' || selected === 'usb' ? 'headset-outline'
      : selected === 'earpiece' ? 'call-outline' : 'volume-high-outline';
  }

  async startSelected(type: 'Voice' | 'Video'): Promise<void> {
    const conversation = this.chat.selectedConversation();
    if (!conversation) {
      return;
    }
    this.videoSwapped = false;
    this.pinnedParticipantId = null;
    this.revealCallChrome();
    const currentUserId = this.auth.session()?.user.id;
    const participantUserIds = conversation.participants
      .filter((participant) => !participant.removedAt && participant.userId !== currentUserId)
      .map((participant) => participant.userId);
    await this.calls.start(type, conversation.id, participantUserIds);
  }

  async startContactCall(contact: Contact, type: 'Voice' | 'Video'): Promise<void> {
    if (this.callBusyId || this.calls.activeCall() || !this.pageActive || !this.auth.session() || contact.userId === this.auth.session()?.user.id) {
      return;
    }
    this.videoSwapped = false;
    this.pinnedParticipantId = null;
    this.revealCallChrome();
    this.callBusyId = `${type}:${contact.userId}`;
    const scope = this.accountScope();
    const revision = ++this.actionRevision;
    const isCurrent = () => this.pageActive && revision === this.actionRevision && this.accountScope() === scope;
    try {
      const conversation = await this.chat.createDirectConversation(this.contactAsPerson(contact));
      if (!isCurrent() || this.calls.activeCall()) return;
      await this.calls.start(type, conversation.id, [contact.userId]);
    } catch {
      if (isCurrent()) this.calls.error.set(this.tr('CALLS.START_ERROR', 'No se pudo iniciar la llamada. Inténtalo de nuevo.'));
    } finally {
      if (isCurrent()) this.callBusyId = '';
    }
  }

  async accept(): Promise<void> {
    this.videoSwapped = false;
    this.pinnedParticipantId = null;
    this.revealCallChrome();
    await this.calls.accept();
    this.revealCallChrome();
  }

  async decline(): Promise<void> {
    this.videoSwapped = false;
    this.pinnedParticipantId = null;
    this.revealCallChrome();
    await this.calls.decline();
  }

  async endActive(): Promise<void> {
    const call = this.calls.activeCall();
    if (!call || this.callExitBusy || !this.pageActive) return;
    this.videoSwapped = false;
    this.pinnedParticipantId = null;
    this.revealCallChrome();
    if (this.calls.isGroupCall(call) && this.calls.canEndGroupForEveryone()) {
      this.exitCallId = call.id;
      this.exitModalOpen = true;
      return;
    }
    await this.runExitAction(() => this.calls.end(call.id));
  }

  closeExitModal(): void {
    if (this.callExitBusy) return;
    this.exitModalOpen = false;
    this.exitCallId = null;
  }

  async leaveActive(): Promise<void> {
    const callId = this.exitCallId;
    if (!this.exitModalOpen || !callId || this.calls.activeCall()?.id !== callId) return;
    await this.runExitAction(() => this.calls.end(callId));
  }

  async endForEveryone(): Promise<void> {
    if (!this.exitModalOpen || !this.exitCallId || this.calls.activeCall()?.id !== this.exitCallId || !this.calls.canEndGroupForEveryone()) return;
    await this.runExitAction(() => this.calls.endGroupForEveryone());
  }

  private async runExitAction(run: () => Promise<void>): Promise<void> {
    if (this.callExitBusy || !this.pageActive) return;
    const revision = ++this.exitRevision;
    this.callExitBusy = true;
    try { await run(); }
    finally {
      if (revision === this.exitRevision) {
        this.callExitBusy = false;
        this.closeExitModal();
      }
    }
  }

  async toggleScreenShare(): Promise<void> {
    this.revealCallChrome();
    await this.calls.toggleScreenShare();
  }

  async enableVideo(): Promise<void> {
    this.revealCallChrome();
    await this.calls.enableVideo();
  }

  async acceptVideoUpgrade(): Promise<void> {
    this.revealCallChrome();
    await this.calls.acceptVideoUpgrade();
  }

  declineVideoUpgrade(): void {
    this.calls.declineVideoUpgrade();
    this.revealCallChrome();
  }

  callErrorText(): string {
    const error = this.calls.error();
    if (error === 'No se pudo finalizar la sala. Inténtalo otra vez.') return this.tr('CALLS.END_ROOM_ERROR', error);
    const camera = Object.values(CALL_CAMERA_FAILURE_MESSAGES).find(item => item.fallback === error);
    return camera ? this.tr(camera.key, camera.fallback) : error;
  }

  canRetryCamera(): boolean {
    return this.calls.activeCall()?.type === 'Video' && this.calls.phase() === 'connected' &&
      this.calls.cameraOff() && !this.calls.mediaUpgradeRequested() &&
      Object.values(CALL_CAMERA_FAILURE_MESSAGES).some(item => item.fallback === this.calls.error());
  }

  async retryCamera(): Promise<void> {
    if (!this.canRetryCamera()) return;
    this.revealCallChrome();
    await this.calls.toggleCamera();
    this.revealCallChrome();
  }

  async rejoin(callId: string): Promise<void> {
    this.videoSwapped = false;
    this.pinnedParticipantId = null;
    this.revealCallChrome();
    await this.calls.rejoin(callId);
  }

  canRejoin(call: CallSession): boolean {
    return !this.calls.activeCall() && Boolean(call.id) && !call.endedAt && String(call.status).toLowerCase() === 'active';
  }

  openInviteModal(): void {
    if (!this.calls.activeCall() || this.calls.phase() !== 'connected') return;
    this.inviteCallId = this.calls.activeCall()!.id;
    this.inviteModalOpen = true;
    this.revealCallChrome();
  }

  closeInviteModal(): void {
    this.inviteModalOpen = false;
    this.inviteCallId = null;
  }

  async inviteToCall(contact: Contact): Promise<void> {
    if (!this.pageActive || this.callBusyId || !this.inviteModalOpen || this.inviteCallId !== this.calls.activeCall()?.id ||
        this.calls.phase() !== 'connected' || !contact.userId || this.currentParticipants().has(contact.userId)) {
      return;
    }
    this.callBusyId = `invite:${contact.userId}`;
    const callId = this.inviteCallId;
    const scope = this.accountScope();
    const revision = ++this.actionRevision;
    const isCurrent = () => this.pageActive && revision === this.actionRevision && scope === this.accountScope() && callId === this.calls.activeCall()?.id;
    try {
      await this.calls.inviteToCall(contact.userId);
      if (isCurrent()) this.closeInviteModal();
    } catch {
      // Keep an existing sheet open for retry; never reopen a sheet the user dismissed.
    } finally {
      if (isCurrent()) this.callBusyId = '';
    }
  }

  contactLabel(contact: Contact): string {
    return this.profileLabel(contact) || this.tr('COMMON.CONTACT', 'Contacto');
  }

  contactSubLabel(contact: Contact): string {
    const label = this.contactLabel(contact);
    const phone = this.formatPhone(contact.phone);
    const alias = contact.alias ? `@${contact.alias}` : '';
    if (phone && label !== phone) {
      return phone;
    }
    if (alias && label !== contact.alias) {
      return alias;
    }
    return contact.bio || this.tr('CALLS.ENCRYPTED_CONTACT', 'Contacto cifrado');
  }

  contactInitials(contact: Contact): string {
    return this.initials(this.contactLabel(contact));
  }

  contactPhoto(contact: Contact): string {
    return contact.profilePhotoDataUrl || '';
  }

  filteredCallContacts(): Contact[] {
    const query = this.normalize(this.callQuery);
    return this.sortedContacts()
      .filter((contact) => !query || this.matchesContact(contact, query))
      .slice(0, 80);
  }

  uiPhase(): string {
    if (!this.calls.activeCall()) return this.tr('CALLS.READY', 'Lista para llamar');
    if (this.calls.phase() === 'failed') return this.tr('CALLS.DISCONNECTED', 'Sin conexión');
    if (this.calls.optimizingConnection?.()) return this.tr('CALLS.OPTIMIZING_CONNECTION', 'Optimizando conexión…');
    if (this.isReconnecting()) return this.tr('CALLS.RECONNECTING', 'Reconectando…');
    if (this.calls.phase() === 'connecting') return this.tr('SHELL.CONNECTING', 'Conectando');
    if (this.calls.mediaUpgradeRequested()) return this.tr('CALLS.VIDEO_REQUEST', 'Invitación a video');
    if (this.calls.mediaUpgradeAwaitingPeer()) return this.tr('CALLS.VIDEO_WAITING', 'Esperando video');
    if (this.calls.phase() === 'connected') return this.tr('CALLS.IN_CALL', 'En llamada');
    return this.calls.callStatusLabel(this.calls.activeCall());
  }

  isReconnecting(): boolean {
    return this.calls.phase() === 'connecting' && Boolean(this.calls.reconnecting?.());
  }

  showCallMedia(call: CallSession): boolean {
    return this.calls.phase() === 'connected'
      ? Boolean(this.calls.remoteEntries().length || (call.type === 'Video' && this.calls.localStream()))
      : this.isReconnecting() && this.calls.remoteEntries().length > 0;
  }

  isCallMode(): boolean {
    const phase = this.calls.phase();
    return Boolean(this.calls.activeCall() && ['calling', 'ringing', 'connecting', 'connected', 'failed'].includes(phase));
  }

  selectedTitle(): string {
    const conversation = this.chat.selectedConversation();
    return conversation ? this.chat.conversationTitle(conversation) : this.tr('CALLS.SELECT_CHAT', 'Selecciona un chat');
  }

  historyTitle(call: CallSession): string {
    const conversation = this.conversationForCall(call);
    if (conversation) {
      return this.chat.conversationTitle(conversation);
    }
    const primaryUserId = this.primaryHistoryUserId(call);
    if (primaryUserId) {
      return this.participantLabel(primaryUserId);
    }
    return call.type === 'Video' ? this.tr('CALLS.VIDEO_CALL', 'Videollamada') : this.tr('CALLS.CALL', 'Llamada');
  }

  historyPhoto(call: CallSession): string {
    const conversation = this.conversationForCall(call);
    if (conversation) {
      return this.chat.conversationPhoto(conversation);
    }
    return this.participantPhoto(this.primaryHistoryUserId(call));
  }

  historyInitials(call: CallSession): string {
    return this.initials(this.historyTitle(call));
  }

  historySubtitle(call: CallSession): string {
    const kind = call.type === 'Video' ? this.tr('CALLS.VIDEO_CALL', 'Videollamada') : this.tr('CALLS.CALL', 'Llamada');
    if (String(call.status).toLowerCase() === 'missed' && call.initiatorUserId === this.auth.session()?.user.id) return `${kind} · ${this.tr('CALLS.NO_ANSWER', 'Sin respuesta')}`;
    const direction = this.historyDirectionLabel(call).toLowerCase();
    const status = this.historyStatusLabel(call.status).toLowerCase();
    return direction === status ? `${kind} ${status}` : `${kind} ${direction} ${status}`;
  }

  historyStatusLabel(status: string | null | undefined): string {
    const normalized = String(status || '').toLowerCase();
    if (normalized === 'missed') {
      return this.tr('CALLS.STATUS_MISSED', 'perdida');
    }
    if (normalized === 'failed') {
      return this.tr('CALLS.STATUS_FAILED', 'fallida');
    }
    if (normalized === 'rejected') {
      return this.tr('CALLS.STATUS_REJECTED', 'rechazada');
    }
    if (normalized === 'busy') return this.tr('CALLS.BUSY', 'Ocupado');
    if (normalized === 'ringing') {
      return this.tr('CALLS.STATUS_RINGING', 'sonando');
    }
    if (normalized === 'active') {
      return this.tr('CALLS.STATUS_ACTIVE', 'activa');
    }
    return this.tr('CALLS.STATUS_ENDED', 'finalizada');
  }

  historyDirectionLabel(call: CallSession): string {
    if (String(call.status || '').toLowerCase() === 'missed') {
      return this.tr('CALLS.DIRECTION_MISSED', 'perdida');
    }
    return call.initiatorUserId === this.auth.session()?.user.id ? this.tr('CALLS.DIRECTION_OUTGOING', 'saliente') : this.tr('CALLS.DIRECTION_INCOMING', 'entrante');
  }

  historyIcon(call: CallSession): string {
    const status = String(call.status || '').toLowerCase();
    if (status === 'missed' || status === 'failed' || status === 'rejected') {
      return 'close-circle-outline';
    }
    return call.initiatorUserId === this.auth.session()?.user.id ? 'arrow-up-right-box-outline' : 'arrow-down-left-box-outline';
  }

  historyClass(call: CallSession): string {
    const status = String(call.status || '').toLowerCase();
    if (status === 'missed' || status === 'failed' || status === 'rejected') {
      return 'missed';
    }
    return call.initiatorUserId === this.auth.session()?.user.id ? 'outgoing' : 'incoming';
  }

  isCallingContact(contact: Contact, type: 'Voice' | 'Video'): boolean {
    return this.callBusyId === `${type}:${contact.userId}`;
  }

  activeCallTitle(call: CallSession): string {
    const conversation = this.conversationForCall(call);
    if (conversation) {
      return this.chat.conversationTitle(conversation);
    }
    const labels = this.callParticipantIds(call).map((userId) => this.participantLabel(userId)).filter(Boolean);
    if (labels.length) {
      return labels.join(', ');
    }
    return this.calls.callTitle(call);
  }

  activeCallPhoto(call: CallSession): string {
    const conversation = this.conversationForCall(call);
    if (conversation) {
      return this.chat.conversationPhoto(conversation);
    }
    return this.participantPhoto(this.callParticipantIds(call)[0]);
  }

  activeCallInitials(call: CallSession): string {
    return this.initials(this.activeCallTitle(call));
  }

  readonly videoTiles = computed((): VideoTile[] => {
    const tiles: VideoTile[] = [];
    const local = this.calls.localStream();
    if (local) {
      tiles.push({ id: this.localParticipantId(), stream: local, local: true });
    }
    this.calls.remoteEntries().forEach(([id, stream]) => {
      tiles.push({ id, stream, local: false });
    });
    return tiles;
  });

  pinnedVideoTile(): VideoTile | null {
    if (!this.pinnedParticipantId) {
      return null;
    }
    return this.videoTiles().find((tile) => tile.id === this.pinnedParticipantId) ?? null;
  }

  galleryVideoTiles(): VideoTile[] {
    const pinned = this.pinnedVideoTile();
    const tiles = this.videoTiles();
    return pinned ? tiles.filter((tile) => tile.id !== pinned.id) : tiles;
  }

  selectVideoTile(tile: VideoTile): void {
    if (this.calls.activeCall()?.type !== 'Video') {
      return;
    }
    this.pinnedParticipantId = this.pinnedParticipantId === tile.id ? null : tile.id;
    this.videoSwapped = false;
    this.revealCallChrome();
  }

  clearPinnedVideo(): void {
    this.pinnedParticipantId = null;
    this.videoSwapped = false;
    this.revealCallChrome();
  }

  videoGallerySizeClass(): 'one' | 'two' | 'four' | 'many' {
    const count = this.videoTiles().length;
    if (count <= 1) {
      return 'one';
    }
    if (count === 2) {
      return 'two';
    }
    if (count <= 4) {
      return 'four';
    }
    return 'many';
  }

  videoTileLabel(tile: VideoTile): string {
    return this.videoParticipantLabel(tile.id);
  }

  primaryRemoteEntry(): RemoteEntry | null {
    return this.calls.remoteEntries()[0] ?? null;
  }

  extraRemoteEntries(): RemoteEntry[] {
    return this.calls.remoteEntries().slice(1);
  }

  mainVideoStream(): MediaStream | null {
    const remote = this.primaryRemoteEntry()?.[1] ?? null;
    const local = this.calls.localStream();
    return this.videoSwapped ? local : remote;
  }

  mainVideoParticipantId(): string {
    const remoteId = this.primaryRemoteParticipantId();
    return this.videoSwapped ? this.localParticipantId() : remoteId;
  }

  pipVideoStream(): MediaStream | null {
    const remote = this.primaryRemoteEntry()?.[1] ?? null;
    const local = this.calls.localStream();
    return this.videoSwapped ? remote : local;
  }

  pipVideoParticipantId(): string {
    const remoteId = this.primaryRemoteParticipantId();
    return this.videoSwapped ? remoteId : this.localParticipantId();
  }

  videoFallbackStatus(userId: string | null | undefined): string {
    if (this.isReconnecting() && !this.isLocalParticipant(this.baseParticipantId(userId))) {
      return this.tr('CALLS.RECONNECTING', 'Reconectando…');
    }
    if (this.isScreenVideoParticipant(userId)) {
      return this.tr('CALLS.SCREEN_STARTING', 'Conectando la pantalla compartida…');
    }
    if (this.isLocalParticipant(this.baseParticipantId(userId))) {
      return this.calls.cameraOff()
        ? this.tr('CALLS.YOUR_CAMERA_OFF', 'Tu cámara está apagada')
        : this.tr('CALLS.STARTING_CAMERA', 'Activando tu cámara…');
    }
    if (this.calls.mediaUpgradeAwaitingPeer()) {
      return this.tr('CALLS.WAITING_FOR_PEER_CAMERA', 'Esperando que active su cámara…');
    }
    if (this.calls.mediaUpgradeRequested()) {
      return this.tr('CALLS.VIDEO_REQUEST_PENDING', 'Tu contacto te invitó a activar el video');
    }
    if (this.calls.mediaUpgradeNotice()) {
      return this.calls.mediaUpgradeNotice();
    }
    const baseId = this.baseParticipantId(userId);
    if (baseId && this.calls.remoteStates()[baseId]?.['camera'] === 'off') {
      return this.tr('CALLS.PEER_CAMERA_OFF', 'Su cámara está apagada');
    }
    return this.tr('CALLS.PEER_CAMERA_UNAVAILABLE', 'Cámara apagada o conectando…');
  }

  toggleVideoSwap(): void {
    if (this.calls.activeCall()?.type !== 'Video' || !this.primaryRemoteEntry() || !this.calls.localStream()) {
      return;
    }
    this.videoSwapped = !this.videoSwapped;
    this.revealCallChrome();
  }

  revealCallChrome(): void {
    this.controlsVisible = true;
    this.armControlsAutoHide();
  }

  onControlsFocus(focused: boolean): void {
    this.controlsFocused = focused;
    this.revealCallChrome();
  }

  setHistoryFilter(filter: 'all' | 'missed' | 'video'): void {
    this.historyFilter.set(filter);
    this.historyLimit.set(40);
  }

  showMoreHistory(): void { this.historyLimit.update(limit => limit + 40); }

  private accountScope(): string {
    const session = this.auth.session();
    return JSON.stringify([session?.user.id, session?.device?.id, this.auth.sessionGeneration?.() ?? 0]);
  }

  gameUserId(): string { return this.auth.session()?.user.id ?? ''; }

  gameParticipants(): Array<{ userId: string; label: string }> {
    return Object.keys(this.calls.activeCall()?.participantSessions ?? {}).map(userId => ({ userId, label: this.videoParticipantLabel(userId) }));
  }

  toggleGames(): void {
    this.calls.games.panelOpen.update(open => !open);
    this.revealCallChrome();
  }

  videoParticipantLabel(userId: string | null | undefined): string {
    const baseId = this.baseParticipantId(userId);
    const label = this.isLocalParticipant(baseId) ? this.participantLabel(this.auth.session()?.user.id) : this.participantLabel(baseId);
    return this.isScreenVideoParticipant(userId)
      ? `${label} - ${this.tr('CALLS.SCREEN_SHARE', 'Pantalla compartida')}`
      : label;
  }

  videoParticipantPhoto(userId: string | null | undefined): string {
    const baseId = this.baseParticipantId(userId);
    return this.isLocalParticipant(baseId) ? this.participantPhoto(this.auth.session()?.user.id) : this.participantPhoto(baseId);
  }

  videoParticipantInitials(userId: string | null | undefined): string {
    return this.initials(this.videoParticipantLabel(userId));
  }

  videoMuted(userId: string | null | undefined): boolean {
    return this.isLocalParticipant(this.baseParticipantId(userId)) || !this.calls.speaker();
  }

  audioMuted(userId: string | null | undefined): boolean {
    return this.isLocalParticipant(this.baseParticipantId(userId)) || !this.calls.speaker();
  }

  hasVideoTrack(stream: MediaStream | null | undefined): boolean {
    this.videoTrackRevision();
    return Boolean(stream?.getVideoTracks().some((track) => track.readyState === 'live' && track.enabled && !track.muted));
  }

  videoParticipantHasVideo(stream: MediaStream | null | undefined, userId: string | null | undefined): boolean {
    if (!this.isScreenVideoParticipant(userId)) {
      const baseId = this.baseParticipantId(userId);
      if (this.isLocalParticipant(baseId) && this.calls.cameraOff()) {
        return false;
      }
      if (baseId && this.calls.remoteStates()[baseId]?.['camera'] === 'off') {
        return false;
      }
    }
    return this.hasVideoTrack(stream);
  }

  hasAudioTrack(stream: MediaStream | null | undefined): boolean {
    return Boolean(stream?.getAudioTracks().length);
  }

  canControlLocalMedia(): boolean {
    const call = this.calls.activeCall();
    return Boolean(this.calls.localStream() || (call && this.calls.isGroupCall(call) && this.calls.phase() === 'connected'));
  }

  private resetIdleUi(clearSearch: boolean): void {
    this.callBusyId = '';
    this.inviteModalOpen = false;
    this.videoSwapped = false;
    this.pinnedParticipantId = null;
    this.controlsVisible = true;
    this.clearControlsAutoHide();
    if (clearSearch) {
      this.callQuery = '';
    }
  }

  private armControlsAutoHide(): void {
    this.clearControlsAutoHide();
    if (!this.canHideControls()) {
      return;
    }
    this.zone.runOutsideAngular(() => {
      this.controlsHideTimer = window.setTimeout(() => {
        this.controlsHideTimer = null;
        if (this.canHideControls()) this.zone.run(() => this.controlsVisible = false);
      }, 5000);
    });
  }

  private canHideControls(): boolean {
    return this.pageActive && this.calls.activeCall()?.type === 'Video' && !this.needsCallAttention() &&
      !this.controlsFocused && !this.inviteModalOpen && !this.audioRoutesOpen && !this.exitModalOpen && !this.callActionsOpen;
  }

  private clearControlsAutoHide(): void {
    if (this.controlsHideTimer !== null) {
      window.clearTimeout(this.controlsHideTimer);
      this.controlsHideTimer = null;
    }
  }

  private buildAgendaContacts(): Contact[] {
    const currentUserId = this.auth.session()?.user.id;
    const contacts = new Map<string, Contact>();
    for (const contact of this.chat.contacts()) {
      if (contact.userId && contact.userId !== currentUserId) {
        contacts.set(contact.userId, contact);
      }
    }
    for (const conversation of this.chat.conversations()) {
      if (String(conversation.type || '').toLowerCase() !== 'direct') {
        continue;
      }
      const participant = conversation.participants.find((item) => item.userId !== currentUserId && !item.removedAt);
      if (participant?.userId && !contacts.has(participant.userId)) {
        contacts.set(participant.userId, this.participantAsContact(participant));
      }
    }
    return [...contacts.values()].sort((left, right) => {
      const favorite = Number(Boolean(right.isFavorite)) - Number(Boolean(left.isFavorite));
      if (favorite) {
        return favorite;
      }
      return this.contactLabel(left).localeCompare(this.contactLabel(right));
    });
  }

  private matchesContact(contact: Contact, query: string): boolean {
    return [
      contact.displayName,
      contact.phone,
      contact.alias,
    ].some((value) => this.normalize(value).includes(query));
  }

  private contactAsPerson(contact: Contact): UserSummary {
    return {
      id: contact.userId,
      alias: contact.alias,
      displayName: contact.displayName,
      phone: contact.phone,
      bio: contact.bio,
      profilePhotoDataUrl: contact.profilePhotoDataUrl,
      isDiscoverable: true,
      allowStoryReposts: true,
      isContact: true,
      isMutualContact: true,
      isFavorite: contact.isFavorite,
      friendshipState: 'contact',
    };
  }

  private participantAsContact(participant: Participant): Contact {
    return {
      userId: participant.userId,
      alias: participant.alias || '',
      displayName: participant.displayName,
      phone: participant.phone,
      bio: null,
      profilePhotoDataUrl: participant.profilePhotoDataUrl,
      nicknameCiphertext: null,
      isFavorite: false,
      isMutualContact: false,
      createdAt: participant.joinedAt || new Date().toISOString(),
    };
  }

  private conversationForCall(call: CallSession): Conversation | null {
    const conversationId = call.conversationId || call.groupId;
    return conversationId ? this.chat.conversations().find((conversation) => conversation.id === conversationId) ?? null : null;
  }

  private callParticipantIds(call: CallSession): string[] {
    const currentUserId = this.auth.session()?.user.id;
    return [...new Set([call.initiatorUserId, ...(call.participantUserIds ?? [])])]
      .filter((userId): userId is string => Boolean(userId && userId !== currentUserId));
  }

  private primaryHistoryUserId(call: CallSession): string | null {
    const currentUserId = this.auth.session()?.user.id;
    const ids = [call.initiatorUserId, ...(call.participantUserIds ?? [])]
      .filter((userId): userId is string => Boolean(userId && userId !== currentUserId));
    return [...new Set(ids)][0] ?? null;
  }

  private participantLabel(userId: string | null | undefined): string {
    const currentUser = this.auth.session()?.user;
    const profile = this.profileForUser(userId);
    const label = this.profileLabel(profile) || this.chat.participantDisplayName(userId, profile);
    if (userId && currentUser?.id === userId) {
      return label && label !== this.tr('COMMON.CONTACT', 'Contacto') ? `${label} (${this.tr('COMMON.YOU', 'Tu')})` : this.tr('COMMON.YOU', 'Tu');
    }
    return label || this.tr('COMMON.CONTACT', 'Contacto');
  }

  private participantPhoto(userId: string | null | undefined): string {
    const profile = this.profileForUser(userId);
    return profile?.profilePhotoDataUrl || this.chat.participantPhoto(userId, profile);
  }

  private profileForUser(userId: string | null | undefined): CallIdentityProfile | null {
    if (!userId) {
      return null;
    }
    return this.profiles().get(userId) ?? null;
  }

  private profileLabel(profile: CallIdentityProfile | null | undefined): string {
    return this.firstText(profile?.displayName, profile?.alias, this.formatPhone(profile?.phone));
  }

  private localParticipantId(): string {
    return this.auth.session()?.user.id || 'local';
  }

  private primaryRemoteParticipantId(): string {
    const call = this.calls.activeCall();
    return this.primaryRemoteEntry()?.[0] || (call ? this.callParticipantIds(call)[0] : '') || '';
  }

  private baseParticipantId(userId: string | null | undefined): string | null | undefined {
    return this.isScreenShareTileId(userId) ? userId?.replace(/:screen$/, '') : userId;
  }

  private isScreenShareTileId(userId: string | null | undefined): boolean {
    return typeof userId === 'string' && userId.endsWith(':screen');
  }

  private isScreenVideoParticipant(userId: string | null | undefined): boolean {
    if (this.isScreenShareTileId(userId)) {
      return true;
    }
    const call = this.calls.activeCall();
    if (!call || this.calls.isGroupCall(call)) {
      return false;
    }
    const baseId = this.baseParticipantId(userId);
    return this.isLocalParticipant(baseId)
      ? this.calls.screenSharing()
      : Boolean(baseId && this.calls.remoteStates()[baseId]?.['screen'] === 'on');
  }

  private isLocalParticipant(userId: string | null | undefined): boolean {
    const currentUserId = this.auth.session()?.user.id;
    return !userId || userId === 'local' || Boolean(currentUserId && userId === currentUserId);
  }

  private initials(value: string | null | undefined): string {
    return (value || 'Nivra')
      .split(/\s|,|-/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase())
      .join('') || 'N';
  }

  private normalize(value: string | null | undefined): string {
    return (value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
  }

  private firstText(...values: Array<string | null | undefined>): string {
    return values.map((value) => (value || '').trim()).find(Boolean) || '';
  }

  private formatPhone(value: string | null | undefined): string {
    const raw = (value || '').trim();
    const digits = raw.replace(/[^\d+]/g, '');
    if (!digits) {
      return '';
    }
    if (digits.startsWith('+') && digits.length > 8) {
      return `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6, 10)}${digits.length > 10 ? ` ${digits.slice(10)}` : ''}`.trim();
    }
    if (/^\d{10}$/.test(digits)) {
      return `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6)}`;
    }
    return raw;
  }

  private tr(key: string, fallback: string): string {
    return this.translate.instant(key, fallback);
  }
}
