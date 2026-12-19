import { TransientNoticeDirective } from '../../shared/transient-notice.directive';
import { CommonModule } from '@angular/common';
import { Component, HostListener, Injector, EffectRef, ElementRef, NgZone, OnDestroy, ViewChild, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { PrivateChatLockService } from '../../core/services/private-chat-lock.service';
import { NavigationEnd, Router, RouterOutlet } from '@angular/router';
import {
  ActionSheetController,
  type BackButtonEvent,
  IonAvatar,
  IonButton,
  IonContent,
  IonIcon,
  IonInput,
  IonItem,
  IonItemOption,
  IonItemOptions,
  IonItemSliding,
  IonLabel,
  IonList,
  IonModal,
  IonNote,
  IonPopover,
  IonRefresher,
  IonRefresherContent,
  IonSpinner,
} from '@ionic/angular/standalone';
import { addIcons } from 'ionicons';
import { arrowBackOutline, callOutline, videocamOutline, informationCircleOutline, addOutline, archiveOutline, chatbubbleEllipsesOutline, checkmarkOutline, chevronForwardOutline, closeOutline, ellipsisVerticalOutline, fingerPrintOutline, imageOutline, lockClosedOutline, mailOpenOutline, mailUnreadOutline, notificationsOffOutline, notificationsOutline, peopleOutline, personOutline, pinOutline, playCircleOutline, searchOutline, settingsOutline, shareSocialOutline, syncOutline, trashOutline } from 'ionicons/icons';
import { Subscription } from 'rxjs';
import { ChatMessageVm, Contact, Conversation, Story, StoryComment, UserSummary } from '../../core/models/nivra.models';
import { AuthService } from '../../core/services/auth.service';
import { AppSettingsService } from '../../core/services/app-settings.service';
import { ChatFolderFilter, ChatService } from '../../core/services/chat.service';
import { CommunityService } from '../../core/services/community.service';
import { QuickContactCardComponent, QuickContactAction } from '../../shared/quick-contact-card.component';
import { CallsService } from '../../core/services/calls.service';
import { SocialService } from '../../core/services/social.service';
import { TranslatePipe } from '../../core/pipes/translate.pipe';
import { LocalizedDatePipe } from '../../core/pipes/localized-date.pipe';
import { TranslateService } from '../../core/services/translate.service';
import { StoryViewerComponent } from '../story-viewer/story-viewer.component';
import { StoryActivityComponent } from '../story-viewer/story-activity.component';
import { ImageCropperComponent } from '../image-cropper/image-cropper.component';
import { NativeDeviceService } from '../../core/services/native-device.service';
import { LocalHistoryService } from '../../core/services/local-history.service';
import { ChatStoryHighlight, chatStoryRingColor, groupChatStoryHighlights, withOwnChatStoryHighlight } from './chat-story-highlights';
import { StoryComposerComponent } from '../../shared/story-composer/story-composer.component';
import { HistorySyncNoticeComponent } from '../../shared/history-sync-notice.component';
import { HistoryLocalCheckComponent } from '../../shared/history-local-check.component';
import { ChatLoadingComponent } from '../../shared/chat-loading.component';
import { ChatWelcomeComponent } from './chat-welcome.component';
import { ChatPassComponent } from './chat-pass.component';
import { PushService } from '../../core/services/push.service';
import { Capacitor } from '@capacitor/core';
import { HistoryStatusSnoozeService } from '../../core/services/history-status-snooze.service';
import { rankConversationTitles } from './conversation-search';
import { NotificationPermissionPromptComponent } from '../../shared/notification-permission-prompt.component';

type ChatSearchScope = 'all' | 'chats' | 'people';
type ChatMenuAction = 'new-chat' | 'new-group' | 'new-community' | 'new-story' | 'share-pass' | 'refresh' | 'settings' | 'enable-alerts' | 'broadcasts';
type ConversationMenuAction = 'pin' | 'mute' | 'archive' | 'mark-read' | 'mark-unread';
type BulkChatAction = 'pin' | 'archive' | 'delete';

@Component({
  selector: 'app-chats',
  standalone: true,
  imports: [TransientNoticeDirective,
    NotificationPermissionPromptComponent,
    LocalizedDatePipe,
    CommonModule,
    FormsModule,
    RouterOutlet,
    TranslatePipe,
    StoryViewerComponent, StoryActivityComponent,
    StoryComposerComponent,
    HistorySyncNoticeComponent,
    HistoryLocalCheckComponent,
    ChatLoadingComponent,
    ChatWelcomeComponent, QuickContactCardComponent,
    ChatPassComponent,
    ImageCropperComponent,
    IonAvatar,
    IonButton,
    IonContent,
    IonIcon,
    IonInput,
    IonItem,
    IonItemOption,
    IonItemOptions,
    IonItemSliding,
    IonLabel,
    IonList,
    IonModal,
    IonNote,
    IonPopover,
    IonRefresher,
    IonRefresherContent,
    IonSpinner,
  ],
  templateUrl: './chats.page.html',
  styleUrls: ['./chats.page.scss', './chats-premium.scss'],
})
export class ChatsPage implements OnDestroy {
  private readonly injector = inject(Injector);
  readonly privateChats = inject(PrivateChatLockService);
  readonly chat = inject(ChatService);
  private readonly communities = inject(CommunityService);
  readonly communityById = computed(() => new Map(this.communities.items().map(item => [item.id, item])));
  readonly selectedChatIds = signal<ReadonlySet<string>>(new Set());
  readonly selectedChats = computed(() => {
    const ids = this.selectedChatIds();
    return ids.size ? this.chat.conversations().filter(item => ids.has(item.id)) : [];
  });
  readonly selectionActive = computed(() => this.selectedChats().length > 0);
  readonly bulkPin = computed(() => this.selectedChats().some(item => !this.chat.isConversationPinned(item.id)));
  readonly bulkArchive = computed(() => this.selectedChats().some(item => !this.chat.isConversationArchived(item.id)));
  readonly selectedHasGroups = computed(() => this.selectedChats().some(item => this.chat.isGroup(item)));
  readonly canBulkDelete = computed(() => this.selectedChats().length > 0 && this.selectedChats().every(item => this.canDeleteFromList(item)));
  bulkChatBusy = false;
  bulkDeleteOpen = false;
  private rowPress: { pointerId: number; x: number; y: number; timer: number } | null = null;
  private ignoreSelectionReleaseClick = false;
  readonly social = inject(SocialService);
  readonly appSettings = inject(AppSettingsService);
  readonly localHistory = inject(LocalHistoryService);
  readonly visibleStorageError = computed(() => this.localHistory.storageError());
  private readonly translate = inject(TranslateService);
  readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly actionSheetController = inject(ActionSheetController);
  private readonly nativeDevice = inject(NativeDeviceService);
  private readonly push = inject(PushService);
  private readonly historySnooze = inject(HistoryStatusSnoozeService);
  private readonly historyStatusNow = signal(Date.now());
  private readonly historySnoozeEffect: EffectRef;
  private historySnoozeTimer: number | null = null;
  private readonly nativeAndroid = Capacitor.getPlatform() === 'android';
  private readonly storyStripNow = signal(Date.now());
  readonly storyHighlights = computed(() => {
    const currentUser = this.auth.session()?.user;
    if (!currentUser) {
      return [];
    }
    const groups = new Map(this.chat.conversations()
      .filter((conversation) => this.chat.isGroup(conversation))
      .map((conversation) => [conversation.id.toLowerCase(), conversation]));
    return withOwnChatStoryHighlight(groupChatStoryHighlights([...this.social.stories(), ...this.social.worldStories()], currentUser.id, this.storyStripNow()), currentUser.id)
      .filter((highlight) => !highlight.isGroup || groups.has(highlight.targetId))
      .map((highlight) => {
        const group = groups.get(highlight.targetId);
        const storyOwner = highlight.stories[highlight.stories.length - 1]?.owner;
        const owner = highlight.isOwn ? currentUser : this.chat.profileSummary(storyOwner!);
        const title = highlight.isOwn
          ? this.tr('CHATS.MY_STORY', 'Mi historia')
          : highlight.isGroup && group
            ? this.chat.conversationTitle(group)
            : owner.displayName || owner.alias;
        return {
          ...highlight,
          title,
          photo: highlight.isGroup && group ? this.chat.conversationPhoto(group) : owner.profilePhotoDataUrl,
          initials: (highlight.isOwn ? owner.displayName || owner.alias : title).slice(0, 2).toUpperCase(),
          ringColor: chatStoryRingColor(highlight),
        };
      });
  });
  query = '';
  contactsFabExpanded = true;
  private contactsFabTop = 0;
  private contactsFabTimer: number | null = null;
  private readonly feedbackZone = inject(NgZone);
  searchResults: UserSummary[] = [];
  searching = false;
  searchScope: ChatSearchScope = 'all';
  searchError = '';
  startingPersonId = '';
  refreshing = false;
  syncNotice = '';
  historyPanelOpen = false;
  chatMenuOpen = false;
  chatMenuEvent: Event | null = null;
  conversationMenuOpen = false;
  conversationMenuEvent: Event | null = null;
  conversationMenuTarget: Conversation | null = null;
  conversationActionBusy = '';
  conversationActionNotice = '';
  conversationActionError = '';
  private conversationMenuScope = '';
  sharePassOpen = false;
  enablingCallAlerts = false;
  callAlertsNotice = '';
  private pendingMenuAction: { action: ChatMenuAction; scope: string } | null = null;
  recentSearches = this.loadRecent();
  showRecentSearches = false;
  recentCollapsed = true;
  detailActive = /^\/app\/chats\/[^/?#]+/.test(this.router.getCurrentNavigation?.()?.finalUrl?.toString() ?? this.router.url);
  private detailTransition = 0;
  groupModalOpen = false;
  groupName = '';
  groupAvatar: string | null = null;
  groupAvatarCropFile: File | null = null;
  groupBusy = false;
  groupError = '';
  selectedGroupUserIds = new Set<string>();
  selectedFolder: ChatFolderFilter = 'all';
  storyViewerQueue: Story[] = [];
  storyViewerIndex = 0;
  storyViewerProgress = 0;
  storyReply = '';
  reactionsOpen = false;
  statsOpen = false;
  viewerUiHidden = false;
  storyBusyId = '';
  storyError = '';
  storyComposerOpen = false;
  storyPublishNotice = '';
  avatarActionsOpen = false;
  avatarActionsEvent: Event | null = null;
  avatarActionsConversation: Conversation | null = null;
  profilePhotoViewerUrl = '';
  profilePhotoViewerTitle = '';
  readonly storyReactionOptions = ['\u2764\uFE0F', '\u{1F602}', '\u{1F62E}', '\u{1F622}', '\u{1F44F}', '\u{1F525}'];
  private timer: number | null = null;
  private searchSeq = 0;
  private openChatSeq = 0;
  private routeSub?: Subscription;
  private readonly defaultStoryDurationMs = 5000;
  private storyProgressDurationMs = this.defaultStoryDurationMs;
  private storyProgressTimer: number | null = null;
  private storyProgressStartedAt = 0;
  private storyProgressElapsed = 0;
  private storyPaused = false;
  private storyTransitionInFlight = false;
  private pointerStartedAt = 0;
  private pointerStartY = 0;
  private avatarPressTimer: number | null = null;
  private suppressAvatarClickUntil = 0;
  private storyStripTimer: number | null = null;
  private syncNoticeTimer: number | null = null;
  private readonly accountScopeEffect: EffectRef;
  private readonly listLoadingFocusEffect: EffectRef;
  private lastConversationFocus: HTMLElement | null = null;
  private pendingConversationFocus: HTMLElement | null = null;
  private focusIntent = 0;
  private listWasLoading = false;
  private accountScope = this.searchContext();
  private alive = true;
  storyHighlightOpening = '';
  storiesCollapsed = true;
  mobileHeaderCollapsed = false;
  private chatHeaderScrollTop = 0;
  private chatHeaderScrollDirection = 0;
  private chatHeaderScrollTravel = 0;
  private chatHeaderLayoutUntil = 0;
  private chatHeaderViewportHeight = 0;
  private chatHeaderContentHeight = 0;
  readonly storyStripCanBack = signal(false);
  readonly storyStripCanNext = signal(false);
  private storyStripNav?: ElementRef<HTMLElement>;
  private storyStripResize?: ResizeObserver;
  private storyStripMutation?: MutationObserver;
  @ViewChild('storyStripScroller', {read:ElementRef}) private set storyStripRef(ref: ElementRef<HTMLElement> | undefined) {
    this.storyStripResize?.disconnect(); this.storyStripMutation?.disconnect();
    this.storyStripNav = ref;
    if (!ref) return;
    const measure = () => { if (this.alive && this.storyStripNav === ref) this.updateStoryStripEdges(); };
    this.storyStripResize = new ResizeObserver(measure); this.storyStripResize.observe(ref.nativeElement);
    this.storyStripMutation = new MutationObserver(measure); this.storyStripMutation.observe(ref.nativeElement, {childList:true});
    queueMicrotask(measure);
  }
  updateStoryStripEdges(): void {
    const nav = this.storyStripNav?.nativeElement;
    if (!nav) return;
    const offset = Math.abs(nav.scrollLeft);
    this.storyStripCanBack.set(offset > 2);
    this.storyStripCanNext.set(nav.clientWidth > 0 && offset + nav.clientWidth < nav.scrollWidth - 2);
  }
  moveStoryStrip(direction: number): void {
    const nav = this.storyStripNav?.nativeElement;
    if (!nav) return;
    nav.scrollBy({left:direction * (getComputedStyle(nav).direction === 'rtl' ? -1 : 1) * Math.max(96,nav.clientWidth*.8),
      behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});
  }
  private conversationList?: ElementRef<HTMLElement>;
  private nativeStoryTouch: { id: number; x: number; y: number; atTop: boolean; pull: boolean; expanded: boolean; collapse: boolean; reveal: boolean } | null = null;
  private nativeStoryScrollTop = 0;
  private nativeStoryReturnArmed = false;
  private nativeStoryGestureUntil = 0;
  @ViewChild('conversationList', { read: ElementRef }) private set conversationListRef(ref: ElementRef<HTMLElement> | undefined) {
    this.detachNativeStoryGesture();
    this.conversationList = ref;
    if (!ref) return;
    const list = ref.nativeElement;
    list.addEventListener('touchstart', this.onNativeStoryTouchStart, { passive: true, capture: true });
    list.addEventListener('touchmove', this.onNativeStoryTouchMove, { passive: true, capture: true });
    list.addEventListener('touchend', this.onNativeStoryTouchEnd, { passive: true, capture: true });
    list.addEventListener('touchcancel', this.onNativeStoryTouchCancel, { passive: true, capture: true });
  }
  @ViewChild('chatSearchInput') private chatSearchInput?: IonInput;

  constructor() {
    this.historySnoozeEffect = effect(() => {
      const hidden = this.isHistoryStatusSnoozed();
      untracked(() => {
        if (hidden && this.historySnoozeTimer === null) this.historySnoozeTimer = window.setInterval(() => this.historyStatusNow.set(Date.now()), 60_000);
        else if (!hidden && this.historySnoozeTimer !== null) { window.clearInterval(this.historySnoozeTimer); this.historySnoozeTimer = null; }
      });
    });
    this.accountScopeEffect = effect(() => {
      const scope = this.searchContext();
      if (scope !== this.accountScope) {
        this.accountScope = scope;
        this.invalidateSearch();
        this.query = '';
        this.searchScope = 'all';
        this.recentCollapsed = true;
        this.syncNotice = '';
        this.clearSyncNoticeTimer();
        this.refreshing = false;
        this.historyPanelOpen = false;
        this.forgetConversationFocus();
        this.storiesCollapsed = !this.mobileChatHeaderEnabled();
        this.mobileHeaderCollapsed = false;
        this.chatHeaderScrollTop = 0;
        this.chatHeaderScrollTravel = 0;
        this.resetNativeStoryGesture();
        this.showRecentSearches = false;
        this.recentSearches = this.loadRecent();
        this.selectedFolder = 'all';
        this.sharePassOpen = false;
        this.enablingCallAlerts = false;
        this.callAlertsNotice = '';
        this.chatMenuOpen = false;
        this.pendingMenuAction = null;
        this.closeConversationMenu();
        this.resetChatSelection();
        this.bulkChatBusy = false;
        this.conversationActionBusy = '';
        this.conversationActionNotice = '';
        this.conversationActionError = '';
        this.groupModalOpen = false;
        this.groupName = '';
        this.groupAvatar = null;
        this.groupAvatarCropFile = null;
        this.selectedGroupUserIds = new Set<string>();
        this.storyComposerOpen = false;
        this.storyViewerQueue = [];
        this.stopStoryProgress();
      }
    });
    this.listLoadingFocusEffect = effect(() => this.preserveConversationFocus(this.showConversationSkeleton()));
    document.addEventListener('focusin', this.onDocumentFocus, true);
    document.addEventListener('pointerdown', this.onDocumentPointerDown, true);
    document.addEventListener('click', this.onDocumentClick, true);
    document.addEventListener('keydown', this.onDocumentKeydown, true);
    document.addEventListener('visibilitychange', this.onHistoryVisibility);
    addIcons({ arrowBackOutline, callOutline, videocamOutline, informationCircleOutline,
      addOutline,
      archiveOutline,
      chatbubbleEllipsesOutline,
      checkmarkOutline,
      chevronForwardOutline,
      closeOutline,
      ellipsisVerticalOutline,
      fingerPrintOutline,
      imageOutline,
      lockClosedOutline,
      mailOpenOutline,
      mailUnreadOutline,
      notificationsOffOutline,
      notificationsOutline,
      peopleOutline,
      personOutline,
      pinOutline,
      playCircleOutline,
      searchOutline,
      settingsOutline,
      shareSocialOutline,
      syncOutline,
      trashOutline,
    });
    this.routeSub = this.router.events.subscribe((event) => {
      if (event instanceof NavigationEnd) {
        this.syncSelectedConversationFromUrl(event.urlAfterRedirects);
      }
    });
    void this.social.load().catch(() => undefined);
    this.storyStripTimer = window.setInterval(() => this.storyStripNow.set(Date.now()), 30_000);
    this.scheduleContactsFabCollapse();
    queueMicrotask(() => this.syncSelectedConversationFromUrl(this.router.url));
  }

  ngOnDestroy(): void {
    this.cancelConversationPress();
    if (this.contactsFabTimer !== null) window.clearTimeout(this.contactsFabTimer);
    this.storyStripResize?.disconnect(); this.storyStripMutation?.disconnect();
    this.alive = false;
    this.detachNativeStoryGesture();
    this.searchSeq += 1;
    this.accountScopeEffect.destroy();
    this.listLoadingFocusEffect.destroy();
    this.historySnoozeEffect.destroy();
    if (this.historySnoozeTimer !== null) window.clearInterval(this.historySnoozeTimer);
    this.historySnoozeTimer = null;
    document.removeEventListener('visibilitychange', this.onHistoryVisibility);
    document.removeEventListener('focusin', this.onDocumentFocus, true);
    document.removeEventListener('pointerdown', this.onDocumentPointerDown, true);
    document.removeEventListener('click', this.onDocumentClick, true);
    document.removeEventListener('keydown', this.onDocumentKeydown, true);
    this.forgetConversationFocus();
    this.clearSyncNoticeTimer();
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
    }
    this.stopStoryProgress();
    this.cancelAvatarPress();
    if (this.storyStripTimer !== null) {
      window.clearInterval(this.storyStripTimer);
    }
    this.routeSub?.unsubscribe();
  }

  async refresh(): Promise<void> {
    if (this.refreshing) return;
    const scope = this.searchContext();
    this.refreshing = true;
    this.syncNotice = '';
    this.clearSyncNoticeTimer();
    void this.social.load().catch(() => undefined);
    try {
      const localReady = await this.chat.refreshChats();
      if (!this.isCurrentScope(scope)) return;
      // A successful remote refresh never proves that local encrypted storage opened.
      const notice = !localReady || this.localHistory.storageError()
        ? this.tr('HISTORY_LOADING.LOCAL_PENDING', 'Conexión actualizada. El historial local sigue pendiente.')
        : !this.hasHistoryStatus()
          ? this.tr('CHATS.SYNCED', 'Tus chats están al día.')
          : '';
      this.showSyncNotice(notice, scope);
    } catch {
      // Keep the warning visible when either local storage or the remote
      // reload failed.  It contains the action the user can take next.
      if (this.isCurrentScope(scope)) this.showSyncNotice(this.tr('CHATS.SYNC_ERROR', 'No se pudo actualizar. Inténtalo cuando tengas conexión.'), scope);
    } finally {
      if (this.isCurrentScope(scope)) this.refreshing = false;
    }
  }

  conversationIndexLoading(): boolean {
    return this.chat.loading() || this.chat.listUpdating() || this.refreshing || this.localHistory.storageBusy()
      || this.chat.deviceHistory.state() === 'syncing';
  }

  showConversationSkeleton(): boolean {
    return this.refreshing || this.chat.listUpdating()
      || (!this.chat.conversations().length && (this.chat.loading() || this.localHistory.storageBusy()));
  }

  hasHistoryStatus(): boolean {
    return Boolean(this.auth.deviceIdentityError() || this.auth.deviceIdentityNeedsRelink() || this.visibleStorageError()
      || this.chat.syncError() || this.localHistoryStatus() !== 'idle' || this.chat.deviceHistory.state() !== 'idle');
  }

  localHistoryStatus(): 'idle' | 'checking' | 'retryable' | 'unavailable' { return this.chat.localHistoryCheckState?.() ?? 'idle'; }

  showHistoryStatus(): boolean { return this.hasHistoryStatus() && !this.isHistoryStatusSnoozed(); }

  canSnoozeHistoryStatus(): boolean {
    const session = this.auth.session();
    if (!session?.user.id || !session.device?.id || session.device.isTrusted === false || session.device.revokedAt
      || this.auth.deviceIdentityError() || this.auth.deviceIdentityNeedsRelink() || this.visibleStorageError()
      || this.localHistory.storageBusy() || this.chat.syncError() || this.localHistoryStatus() !== 'idle' || this.refreshing) return false;
    const history = this.chat.deviceHistory;
    const fingerprint = history.targetFingerprint?.();
    // Both unavailable and retryable can represent fresh HTTP, storage or
    // key-reading failures. Only approval/partial reminders may be hidden.
    return typeof fingerprint === 'string' && fingerprint.length > 0 && fingerprint.length <= 256
      && history.state() === 'waiting' && ['approval', 'partial'].includes(history.recoveryStatus?.() ?? 'approval');
  }

  isHistoryStatusSnoozed(): boolean {
    if (!this.canSnoozeHistoryStatus()) return false;
    const session = this.auth.session()!;
    return this.historySnooze.isSnoozed(session.user.id, session.device.id, this.chat.deviceHistory.targetFingerprint(), Math.max(this.historyStatusNow(), Date.now()));
  }

  snoozeHistoryStatus(): void {
    if (!this.canSnoozeHistoryStatus()) return;
    const session = this.auth.session()!;
    this.historyStatusNow.set(Date.now());
    this.historySnooze.snooze(session.user.id, session.device.id, this.chat.deviceHistory.targetFingerprint());
  }

  openHistoryPanel(): void { this.historyPanelOpen = true; void this.refresh(); }

  private readonly onHistoryVisibility = (): void => {
    if (document.visibilityState === 'visible') this.historyStatusNow.set(Date.now());
  };

  historyStatusTitle(): string {
    if (this.auth.deviceIdentityNeedsRelink()) return this.tr('HISTORY_DEVICE.RELINK_REQUIRED', 'Vuelve a vincular este equipo');
    if (this.auth.deviceIdentityError()) return this.tr('CHATS.HISTORY_UNAVAILABLE', 'Historial temporalmente no disponible');
    if (this.visibleStorageError()) return this.tr('CHATS.HISTORY_UNAVAILABLE', 'Historial temporalmente no disponible');
    if (this.chat.syncError()) return this.tr('CHATS.SYNC_ERROR', 'No se pudo actualizar. Inténtalo cuando tengas conexión.');
    if (this.localHistoryStatus() === 'checking') return this.tr('HISTORY_LOCAL.CHECKING', 'Revisando tus mensajes guardados');
    if (this.localHistoryStatus() !== 'idle') return this.tr('HISTORY_LOCAL.PENDING', 'Quedan mensajes por comprobar');
    if (this.chat.deviceHistory.usesLocalRecovery?.() && this.chat.deviceHistory.state() !== 'syncing') return this.tr('HISTORY_DEVICE.PHONE_TITLE', 'Tu historial, desde este teléfono');
    if (this.chat.deviceHistory.sourceAvailability?.() === 'local-only' && this.chat.deviceHistory.state() !== 'syncing') return this.tr('HISTORY_DEVICE.ORIGINAL_KEY_NEEDED', 'Parte del historial necesita su llave original');
    return this.chat.deviceHistory.state() === 'syncing'
      ? this.tr('HISTORY_DEVICE.SYNCING', 'Sincronizando tu historial')
      : this.tr('HISTORY_DEVICE.PENDING', 'Historial cifrado pendiente');
  }

  async relinkDevice(): Promise<void> {
    if (!this.auth.deviceIdentityNeedsRelink() || this.refreshing) return;
    const scope = this.searchContext();
    this.historyPanelOpen = false;
    try { await this.auth.relinkDevice(); }
    catch { if (this.isCurrentScope(scope)) this.showSyncNotice(this.tr('CHATS.SYNC_ERROR', 'No se pudo actualizar. Inténtalo cuando tengas conexión.'), scope); }
  }

  async onPullRefresh(event: CustomEvent<{ complete: () => Promise<void> | void }>): Promise<void> {
    try {
      if (this.androidStoryGesturesEnabled()) {
        this.expandStories();
        return;
      }
      await this.refresh();
    } finally {
      await event.detail.complete();
    }
  }

  conversationHistoryPending(conversation: Conversation): boolean {
    const messages = this.chat.messagesByConversation()[conversation.id] ?? [];
    return Boolean(messages[messages.length - 1]?.decryptError);
  }

  conversationPreviewLoading(conversation: Conversation): boolean {
    // Keep every readable preview visible while other conversations recover.
    // Waiting for a device's approval alone must not animate indefinitely.
    return this.conversationHistoryPending(conversation) && this.conversationIndexLoading();
  }

  private showSyncNotice(message: string, scope: string): void {
    this.clearSyncNoticeTimer();
    this.syncNotice = message;
    if (!message) return;
    this.syncNoticeTimer = window.setTimeout(() => {
      this.syncNoticeTimer = null;
      if (this.isCurrentScope(scope)) this.syncNotice = '';
    }, 5_000);
  }

  private clearSyncNoticeTimer(): void {
    if (this.syncNoticeTimer !== null) window.clearTimeout(this.syncNoticeTimer);
    this.syncNoticeTimer = null;
  }

  private belongsToConversationList(node: Node | null): boolean {
    const list = this.conversationList?.nativeElement;
    if (!list || !node) return false;
    while (node) {
      if (list.contains(node)) return true;
      const root: Node = node.getRootNode();
      node = root instanceof ShadowRoot ? root.host : null;
    }
    return false;
  }

  private focusedElement(): HTMLElement | null {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active instanceof HTMLElement ? active : null;
  }

  private readonly onDocumentFocus = (event: FocusEvent): void => {
    const focused = this.focusedElement();
    if (this.belongsToConversationList(focused)) {
      this.lastConversationFocus = focused;
    } else if (event.target !== document.body && event.target !== document.documentElement) {
      this.forgetConversationFocus();
    }
  };

  private readonly onDocumentPointerDown = (event: PointerEvent): void => {
    this.ignoreSelectionReleaseClick = false;
    if (!this.belongsToConversationList(event.target as Node | null)) this.forgetConversationFocus();
  };

  private readonly onDocumentClick = (event: MouseEvent): void => {
    if (!this.ignoreSelectionReleaseClick || (event.detail === 0 && !(event instanceof PointerEvent && event.pointerType))) return;
    // The toolbar can move rows under the finger before the browser emits its click.
    this.ignoreSelectionReleaseClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  private readonly onDocumentKeydown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && this.selectionActive() && !this.bulkDeleteOpen && !this.bulkChatBusy) {
      event.preventDefault();
      this.resetChatSelection();
    }
    if ((this.pendingConversationFocus || this.listWasLoading) && ['Tab', 'Escape'].includes(event.key)) this.forgetConversationFocus();
  };

  private forgetConversationFocus(): void {
    this.lastConversationFocus = null;
    this.pendingConversationFocus = null;
    this.focusIntent += 1;
  }

  private preserveConversationFocus(loading: boolean): void {
    if (loading === this.listWasLoading) return;
    this.listWasLoading = loading;
    if (loading) {
      const active = this.focusedElement();
      // The inert binding may already have moved focus to body. The last
      // focusin still identifies the row, unless the user chose another target.
      if (this.lastConversationFocus?.isConnected
        && (this.belongsToConversationList(active) || !active || active === document.body)) {
        this.pendingConversationFocus = this.lastConversationFocus;
      }
      return;
    }
    const target = this.pendingConversationFocus;
    const intent = this.focusIntent;
    const scope = this.searchContext();
    this.pendingConversationFocus = null;
    if (!target) return;
    queueMicrotask(() => {
      if (!this.isCurrentScope(scope) || intent !== this.focusIntent || !target.isConnected
        || this.showConversationSkeleton() || this.conversationList?.nativeElement.hasAttribute('inert')) return;
      target.focus({ preventScroll: true });
    });
  }

  ionViewDidEnter(): void {
    this.historyStatusNow.set(Date.now());
    this.storyStripNow.set(Date.now());
    void this.social.load().catch(() => undefined);
    void this.refreshRecentProfiles();
  }

  async openShareAccount(): Promise<void> {
    if (this.auth.session()) this.sharePassOpen = true;
  }

  openChatMenu(event: Event): void {
    this.chatMenuEvent = event;
    this.pendingMenuAction = null;
    this.chatMenuOpen = true;
  }

  chooseChatMenuAction(action: ChatMenuAction): void {
    this.pendingMenuAction = { action, scope: this.searchContext() };
    this.chatMenuOpen = false;
  }

  onChatMenuDismiss(): void {
    const pending = this.pendingMenuAction;
    this.chatMenuOpen = false;
    this.chatMenuEvent = null;
    this.pendingMenuAction = null;
    if (!pending || !this.isCurrentScope(pending.scope)) return;
    switch (pending.action) {
      case 'new-chat': this.startNewChat(); break;
      case 'new-group': this.openGroupModal(); break;
      case 'new-community': void this.router.navigate(['/app/communities'], { queryParams: { create: 1, from: 'chats' } }); break;
      case 'broadcasts': void this.router.navigateByUrl('/app/broadcasts'); break;
      case 'new-story': this.openStoryComposer(); break;
      case 'share-pass': void this.openShareAccount(); break;
      case 'refresh': this.openHistoryPanel(); break;
      case 'settings': void this.router.navigateByUrl('/app/account'); break;
      case 'enable-alerts': void this.enableCallAlerts(); break;
    }
  }

  onChatMenuKeydown(event: KeyboardEvent): void {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const menu = event.currentTarget as HTMLElement;
    const buttons = Array.from(menu.querySelectorAll<HTMLButtonElement>('button:not([disabled])'));
    if (!buttons.length) return;
    event.preventDefault();
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : event.key === 'ArrowDown' ? (index + 1) % buttons.length
      : (index - 1 + buttons.length) % buttons.length;
    buttons[next].focus();
  }

  startNewChat(): void {
    void this.router.navigateByUrl('/app/contacts');
  }
  private scheduleContactsFabCollapse(): void {
    if (this.contactsFabTimer !== null) window.clearTimeout(this.contactsFabTimer);
    this.contactsFabTimer = this.feedbackZone.runOutsideAngular(() => window.setTimeout(() => {
      this.contactsFabTimer = null;
      if (this.alive) this.feedbackZone.run(() => this.contactsFabExpanded = false);
    },4500));
  }

  openConversationMenu(conversation: Conversation, event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    if (this.conversationActionBusy) return;
    this.conversationMenuTarget = conversation;
    this.conversationMenuEvent = event;
    this.conversationMenuScope = this.searchContext();
    this.conversationMenuOpen = true;
  }

  closeConversationMenu(): void {
    this.conversationMenuOpen = false;
    this.conversationMenuEvent = null;
    this.conversationMenuTarget = null;
    this.conversationMenuScope = '';
  }

  async chooseConversationAction(action: ConversationMenuAction | 'select'): Promise<void> {
    const conversation = this.conversationMenuTarget;
    const scope = this.conversationMenuScope;
    if (!conversation || !this.isCurrentScope(scope)) {
      this.closeConversationMenu();
      return;
    }
    this.closeConversationMenu();
    if (action === 'select') {
      this.toggleChatSelection(conversation.id);
      return;
    }
    await this.runConversationAction(conversation, action);
  }

  closeSearch(): void {
    this.invalidateSearch();
    this.query = '';
    this.hideRecent();
    this.searchScope = 'all';
    const seq = this.searchSeq;
    void this.chatSearchInput?.getInputElement().then(input => {
      if (this.alive && seq === this.searchSeq && !this.showRecentSearches) input.blur();
    });
  }

  @HostListener('document:ionBackButton', ['$event'])
  onChatBack(event: Event): void {
    if (this.detailActive || !/^\/app\/chats\/?(?:[?#]|$)/.test(this.router.url)) return;
    if (!this.query.trim() && !this.showRecentSearches) return;
    // Ionic overlays keep their higher priority. Close search before routing
    // away or minimizing the Android app at the top of the chat list.
    (event as BackButtonEvent).detail.register(10, () => this.feedbackZone.run(() => this.closeSearch()));
  }

  ionViewWillLeave(): void {
    this.resetChatSelection();
    this.resetNativeStoryGesture();
    this.chatMenuOpen = false;
    this.pendingMenuAction = null;
    this.closeConversationMenu();
    this.closeSearch();
  }

  onSearchFocus(): void {
    this.mobileHeaderCollapsed = false;
    if (!this.query.trim()) {
      this.showRecentSearches = true;
      this.recentCollapsed = false;
      void this.refreshRecentProfiles();
    }
  }

  onSearchChange(value: string | null = this.query): void {
    this.query = value ?? '';
    this.invalidateSearch();
    this.syncNotice = '';
    this.showRecentSearches = !this.query.trim();
    this.recentCollapsed = !this.showRecentSearches;
    if (this.query.trim().length >= 2 && this.searchScope !== 'chats') {
      const scope = this.searchContext();
      const seq = this.searchSeq;
      this.searching = true;
      this.timer = window.setTimeout(() => {
        this.timer = null;
        if (seq === this.searchSeq && this.isCurrentScope(scope)) void this.search();
      }, 280);
    }
  }

  submitSearch(event: Event): void {
    if ((event as KeyboardEvent).isComposing) return;
    event.preventDefault();
    if (this.timer !== null || this.searchError) void this.search();
    void this.chatSearchInput?.getInputElement().then(input => input.blur());
  }

  setSearchScope(scope: ChatSearchScope): void {
    if (this.searchScope === scope) return;
    this.searchScope = scope;
    this.onSearchChange();
  }

  matchingConversations(): Conversation[] {
    if (this.searchScope === 'people') return [];
    const visible = [...this.chat.chatFolderConversations('all'), ...this.chat.chatFolderConversations('archived')];
    if (!this.query.trim()) return this.showRecentSearches && this.searchScope === 'chats' ? visible : [];
    return rankConversationTitles(visible, this.query, conversation => this.chat.conversationTitle(conversation), conversation => {
      if (this.chat.isGroup(conversation) || this.privateChats.isProtected(conversation.id)) return [];
      const person = this.chat.conversationProfile?.(conversation);
      return [person?.alias, person?.alias && '@' + person.alias, person?.nivraNumber];
    });
  }

  async search(): Promise<void> {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    const term = this.query.trim();
    if (term.length < 2 || this.searchScope === 'chats') {
      this.searchResults = [];
      this.searching = false;
      return;
    }
    const seq = ++this.searchSeq;
    const scope = this.searchContext();
    this.searching = true;
    this.searchError = '';
    try {
      const results = await this.chat.searchPeople(term);
      if (seq === this.searchSeq && this.query.trim() === term && this.isCurrentScope(scope)) {
        this.searchResults = results;
      }
    } catch {
      if (seq === this.searchSeq && this.isCurrentScope(scope)) {
        this.searchResults = [];
        this.searchError = this.tr('CHATS.SEARCH_ERROR', 'No se pudo buscar personas. Tus chats siguen disponibles.');
      }
    } finally {
      if (seq === this.searchSeq && this.isCurrentScope(scope)) {
        this.searching = false;
      }
    }
  }

  private invalidateSearch(): void {
    this.searchSeq += 1;
    this.openChatSeq += 1;
    this.startingPersonId = '';
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    this.searchResults = [];
    this.searching = false;
    this.searchError = '';
  }

  private searchContext(): string {
    const session = this.auth.session();
    return JSON.stringify([session?.user.id ?? '', session?.device?.id ?? '', this.auth.sessionGeneration?.() ?? 0]);
  }

  private isCurrentScope(scope: string): boolean {
    return this.alive && this.searchContext() === scope;
  }

  firstConversation(): boolean { return this.chat.conversations().length === 0; }

  showCallAlertsSetup(): boolean {
    return this.nativeAndroid && this.push.permission() !== 'granted' && this.push.permission() !== 'unsupported';
  }

  callAlertsBusy(): boolean { return this.enablingCallAlerts || this.push.registering(); }

  async enableCallAlerts(): Promise<void> {
    if (this.callAlertsBusy() || !this.showCallAlertsSetup()) return;
    const scope = this.searchContext();
    this.enablingCallAlerts = true;
    this.callAlertsNotice = '';
    try {
      if (this.push.permission() === 'denied' || this.push.settingsBlocked?.()) {
        await this.nativeDevice.openNotificationSettings('app');
        return;
      }
      const ready = await this.push.requestPermissionAndRegister();
      if (this.isCurrentScope(scope)) {
        this.callAlertsNotice = ready
          ? this.tr('CHATS.CALL_ALERTS_READY', 'Avisos activados en este teléfono.')
          : this.tr('CHATS.CALL_ALERTS_ERROR', 'No se activaron los avisos. Revisa el permiso de notificaciones en los ajustes del teléfono y vuelve a intentar.');
      }
    } catch {
      if (this.isCurrentScope(scope)) this.callAlertsNotice = this.tr('CHATS.CALL_ALERTS_ERROR', 'No se activaron los avisos. Revisa el permiso de notificaciones en los ajustes del teléfono y vuelve a intentar.');
    } finally {
      if (this.isCurrentScope(scope)) this.enablingCallAlerts = false;
    }
  }

  async openConversation(conversationId: string): Promise<void> {
    const scope = this.searchContext();
    const seq = ++this.openChatSeq;
    this.startingPersonId = '';
    const opened = await this.router.navigate(['/app/chats', conversationId]);
    if (!opened || !this.isCurrentScope(scope) || seq !== this.openChatSeq) return;
    if (this.query.trim() || this.showRecentSearches) this.closeSearch();
    void this.chat.selectConversation(conversationId);
  }

  openCommunities(id?: string): void {
    void this.router.navigate(['/app/communities'], { queryParams: id ? { id, from: 'chats' } : { from: 'chats' } });
  }

  onConversationRowClick(conversation: Conversation, event: MouseEvent): void {
    if (this.selectionActive() || event.shiftKey) {
      this.toggleChatSelection(conversation.id);
      return;
    }
    this.openChatRow(conversation);
  }

  openChatRow(conversation: Conversation): void {
    if (this.communityById().has(conversation.id) && !this.privateChats.isProtected(conversation.id)) {
      this.openCommunities(conversation.id);
    } else {
      void this.openConversation(conversation.id);
    }
  }

  startConversationPress(conversation: Conversation, event: PointerEvent): void {
    if (!event.isPrimary || event.button !== 0) return;
    this.cancelConversationPress();
    if (this.selectionActive() || this.conversationActionBusy || this.showConversationSkeleton() ||
        event.composedPath().some(target => target instanceof HTMLElement && target.matches('.avatar-action, .conversation-more'))) return;
    const scope = this.searchContext();
    const press = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, timer: 0 };
    press.timer = window.setTimeout(() => {
      if (this.rowPress !== press) return;
      this.rowPress = null;
      if (!this.isCurrentScope(scope) || this.showConversationSkeleton() || !this.conversationsForFolder().some(item => item.id === conversation.id)) return;
      this.closeConversationMenu();
      this.cancelAvatarPress();
      this.ignoreSelectionReleaseClick = true;
      this.toggleChatSelection(conversation.id);
    }, 480);
    this.rowPress = press;
  }

  moveConversationPress(event: PointerEvent): void {
    const press = this.rowPress;
    if (press?.pointerId === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) {
      this.cancelConversationPress();
    }
  }

  cancelConversationPress(event?: PointerEvent): void {
    if (!this.rowPress || event && event.pointerId !== this.rowPress.pointerId) return;
    window.clearTimeout(this.rowPress.timer);
    this.rowPress = null;
  }

  onConversationContextMenu(conversation: Conversation, event: MouseEvent): void {
    if (this.selectionActive() || this.rowPress) {
      event.preventDefault();
      return;
    }
    this.openConversationMenu(conversation, event);
  }

  resetChatSelection(): void {
    this.cancelConversationPress();
    this.selectedChatIds.set(new Set());
    this.bulkDeleteOpen = false;
    this.ignoreSelectionReleaseClick = false;
  }

  private toggleChatSelection(id: string): void {
    if (this.bulkChatBusy || this.conversationActionBusy) return;
    const next = new Set(this.selectedChats().map(item => item.id));
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.selectedChatIds.set(next);
    this.resetNativeStoryGesture();
  }

  private canDeleteFromList(conversation: Conversation): boolean {
    if (this.privateChats.isProtected(conversation.id) || this.communityById().has(conversation.id)) return false;
    if (!this.chat.isGroup(conversation)) return true;
    const owner = this.auth.session()?.user.id;
    return !this.communities.loading() && !this.communities.error()
      && !conversation.participants.some(member => member.userId === owner && !member.removedAt && member.role === 'Owner');
  }

  async runBulkChatAction(action: BulkChatAction): Promise<void> {
    if (this.bulkChatBusy || this.conversationActionBusy) return;
    const chats = this.selectedChats();
    if (!chats.length || action === 'delete' && (!this.bulkDeleteOpen || !this.canBulkDelete())) return;
    const scope = this.searchContext();
    const setFlag = action === 'pin' ? this.bulkPin() : this.bulkArchive();
    const detailId = this.detailActive ? this.chat.selectedConversationId() : null;
    const detailUrl = this.router.url;
    const failed = new Set<string>();
    let completed = 0;
    let closedDetail = false;
    this.bulkDeleteOpen = false;
    this.bulkChatBusy = true;
    this.conversationActionNotice = '';
    this.conversationActionError = '';
    try {
      for (const item of chats) {
        if (!this.isCurrentScope(scope)) return;
        const current = this.chat.conversations().find(conversation => conversation.id === item.id);
        if (!current) continue;
        try {
          if (action === 'pin') await this.chat.setConversationPinned(current, setFlag);
          else if (action === 'archive') await this.chat.setConversationArchived(current, setFlag);
          else {
            if (!this.canDeleteFromList(current)) { failed.add(item.id); continue; }
            await this.chat.deleteConversation(current, 'me');
            closedDetail ||= item.id === detailId;
          }
          completed++;
        } catch {
          failed.add(item.id);
        }
      }
      if (!this.isCurrentScope(scope)) return;
      this.selectedChatIds.set(failed);
      if (failed.size) this.conversationActionError = `No se pudo completar la acción en ${failed.size} ${failed.size === 1 ? 'chat' : 'chats'}.`;
      if (completed) this.conversationActionNotice = `${completed} ${completed === 1 ? 'chat actualizado' : 'chats actualizados'}.`;
      if (closedDetail && this.router.url === detailUrl) await this.router.navigateByUrl('/app/chats');
    } finally {
      if (this.isCurrentScope(scope)) this.bulkChatBusy = false;
    }
  }

  conversationHasStory(conversation: Conversation): boolean {
    return this.conversationStories(conversation).length > 0;
  }

  conversationHasUnviewedStory(conversation: Conversation): boolean {
    return this.conversationStories(conversation).some((story) => !story.viewedByMe && !this.isMine(story));
  }

  activateStoryHighlight(highlight: ChatStoryHighlight): void {
    if (highlight.isOwn && !highlight.stories.length) {
      this.openStoryComposer();
      return;
    }
    void this.openStoryHighlight(highlight);
  }

  openStoryComposer(event?: Event): void {
    event?.stopPropagation();
    this.storyPublishNotice = '';
    this.storyComposerOpen = true;
  }

  storyPublished(message: string): void {
    this.storyPublishNotice = message;
    this.storyStripNow.set(Date.now());
  }

  onChatListScroll(event: Event): void {
    this.cancelConversationPress();
    const list = event.target as HTMLElement;
    this.updateMobileChatHeader(list);
    const delta = list.scrollTop - this.contactsFabTop;
    if (Math.abs(delta) > 8) {
      this.contactsFabTop = list.scrollTop;
      this.contactsFabExpanded = delta < 0;
      if (this.contactsFabTimer !== null) window.clearTimeout(this.contactsFabTimer);
      if (this.contactsFabExpanded) this.scheduleContactsFabCollapse();
    }
    if (this.androidStoryGesturesEnabled()) {
      const previousTop = this.nativeStoryScrollTop;
      this.nativeStoryScrollTop = list.scrollTop;
      if (this.showConversationSkeleton()) {
        this.resetNativeStoryGesture();
      } else if (Date.now() <= this.nativeStoryGestureUntil) {
        // Keep the same user gesture armed while native momentum is still
        // emitting scroll events; a later programmatic return stays inert.
        this.nativeStoryGestureUntil = Date.now() + 1_600;
        if (list.scrollTop > 8) this.nativeStoryReturnArmed = true;
        if (list.scrollTop <= 8 && previousTop > 8 && this.nativeStoryReturnArmed) {
          this.resetNativeStoryGesture();
          this.expandStories();
          return;
        }
      }
    }
    if (list.scrollTop > 80 && list.scrollHeight - list.clientHeight > 180 && !this.mobileHeaderCollapsed) {
      // Keep long lists compact while reading rows away from their beginning.
      this.storiesCollapsed = true;
    }
  }

  @HostListener('nivra-tab-scroll-top')
  onTabScrollTop(): void {
    if (!this.mobileChatHeaderEnabled() || this.detailActive) return;
    this.resetNativeStoryGesture();
    this.setMobileChatHeaderCollapsed(false);
    this.expandStories();
  }

  androidStoryGesturesEnabled(): boolean { return this.nativeAndroid; }

  mobileChatHeaderEnabled(): boolean { return window.matchMedia('(max-width: 768px)').matches; }

  mobileChatHeaderHidden(): boolean {
    return this.mobileHeaderCollapsed && this.mobileChatHeaderEnabled()
      && !this.query.trim() && !this.showRecentSearches && !this.selectionActive()
      && !this.showConversationSkeleton();
  }

  @HostListener('window:resize')
  onChatViewportResize(): void {
    if (!this.mobileChatHeaderEnabled()) this.mobileHeaderCollapsed = false;
  }

  private updateMobileChatHeader(list: HTMLElement): void {
    const top = Math.max(0, list.scrollTop);
    const delta = top - this.chatHeaderScrollTop;
    this.chatHeaderScrollTop = top;
    const layoutChanged = this.chatHeaderViewportHeight > 0
      && (Math.abs(list.clientHeight - this.chatHeaderViewportHeight) > 1
        || Math.abs(list.scrollHeight - this.chatHeaderContentHeight) > 1);
    this.chatHeaderViewportHeight = list.clientHeight;
    this.chatHeaderContentHeight = list.scrollHeight;
    if (!this.mobileChatHeaderEnabled() || this.query.trim() || this.showRecentSearches
      || this.selectionActive() || this.showConversationSkeleton()) {
      this.mobileHeaderCollapsed = false;
      this.chatHeaderScrollTravel = 0;
      return;
    }
    if (layoutChanged) {
      // Growing the list viewport can clamp its scroll offset. That is a
      // layout event, not the user reversing direction to reopen the header.
      this.chatHeaderLayoutUntil = Date.now() + 100;
      this.chatHeaderScrollTravel = 0;
      return;
    }
    // Changing the header height can clamp scrollTop on a short list. Ignore
    // that layout adjustment so it cannot immediately reverse the accordion.
    if (Date.now() < this.chatHeaderLayoutUntil || Math.abs(delta) < 1) return;
    const direction = Math.sign(delta);
    this.chatHeaderScrollTravel = direction === this.chatHeaderScrollDirection
      ? this.chatHeaderScrollTravel + Math.abs(delta) : Math.abs(delta);
    this.chatHeaderScrollDirection = direction;
    if (direction > 0 && top > 40 && this.chatHeaderScrollTravel >= 28) {
      this.setMobileChatHeaderCollapsed(true);
    } else if (direction < 0 && (top <= 8 || this.chatHeaderScrollTravel >= 16)) {
      this.setMobileChatHeaderCollapsed(false);
      if (top <= 8) this.storiesCollapsed = false;
    }
  }

  private setMobileChatHeaderCollapsed(collapsed: boolean): void {
    if (this.mobileHeaderCollapsed === collapsed) return;
    if (!collapsed) this.storiesCollapsed = true;
    this.mobileHeaderCollapsed = collapsed;
    this.chatHeaderScrollTravel = 0;
    this.chatHeaderLayoutUntil = Date.now() + 240;
  }

  readonly onNativeStoryTouchStart = (event: TouchEvent): void => {
    this.resetNativeStoryGesture();
    if ((!this.androidStoryGesturesEnabled() && !this.mobileChatHeaderEnabled()) || this.query.trim()
      || this.showRecentSearches || this.selectionActive() || this.showConversationSkeleton() || event.touches.length !== 1) return;
    const list = event.currentTarget as HTMLElement;
    if (!list || this.nativeStorySlideIsActive(event)) return;
    const touch = event.touches[0];
    this.nativeStoryScrollTop = list.scrollTop;
    if (list.scrollTop > 8) this.nativeStoryGestureUntil = Date.now() + 1_600;
    this.nativeStoryTouch = { id: touch.identifier, x: touch.clientX, y: touch.clientY,
      atTop: list.scrollTop <= 8, pull: false,
      expanded: !this.storiesCollapsed || this.mobileChatHeaderEnabled() && !this.mobileHeaderCollapsed,
      collapse: false, reveal: false };
  };

  readonly onNativeStoryTouchMove = (event: TouchEvent): void => {
    const gesture = this.nativeStoryTouch;
    if (!gesture) return;
    if (event.touches.length !== 1 || this.showConversationSkeleton() || this.nativeStorySlideIsActive(event)) { this.resetNativeStoryGesture(); return; }
    const touch = Array.from(event.touches).find(item => item.identifier === gesture.id);
    const list = event.currentTarget as HTMLElement;
    if (!touch || !list) { this.resetNativeStoryGesture(); return; }
    const dx = Math.abs(touch.clientX - gesture.x);
    const dy = touch.clientY - gesture.y;
    // Passive listeners observe a vertical gesture without claiming Ionic's
    // horizontal sliding gesture or preventing normal native scrolling.
    if (dx > 20 && dx > Math.abs(dy) * .8) { this.resetNativeStoryGesture(); return; }
    if (Math.abs(dy) > 12 && Math.abs(dy) > dx * 1.4) this.nativeStoryGestureUntil = Date.now() + 1_600;
    gesture.pull = gesture.atTop && dy >= 56 && dx <= 20 && list.scrollTop <= 8;
    // A short list cannot scroll far enough to hide the strip. Observe the
    // upward gesture itself so the same accordion works with zero or one row.
    gesture.collapse = gesture.expanded && dy <= -40 && dx <= 20;
    gesture.reveal = dy >= 24 && dx <= 20;
  };

  readonly onNativeStoryTouchEnd = (event: TouchEvent): void => {
    const gesture = this.nativeStoryTouch;
    const list = event.currentTarget as HTMLElement;
    this.nativeStoryTouch = null;
    if (gesture?.collapse && !this.showConversationSkeleton() && !this.nativeStorySlideIsActive(event)) {
      if (this.mobileChatHeaderEnabled()) {
        this.resetNativeStoryGesture();
        this.setMobileChatHeaderCollapsed(true);
      } else this.collapseStories();
      return;
    }
    if (gesture?.pull && list?.scrollTop <= 8 && !this.showConversationSkeleton() && !this.nativeStorySlideIsActive(event)) {
      this.resetNativeStoryGesture();
      this.expandStories();
    } else if (gesture?.reveal && this.mobileChatHeaderEnabled() && !this.showConversationSkeleton()
      && !this.nativeStorySlideIsActive(event)) {
      this.setMobileChatHeaderCollapsed(false);
    }
  };

  readonly onNativeStoryTouchCancel = (): void => { this.resetNativeStoryGesture(); };

  private nativeStorySlideIsActive(event: TouchEvent): boolean {
    const sliding = event.target instanceof Element ? event.target.closest('ion-item-sliding') : null;
    return Boolean(sliding?.classList.contains('item-sliding-active-slide'));
  }

  private resetNativeStoryGesture(): void {
    this.nativeStoryTouch = null;
    this.nativeStoryReturnArmed = false;
    this.nativeStoryGestureUntil = 0;
  }

  private detachNativeStoryGesture(): void {
    const list = this.conversationList?.nativeElement;
    list?.removeEventListener('touchstart', this.onNativeStoryTouchStart, true);
    list?.removeEventListener('touchmove', this.onNativeStoryTouchMove, true);
    list?.removeEventListener('touchend', this.onNativeStoryTouchEnd, true);
    list?.removeEventListener('touchcancel', this.onNativeStoryTouchCancel, true);
    this.resetNativeStoryGesture();
  }

  expandStories(): void {
    this.resetNativeStoryGesture();
    this.setMobileChatHeaderCollapsed(false);
    this.storiesCollapsed = false;
    this.conversationList?.nativeElement.scrollTo({ top: 0, behavior: 'instant' });
  }

  collapseStories(): void {
    this.resetNativeStoryGesture();
    this.storiesCollapsed = true;
  }

  async openStoryHighlight(highlight: ChatStoryHighlight): Promise<void> {
    if (this.storyHighlightOpening) {
      return;
    }
    this.storyHighlightOpening = highlight.id;
    try {
      // Refresh through the existing audience checks before opening the shared viewer.
      if (highlight.isGroup) {
        await this.social.loadGroupStories(highlight.targetId).catch(() => []);
      } else {
        await this.social.load().catch(() => undefined);
      }
      this.storyStripNow.set(Date.now());
      const current = this.storyHighlights().find((item) => item.id === highlight.id);
      if (!current?.stories.length) {
        return;
      }
      this.storyViewerQueue = this.storiesForPlayback(current.stories, current.isOwn);
      this.storyViewerIndex = Math.max(0, this.storyViewerQueue.findIndex((story) => !story.viewedByMe && !this.isMine(story)));
      await this.openQueuedStory();
    } finally {
      this.storyHighlightOpening = '';
    }
  }

  async abrirHistoria(conversation: Conversation, event: Event): Promise<void> {
    event.stopPropagation();
    event.preventDefault();
    if (Date.now() < this.suppressAvatarClickUntil) {
      return;
    }
    if (this.chat.conversationPhoto(conversation)) {
      this.avatarActionsConversation = conversation;
      this.avatarActionsEvent = null;
      this.avatarActionsOpen = true;
      return;
    }
    if (this.chat.isGroup(conversation)) {
      await this.social.loadGroupStories(conversation.id).catch(() => []);
    } else {
      await this.social.load().catch(() => undefined);
    }
    const stories = this.conversationStories(conversation);
    const photoUrl = this.chat.conversationPhoto(conversation);
    if (stories.length && photoUrl && !this.usesTouchAvatarPattern()) {
      this.avatarActionsConversation = conversation;
      this.avatarActionsEvent = event;
      this.avatarActionsOpen = true;
      return;
    }
    if (!stories.length) {
      if (photoUrl) {
        this.openListPhoto(conversation);
      } else {
        await this.openConversation(conversation.id);
      }
      return;
    }
    await this.openListStories(conversation);
  }

  startAvatarPress(conversation: Conversation, event: TouchEvent): void {
    if (!this.usesTouchAvatarPattern() || !this.chat.conversationPhoto(conversation) || !this.conversationHasStory(conversation)) {
      return;
    }
    event.stopPropagation();
    this.cancelAvatarPress();
    this.avatarPressTimer = window.setTimeout(() => {
      this.avatarPressTimer = null;
      this.suppressAvatarClickUntil = Date.now() + 750;
      void this.presentAvatarActionSheet(conversation);
    }, 460);
  }

  cancelAvatarPress(): void {
    if (this.avatarPressTimer !== null) {
      window.clearTimeout(this.avatarPressTimer);
      this.avatarPressTimer = null;
    }
  }

  async chooseListAvatarStory(): Promise<void> {
    const conversation = this.avatarActionsConversation;
    this.closeListAvatarActions();
    if (conversation) {
      await this.openListStories(conversation);
    }
  }

  chooseListAvatarPhoto(): void {
    const conversation = this.avatarActionsConversation;
    this.closeListAvatarActions();
    if (conversation) {
      this.openListPhoto(conversation);
    }
  }

  handleQuickContactAction(action: QuickContactAction): void {
    if (action === 'close') this.closeListAvatarActions();
    else if (action === 'photo') this.chooseListAvatarPhoto();
    else if (action === 'story') void this.chooseListAvatarStory();
    else void this.quickContactAction(action);
  }

  async quickContactAction(action: 'chat' | 'info' | 'Voice' | 'Video'): Promise<void> {
    const conversation = this.avatarActionsConversation;
    const scope = this.searchContext();
    this.closeListAvatarActions();
    if (!conversation || !this.isCurrentScope(scope)) return;
    if (action === 'chat' || action === 'info' || this.privateChats.isProtected(conversation.id)) {
      await this.router.navigate(['/app/chats', conversation.id], { queryParams: action === 'info' ? { info: '1' } : {} });
      if (this.isCurrentScope(scope)) void this.chat.selectConversation(conversation.id);
      return;
    }
    if (this.chat.isConversationBlocked(conversation.id)) return;
    try {
      const calls = this.injector.get(CallsService);
      const participants = conversation.participants.filter(p => !p.removedAt && p.userId !== this.auth.session()?.user.id).map(p => p.userId);
      const room = this.chat.isGroup(conversation) ? await calls.refreshActiveGroupRoom(conversation.id) : null;
      if (!this.isCurrentScope(scope)) return;
      if (room) await calls.joinGroupRoom(room); else await calls.start(action, conversation.id, participants);
      if (this.isCurrentScope(scope) && calls.activeCall()) await this.router.navigateByUrl('/app/calls');
    } catch { if (this.isCurrentScope(scope)) this.syncNotice = this.tr('CALLS.START_ERROR', 'No se pudo iniciar la llamada.'); }
  }

  closeListAvatarActions(): void {
    this.avatarActionsOpen = false;
    this.avatarActionsEvent = null;
    this.avatarActionsConversation = null;
  }

  openListPhoto(conversation: Conversation): void {
    const photoUrl = this.chat.conversationPhoto(conversation);
    if (!photoUrl) {
      return;
    }
    this.profilePhotoViewerUrl = photoUrl;
    this.profilePhotoViewerTitle = this.chat.conversationTitle(conversation);
  }

  closeListPhoto(): void {
    this.profilePhotoViewerUrl = '';
    this.profilePhotoViewerTitle = '';
  }

  private async openListStories(conversation: Conversation): Promise<void> {
    const stories = this.conversationStories(conversation);
    if (!stories.length) {
      return;
    }
    this.storyViewerQueue = this.storiesForPlayback(stories, false);
    this.storyViewerIndex = Math.max(0, this.storyViewerQueue.findIndex((story) => !story.viewedByMe && !this.isMine(story)));
    await this.openQueuedStory();
  }

  async previousStory(): Promise<void> {
    if (this.storyTransitionInFlight) return;
    this.storyTransitionInFlight = true;
    this.stopStoryProgress();
    try {
    if (this.storyViewerIndex > 0) {
      this.storyViewerIndex -= 1;
      await this.openQueuedStory();
      return;
    }
    this.restartStoryProgress();
    } finally {
      this.storyTransitionInFlight = false;
    }
  }

  async nextStory(): Promise<void> {
    if (this.storyTransitionInFlight || !this.storyViewerQueue.length) return;
    this.storyTransitionInFlight = true;
    this.stopStoryProgress();
    try {
    if (this.storyViewerIndex < this.storyViewerQueue.length - 1) {
      this.storyViewerIndex += 1;
      await this.openQueuedStory();
      return;
    }
    this.closeStoryViewer();
    } finally {
      this.storyTransitionInFlight = false;
    }
  }

  private storiesForPlayback(stories: Story[], isOwn: boolean): Story[] {
    if (isOwn) return [...stories];
    return [...stories].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  }

  closeStoryViewer(): void {
    this.stopStoryProgress();
    this.social.closeStory('chats');
    this.storyViewerQueue = [];
    this.storyViewerIndex = 0;
    this.storyReply = '';
    this.reactionsOpen = false;
    this.statsOpen = false;
    this.viewerUiHidden = false;
    this.storyError = '';
  }

  storyProgressFor(index: number): number {
    if (index < this.storyViewerIndex) {
      return 100;
    }
    if (index > this.storyViewerIndex) {
      return 0;
    }
    return this.storyViewerProgress;
  }

  storyProgressValues(): number[] {
    return this.storyViewerQueue.map((_story, index) => this.storyProgressFor(index));
  }

  onStoryPointerDown(event: PointerEvent): void {
    this.pointerStartedAt = Date.now();
    this.pointerStartY = event.clientY;
    this.viewerUiHidden = true;
    this.pauseStoryProgress();
  }

  onStoryPointerUp(event: PointerEvent, side: 'left' | 'right'): void {
    const held = Date.now() - this.pointerStartedAt > 420;
    const swipedUp = this.pointerStartY - event.clientY > 58;
    this.viewerUiHidden = false;
    this.resumeStoryProgress();
    if (swipedUp) {
      const story = this.social.activeStory();
      if (story && this.isMine(story)) {
        this.openStats();
      }
      return;
    }
    if (held) {
      return;
    }
    void (side === 'left' ? this.previousStory() : this.nextStory());
  }

  onStoryPointerCancel(): void {
    this.viewerUiHidden = false;
    this.resumeStoryProgress();
  }

  syncStoryMediaDuration(event: Event): void {
    const video = event.target as HTMLVideoElement | null;
    const duration = Number(video?.duration);
    if (Number.isFinite(duration) && duration > 0) {
      this.storyProgressDurationMs = Math.max(this.defaultStoryDurationMs, Math.ceil(duration * 1000));
    }
  }

  storyMediaEnded(): void {
    void this.nextStory();
  }

  openStats(): void {
    this.pauseStoryProgress();
    this.statsOpen = true;
    const story = this.social.activeStory();
    if (story) void this.social.refreshStoryActivity(story).catch(() => undefined);
  }

  closeStats(): void {
    this.statsOpen = false;
    this.resumeStoryProgress();
  }

  toggleStoryReactions(): void {
    this.reactionsOpen = !this.reactionsOpen;
    if (this.reactionsOpen) {
      this.pauseStoryProgress();
    } else {
      this.resumeStoryProgress();
    }
  }

  async reactToStory(story: Story, emoji: string): Promise<void> {
    if (this.isMine(story)) {
      return;
    }
    await this.runStory(`react:${story.id}`, async () => {
      await this.social.reactStory(story, emoji);
      this.reactionsOpen = false;
      this.resumeStoryProgress();
    });
  }

  async repostStory(story: Story): Promise<void> {
    if (this.isMine(story) || !this.canRepostStory(story)) {
      return;
    }
    await this.runStory(`repost:${story.id}`, () => this.social.repostStory(story).then(() => undefined));
  }

  async sendStoryReply(story: Story): Promise<void> {
    const text = this.storyReply.trim();
    if (!text || this.isMine(story)) {
      return;
    }
    await this.runStory(`reply:${story.id}`, async () => {
      const conversation = await this.chat.createDirectConversation(story.owner);
      const message = await this.chat.sendText(conversation, text, {
        replyTo: this.storyReplyReference(story),
      });
      // Sending committed before activity metadata; retrying must not duplicate the reply.
      await this.social.commentStory(story, message?.id ?? null).catch(() => undefined);
      this.storyReply = '';
    });
  }

  viewerSubtitle(story: Story): string {
    if (story.originalAuthor?.alias) {
      return `${this.tr('WORLD.REPOSTED_FROM', 'Reposteado de')} @${story.originalAuthor.alias}`;
    }
    return story.expiresAt ? `Hasta ${new Date(story.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '';
  }

  statsViews(story: Story): number {
    return Math.max(story.views?.length || 0, story.viewCount || 0);
  }

  statsReactions(story: Story): number {
    return story.reactions?.length || 0;
  }

  statsComments(story: Story): number {
    return story.comments?.length || 0;
  }

  storyCommentText(story: Story, comment: StoryComment): string {
    const message = this.findStoryCommentMessage(story, comment);
    const text = typeof message?.payload.text === 'string' ? message.payload.text.trim() : '';
    return text || this.tr('WORLD.ENCRYPTED_COMMENT_IN_CHAT', 'Comentario cifrado en el chat');
  }

  canRepostStory(story: Story): boolean {
    return !this.isMine(story) && !story.viewOnce && story.allowReposts !== false && story.owner.allowStoryReposts !== false;
  }

  onDetailActivate(): void {
    const transition = ++this.detailTransition;
    // RouterOutlet can emit while its parent's template is being checked.
    // Apply the layout update before the next paint without changing an earlier binding in that check.
    queueMicrotask(() => { if (this.alive && transition === this.detailTransition) this.detailActive = true; });
  }

  onDetailDeactivate(): void {
    const transition = ++this.detailTransition;
    queueMicrotask(() => {
      if (!this.alive || transition !== this.detailTransition) return;
      this.detailActive = false;
      this.syncSelectedConversationFromUrl(this.router.url);
    });
  }

  conversationsForFolder(): Conversation[] {
    return this.chat.chatFolderConversations(this.selectedFolder);
  }

  setFolder(value: string | number | undefined): void {
    if (value === 'all' || value === 'pinned' || value === 'unread' || value === 'archived') {
      this.selectedFolder = value;
      this.resetNativeStoryGesture();
      this.conversationList?.nativeElement.scrollTo({ top: 0, behavior: 'instant' });
    }
  }

  async togglePinned(conversation: Conversation, event?: Event): Promise<void> {
    event?.stopPropagation();
    await this.runConversationAction(conversation, 'pin');
  }

  async toggleMuted(conversation: Conversation, event?: Event): Promise<void> {
    event?.stopPropagation();
    await this.runConversationAction(conversation, 'mute');
  }

  async toggleArchived(conversation: Conversation, event?: Event): Promise<void> {
    event?.stopPropagation();
    await this.runConversationAction(conversation, 'archive');
  }

  private async runConversationAction(conversation: Conversation, action: ConversationMenuAction): Promise<void> {
    if (this.conversationActionBusy) return;
    const scope = this.searchContext();
    if (!this.chat.conversations().some((item) => item.id === conversation.id)) return;
    this.conversationActionBusy = conversation.id;
    this.conversationActionNotice = '';
    this.conversationActionError = '';
    try {
      switch (action) {
        case 'pin': await this.chat.setConversationPinned(conversation, !this.chat.isConversationPinned(conversation.id)); break;
        case 'mute': await this.chat.setConversationMuted(conversation, !this.chat.isConversationMuted(conversation.id)); break;
        case 'archive': await this.chat.setConversationArchived(conversation, !this.chat.isConversationArchived(conversation.id)); break;
        case 'mark-read': await this.chat.setConversationUnread(conversation.id, false); break;
        case 'mark-unread': await this.chat.setConversationUnread(conversation.id, true); break;
      }
      if (this.isCurrentScope(scope)) {
        this.conversationActionNotice = this.tr('CHATS.ACTION_SAVED', 'Preferencia de conversación guardada.');
      }
    } catch {
      if (this.isCurrentScope(scope)) {
        this.conversationActionError = this.tr('COMMON.ACTION_ERROR', 'No se pudo completar la acción.');
      }
    } finally {
      if (this.isCurrentScope(scope)) this.conversationActionBusy = '';
    }
  }

  async startConversation(person: UserSummary): Promise<void> {
    if (this.startingPersonId) return;
    const scope = this.searchContext();
    const seq = ++this.openChatSeq;
    const current = () => this.isCurrentScope(scope) && seq === this.openChatSeq;
    this.startingPersonId = person.id;
    this.searchError = '';
    try {
      const conversation = await this.chat.createDirectConversation(person);
      if (!current()) return;
      const opened = await this.router.navigate(['/app/chats', conversation.id]);
      if (!opened || !current()) return;
      this.rememberRecent(person);
      this.closeSearch();
    } catch {
      if (current()) this.searchError = this.tr('CHATS.OPEN_CHAT_ERROR', 'No se pudo abrir el chat. Vuelve a intentarlo.');
    } finally {
      if (current()) this.startingPersonId = '';
    }
  }

  clearSearch(): void {
    this.onSearchChange('');
    void this.chatSearchInput?.setFocus();
  }

  removeRecent(person: UserSummary, event: Event): void {
    event.stopPropagation();
    this.recentSearches = this.recentSearches.filter((item) => item.id !== person.id);
    this.persistRecent();
  }

  clearRecent(): void {
    this.recentSearches = [];
    try { localStorage.removeItem(this.recentKey()); } catch { /* Private browsers may block storage. */ }
  }

  hideRecent(event?: Event): void {
    event?.stopPropagation();
    this.showRecentSearches = false;
    this.recentCollapsed = true;
  }

  openGroupModal(): void {
    this.showRecentSearches = false;
    this.recentCollapsed = true;
    this.groupError = '';
    this.groupName = '';
    this.groupAvatar = null;
    this.groupAvatarCropFile = null;
    this.selectedGroupUserIds = new Set<string>();
    this.groupModalOpen = true;
  }

  closeGroupModal(): void {
    if (this.groupBusy) {
      return;
    }
    this.groupModalOpen = false;
    this.groupAvatarCropFile = null;
    this.groupError = '';
  }

  isGroupSelected(contact: Contact): boolean {
    return this.selectedGroupUserIds.has(contact.userId);
  }

  toggleGroupContact(contact: Contact, event?: Event): void {
    event?.stopPropagation();
    const next = new Set(this.selectedGroupUserIds);
    if (next.has(contact.userId)) {
      next.delete(contact.userId);
    } else {
      next.add(contact.userId);
    }
    this.selectedGroupUserIds = next;
  }

  contactLabel(contact: Contact): string {
    return contact.displayName || contact.phone || contact.alias || this.tr('COMMON.CONTACT', 'Contacto');
  }

  contactSubLabel(contact: Contact): string {
    return contact.phone || (contact.alias ? `@${contact.alias}` : this.tr('CALLS.ENCRYPTED_CONTACT', 'Contacto cifrado'));
  }

  async onGroupAvatarSelected(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    input.value = '';
    if (!file) {
      return;
    }
    if (!file.type.startsWith('image/') || file.size > 4 * 1024 * 1024) {
      this.groupError = this.tr('CHATS.GROUP_PHOTO_REQUIREMENTS', 'Elige una imagen de hasta 4 MB.');
      return;
    }
    this.groupError = '';
    this.groupAvatarCropFile = file;
  }

  applyNewGroupAvatarCrop(dataUrl: string): void {
    this.groupAvatar = dataUrl;
    this.groupAvatarCropFile = null;
  }

  cancelNewGroupAvatarCrop(): void {
    this.groupAvatarCropFile = null;
  }

  clearGroupAvatar(event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();
    this.groupAvatar = null;
  }

  private usesTouchAvatarPattern(): boolean {
    return this.nativeDevice.native || (typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches);
  }

  private async presentAvatarActionSheet(conversation: Conversation): Promise<void> {
    const photoUrl = this.chat.conversationPhoto(conversation);
    const sheet = await this.actionSheetController.create({
      header: this.chat.isGroup(conversation)
        ? this.tr('CHAT.GROUP_PHOTO_AND_STORIES', 'Foto e historias del grupo')
        : this.tr('CHAT.PROFILE_PHOTO_AND_STORIES', 'Foto e historias'),
      cssClass: 'nivra-avatar-action-sheet',
      buttons: [
        {
          text: this.tr('CHAT.OPEN_STORIES', 'Ver historia'),
          icon: 'play-circle-outline',
          handler: () => {
            void this.openListStories(conversation);
          },
        },
        {
          text: this.chat.isGroup(conversation)
            ? this.tr('CHAT.VIEW_GROUP_PHOTO', 'Ver foto del grupo')
            : this.tr('CHAT.VIEW_PROFILE_PHOTO', 'Ver foto de perfil'),
          icon: 'image-outline',
          handler: () => {
            if (photoUrl) {
              this.openListPhoto(conversation);
            }
          },
        },
        {
          text: this.tr('COMMON.CANCEL', 'Cancelar'),
          icon: 'close-outline',
          role: 'cancel',
        },
      ],
    });
    await sheet.present();
  }

  async createGroup(): Promise<void> {
    if (this.groupBusy) {
      return;
    }
    const participantUserIds = [...this.selectedGroupUserIds];
    if (!participantUserIds.length) {
      this.groupError = this.tr('CHATS.SELECT_ONE_CONTACT', 'Selecciona al menos un contacto.');
      return;
    }
    this.groupBusy = true;
    this.groupError = '';
    try {
      const conversation = await this.chat.createGroupConversation({
        name: this.groupName,
        participantUserIds,
        groupAvatar: this.groupAvatar,
      });
      this.groupModalOpen = false;
      await this.router.navigate(['/app/chats', conversation.id]);
    } catch (error) {
      this.groupError = error instanceof Error ? error.message : this.tr('CHATS.ERROR_CREATE_GROUP', 'No se pudo crear el grupo.');
    } finally {
      this.groupBusy = false;
    }
  }

  private rememberRecent(person: UserSummary): void {
    const current = this.chat.profileSummary(person);
    const next = [current, ...this.recentSearches.filter((item) => item.id !== current.id)].slice(0, 8);
    this.recentSearches = next;
    this.persistRecent();
  }

  private async refreshRecentProfiles(): Promise<void> {
    if (!this.recentSearches.length) {
      return;
    }
    const scope = this.searchContext();
    try { await this.chat.refreshProfiles(this.recentSearches.map((person) => person.id)); }
    catch { return; }
    if (!this.isCurrentScope(scope)) return;
    this.recentSearches = this.recentSearches.map((person) => this.chat.profileSummary(person));
    this.persistRecent();
  }

  private loadRecent(): UserSummary[] {
    if (!this.auth.session()?.user.id) return [];
    try {
      const scoped = JSON.parse(localStorage.getItem(this.recentKey()) || 'null') as UserSummary[] | null;
      if (Array.isArray(scoped)) {
        const ids = new Set<string>();
        return scoped.filter(person => {
          if (typeof person?.id !== 'string' || !person.id.trim() || ids.has(person.id)
            || typeof person.alias !== 'string' || !person.alias.trim()
            || (person.displayName != null && typeof person.displayName !== 'string')
            || (person.phone != null && typeof person.phone !== 'string')) return false;
          ids.add(person.id);
          return true;
        }).slice(0, 8);
      }
      // The old unscoped key may belong to another account on a shared device.
      return [];
    } catch {
      return [];
    }
  }

  private recentKey(): string {
    const session = this.auth.session();
    return session?.user?.id ? `nivra_recent_searches.${session.user.id}` : 'nivra_recent_searches';
  }

  private persistRecent(): void {
    if (!this.auth.session()?.user.id) return;
    try { localStorage.setItem(this.recentKey(), JSON.stringify(this.recentSearches)); }
    catch { /* Recents remain useful in memory when storage is unavailable. */ }
  }

  private syncSelectedConversationFromUrl(url: string): void {
    const compose = this.router.parseUrl(url).queryParams?.['compose'];
    if (['group', 'story', 'pass'].includes(compose)) {
      void this.router.navigate(['/app/chats'], { replaceUrl: true });
      if (compose === 'group') this.openGroupModal();
      else if (compose === 'story') this.openStoryComposer();
      else void this.openShareAccount();
    }
    const segments = this.router.parseUrl(url).root.children['primary']?.segments.map((segment) => segment.path) ?? [];
    const chatsIndex = segments.findIndex((segment) => segment === 'chats');
    const conversationId = chatsIndex >= 0 ? segments[chatsIndex + 1] : null;
    if (!conversationId) {
      this.chat.clearSelectedConversation();
    }
  }

  private async openQueuedStory(): Promise<void> {
    const story = this.storyViewerQueue[this.storyViewerIndex];
    if (!story) {
      this.closeStoryViewer();
      return;
    }
    try {
      this.reactionsOpen = false;
      this.statsOpen = false;
      this.storyReply = '';
      this.storyError = '';
      await this.social.viewStory(story, 'chats');
      if (this.social.activeStory()?.id !== story.id || this.social.storyReadyId() !== story.id) return;
      const active = this.social.activeStory();
      if (active) {
        this.storyViewerQueue = this.storyViewerQueue.map((item) => item.id === active.id ? active : item);
      }
      this.restartStoryProgress();
      this.preloadAdjacentStories();
    } catch {
      // The shared viewer exposes retry and retains its current place.
    }
  }

  private conversationStories(conversation: Conversation): Story[] {
    const isGroup = String(conversation.type || '').toLowerCase() === 'group';
    const stories = isGroup
      ? this.social.activeStoriesForGroup(conversation.id)
      : this.social.activeStoriesForOwner(this.directPeerId(conversation));
    return stories
      .slice()
      .sort((left, right) => Date.parse(left.createdAt || '') - Date.parse(right.createdAt || ''));
  }

  private preloadAdjacentStories(): void {
    const adjacent = [
      this.storyViewerQueue[this.storyViewerIndex - 1],
      this.storyViewerQueue[this.storyViewerIndex + 1],
    ];
    for (const story of adjacent) {
      void this.social.preloadStory(story).catch(() => undefined);
    }
  }

  private restartStoryProgress(): void {
    this.stopStoryProgress();
    this.storyViewerProgress = 0;
    this.storyProgressElapsed = 0;
    this.storyPaused = false;
    this.storyProgressDurationMs = this.defaultStoryDurationMs;
    this.storyProgressStartedAt = Date.now();
    // Playback is owned by StoryViewerComponent, including media readiness and pause.
  }

  private pauseStoryProgress(): void {
    if (this.storyPaused || this.storyProgressTimer === null) {
      return;
    }
    this.storyProgressElapsed += Date.now() - this.storyProgressStartedAt;
    this.storyPaused = true;
  }

  private resumeStoryProgress(): void {
    if (!this.storyPaused || this.statsOpen || this.storyProgressTimer === null) {
      return;
    }
    this.storyPaused = false;
    this.storyProgressStartedAt = Date.now();
  }

  private stopStoryProgress(): void {
    if (this.storyProgressTimer !== null) {
      window.clearInterval(this.storyProgressTimer);
      this.storyProgressTimer = null;
    }
    this.storyViewerProgress = 0;
    this.storyProgressElapsed = 0;
    this.storyPaused = false;
  }

  private tickStoryProgress(): void {
    if (this.storyPaused) {
      return;
    }
    const elapsed = this.storyProgressElapsed + Date.now() - this.storyProgressStartedAt;
    this.storyViewerProgress = Math.min(100, (elapsed / this.storyProgressDurationMs) * 100);
    if (this.storyViewerProgress >= 100) {
      void this.nextStory();
    }
  }

  isMine(story: Story): boolean {
    return story.owner.id === this.auth.session()?.user.id;
  }

  private async runStory(id: string, action: () => Promise<void>): Promise<void> {
    this.storyBusyId = id;
    this.storyError = '';
    try {
      await action();
    } catch (error) {
      this.storyError = error instanceof Error ? error.message : this.tr('COMMON.ACTION_ERROR', 'No se pudo completar la accion.');
    } finally {
      this.storyBusyId = '';
    }
  }

  private storyReplyReference(story: Story): unknown {
    const payload = this.social.storyPayload(story);
    return {
      kind: 'story',
      storyId: story.id,
      ownerUserId: story.owner.id,
      ownerAlias: story.owner.alias,
      preview: this.social.storyText(story).slice(0, 120),
      mediaMime: payload.media?.mime ?? null,
      mediaFileObjectId: story.mediaFileObjectId ?? null,
      originalAuthorAlias: story.originalAuthor?.alias ?? null,
      at: story.createdAt,
    };
  }

  private findStoryCommentMessage(story: Story, comment: StoryComment): ChatMessageVm | null {
    const messages = Object.values(this.chat.messagesByConversation()).flat();
    return messages.find((message) => message.id === comment.messageId)
      ?? messages.find((message) => {
        const reply = message.payload.replyTo as { kind?: unknown; storyId?: unknown } | null | undefined;
        return message.senderUserId === comment.user.id && reply?.kind === 'story' && reply.storyId === story.id;
      })
      ?? null;
  }

  private directPeerId(conversation: Conversation): string | null {
    const currentUserId = this.auth.session()?.user.id;
    return conversation.participants.find((participant) => participant.userId !== currentUserId && !participant.removedAt)?.userId ?? null;
  }

  private tr(key: string, fallback: string): string {
    return this.translate.instant(key, fallback);
  }
}
