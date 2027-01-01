import { TransientNoticeDirective } from '../../shared/transient-notice.directive';
import { CommonModule } from '@angular/common';
import { historyRepairWindow } from '../../core/utils/history-repair-window';
import { AfterViewInit, ChangeDetectorRef, Component, ElementRef, HostListener, Injector, OnDestroy, OnInit, ViewChild, computed, effect, inject, signal, untracked, viewChildren } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { PrivateChatLockService } from '../../core/services/private-chat-lock.service';
import { PrivateChatLockComponent } from '../../shared/private-chat-lock.component';
import { ActivatedRoute, Router } from '@angular/router';
import { Camera, CameraResultType, CameraSource } from '@capacitor/camera';
import type { PluginListenerHandle } from '@capacitor/core';
import {
  ActionSheetController,
  IonButton,
  IonButtons,
  IonContent,
  IonFooter,
  IonHeader,
  IonIcon,
  IonInfiniteScroll,
  IonModal,
  IonPopover,
  IonSelect,
  IonSelectOption,
  IonSpinner,
  IonTextarea,
  IonToggle,
  IonToolbar,
  GestureController,
  ToastController,
} from '@ionic/angular/standalone';
import { addIcons } from 'ionicons';
import {
  arrowBackOutline,
  callOutline,
  checkmarkDoneOutline,
  documentAttachOutline,
  downloadOutline,
  ellipsisHorizontalOutline,
  happyOutline,
  imageOutline,
  micOutline,
  pauseCircleOutline,
  attachOutline,
  arrowRedoOutline,
  archiveOutline,
  albumsOutline,
  atOutline,
  banOutline,
  cameraOutline,
  checkmarkOutline,
  timeOutline,
  chevronDownOutline,
  chevronUpOutline,
  chevronForwardOutline,
  closeOutline,
  copyOutline,
  createOutline,
  documentTextOutline,
  informationCircleOutline,
  languageOutline,
  lockClosedOutline,
  lockOpenOutline,
  logOutOutline,
  personCircleOutline,
  personAddOutline,
  personRemoveOutline,
  playCircleOutline,
  returnDownBackOutline,
  sendOutline,
  searchOutline,
  shieldCheckmarkOutline,
  trashOutline,
  videocamOutline,
  volumeHighOutline,
} from 'ionicons/icons';
import { Subscription } from 'rxjs';
import { CallSession, ChatMessageVm, Contact, Conversation, FileChatPayload, GroupSettings, MediaPreview, MessageReaction, Participant, Story } from '../../core/models/nivra.models';
import { AccountService, accountMessageDuration } from '../../core/services/account.service';
import { ChatService, MessagePolicyOptions } from '../../core/services/chat.service';
import { MessagePrivacyBadgeComponent } from './message-privacy-badge.component';
import { DarkViewerBarsDirective } from '../../shared/dark-viewer-bars.directive';
import { TextOutboxService } from '../../core/services/text-outbox.service';
import { ScheduledTextControlComponent } from '../../shared/scheduled-text-control.component';
import { VaultService } from '../../core/services/vault.service';
import { AppSettingsService } from '../../core/services/app-settings.service';
import { AuthService } from '../../core/services/auth.service';
import { CallsService } from '../../core/services/calls.service';
import { SignalrService } from '../../core/services/signalr.service';
import { SocialService } from '../../core/services/social.service';
import { TranslatePipe } from '../../core/pipes/translate.pipe';
import { LocalizedDatePipe } from '../../core/pipes/localized-date.pipe';
import { TranslateService } from '../../core/services/translate.service';
import { NativeDeviceService, type RaiseGestureEvent } from '../../core/services/native-device.service';
import { PerformanceModeService } from '../../core/services/performance-mode.service';
import { PrivacyEnforcementService } from '../../core/services/privacy-enforcement.service';
import { StoryViewerComponent } from '../story-viewer/story-viewer.component';
import { StoryActivityComponent } from '../story-viewer/story-activity.component';
import { GroupInviteShareComponent } from './group-invite-share.component';
import { CommunityService } from '../../core/services/community.service';
import { internalInvitationRoute } from '../../core/utils/internal-invitation';
import { IdentityTrustService } from '../../core/services/identity-trust.service';
import { ChatMediaViewerComponent } from './chat-media-viewer.component';
import { ChatMediaGalleryComponent } from './chat-media-gallery.component';
import { ImageCropperComponent } from '../image-cropper/image-cropper.component';
import { canQuoteMessage, insertComposerEmoji, isReplySwipe, localMessageDay, messageDeliveryState, searchThreadMessages, threadHistoryForDevice } from './chat-thread.helpers';
import { ChatExpressionPickerComponent } from '../../shared/chat-expression-picker/chat-expression-picker.component';
import { HistorySyncNoticeComponent } from '../../shared/history-sync-notice.component';
import { ChatLoadingComponent } from '../../shared/chat-loading.component';
import { ChatVerificationDraftService } from './chat-verification-draft.service';
import { ChatIdentityChangeNoticeComponent } from './chat-identity-change-notice.component';
import { AttachmentReviewComponent, AttachmentReviewItem } from './attachment-review.component';
import { FailedTextSendComponent } from './failed-text-send.component';
import { MessageInfoContentComponent } from './message-info-content.component';

const IDENTITY_CHANGED_NOTICE = 'La identidad de este contacto ha cambiado. Abre Verificar identidad y compara el código antes de continuar.';
type AttachmentMode = 'media' | 'document' | 'audio';
interface MessageSelectionScope { conversationId: string; userId: string; deviceId: string; generation: number; sessionGeneration?: number; }

interface TextSendAttempt {
  userId: string;
  deviceId: string;
  generation: number;
  message: ChatMessageVm;
  text: string;
  policy: MessagePolicyOptions;
}

type PendingAttachmentPreview = AttachmentReviewItem;

type VoiceComposerMode = 'idle' | 'holding' | 'locked' | 'cancelling';

type QuotedReplyKind = 'text' | 'image' | 'video' | 'audio' | 'file' | 'story' | 'unavailable';

interface ReplyReferenceVm {
  messageId?: string;
  senderUserId?: string;
  preview?: string;
  kind?: string;
  mediaMime?: string;
}

interface QuotedReplyVm {
  messageId: string;
  found: boolean;
  senderName: string;
  isMine: boolean;
  kind: QuotedReplyKind;
  snippet: string;
  thumbnailUrl: string | null;
  fallbackText: string;
}

interface MessageTextPart {
  text: string;
  href: string | null;
  external: boolean;
}

@Component({
  selector: 'app-chat-detail',
  standalone: true,
  imports: [TransientNoticeDirective,
    ScheduledTextControlComponent,
    LocalizedDatePipe,
    CommonModule,
    FormsModule,
    IonButton,
    IonButtons,
    IonContent,
    IonFooter,
    IonHeader,
    IonIcon,
    IonInfiniteScroll,
    IonModal,
    IonPopover,
    IonSelect,
    IonSelectOption,
    IonSpinner,
    IonTextarea,
    IonToggle,
    IonToolbar,
    TranslatePipe,
    StoryViewerComponent, StoryActivityComponent,
    GroupInviteShareComponent,
    ChatMediaGalleryComponent,
    ChatMediaViewerComponent,
    ImageCropperComponent,
    AttachmentReviewComponent,
    FailedTextSendComponent,
    MessageInfoContentComponent,
    ChatExpressionPickerComponent,
    HistorySyncNoticeComponent,
    ChatLoadingComponent,
    ChatIdentityChangeNoticeComponent,
    PrivateChatLockComponent,
    MessagePrivacyBadgeComponent,
    DarkViewerBarsDirective,
  ],
  templateUrl: './chat-detail.page.html',
  styleUrls: ['./chat-detail.page.scss', './chat-thread.scss', './chat-profile.scss'],
})
export class ChatDetailPage implements OnInit, AfterViewInit, OnDestroy {
  readonly privateChats = inject(PrivateChatLockService);
  privateChatProtectionOpen = false;
  private pendingContactInfoId: string | null = null;
  privateChatProtectionAction: 'protect' | 'remove' = 'protect';
  privateConversationId(): string { return this.route?.snapshot?.paramMap?.get('conversationId') || this.conversation()?.id || ''; }
  privateChatLocked(): boolean { return this.privateChats.isLocked(this.privateConversationId()); }
  openPrivateChatProtection(): void {
    if (!this.privateConversationId()) return;
    this.closeChatMenu();
    this.privateChatProtectionAction = this.privateChats.isProtected(this.privateConversationId()) ? 'remove' : 'protect';
    this.privateChatProtectionOpen = true;
  }
  privateChatOpened(): void {
    this.privateChatProtectionOpen = false;
    window.requestAnimationFrame(() => {
      if (this.destroyed || this.privateChatLocked()) return;
      this.cdr.detectChanges(); this.bindVoiceGesture();
      const id = this.privateConversationId();
      if (id) { this.scheduleInitialScroll(id, { force: true }); this.openPendingContactInfo(); }
    });
  }
  private readonly identityTrust = inject(IdentityTrustService);
  private readonly verificationDraft = inject(ChatVerificationDraftService);
  private lastContactTrustReview?: { scope: string; startedAt: number };

  private async reviewContactTrust(certifiedUserId?: string): Promise<void> {
    const session = this.auth.session();
    const conversation = this.conversation();
    const peer = conversation?.participants.find(p => !p.removedAt && p.userId !== session?.user.id);
    if (!session || !conversation || !peer || this.isGroupConversation() || this.destroyed || !this.threadViewActive
      || this.privateChatLocked() || this.privateChats.appLock.isContentLocked()
      || (certifiedUserId ? certifiedUserId !== peer.userId : !this.identityPendingDevices() && !this.identityChanged())
      || document.visibilityState === 'hidden' || navigator.onLine === false) return;
    const generation = this.auth.sessionGeneration?.();
    const scope = JSON.stringify([session.user.id, session.device.id, generation, conversation.id, peer.userId]);
    if (!certifiedUserId && this.lastContactTrustReview?.scope === scope && Date.now() - this.lastContactTrustReview.startedAt < 10_000) return;
    const review = this.lastContactTrustReview = { scope, startedAt: Date.now() };
    const current = () => {
      const live = this.auth.session();
      return this.lastContactTrustReview === review && !this.destroyed && this.threadViewActive
        && !this.privateChatLocked() && !this.privateChats.appLock.isContentLocked()
        && live?.user.id === session.user.id && live.device.id === session.device.id
        && this.auth.sessionGeneration?.() === generation && this.conversation()?.id === conversation.id;
    };
    try {
      await this.chat.refreshKnownContactIdentity(peer.userId, current);
      if (current() && !this.identityChanged() && this.attachmentError === IDENTITY_CHANGED_NOTICE) this.attachmentError = '';
    } catch { /* A failed recheck cannot authorize a device or erase a warning. */ }
  }

  identityChanged(): boolean {
    const current = this.auth.session();
    if (!current || this.isGroupConversation()) return false;
    return Boolean(this.conversation()?.participants.some(p => !p.removedAt && p.userId !== current.user.id && this.identityTrust.isChanged(JSON.stringify([current.user.id,current.device.id]),p.userId)));
  }
  identityPendingDevices(): number {
    const current=this.auth.session();
    if(!current||this.isGroupConversation())return 0;
    const peer=this.conversation()?.participants.find(p=>!p.removedAt&&p.userId!==current.user.id);
    return peer?this.identityTrust.pendingDeviceCount(JSON.stringify([current.user.id,current.device.id]),peer.userId):0;
  }
  identityDeviceAuthorized():number {
    const current=this.auth.session();
    if(!current||this.isGroupConversation())return 0;
    const peer=this.conversation()?.participants.find(p=>!p.removedAt&&p.userId!==current.user.id);
    return peer?this.identityTrust.recentAuthorization(JSON.stringify([current.user.id,current.device.id]),peer.userId):0;
  }
  async verifyIdentity(): Promise<void> {
    const conversation = this.conversation();
    const current = this.auth.session();
    if (this.destroyed || !conversation || !current || this.isGroupConversation()) return;
    const userId = conversation.participants.find(p => !p.removedAt && p.userId !== current.user.id)?.userId;
    if (!userId) return;
    this.saveComposerDraft(conversation.id);
    try {
      const opened = await this.router.navigate(['/app/identity', userId], { state: { identityReturnUrl: this.router.url } });
      if (!opened) this.verificationDraft.discard(conversation.id);
    } catch {
      this.verificationDraft.discard(conversation.id);
    }
  }

  identityErrorIsDuplicated(): boolean {
    return this.identityChanged() && this.attachmentError === IDENTITY_CHANGED_NOTICE;
  }

  private restoreVerificationDraft(conversationId: string): void {
    const saved = this.verificationDraft.take(conversationId);
    if (!saved || this.draft) return;
    this.draft = saved.text;
    this.deleteAfterRead = saved.deleteAfterRead ?? false;
    this.ttlSeconds = saved.ttlSeconds ?? -1;
  }

  private saveComposerDraft(conversationId: string): void {
    if (this.hasMessagePrivacyOverride()) {
      this.verificationDraft.save(conversationId, this.draft, { deleteAfterRead: this.deleteAfterRead, ttlSeconds: this.ttlSeconds });
    } else {
      this.verificationDraft.save(conversationId, this.draft);
    }
  }
  @ViewChild(IonContent) private content?: IonContent;
  private threadTimelineElement?: HTMLElement;
  @ViewChild('threadTimeline', { read: ElementRef }) set threadTimeline(timeline: ElementRef<HTMLElement> | undefined) {
    this.threadTimelineElement = timeline?.nativeElement;
    this.threadResizeObserver?.disconnect();
    if (!timeline || typeof ResizeObserver === 'undefined') return;
    this.threadResizeObserver = new ResizeObserver(() => this.followLatestAfterLayout());
    this.threadResizeObserver.observe(timeline.nativeElement);
    const viewport = timeline.nativeElement.parentElement;
    if (viewport) this.threadResizeObserver.observe(viewport);
  }
  @ViewChild('threadSearchInput') private threadSearchInput?: ElementRef<HTMLInputElement>;
  @ViewChild('incognitoModal') private incognitoModal?: IonModal;
  readonly canDismissIncognito = (_data?: unknown, role?: string) => !this.busyAction || role === 'incognito-start';
  @ViewChild('chatOptions') private chatOptions?: IonPopover;
  @ViewChild('micButton', { read: ElementRef }) private micButton?: ElementRef<HTMLElement>;
  @ViewChild('draftInput') private draftInput?: IonTextarea;
  readonly chat = inject(ChatService);
  private readonly account = inject(AccountService);
  readonly textOutbox = inject(TextOutboxService);
  readonly appSettings = inject(AppSettingsService);
  readonly realtime = inject(SignalrService);
  readonly calls = inject(CallsService);
  readonly social = inject(SocialService);
  readonly translate = inject(TranslateService);
  readonly auth = inject(AuthService);
  private readonly cdr = inject(ChangeDetectorRef);
  private readonly route = inject(ActivatedRoute);
  private readonly injector = inject(Injector);
  incognitoConfirmOpen = false;
  private readonly router = inject(Router);
  private readonly gestureController = inject(GestureController);
  private readonly toastController = inject(ToastController);
  private readonly actionSheetController = inject(ActionSheetController);
  private readonly nativeDevice = inject(NativeDeviceService);
  private readonly performanceMode = inject(PerformanceModeService);
  private readonly inlinePhotoTargets = viewChildren<ElementRef<HTMLButtonElement>>('inlinePhoto');
  private inlinePhotoWork: Promise<unknown> = Promise.resolve();
  private readonly privacyEnforcement = inject(PrivacyEnforcementService);
  private readonly captureConversationId = signal<string | null>(null);
  private readonly captureViewActive = signal(true);
  private routeSub?: Subscription;
  private raiseGestureHandle: PluginListenerHandle | null = null;
  private micGesture?: ReturnType<GestureController['create']>;
  private initialScrollRequestId = 0;
  private initialScrollDoneForConversation = '';
  private initialScrollTimers: number[] = [];
  private threadResizeObserver?: ResizeObserver;
  private threadFollowFrame: number | null = null;
  private threadReadFrame: number | null = null;
  private unreadReminderCheckedFor: string | null = null;
  private threadViewActive = true;
  private followingLatest = true;
  private messageScrollRequest = 0;
  openingLatest = true;
  loadingOlderHistory = false;
  olderHistoryError = false;
  initialUnreadMessageId: string | null = null;

  draft = '';
  sending = false;
  textSaving = false;
  textQueueError = '';
  readonly recoveringTextIds = new Set<string>();
  downloadingId: string | null = null;
  attachmentError = '';
  actionMessageId: string | null = null;
  editingMessage: ChatMessageVm | null = null;
  editDraft = '';
  forwardingMessage: ChatMessageVm | null = null;
  replyingMessage: ChatMessageVm | null = null;
  forwardQuery = '';
  selectedForwardIds = new Set<string>();
  selectionMode = false;
  readonly selectedMessageIds = signal<ReadonlySet<string>>(new Set());
  selectionError = '';
  bulkBusy = false;
  private selectionScope: MessageSelectionScope | null = null;
  private selectionEpoch = 0;
  forwardingSelectionIds: string[] = [];
  private forwardingCompleted = new Set<string>();
  chatMenuOpen = false;
  chatMenuEvent: Event | null = null;
  attachmentMenuOpen = false;
  attachmentMenuEvent: Event | null = null;
  pendingAttachmentMode: AttachmentMode = 'document';
  pendingAttachmentFiles: PendingAttachmentPreview[] = [];
  pendingAttachmentCaption = '';
  private pendingAttachmentDraftSeed = '';
  private pendingAttachmentSequence = 0;
  messageActionsOpen = false;
  messageActionEvent: Event | null = null;
  actionMessage: ChatMessageVm | null = null;
  reactionViewerMessage: ChatMessageVm | null = null;
  messageInfoMessage: ChatMessageVm | null = null;
  quotedReplies: Record<string, QuotedReplyVm> = {};
  contactInfoOpen = false;
  profileParticipantQuery = '';
  profileMediaFilter: 'all' | 'image' | 'video' | 'audio' = 'all';
  profileActionBusy = false;
  private contactInfoDismissPromise: Promise<void> | null = null;
  private contactInfoDismissResolver: (() => void) | null = null;
  private contactInfoDismissTimer: number | null = null;
  profilePhotoViewerUrl = '';
  profilePhotoViewerTitle = '';
  avatarActionsOpen = false;
  avatarActionsEvent: Event | null = null;
  avatarActionsPhotoUrl = '';
  mediaGalleryOpen = false;
  activeAudioPreview: MediaPreview | null = null;
  activeAudioName = '';
  activeAudioMessage: ChatMessageVm | null = null;
  activeAudioStarted = false;
  activeMediaPreview: MediaPreview | null = null;
  activeMediaFile: FileChatPayload | null = null;
  activeMediaMessage: ChatMessageVm | null = null;
  activeViewOnceTextMessage: ChatMessageVm | null = null;
  groupNameDraft = '';
  groupAvatarDraft: string | null = null;
  groupAvatarCropFile: File | null = null;
  groupSettingsDraft: GroupSettings = {
    editInfo: 'admins',
    sendMessages: 'all',
    addMembers: 'admins',
  };
  groupInfoBusy = false;
  groupInfoError = '';
  groupAddOpen = false;
  selectedGroupAddIds = new Set<string>();
  shareRecentGroupHistory = false;
  storyViewerQueue: Story[] = [];
  storyViewerIndex = 0;
  storyViewerProgress = 0;
  storyReply = '';
  storyReactionsOpen = false;
  storyStatsOpen = false;
  storyViewerUiHidden = false;
  storyBusyId = '';
  storyError = '';
  readonly storyReactionOptions = ['\u2764\uFE0F', '\u{1F602}', '\u{1F62E}', '\u{1F622}', '\u{1F44F}', '\u{1F525}'];
  emojiPanelOpen = false;
  policyPanelOpen = false;
  searchOpen = false;
  readonly searchQuery = signal('');
  readonly searchResults = computed(() => searchThreadMessages(this.messages(), this.searchQuery()));
  private readonly searchHitIds = computed(() => new Set(this.searchResults()));
  searchIndex = 0;
  showScrollToLatest = false;
  private messageTouch: { id: string; x: number; y: number; moved: boolean } | null = null;
  private composerGeneration = 0;
  private destroyed = false;
  busyAction = '';
  notice = '';
  deleteAfterRead = false;
  ttlSeconds = -1;
  private composerConversationId: string | null = null;
  recordingVoice = false;
  voiceStarting = false;
  voiceMode: VoiceComposerMode = 'idle';
  voiceElapsedSeconds = 0;
  voicePaused = false;
  voiceSlideX = 0;
  audioState: Record<string, { current: number; duration: number; playing: boolean }> = {};
  readonly ttlOptions = [
    { label: 'Predeterminado', labelKey: 'CHAT.TTL_DEFAULT', value: -1 },
    { label: 'Sin expirar', labelKey: 'CHAT.TTL_NONE', value: 0 },
    { label: '1 h', labelKey: 'COMMON.1_HOUR_SHORT', value: 3600 },
    { label: '24 h', labelKey: 'COMMON.24_HOURS_SHORT', value: 86400 },
    { label: '7 días', labelKey: 'COMMON.7_DAYS', value: 604800 },
  ];
  readonly conversation = computed(() => this.chat.selectedConversation());
  readonly threadHistory = computed(() => threadHistoryForDevice(this.chat.selectedMessages(), this.auth.session()?.device.createdAt, this.conversation()?.lastMessageAt));
  readonly threadLoading = computed(() => !this.threadHistory().deferred && this.chat.selectedMessagesLoading());
  readonly messages = computed(() => this.displayedMessages());
  readonly hasReadableMessages = computed(() => this.messages().some(message => !message.decryptError));
  readonly hasPendingMessages = computed(() => this.messages().some(message => message.decryptError));
  readonly checkingCopies = computed(() => this.hasPendingMessages() && !this.historyOffline()
    && (this.chat.selectedMessagesLoading() || this.chat.localHistoryCheckState() === 'checking'));
  readonly historyOffline = computed(() => this.performanceMode.offline());
  readonly showThreadHistoryNotice = computed(() => !!this.auth.deviceIdentityError() || this.auth.deviceIdentityNeedsRelink());
  private readonly historyViewActive = signal(true);
  private readonly historyPageVisible = signal(document.visibilityState !== 'hidden');
  readonly historyRescue = signal(false);
  readonly missingHistory = computed(() => this.threadHistory().deferred || this.hasPendingMessages());
  private readonly historyRepairScope = computed(() => {
    if (!this.historyViewActive() || !this.historyPageVisible() || this.privateChatLocked() || this.historyOffline() || !this.missingHistory()) return '';
    const id = this.conversation()?.id;
    const session = this.auth.session();
    return session && id ? JSON.stringify([session.user.id, session.device.id, this.auth.sessionGeneration?.(), id, this.chat.historyWake?.()]) : '';
  });
  private voiceRecorder: MediaRecorder | null = null;
  private voiceStream: MediaStream | null = null;
  private voiceChunks: Blob[] = [];
  private voiceStartedAt = 0;
  private voicePauseStartedAt = 0;
  private voicePausedDurationMs = 0;
  private voiceTimer: number | null = null;
  private voiceStartPromise: Promise<void> | null = null;
  private voiceGeneration = 0;
  private voiceContext: { conversationId: string; userId: string; deviceId: string; composerGeneration: number } | null = null;
  private voiceStopPromise: Promise<File | null> | null = null;
  private messagePressTimer: number | null = null;
  private avatarPressTimer: number | null = null;
  private suppressAvatarClickUntil = 0;
  private readonly defaultStoryDurationMs = 5000;
  private storyProgressDurationMs = this.defaultStoryDurationMs;
  private storyProgressTimer: number | null = null;
  private storyProgressStartedAt = 0;
  private storyProgressElapsed = 0;
  private storyPaused = false;
  private storyPointerStartedAt = 0;
  private storyPointerStartY = 0;
  private readonly quotedReplyCache = new Map<string, QuotedReplyVm>();
  private readonly quotedReplyLoads = new Set<string>();
  private groupRoomRefreshTimer: number | null = null;
  private viewerRequestEpoch = 0;
  private viewerScope = '';
  private viewerOnceLease: { messageId:string; openedAt:string; userId:string; deviceId:string; scope:string }|null = null;
  private viewerOnceMessage:ChatMessageVm|null = null;
  private viewerWasListed = false;
  private viewerExpiryTimer: number | null = null;

  constructor() {
    effect(onCleanup => {
      const scope = this.historyRepairScope();
      this.historyRescue.set(false);
      if (!scope) return;
      untracked(() => {
        const id = this.conversation()!.id;
        const refresh = () => this.chat.revisitHistory?.(id);
        const current = () => scope === this.historyRepairScope() && document.visibilityState !== 'hidden';
        if (current()) refresh();
        onCleanup(historyRepairWindow(current, refresh, () => this.historyRescue.set(true)));
      });
    });
    effect(() => {
      const locked = this.privateChatLocked();
      untracked(() => {
        if (!locked) return;
        this.privateChatProtectionOpen = false;
        this.closeChatMenu(); this.closeMessageActions(); this.closeAttachmentMenu();
        this.closeReactionViewer(); this.closeMessageInfo(); this.closeContactInfo();
        this.closeProfilePhotoViewer(); this.closeMediaGallery(); this.closeForward(); this.closeSearch();
        this.closeStoryViewer(); this.closeStoryStats();
        this.cancelSelection();
        this.emojiPanelOpen = false; this.policyPanelOpen = false;
        this.clearPendingAttachments(false); ++this.composerGeneration;
        void this.cancelVoiceNote();
      });
    });
    addIcons({
      arrowBackOutline,
      callOutline,
      checkmarkDoneOutline,
      documentAttachOutline,
      downloadOutline,
      ellipsisHorizontalOutline,
      happyOutline,
      imageOutline,
      micOutline,
      pauseCircleOutline,
      attachOutline,
      arrowRedoOutline,
      archiveOutline,
      albumsOutline,
      atOutline,
      banOutline,
      cameraOutline,
      checkmarkOutline,
      timeOutline,
      chevronDownOutline,
      chevronUpOutline,
      chevronForwardOutline,
      closeOutline,
      copyOutline,
      createOutline,
      documentTextOutline,
      informationCircleOutline,
      languageOutline,
      lockClosedOutline,
      lockOpenOutline,
      logOutOutline,
      personCircleOutline,
      personAddOutline,
      personRemoveOutline,
      playCircleOutline,
      returnDownBackOutline,
      sendOutline,
      searchOutline,
      shieldCheckmarkOutline,
      trashOutline,
      videocamOutline,
      volumeHighOutline,
    });

    effect(() => {
      const conversation = this.conversation();
      const userId = this.auth.session()?.user.id;
      const captureInChat = this.captureViewActive() && conversation && conversation.id === this.captureConversationId()
        && conversation.participants.some(participant => !participant.removedAt && participant.userId === userId);
      untracked(() => this.privacyEnforcement.setActiveConversation(this, captureInChat ? conversation : null));
    });
    effect(() => {
      this.auth.session(); this.conversation();
      untracked(() => { if (this.selectionMode && !this.selectionCurrent()) this.cancelSelection(); });
    });

    effect(cleanup => {
      const scope = this.messageViewerScope();
      const targets = this.inlinePhotoTargets();
      const enabled = this.captureViewActive() && !this.performanceMode.efficiencyMode() && !this.performanceMode.offline();
      const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
      if (!scope || !enabled || !targets.length || typeof IntersectionObserver === 'undefined'
        || connection?.saveData || ['2g', 'slow-2g'].includes(connection?.effectiveType ?? '')) return;
      let disposed = false;
      const observer = new IntersectionObserver(entries => {
        for (const entry of entries) {
          const messageId = (entry.target as HTMLButtonElement).dataset['inlinePhoto'];
          if (!entry.isIntersecting || !messageId) continue;
          observer.unobserve(entry.target);
          this.inlinePhotoWork = this.inlinePhotoWork.then(async () => {
            if (disposed || scope !== this.messageViewerScope() || document.visibilityState !== 'visible') return;
            const currentPhoto = () => this.messages().slice(-8).find(message => message.id === messageId);
            const message = currentPhoto();
            const file = message && this.chat.asFile(message.payload);
            const mime = file && this.chat.fileMime(file);
            if (!message || !file || !mime || !['image/jpeg', 'image/png', 'image/webp'].includes(mime.toLowerCase()) || message.deleteAfterRead
                || !file.size || file.size > 1024 * 1024 || !this.canOpenMessageViewer(message)) return;
            await this.chat.ensureMediaPreview(message.payload, {
              current: () => !disposed && scope === this.messageViewerScope() && document.visibilityState === 'visible'
                && currentPhoto()?.payload === message.payload && this.canOpenMessageViewer(message),
              maxEncryptedBytes: 1024 * 1024 + 4096,
            });
          }).catch(() => undefined);
        }
      }, { threshold: .1 });
      for (const { nativeElement } of targets.slice(-8)) observer.observe(nativeElement);
      cleanup(() => { disposed = true; observer.disconnect(); });
    });

    effect(() => {
      const conversationId = this.conversation()?.id ?? '';
      const messages = this.messages();
      const canRead = this.captureViewActive() && !this.privateChatLocked() && !this.privateChats.appLock.isContentLocked();
      untracked(() => {
        this.refreshQuotedReplies(conversationId, messages);
        if (canRead) this.scheduleVisibleRead();
      });
    });
    effect(() => {
      this.auth.session(); this.auth.sessionGeneration?.(); this.conversation();
      this.privateChatLocked();
      this.privateChats?.appLock?.isContentLocked?.();
      const messages = this.messages();
      untracked(() => this.reconcileMessageViewers(messages));
    });
  }

  ngOnInit(): void {
    this.routeSub = this.route.paramMap.subscribe((params) => {
      const id = params.get('conversationId');
      this.captureConversationId.set(id);
      if (id) {
        if (this.composerConversationId && this.composerConversationId !== id) {
          if (!this.editingMessage && !this.textSaving) this.saveComposerDraft(this.composerConversationId);
          this.draft = '';
        }
        this.composerConversationId = id;
        this.unreadReminderCheckedFor = null;
        this.clearInitialScrollTimers(); this.openingLatest = true;
        this.followingLatest = true;
        this.showScrollToLatest = false;
        this.loadingOlderHistory = false;
        this.olderHistoryError = false;
        this.cancelSelection();
        void this.cancelVoiceNote();
        this.clearPendingAttachments(false);
        ++this.composerGeneration;
        this.sending = false;
        this.textSaving = false;
        this.textQueueError = '';
        this.replyingMessage = null;
        this.editingMessage = null;
        this.closeSearch();
        this.resetMessagePolicy();
        this.emojiPanelOpen = false;
        this.restoreVerificationDraft(id);
        const requestId = ++this.initialScrollRequestId;
        void this.chat.selectConversation(id).then(() => {
          if (this.destroyed || requestId !== this.initialScrollRequestId || !this.threadViewActive) return;
          this.refreshActiveGroupCallBanner(id);
          const conversation = this.conversation();
          void this.reviewContactTrust();
          void this.refreshConversationStories(conversation);
          this.scheduleInitialScroll(id, { force: true });
          this.openPendingContactInfo();
        });
      }
    });
    const infoSubscription = this.route.queryParamMap?.subscribe(params => {
      this.pendingContactInfoId = params.get('info') === '1' ? this.privateConversationId() : null;
      this.openPendingContactInfo();
    });
    if (infoSubscription) this.routeSub.add(infoSubscription);
    this.routeSub.add(this.realtime.events$.subscribe(event => {
      if (event.type === 'connected' || event.type === 'reconnected') void this.reviewContactTrust();
      if (event.type !== 'device.listChanged') return;
      const certified = event.payload as { userId?: unknown; identityCertified?: boolean; revokedAt?: string } | undefined;
      if ((certified?.identityCertified === true || certified?.revokedAt) && typeof certified.userId === 'string' && certified.userId) {
        void this.reviewContactTrust(certified.userId);
      }
    }));
    void this.bindRaiseGestures();
    queueMicrotask(() => this.cdr.detectChanges());
  }

  ngAfterViewInit(): void {
    this.bindVoiceGesture();
    window.requestAnimationFrame(() => {
      this.bindVoiceGesture();
      this.cdr.detectChanges();
    });
  }

  ionViewDidEnter(): void {
    this.historyViewActive?.set(true);
    this.threadViewActive = true;
    void this.reviewContactTrust();
    this.captureViewActive.set(true);
    this.stopGroupRoomRefresh();
    this.groupRoomRefreshTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') this.refreshActiveGroupCallBanner(this.conversation()?.id);
    }, 15_000);
    const conversationId = this.conversation()?.id;
    if (conversationId) {
      this.restoreVerificationDraft(conversationId);
      this.scheduleVisibleRead();
      this.refreshActiveGroupCallBanner(conversationId);
      void this.refreshConversationStories();
    }
    window.requestAnimationFrame(() => {
      if (this.destroyed || !this.threadViewActive) return;
      this.cdr.detectChanges();
      this.scheduleInitialScroll(conversationId);
      this.followLatestAfterLayout();
    });
  }

  @HostListener('window:focus')
  handleWindowFocus(): void {
    void this.reviewContactTrust();
    const conversationId = this.conversation()?.id;
    if (conversationId) {
      if (this.threadViewActive) this.scheduleVisibleRead();
      this.refreshActiveGroupCallBanner(conversationId);
      void this.refreshConversationStories();
    }
  }

  @HostListener('window:blur')
  cancelVoiceOnBlur(): void {
    if ((this.voiceComposerActive() || this.voiceStarting || this.recordingVoice) && !this.sending) void this.cancelVoiceNote();
  }

  @HostListener('document:visibilitychange')
  cancelHiddenVoiceCapture(): void {
    this.historyPageVisible?.set(document.visibilityState !== 'hidden');
    if (document.visibilityState === 'hidden') this.cancelVoiceOnBlur();
    else { this.scheduleVisibleRead(); void this.reviewContactTrust(); }
  }

  ionViewWillLeave(): void {
    this.historyViewActive?.set(false);
    this.threadViewActive = false;
    this.unreadReminderCheckedFor = null;
    this.lastContactTrustReview = undefined;
    this.captureViewActive.set(false);
    this.stopInitialScroll();
    ++this.messageScrollRequest;
    void this.closeViewOnceText(); void this.closeAudioPreview(); void this.closeMediaViewer();
    this.discardMessageViewers();
    this.privateChats.relock();
    this.stopGroupRoomRefresh();
    ++this.composerGeneration;
    void this.cancelVoiceNote();
    this.clearPendingAttachments(false);
  }

  private stopGroupRoomRefresh(): void {
    if (this.groupRoomRefreshTimer !== null) window.clearInterval(this.groupRoomRefreshTimer);
    this.groupRoomRefreshTimer = null;
  }

  canLoadOlderHistory(): boolean {
    return !this.openingLatest && (!this.threadHistory().deferred || this.hasReadableMessages())
      && this.chat.hasOlderMessages(this.conversation()?.id);
  }

  async loadOlderMessages(event?: Event): Promise<void> {
    const infinite = event?.target as HTMLIonInfiniteScrollElement | undefined;
    const conversationId = this.conversation()?.id;
    if (!conversationId || this.openingLatest || this.loadingOlderHistory) {
      await infinite?.complete();
      return;
    }
    this.loadingOlderHistory = true;
    this.olderHistoryError = false;
    this.followingLatest = false;
    const content = this.content;
    const requestId = this.initialScrollRequestId;
    const current = () => !this.destroyed && this.initialScrollRequestId === requestId && this.conversation()?.id === conversationId;
    try {
      const scrollElement = await content?.getScrollElement().catch(() => null);
      if (!current()) return;
      const previousHeight = scrollElement?.scrollHeight ?? 0;
      const previousTop = scrollElement?.scrollTop ?? 0;
      const loaded = await this.chat.loadOlderMessages(conversationId);
      if (!current() || !this.threadViewActive || !loaded) return;
      this.cdr.detectChanges();
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      if (current() && this.threadViewActive && content === this.content && scrollElement && previousHeight > 0) {
        const delta = scrollElement.scrollHeight - previousHeight;
        await content?.scrollToPoint(0, previousTop + Math.max(0, delta), 0);
        this.onThreadScroll();
      }
    } catch {
      if (current()) this.olderHistoryError = true;
    } finally {
      if (current()) this.loadingOlderHistory = false;
      await infinite?.complete();
    }
  }

  ngOnDestroy(): void {
    void this.closeViewOnceText(); void this.closeAudioPreview(); void this.closeMediaViewer();
    this.discardMessageViewers();
    void this.closeChatMenu();
    this.stopGroupRoomRefresh();
    this.destroyed = true;
    this.cancelSelection();
    ++this.composerGeneration;
    this.finishContactInfoDismiss();
    const conversationId = this.conversation()?.id;
    if (conversationId) {
      void this.chat.sendTyping(conversationId, 'stopped', { force: true });
    }
    this.routeSub?.unsubscribe();
    void this.raiseGestureHandle?.remove();
    this.micGesture?.destroy();
    this.clearInitialScrollTimers();
    this.threadResizeObserver?.disconnect();
    if (this.threadFollowFrame !== null) window.cancelAnimationFrame(this.threadFollowFrame);
    if (this.threadReadFrame !== null) window.cancelAnimationFrame(this.threadReadFrame);
    this.cancelMessagePress();
    this.cancelAvatarPress();
    this.closeAudioPreview();
    this.closeMediaViewer();
    this.privacyEnforcement.clearActiveConversation(this);
    this.clearPendingAttachments(false);
    this.stopVoiceTimer();
    this.stopStoryProgress();
    void this.cancelVoiceNote();
  }

  canScheduleText(): boolean {
    return !this.editingMessage && !this.voiceComposerActive() && !this.textSaving && !this.sending
      && !!this.draft.trim() && !this.isBlocked() && !this.privateChatLocked() && this.canSendMessages();
  }
  scheduledTextContext(): string {
    const session = this.auth.session();
    return JSON.stringify([session?.user.id, session?.device.id, this.auth.sessionGeneration?.(), this.conversation()?.id, this.composerGeneration]);
  }
  scheduledTexts() {
    return this.textOutbox.forConversation(this.conversation()?.id ?? '')
      .filter(entry => entry.scheduledFor && !entry.scheduleStartedAt && !this.textOutbox.isRetiring(entry));
  }
  async scheduleText(at: number): Promise<void> { if (this.canScheduleText()) await this.send(at); }
  async cancelScheduledText(id: string): Promise<void> {
    if (this.privateChatLocked() || !this.scheduledTexts().some(entry => entry.id === id)) return;
    const context = this.scheduledTextContext();
    try { await this.textOutbox.discard(id); }
    catch (error) { if (context === this.scheduledTextContext()) this.textQueueError = error instanceof Error ? error.message : 'No se pudo cancelar el mensaje programado.'; }
  }

  async send(scheduleAt?: number): Promise<void> {
    const conversation = this.conversation();
    if (scheduleAt !== undefined && !this.canScheduleText()) return;
    if (this.editingMessage) {
      await this.submitEdit();
      return;
    }
    if (!conversation || !this.draft.trim() || (this.sending && this.hasMessagePrivacyOverride()) || this.textSaving || this.isBlocked() || this.privateChatLocked()) {
      return;
    }
    if (!this.canSendMessages()) {
      this.attachmentError = this.tr('CHAT.ADMINS_ONLY_MESSAGES', 'Solo los admins pueden enviar mensajes en este grupo.');
      return;
    }
    const session = this.auth.session();
    if (!session) return;
    const text = this.draft;
    const generation = this.composerGeneration;
    const reply = this.replyingMessage;
    this.textSaving = true;
    try {
      await this.textOutbox.enqueue(conversation, text, this.currentPolicy(), scheduleAt);
      if (!this.composerContextCurrent(conversation.id, session.user.id, session.device.id, generation)) return;
      if (this.draft === text) this.draft = '';
      if (this.replyingMessage === reply) this.replyingMessage = null;
      this.resetMessagePolicy();
      this.textQueueError = '';
      this.emojiPanelOpen = false;
      if (scheduleAt !== undefined) this.notice = this.tr('SCHEDULE.SAVED', 'Mensaje programado en este dispositivo.');
      else this.scrollBottom();
      void this.chat.sendTyping(conversation.id, 'stopped', { force: true }).catch(() => undefined);
    } catch (error) {
      if (this.composerContextCurrent(conversation.id, session.user.id, session.device.id, generation)) {
        this.textQueueError = error instanceof Error ? error.message : 'No se pudo guardar el mensaje pendiente.';
      }
    } finally {
      if (this.composerContextCurrent(conversation.id, session.user.id, session.device.id, generation)) this.textSaving = false;
    }
  }

  failedTextAttempt(): TextSendAttempt | null {
    const session = this.auth.session(); const conversation = this.conversation();
    if (!session || !conversation || this.privateChatLocked()) return null;
    const entry = this.textOutbox.forConversation(conversation.id).find(row => row.blocked && !this.textOutbox.isRetiring(row)
      && row.senderUserId === session.user.id && row.senderDeviceId === session.device.id);
    return entry ? { message: entry, text: entry.payload.text || '', policy: {}, userId: session.user.id,
      deviceId: session.device.id, generation: this.composerGeneration } : null;
  }

  pendingTextStatus(): string {
    const conversation = this.conversation();
    if (!conversation || this.privateChatLocked()) return '';
    const entry = this.textOutbox.forConversation(conversation.id).find(row => !row.scheduledFor || row.scheduleStartedAt);
    return entry && (!entry.blocked || this.textOutbox.isRetiring(entry)) ? this.textOutbox.failureMessage(entry) : '';
  }

  retryFailedText(): Promise<void> { return this.recoverFailedText('retry'); }
  discardFailedText(): Promise<void> { return this.recoverFailedText('discard'); }

  private async recoverFailedText(action: 'retry' | 'discard'): Promise<void> {
    const attempt = this.failedTextAttempt();
    if (!attempt || this.sending || this.recoveringTextIds.has(attempt.message.id)) return;
    if (action === 'retry' && (this.isBlocked() || !this.canSendMessages())) return;
    const { id, conversationId } = attempt.message;
    this.recoveringTextIds.add(id);
    this.textQueueError = '';
    try {
      await this.textOutbox[action](id);
    } catch (error) {
      if (this.composerContextCurrent(conversationId, attempt.userId, attempt.deviceId, attempt.generation)) {
        this.textQueueError = error instanceof Error ? error.message : action === 'retry'
          ? 'No se pudo reintentar el mensaje pendiente.' : 'No se pudo eliminar el mensaje pendiente.';
      }
    } finally {
      this.recoveringTextIds.delete(id);
    }
  }

  private displayedMessages(): ChatMessageVm[] {
    const confirmed = this.threadHistory().visible;
    const session = this.auth.session(); const conversation = this.conversation();
    if (!session || !conversation || this.privateChatLocked()) return confirmed;
    const queued = this.textOutbox.forConversation(conversation.id);
    if (!queued.length) return confirmed;
    const confirmedIds = new Set(this.chat.selectedMessages().filter(message => message.mine).map(message => message.clientMessageId));
    const pending = queued.filter(row => (!row.scheduledFor || row.scheduleStartedAt) && !this.textOutbox.isRetiring(row)
      && row.senderUserId === session.user.id && row.senderDeviceId === session.device.id && !confirmedIds.has(row.clientMessageId));
    return pending.length ? [...confirmed, ...pending] : confirmed;
  }

  openHistoryLink(): void {
    void this.router.navigate(['/app/account'], { fragment: 'account-link' });
  }

  async offerIncognito(): Promise<void> {
    await this.chatOptions?.dismiss();
    this.chatMenuOpen = false;
    this.incognitoConfirmOpen = true;
  }

  async startIncognito(): Promise<void> {
    const conversation = this.conversation();
    const session = this.auth.session();
    if (!conversation || !session || this.chat.isGroup(conversation) || this.chat.isSelfConversation(conversation) || this.busyAction) return;
    const peer = conversation.participants.find(member => member.userId !== session.user.id && !member.removedAt);
    if (!peer || this.isBlocked() || this.privateChatLocked()) return;
    const generation = this.auth.sessionGeneration();
    const vault = this.injector.get(VaultService);
    let createdRoomId = '';
    this.notice = '';
    this.busyAction = 'incognito';
    try {
      const room = await vault.createRoom({
        name: 'Chat incógnito', accessMode: 'InviteOnly', retentionMode: 'BurnOnExit',
        invitedUserIds: [peer.userId], notifyInChat: false,
      });
      createdRoomId = room.id;
      if (generation !== this.auth.sessionGeneration()) return;
      if (this.destroyed) { await vault.leaveRoom(room.id).catch(() => undefined); return; }
      await this.incognitoModal?.dismiss(undefined, 'incognito-start');
      if (this.destroyed || generation !== this.auth.sessionGeneration()) {
        if (generation === this.auth.sessionGeneration()) await vault.leaveRoom(room.id).catch(() => undefined);
        return;
      }
      this.incognitoConfirmOpen = false;
      if (!await this.router.navigate(['/app/vault'], {queryParams: {room: room.id, mode: 'incognito', from: conversation.id}})) {
        await vault.leaveRoom(room.id).catch(() => undefined);
        this.notice = 'No se pudo abrir la sala. Vuelve a intentarlo.';
      }
    } catch (error) {
      if (createdRoomId && generation === this.auth.sessionGeneration()) await vault.leaveRoom(createdRoomId).catch(() => undefined);
      if (!this.destroyed && generation === this.auth.sessionGeneration()) this.notice = error instanceof Error ? error.message : 'No se pudo abrir el chat incógnito.';
    } finally {
      if (!this.destroyed && generation === this.auth.sessionGeneration()) this.busyAction = '';
    }
  }

  async back(): Promise<void> {
    if(this.selectionMode){this.cancelSelection();return;}
    const community = this.route?.snapshot?.queryParamMap?.get('community');
    if (community && /^[A-Za-z0-9_-]{1,128}$/.test(community)) {
      await this.router.navigate(['/app/communities'], {queryParams: {id:community,...(this.route.snapshot.queryParamMap.get('communityFrom')==='chats'?{from:'chats'}:{})}});
      return;
    }
    await this.router.navigateByUrl('/app/chats');
  }

  openMessageLink(event:MouseEvent,href:string):void{
    event.stopPropagation();
    if(event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;
    const route=internalInvitationRoute(href);
    if(route){event.preventDefault();void this.router.navigateByUrl(route);}
  }

  attachFiles(event: Event, mode: AttachmentMode = 'document'): void {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    const conversation = this.conversation();
    if (!conversation || !files.length || this.sending || this.isBlocked() || this.voiceComposerActive()) {
      return;
    }
    if (!this.canSendMessages()) {
      this.attachmentError = this.tr('CHAT.ADMINS_ONLY_FILES', 'Solo los admins pueden enviar archivos en este grupo.');
      return;
    }

    this.attachmentError = '';
    this.preparePendingAttachments(files, mode);
  }

  @HostListener('paste', ['$event'])
  handlePaste(event: ClipboardEvent): void {
    const files = this.clipboardImageFiles(event);
    if (!files.length) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();

    const conversation = this.conversation();
    if (!conversation || this.sending || this.chat.uploading() || this.voiceComposerActive()) {
      return;
    }
    if (!this.canSendMessages()) {
      this.attachmentError = this.tr('CHAT.ADMINS_ONLY_FILES', 'Solo los admins pueden enviar archivos en este grupo.');
      return;
    }

    this.attachmentError = '';
    this.notice = '';
    this.closeAttachmentMenu();
    this.closeChatMenu();
    this.closeMessageActions();
    this.emojiPanelOpen = false;
    this.preparePendingAttachments(files, 'media');
    this.cdr.detectChanges();
  }

  async sendPendingAttachments(): Promise<void> {
    const conversation = this.conversation();
    const session = this.auth.session();
    const generation = this.composerGeneration;
    const items = [...this.pendingAttachmentFiles];
    if (!conversation || !session || !items.length || this.sending || this.textSaving || this.chat.uploading() || this.isBlocked()) {
      return;
    }
    if (!this.canSendMessages()) {
      this.attachmentError = this.tr('CHAT.ADMINS_ONLY_FILES', 'Solo los admins pueden enviar archivos en este grupo.');
      return;
    }

    const caption = this.pendingAttachmentCaption.trim();
    const draftSeed = this.pendingAttachmentDraftSeed;
    const mode = this.pendingAttachmentMode === 'media' ? 'media' : 'document';
    const current = () => this.composerContextCurrent(conversation.id, session.user.id, session.device.id, generation);
    this.attachmentError = '';
    this.sending = true;
    let lastError = '';
    let sent = 0;
    try {
      const policy = this.currentPolicy();
      for (const item of items) {
        if (!current() || this.isBlocked() || !this.canSendMessages()) break;
        try {
          await this.chat.sendFile(conversation, item.file, {
            policy,
            mode,
            caption: sent === 0 ? caption : '',
          });
          sent += 1;
          if (!current()) return;
          this.removePendingAttachment(item.id, true);
        } catch (error) {
          if (!current()) return;
          lastError = this.attachmentFailureMessage(error);
          if (this.isUploadLimitError(lastError)) {
            await this.showPremiumToast(lastError);
          }
        }
      }
      if (!current()) return;
      this.attachmentError = lastError;
      if (sent > 0) {
        if (draftSeed && this.draft.trim() === draftSeed) {
          this.draft = '';
          await this.chat.sendTyping(conversation.id, 'stopped', { force: true });
        }
        if (!this.pendingAttachmentFiles.length) {
          this.clearPendingAttachments(false);
          this.resetMessagePolicy();
        }
        else if (caption) this.pendingAttachmentCaption = '';
        this.scrollBottom();
      }
    } catch (error) {
      if (current()) this.attachmentError = this.attachmentFailureMessage(error);
    } finally {
      if (current()) this.sending = false;
    }
  }

  cancelPendingAttachments(): void {
    if (this.sending || this.chat.uploading()) return;
    this.clearPendingAttachments(true);
  }

  private attachmentFailureMessage(error: unknown): string {
    const status = typeof error === 'object' && error !== null && 'status' in error ? Number(error.status) : NaN;
    if (status === 402) return this.tr('CHAT.ERROR_UPLOAD_STORAGE_BLOCKED', 'El proveedor de archivos ha bloqueado las subidas por cuota o facturación. Conservamos tus archivos seleccionados.');
    if (status === 0) return this.tr('CHAT.ERROR_UPLOAD_OFFLINE', 'No hay conexión para subir el archivo. Tu selección sigue aquí; vuelve a intentar cuando tengas señal.');
    if (status === 429 || status >= 500) return this.tr('CHAT.ERROR_UPLOAD_SERVICE', 'El servicio de archivos no está disponible ahora. Conservamos tu selección para reintentar.');
    return error instanceof Error ? error.message : this.tr('CHAT.ERROR_UPLOAD_ATTACHMENT', 'No se pudo subir el adjunto.');
  }

  addPendingAttachments(files: File[]): void {
    if (this.sending || this.chat.uploading() || this.isBlocked() || !this.canSendMessages()) return;
    this.pendingAttachmentFiles = [...this.pendingAttachmentFiles, ...this.pendingPreviews(files)];
  }

  removePendingAttachment(id: number, uploaded = false): void {
    if (!uploaded && (this.sending || this.chat.uploading())) return;
    const item = this.pendingAttachmentFiles.find(candidate => candidate.id === id);
    if (item?.url) URL.revokeObjectURL(item.url);
    this.pendingAttachmentFiles = this.pendingAttachmentFiles.filter(candidate => candidate.id !== id);
    if (!this.pendingAttachmentFiles.length && !uploaded) this.clearPendingAttachments(true);
  }

  replacePendingAttachment(change: { id: number; file: File }): void {
    if (this.sending || this.chat.uploading()) return;
    const item = this.pendingAttachmentFiles.find(candidate => candidate.id === change.id);
    if (!item || !change.file.size) return;
    if (item.url) URL.revokeObjectURL(item.url);
    this.pendingAttachmentFiles = this.pendingAttachmentFiles.map(candidate => candidate === item
      ? { ...item, file: change.file, url: URL.createObjectURL(change.file) } : candidate);
  }

  pendingAttachmentTitle(): string {
    const count = this.pendingAttachmentFiles.length;
    if (!count) {
      return this.tr('CHAT.ATTACHMENT', 'Adjunto');
    }
    return count === 1 ? this.pendingAttachmentFiles[0].file.name : `${count} ${this.tr('COMMON.FILES', 'archivos')}`;
  }

  pendingAttachmentSubtitle(): string {
    const total = this.pendingAttachmentFiles.reduce((sum, item) => sum + item.file.size, 0);
    return `${this.formatBytes(total)} ${this.tr('COMMON.E2EE_ENCRYPTED', 'cifrado extremo a extremo')}`;
  }

  pendingFileSize(file: File): string {
    return this.formatBytes(file.size);
  }

  isPendingImage(file: File): boolean {
    return file.type.startsWith('image/');
  }

  isPendingVideo(file: File): boolean {
    return file.type.startsWith('video/');
  }

  async download(message: ChatMessageVm): Promise<void> {
    if (this.isPendingViewOnce(message)) {
      await this.openViewOnce(message);
      return;
    }
    if (!this.canExportMessage(message)) {
      this.attachmentError = this.tr('CHAT.DOWNLOAD_BLOCKED', 'La privacidad del remitente no permite guardar este archivo.');
      return;
    }
    if (this.downloadingId) {
      return;
    }
    this.downloadingId = message.id;
    this.attachmentError = '';
    try {
      await this.chat.downloadAttachment(message.payload, this.conversation(), true);
      if (this.shouldMarkViewOnceOpened(message)) {
        await this.chat.markMessageOpened(message);
      }
    } catch (error) {
      this.attachmentError = error instanceof Error ? error.message : this.tr('CHAT.ERROR_OPEN_ATTACHMENT', 'No se pudo abrir el adjunto.');
    } finally {
      this.downloadingId = null;
    }
  }

  async preview(message: ChatMessageVm): Promise<void> {
    if (this.isPendingViewOnce(message)) {
      await this.openViewOnce(message);
      return;
    }
    if (this.downloadingId) {
      return;
    }
    this.downloadingId = message.id;
    this.attachmentError = '';
    try {
      await this.chat.ensureMediaPreview(message.payload);
      if (this.shouldMarkViewOnceOpened(message)) {
        await this.chat.markMessageOpened(message);
      }
    } catch (error) {
      this.attachmentError = error instanceof Error ? error.message : this.tr('CHAT.ERROR_PREVIEW_ATTACHMENT', 'No se pudo previsualizar el adjunto.');
    } finally {
      this.downloadingId = null;
    }
  }

  async openMediaItem(message: ChatMessageVm): Promise<void> {
    if (!this.canOpenMessageViewer(message)) return;
    const file = this.chat.asFile(message.payload);
    if (!file) {
      return;
    }
    if (this.chat.isAudio(file) || file.voiceNote) {
      await this.openAudioPreview(message);
      return;
    }
    if (!this.chat.isImage(file) && !this.chat.isVideo(file)) {
      if (this.isPendingViewOnce(message)) {
        // A generic file has no safe in-app single-view renderer. Do not recurse
        // through preview -> openViewOnce, or export it to another application.
        this.attachmentError = this.tr('CHAT.VIEW_ONCE_UNSUPPORTED_FILE', 'Este archivo no tiene un visor de una sola visualización. Usa texto, fotos, videos o audio.');
        return;
      }
      await this.preview(message);
      return;
    }
    if (this.downloadingId) {
      return;
    }
    const request = this.beginMessageViewerRequest(message);
    if (!request) return;

    this.downloadingId = message.id;
    this.attachmentError = '';
    try {
      const preview = await this.chat.ensureMediaPreview(message.payload);
      if (preview && request.current()) {
        if (!await this.claimMessageViewer(message, request)) return;
        this.activeMediaPreview = preview;
        this.activeMediaFile = file;
        this.activeMediaMessage = message;
        this.scheduleViewerExpiry(message);
      }
    } catch (error) {
      if (request.current()) this.attachmentError = error instanceof Error ? error.message : this.tr('CHAT.ERROR_OPEN_ATTACHMENT', 'No se pudo abrir el adjunto.');
    } finally {
      request.finish();
      if(message.deleteAfterRead&&this.activeMediaMessage?.id!==message.id&&request.contextCurrent())this.chat.releaseViewOncePreview?.(message);
      if(request.contextCurrent())this.clearMessageViewerTracking();
    }
  }

  async openAudioPreview(message: ChatMessageVm): Promise<void> {
    if (!this.canOpenMessageViewer(message)) return;
    const file = this.chat.asFile(message.payload);
    if (!file || this.downloadingId) {
      return;
    }
    const request = this.beginMessageViewerRequest(message);
    if (!request) return;

    this.downloadingId = message.id;
    this.attachmentError = '';
    try {
      const preview = await this.chat.ensureMediaPreview(message.payload);
      if (preview && request.current()) {
        if (!await this.claimMessageViewer(message, request)) return;
        this.activeAudioPreview = preview;
        this.activeAudioName = file.voiceNote ? this.tr('CHAT.VOICE_NOTE', 'Nota de voz') : this.chat.fileName(file);
        this.activeAudioMessage = message;
        this.activeAudioStarted = false;
        this.scheduleViewerExpiry(message);
      }
    } catch (error) {
      if (request.current()) this.attachmentError = error instanceof Error ? error.message : this.tr('CHAT.ERROR_PLAY_AUDIO', 'No se pudo reproducir el audio.');
    } finally {
      request.finish();
      if(message.deleteAfterRead&&this.activeAudioMessage?.id!==message.id&&request.contextCurrent())this.chat.releaseViewOncePreview?.(message);
      if(request.contextCurrent())this.clearMessageViewerTracking();
    }
  }

  async closeAudioPreview(): Promise<void> {
    const message = this.activeAudioMessage;
    const shouldMark = Boolean(message && !this.ownsMessageViewerLease(message) && this.viewerScope === this.messageViewerScope() && this.canOpenMessageViewer(message) && this.shouldMarkViewOnceOpened(message));
    this.activeAudioPreview = null;
    this.activeAudioName = '';
    this.activeAudioMessage = null;
    this.activeAudioStarted = false;
    this.clearMessageViewerTracking();
    if (message && shouldMark) {
      await this.chat.markMessageOpened(message).catch(() => undefined);
    }
  }

  async closeMediaViewer(): Promise<void> {
    const message = this.activeMediaMessage;
    const shouldMark = Boolean(message && !this.ownsMessageViewerLease(message) && this.viewerScope === this.messageViewerScope() && this.canOpenMessageViewer(message) && this.shouldMarkViewOnceOpened(message));
    this.activeMediaPreview = null;
    this.activeMediaFile = null;
    this.activeMediaMessage = null;
    this.clearMessageViewerTracking();
    if (message && shouldMark) {
      await this.chat.markMessageOpened(message).catch(() => undefined);
    }
  }

  async downloadActiveMedia(): Promise<void> {
    const message = this.activeMediaMessage;
    if (message && this.canOpenMessageViewer(message) && this.canExportMessage(message)) await this.download(message);
  }

  async useActiveMedia(action: 'reply' | 'forward'): Promise<void> {
    const message = this.activeMediaMessage;
    if (!message || message.deleteAfterRead || !this.canOpenMessageViewer(message)) return;
    if (action === 'reply' ? !this.canReply(message) : !this.canForward(message)) return;
    const scope = this.messageViewerScope();
    await this.closeMediaViewer();
    if (scope !== this.messageViewerScope() || !this.canOpenMessageViewer(message)) return;
    if (action === 'reply' && this.canReply(message)) this.beginReply(message);
    if (action === 'forward' && this.canForward(message)) this.openForward(message);
  }

  async markMessageOpened(message: ChatMessageVm): Promise<void> {
    await this.chat.markMessageOpened(message);
  }

  async toggleAudio(audio: HTMLAudioElement, message: ChatMessageVm): Promise<void> {
    this.syncAudioState(message, audio);
    if (audio.paused) {
      if (this.appSettings.settings().pauseMediaOnPlayback) {
        await this.nativeDevice.setAudioFocus(true, 'playback');
        this.pauseAmbientMedia(audio);
      } else {
        this.pauseOtherAudio(audio);
      }
      await audio.play().catch(() => undefined);
      this.markAudioPlaying(message, audio);
      return;
    }
    audio.pause();
    this.markAudioPaused(message);
  }

  markAudioPlaying(message: ChatMessageVm, audio: HTMLAudioElement): void {
    this.setAudioState(message.id, audio, true);
  }

  markAudioPaused(message: ChatMessageVm): void {
    void this.nativeDevice.setAudioFocus(false, 'playback');
    this.audioState = {
      ...this.audioState,
      [message.id]: {
        ...(this.audioState[message.id] ?? { current: 0, duration: 0 }),
        playing: false,
      },
    };
  }

  syncAudioState(message: ChatMessageVm, audio: HTMLAudioElement): void {
    this.setAudioState(message.id, audio, !audio.paused && !audio.ended);
  }

  audioEnded(message: ChatMessageVm): void {
    void this.nativeDevice.setAudioFocus(false, 'playback');
    this.audioState = {
      ...this.audioState,
      [message.id]: {
        ...(this.audioState[message.id] ?? { current: 0, duration: 0 }),
        current: 0,
        playing: false,
      },
    };
    if (this.shouldMarkViewOnceOpened(message)) {
      void this.chat.markMessageOpened(message).catch(() => undefined);
    }
  }

  markActiveAudioStarted(): void {
    this.activeAudioStarted = true;
  }

  activeAudioEnded(): void {
    this.activeAudioStarted = true;
    void this.closeAudioPreview();
  }

  seekAudio(audio: HTMLAudioElement, event: Event): void {
    const input = event.target as HTMLInputElement;
    audio.currentTime = Number(input.value || 0);
  }

  isAudioPlaying(messageId: string): boolean {
    return Boolean(this.audioState[messageId]?.playing);
  }

  audioDuration(messageId: string): number {
    return Math.max(1, this.audioState[messageId]?.duration || 0);
  }

  audioCurrent(messageId: string): number {
    return this.audioState[messageId]?.current || 0;
  }

  audioTimeLabel(messageId: string): string {
    const state = this.audioState[messageId];
    return this.formatAudioTime(state?.duration || state?.current || 0);
  }

  async react(message: ChatMessageVm, emoji: string): Promise<void> {
    if (message.status === 'sending') return;
    const conversation = this.conversation();
    if (!conversation) {
      return;
    }
    await this.chat.sendReaction(conversation, message, emoji);
    this.closeMessageActions();
  }

  toggleActions(message: ChatMessageVm, event: Event): void {
    if (this.messageActionsOpen && this.actionMessageId === message.id) {
      this.closeMessageActions();
      return;
    }
    this.openMessageActions(message, event);
  }

  openMessageActions(message: ChatMessageVm, event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();
    if (this.selectionMode) return;
    if (message.status === 'sending') return;
    this.actionMessage = message;
    this.actionMessageId = message.id;
    this.messageActionEvent = event ?? null;
    this.messageActionsOpen = true;
    this.closeChatMenu();
    this.emojiPanelOpen = false;
  }

  async openMessageActionSheet(message: ChatMessageVm): Promise<void> {
    if (message.status === 'sending') return;
    this.actionMessage = message;
    this.actionMessageId = message.id;
    this.messageActionsOpen = false;
    this.messageActionEvent = null;
    this.closeChatMenu();
    this.emojiPanelOpen = false;
    const buttons = [
      ...(this.canSelectMessage(message) ? [{text:this.tr('CHAT.SELECT_MESSAGES','Seleccionar mensajes'),icon:'checkmark-outline',handler:()=>this.beginSelection(message)}] : []),
      ...(this.canReply(message) ? [{
        text: this.tr('CHAT_ACTIONS.REPLY', 'Responder'),
        icon: 'return-down-back-outline',
        handler: () => this.beginReply(message),
      }] : []),
      ...(this.canTranslate(message) ? [{
        text: this.tr('CHAT_ACTIONS.TRANSLATE', 'Traducir'),
        icon: 'language-outline',
        handler: () => {
          void this.translateMessage(message);
        },
      }] : []),
      ...(this.canCopyMessage(message) ? [{
        text: this.tr('CHAT_ACTIONS.COPY', 'Copiar'),
        icon: 'copy-outline',
        handler: () => {
          void this.copyMessage(message);
        },
      }] : []),
      ...(this.canEdit(message) ? [{
        text: this.tr('CHAT_ACTIONS.EDIT', 'Editar'),
        icon: 'create-outline',
        handler: () => this.beginEdit(message),
      }] : []),
      ...(this.canForward(message) ? [{
        text: this.tr('CHAT_ACTIONS.FORWARD', 'Reenviar'),
        icon: 'arrow-redo-outline',
        handler: () => this.openForward(message),
      }] : []),
      ...(this.canShowMessageInfo(message) ? [{
        text: this.tr('CHAT_ACTIONS.MESSAGE_INFO', 'Info. del mensaje'),
        icon: 'information-circle-outline',
        handler: () => this.openMessageInfo(message),
      }] : []),
      {
        text: this.tr('CHAT.DELETE_FOR_ME', 'Eliminar para mi'),
        icon: 'trash-outline',
        role: 'destructive',
        handler: () => {
          void this.deleteForMe(message);
        },
      },
      ...(message.mine ? [{
        text: this.tr('CHAT.DELETE_FOR_EVERYONE', 'Eliminar para todos'),
        icon: 'trash-outline',
        role: 'destructive',
        handler: () => {
          void this.deleteForEveryone(message);
        },
      }] : []),
      {
        text: this.tr('COMMON.CANCEL', 'Cancelar'),
        role: 'cancel',
      },
    ];
    const sheet = await this.actionSheetController.create({
      header: this.tr('CHAT.MESSAGE', 'Mensaje'),
      cssClass: 'nivra-message-action-sheet',
      buttons,
    });
    sheet.onDidDismiss().then(() => {
      if (this.actionMessageId === message.id && !this.messageActionsOpen && !this.reactionViewerMessage && !this.messageInfoMessage) {
        this.actionMessage = null;
        this.actionMessageId = null;
      }
    });
    await sheet.present();
  }

  closeMessageActions(): void {
    this.messageActionsOpen = false;
    this.messageActionEvent = null;
    this.actionMessage = null;
    this.actionMessageId = null;
  }

  openReactionViewer(message: ChatMessageVm, event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();
    if (!message.payload.reactions?.length) {
      return;
    }
    this.reactionViewerMessage = message;
    this.closeMessageActions();
  }

  closeReactionViewer(): void {
    this.reactionViewerMessage = null;
  }

  openMessageInfo(message: ChatMessageVm): void {
    if (!this.canShowMessageInfo(message)) {
      return;
    }
    this.messageInfoMessage = message;
    this.closeMessageActions();
  }

  closeMessageInfo(): void {
    this.messageInfoMessage = null;
  }

  canSelectMessage(message: ChatMessageVm): boolean {
    return Boolean(message.id && message.status !== 'sending' && !['system','call-log','call','reaction','edit','delete'].includes(message.payload.type));
  }
  beginSelection(message?: ChatMessageVm): void {
    const session=this.auth.session(), conversation=this.conversation();
    if (!session || !conversation || (message&&message.conversationId!==conversation.id) || this.privateChatLocked() || this.bulkBusy || this.busyAction || this.sending || this.recordingVoice || this.voiceStarting) return;
    this.closeChatMenu(); this.closeMessageActions(); this.closeSearch(); this.closeForward();
    this.selectionScope={conversationId:conversation.id,userId:session.user.id,deviceId:session.device.id,generation:this.composerGeneration,sessionGeneration:this.auth.sessionGeneration?.()};
    this.selectionMode=true;this.selectionError='';this.selectedMessageIds.set(new Set(message&&this.canSelectMessage(message)?[message.id]:[]));
  }
  cancelSelection(): void {
    this.selectionEpoch++;this.bulkBusy=false;this.selectionMode=false;this.selectionScope=null;this.selectionError='';
    this.selectedMessageIds?.set(new Set());
    if(this.forwardingSelectionIds?.length)this.closeForward();
  }
  @HostListener('document:keydown.escape',['$event'])
  cancelSelectionWithKeyboard(event: KeyboardEvent): void { if(this.selectionMode){event.preventDefault();this.cancelSelection();} }
  private selectionCurrent(): boolean {
    const scope=this.selectionScope;
    return Boolean(scope && this.composerContextCurrent(scope.conversationId,scope.userId,scope.deviceId,scope.generation)
      && scope.sessionGeneration===this.auth.sessionGeneration?.() && !this.privateChatLocked());
  }
  selectedMessages(): ChatMessageVm[] {
    return this.selectionCurrent()?this.messages().filter(message=>this.selectedMessageIds().has(message.id)&&this.canSelectMessage(message)):[];
  }
  toggleMessageSelection(message: ChatMessageVm): void {
    if(!this.selectionMode||!this.selectionCurrent()||!this.canSelectMessage(message)||this.bulkBusy)return;
    const ids=new Set(this.selectedMessageIds());
    if(ids.has(message.id))ids.delete(message.id);
    else {if(ids.size>=100){this.selectionError=this.tr('CHAT.SELECTION_LIMIT','Puedes seleccionar hasta 100 mensajes.');return;}ids.add(message.id);}
    this.selectionError='';this.selectedMessageIds.set(ids);
  }
  canForwardSelection(): boolean {const messages=this.selectedMessages();return messages.length>0&&messages.every(message=>this.canForward(message));}
  canDeleteSelectionForEveryone(): boolean {const messages=this.selectedMessages();return messages.length>0&&messages.every(message=>message.mine&&message.senderUserId===this.auth.session()?.user.id);}
  async openSelectionDelete(): Promise<void> {
    if(!this.selectedMessages().length||this.bulkBusy)return;
    const scope=this.selectionScope,epoch=this.selectionEpoch;
    const apply=(everyone:boolean)=>{if(scope===this.selectionScope&&epoch===this.selectionEpoch)void this.deleteSelection(everyone);};
    const sheet=await this.actionSheetController.create({header:this.tr('CHAT.SELECT_MESSAGES','Seleccionar mensajes'),cssClass:'nivra-message-action-sheet',buttons:[
      {text:this.tr('CHAT.DELETE_FOR_ME','Eliminar para mí'),role:'destructive',handler:()=>apply(false)},
      ...(this.canDeleteSelectionForEveryone()?[{text:this.tr('CHAT.DELETE_FOR_EVERYONE','Eliminar para todos'),role:'destructive',handler:()=>apply(true)}]:[]),
      {text:this.tr('COMMON.CANCEL','Cancelar'),role:'cancel'},
    ]});await sheet.present();
  }
  async deleteSelection(forEveryone: boolean): Promise<void> {
    if(this.bulkBusy||!this.selectionCurrent()||(forEveryone&&!this.canDeleteSelectionForEveryone()))return;
    const messages=this.selectedMessages();if(!messages.length)return;
    if(!window.confirm(forEveryone?this.tr('CHAT.CONFIRM_SELECTED_ALL','¿Eliminar los mensajes seleccionados para todos?'):this.tr('CHAT.CONFIRM_SELECTED_ME','¿Eliminar los mensajes seleccionados sólo para ti?')))return;
    const epoch=++this.selectionEpoch;this.bulkBusy=true;this.selectionError='';
    try {
      for(const message of messages){
        if(epoch!==this.selectionEpoch||!this.selectionCurrent())return;
        const live=this.messages().find(item=>item.id===message.id);
        if(!live){const ids=new Set(this.selectedMessageIds());ids.delete(message.id);this.selectedMessageIds.set(ids);continue;}
        if(forEveryone&&(!live.mine||live.senderUserId!==this.auth.session()?.user.id))throw new Error(this.tr('COMMON.ACTION_ERROR','No se pudo completar la acción.'));
        await this.chat.deleteMessage(live,forEveryone);
        if(epoch!==this.selectionEpoch||!this.selectionCurrent())return;
        const ids=new Set(this.selectedMessageIds());ids.delete(message.id);this.selectedMessageIds.set(ids);
      }
      if(epoch===this.selectionEpoch&&this.selectionCurrent())this.cancelSelection();
    } catch(error){if(epoch===this.selectionEpoch&&this.selectionCurrent())this.selectionError=error instanceof Error?error.message:this.tr('COMMON.ACTION_ERROR','No se pudo completar la acción.');}
    finally {if(epoch===this.selectionEpoch)this.bulkBusy=false;}
  }
  openSelectionForward(): void {
    if(this.bulkBusy||!this.canForwardSelection())return;
    const messages=this.selectedMessages();this.openForward(messages[0]);this.forwardingSelectionIds=messages.map(message=>message.id);this.forwardingCompleted.clear();
  }
  private async sendSelectionForward(): Promise<void> {
    if(this.bulkBusy||!this.selectionCurrent()||!this.forwardingSelectionIds.length||!this.selectedForwardIds.size)return;
    const epoch=++this.selectionEpoch, ids=[...this.forwardingSelectionIds],targets=[...this.selectedForwardIds];this.bulkBusy=true;this.selectionError='';
    try {
      for(const id of ids){for(const target of targets){
        if(epoch!==this.selectionEpoch||!this.selectionCurrent())return;
        const key=JSON.stringify([id,target]);if(this.forwardingCompleted.has(key))continue;
        const message=this.messages().find(item=>item.id===id);
        if(!message||!this.canForward(message))throw new Error(this.tr('CHAT.CANNOT_FORWARD','Ese mensaje no se puede reenviar.'));
        const count=await this.chat.forwardMessageToConversations(message,[target]);
        if(epoch!==this.selectionEpoch||!this.selectionCurrent())return;
        if(count!==1)throw new Error(this.tr('CHAT.ERROR_FORWARD','No se pudo reenviar.'));
        this.forwardingCompleted.add(key);
      }}
      if(epoch===this.selectionEpoch&&this.selectionCurrent()){this.closeForward();this.cancelSelection();}
    }catch(error){if(epoch===this.selectionEpoch&&this.selectionCurrent())this.selectionError=error instanceof Error?error.message:this.tr('CHAT.ERROR_FORWARD','No se pudo reenviar.');}
    finally {if(epoch===this.selectionEpoch)this.bulkBusy=false;}
  }

  openChatMenu(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    this.chatMenuEvent = event;
    this.chatMenuOpen = true;
    this.closeMessageActions();
    this.emojiPanelOpen = false;
  }

  async closeChatMenu(): Promise<void> {
    this.chatMenuOpen = false;
    this.chatMenuEvent = null;
    await this.chatOptions?.dismiss();
  }

  async closeConversationView(): Promise<void> {
    const userId = this.auth?.session()?.user.id;
    const conversationId = this.conversation?.()?.id;
    await this.closeChatMenu();
    if (this.destroyed || this.auth?.session()?.user.id !== userId || this.conversation?.()?.id !== conversationId) return;
    this.cancelSelection();
    await this.back();
  }

  openAttachmentMenu(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    this.attachmentMenuEvent = event;
    this.attachmentMenuOpen = true;
    this.closeChatMenu();
    this.closeMessageActions();
    this.emojiPanelOpen = false;
  }

  closeAttachmentMenu(): void {
    this.attachmentMenuOpen = false;
    this.attachmentMenuEvent = null;
  }

  chooseAttachment(input: HTMLInputElement): void {
    this.closeAttachmentMenu();
    input.click();
  }

  async openCameraMenu(photoInput: HTMLInputElement, videoInput: HTMLInputElement, event?: Event): Promise<void> {
    event?.preventDefault();
    event?.stopPropagation();
    if (this.sending || this.chat.uploading() || !this.canSendMessages()) {
      return;
    }
    this.closeAttachmentMenu();
    this.closeChatMenu();
    this.closeMessageActions();
    const sheet = await this.actionSheetController.create({
      header: this.tr('COMMON.CAMERA', 'Camara'),
      cssClass: 'nivra-camera-sheet',
      buttons: [
        {
          text: this.tr('CHAT.TAKE_PHOTO', 'Tomar foto'),
          icon: 'camera-outline',
          handler: () => {
            void this.captureNativePhotoOrFallback(photoInput);
          },
        },
        {
          text: this.tr('CHAT.RECORD_VIDEO', 'Grabar video'),
          icon: 'videocam-outline',
          handler: () => {
            videoInput.click();
          },
        },
        {
          text: this.tr('COMMON.CANCEL', 'Cancelar'),
          role: 'cancel',
        },
      ],
    });
    await sheet.present();
  }

  captureCameraFile(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    input.value = '';
    if (file) {
      void this.sendCameraCapture(file);
    }
  }

  private async captureNativePhotoOrFallback(input: HTMLInputElement): Promise<void> {
    const file = await this.captureNativePhoto().catch(() => null);
    if (file) {
      await this.sendCameraCapture(file);
      return;
    }
    input.click();
  }

  private async captureNativePhoto(): Promise<File | null> {
    let photo: { webPath?: string; path?: string; format?: string };
    try {
      photo = await Camera.getPhoto({
        quality: 86,
        allowEditing: false,
        saveToGallery: false,
        resultType: CameraResultType.Uri,
        source: CameraSource.Camera,
      });
    } catch {
      return null;
    }
    const source = photo.webPath || photo.path;
    if (!source) {
      return null;
    }
    const response = await fetch(source);
    const blob = await response.blob();
    const format = (photo.format || blob.type.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
    const mime = blob.type || `image/${format === 'jpg' ? 'jpeg' : format}`;
    return new File([blob], `nivra-camera-${Date.now()}.${format}`, { type: mime });
  }

  private async sendCameraCapture(file: File): Promise<void> {
    const conversation = this.conversation();
    const session = this.auth.session();
    const generation = this.composerGeneration;
    if (!conversation || !session || this.sending) {
      return;
    }
    if (!this.canSendMessages()) {
      this.attachmentError = this.tr('CHAT.ADMINS_ONLY_FILES', 'Solo los admins pueden enviar archivos en este grupo.');
      return;
    }
    const current = () => this.composerContextCurrent(conversation.id, session.user.id, session.device.id, generation);
    this.attachmentError = '';
    this.sending = true;
    try {
      await this.chat.sendFile(conversation, file, {
        policy: this.currentPolicy(),
        mode: 'media',
      });
      if (current()) {
        this.resetMessagePolicy();
        this.scrollBottom();
      }
    } catch (error) {
      if (current()) this.attachmentError = error instanceof Error ? error.message : this.tr('CHAT.ERROR_SEND_CAPTURE', 'No se pudo enviar la captura.');
    } finally {
      if (current()) this.sending = false;
    }
  }

  openContactInfo(): void {
    const conversation = this.conversation();
    if (!conversation) {
      return;
    }
    if (this.injector?.get(CommunityService).items().some(item => item.id === conversation.id)) {
      void this.router.navigate(['/app/communities'], {queryParams: {id:conversation.id,info:1,...(this.route.snapshot.queryParamMap.get('communityFrom')==='chats'?{from:'chats'}:{})}});
      return;
    }
    this.prepareGroupInfoDraft(conversation);
    this.profileParticipantQuery = '';
    this.profileMediaFilter = 'all';
    this.contactInfoOpen = true;
    this.closeChatMenu();
    this.closeMessageActions();
    void this.chat.hydrateConversationProfile(conversation);
    void this.refreshConversationStories(conversation);
  }

  private openPendingContactInfo(): void {
    const id = this.pendingContactInfoId;
    if (!id || this.destroyed || this.privateChatLocked() || this.privateConversationId() !== id || this.conversation()?.id !== id) return;
    this.pendingContactInfoId = null;
    this.openContactInfo();
    if(this.contactInfoOpen)void this.router.navigate([], { relativeTo: this.route, queryParams: { info: null }, queryParamsHandling: 'merge', replaceUrl: true });
  }

  closeContactInfo(): void {
    this.closeAvatarActions();
    this.contactInfoOpen = false;
  }

  onContactInfoDidDismiss(): void {
    this.closeAvatarActions();
    this.contactInfoOpen = false;
    this.finishContactInfoDismiss();
  }

  async startProfileCall(type: 'Voice' | 'Video'): Promise<void> {
    if (this.destroyed || this.profileActionBusy || !this.conversation()) return;
    const conversationId = this.conversation()!.id;
    const session = this.auth.session();
    if (!session) return;
    this.profileActionBusy = true;
    try {
      await this.dismissContactInfoForStory();
      if (this.destroyed || this.conversation()?.id !== conversationId || this.auth.session()?.user.id !== session.user.id || this.auth.session()?.device.id !== session.device.id) return;
      await this.startCall(type);
    } finally {
      this.profileActionBusy = false;
    }
  }

  async verifyProfileIdentity(): Promise<void> {
    if (this.destroyed || this.profileActionBusy || this.isGroupConversation()) return;
    const conversationId = this.conversation()?.id;
    const session = this.auth.session();
    const userId = this.conversation()?.participants.find((participant) => !participant.removedAt && participant.userId !== session?.user.id)?.userId;
    if (!session || !conversationId || !userId) return;
    const returnUrl = this.router.url;
    this.profileActionBusy = true;
    try {
      await this.dismissContactInfoForStory();
      if (this.destroyed || this.conversation()?.id !== conversationId || this.auth.session()?.user.id !== session.user.id || this.auth.session()?.device.id !== session.device.id) return;
      this.saveComposerDraft(conversationId);
      const opened = await this.router.navigate(['/app/identity', userId], { state: { identityReturnUrl: returnUrl } });
      if (!opened) this.verificationDraft.discard(conversationId);
    } catch {
      this.verificationDraft.discard(conversationId);
    } finally {
      this.profileActionBusy = false;
    }
  }

  profileParticipants(): Participant[] {
    const normalize = (value: string) => value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase();
    const query = normalize(this.profileParticipantQuery.trim());
    return this.groupParticipants().filter((participant) => !query || normalize(`${this.participantLabel(participant)} ${this.participantSubtitle(participant)} ${participant.phone || ''}`).includes(query));
  }

  profileMediaMessages(): ChatMessageVm[] {
    return this.sharedMediaMessages().filter((message) => {
      const file = this.chat.asFile(message.payload);
      if (!file) return false;
      return this.profileMediaFilter === 'all' ||
        (this.profileMediaFilter === 'image' && this.chat.isImage(file)) ||
        (this.profileMediaFilter === 'video' && this.chat.isVideo(file)) ||
        (this.profileMediaFilter === 'audio' && (this.chat.isAudio(file) || Boolean(file.voiceNote)));
    });
  }

  openProfilePhotoViewer(event?: Event, photoUrl = this.conversationPhoto()): void {
    event?.preventDefault();
    event?.stopPropagation();
    if (!photoUrl) {
      return;
    }
    this.profilePhotoViewerUrl = photoUrl;
    this.profilePhotoViewerTitle = this.conversation() ? this.chat.conversationTitle(this.conversation()!) : this.tr('COMMON.CONTACT', 'Contacto');
  }

  closeProfilePhotoViewer(): void {
    this.profilePhotoViewerUrl = '';
    this.profilePhotoViewerTitle = '';
  }

  async activateConversationAvatar(event: Event, photoUrl = this.conversationPhoto(), emptyPhotoInput?: HTMLInputElement): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    if (Date.now() < this.suppressAvatarClickUntil) {
      return;
    }
    const hasStories = this.hasConversationStories();
    const hasPhoto = Boolean(photoUrl);
    if (hasStories && hasPhoto && !this.usesTouchAvatarPattern()) {
      this.avatarActionsPhotoUrl = photoUrl;
      this.avatarActionsEvent = event;
      this.avatarActionsOpen = true;
      return;
    }
    if (hasStories) {
      await this.openConversationStories(null, event);
      return;
    }
    if (hasPhoto) {
      this.openProfilePhotoViewer(event, photoUrl);
      return;
    }
    if (emptyPhotoInput && this.canEditGroup()) {
      emptyPhotoInput.click();
      return;
    }
    this.openContactInfo();
  }

  startAvatarPress(event: TouchEvent, photoUrl = this.conversationPhoto()): void {
    if (!this.usesTouchAvatarPattern() || !photoUrl || !this.hasConversationStories()) {
      return;
    }
    event.stopPropagation();
    this.cancelAvatarPress();
    this.avatarPressTimer = window.setTimeout(() => {
      this.avatarPressTimer = null;
      this.suppressAvatarClickUntil = Date.now() + 750;
      void this.presentAvatarActionSheet(photoUrl);
    }, 460);
  }

  cancelAvatarPress(): void {
    if (this.avatarPressTimer !== null) {
      window.clearTimeout(this.avatarPressTimer);
      this.avatarPressTimer = null;
    }
  }

  async chooseAvatarStory(): Promise<void> {
    this.closeAvatarActions();
    await this.openConversationStories();
  }

  chooseAvatarPhoto(): void {
    const photoUrl = this.avatarActionsPhotoUrl;
    this.closeAvatarActions();
    this.openProfilePhotoViewer(undefined, photoUrl);
  }

  closeAvatarActions(): void {
    this.avatarActionsOpen = false;
    this.avatarActionsEvent = null;
    this.avatarActionsPhotoUrl = '';
  }

  openMediaGallery(): void {
    if (!this.sharedMediaMessages().length) {
      return;
    }
    this.mediaGalleryOpen = true;
  }

  closeMediaGallery(): void {
    this.mediaGalleryOpen = false;
  }

  startMessagePress(message: ChatMessageVm, event: TouchEvent): void {
    if(this.selectionMode)return;
    if ((event.target as HTMLElement | null)?.closest('button, a, input, audio, video') || event.touches.length !== 1) return;
    event.stopPropagation();
    this.cancelMessagePress();
    const touch = event.touches[0];
    this.messageTouch = { id: message.id, x: touch.clientX, y: touch.clientY, moved: false };
    this.messagePressTimer = window.setTimeout(() => {
      this.messageTouch = null;
      this.openMessageActions(message, new MouseEvent('click', { clientX: touch.clientX, clientY: touch.clientY }));
      this.messagePressTimer = null;
    }, 420);
  }

  moveMessagePress(event: TouchEvent): void {
    const start = this.messageTouch;
    if (!start || event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 10) {
      start.moved = true;
      if (this.messagePressTimer !== null) window.clearTimeout(this.messagePressTimer);
      this.messagePressTimer = null;
    }
  }

  finishMessagePress(message: ChatMessageVm, event: TouchEvent): void {
    if(this.selectionMode){this.cancelMessagePress();return;}
    const start = this.messageTouch;
    const touch = event.changedTouches[0];
    this.cancelMessagePress();
    if (start?.id === message.id && start.moved && touch && !message.decryptError
      && this.canSendMessages() && !this.isBlocked() && isReplySwipe(touch.clientX - start.x, touch.clientY - start.y)) {
      this.beginReply(message);
    }
  }

  cancelMessagePress(): void {
    this.messageTouch = null;
    if (this.messagePressTimer !== null) {
      window.clearTimeout(this.messagePressTimer);
      this.messagePressTimer = null;
    }
  }

  canEdit(message: ChatMessageVm): boolean {
    return message.status !== 'sending' && message.mine && !this.chat.asFile(message.payload) && message.payload.type !== 'system' && !message.payload.groupHistorySummary;
  }

  canForward(message: ChatMessageVm | null | undefined): boolean {
    return this.chat.forwardAvailability(message).ok;
  }

  canExportMessage(message: ChatMessageVm | null | undefined): boolean {
    return Boolean(message && !message.deleteAfterRead && this.chat.forwardAvailability(message).ok);
  }

  canCopyMessage(message: ChatMessageVm | null | undefined): boolean {
    if (!message || !this.canExportMessage(message) || message.decryptError) {
      return false;
    }
    const text = String(message.payload.text || '').trim();
    const file = this.chat.asFile(message.payload);
    const fileId = file?.fileId || file?.downloadFile || file?.previewFile;
    return Boolean(text || (file && this.chat.isImage(file) && this.chat.mediaPreview(fileId)));
  }

  async copyMessage(message: ChatMessageVm): Promise<void> {
    if (!this.canCopyMessage(message)) {
      this.attachmentError = this.tr('CHAT.COPY_BLOCKED', 'La privacidad de este mensaje no permite copiarlo.');
      this.closeMessageActions();
      return;
    }

    const text = String(message.payload.text || '').trim();
    const file = this.chat.asFile(message.payload);
    const fileId = file?.fileId || file?.downloadFile || file?.previewFile;
    const media = file && this.chat.isImage(file) ? this.chat.mediaPreview(fileId) : null;
    try {
      if (media && typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard?.write === 'function') {
        const image = await this.clipboardImageBlob(media.url);
        await navigator.clipboard.write([new ClipboardItem({ [image.type]: image })]);
      } else if (text && typeof navigator.clipboard?.writeText === 'function') {
        await navigator.clipboard.writeText(text);
      } else {
        throw new Error('clipboard_unavailable');
      }
      this.notice = media
        ? this.tr('CHAT.IMAGE_COPIED', 'Imagen copiada.')
        : this.tr('CHAT.TEXT_COPIED', 'Texto copiado.');
    } catch {
      this.attachmentError = this.tr('CHAT.COPY_NOT_AVAILABLE', 'No se pudo copiar en este dispositivo.');
    } finally {
      this.closeMessageActions();
    }
  }

  richTextParts(value: string | null | undefined): MessageTextPart[] {
    const text = String(value || '');
    if (!text) {
      return [];
    }
    const pattern = /(https?:\/\/[^\s<]+|www\.[^\s<]+|[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+|\+?\d(?:[\s().-]*\d){6,14})/gi;
    const parts: MessageTextPart[] = [];
    let cursor = 0;
    for (const match of text.matchAll(pattern)) {
      const index = match.index ?? cursor;
      if (index > cursor) {
        parts.push({ text: text.slice(cursor, index), href: null, external: false });
      }
      const raw = match[0];
      const clean = raw.replace(/[),.!?;:]+$/g, '');
      const trailing = raw.slice(clean.length);
      const email = clean.includes('@') && !clean.includes('://') && !clean.toLowerCase().startsWith('www.');
      const phoneDigits = clean.replace(/\D/g, '');
      const phone = !email &&
        !/^https?:\/\//i.test(clean) &&
        !clean.toLowerCase().startsWith('www.') &&
        phoneDigits.length >= 7 &&
        phoneDigits.length <= 15 &&
        !/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(clean);
      parts.push({
        text: clean,
        href: email
          ? `mailto:${clean}`
          : phone
            ? `tel:${clean.startsWith('+') ? '+' : ''}${phoneDigits}`
            : /^https?:\/\//i.test(clean)
              ? clean
              : clean.toLowerCase().startsWith('www.') ? `https://${clean}` : null,
        external: !email && !phone,
      });
      if (trailing) {
        parts.push({ text: trailing, href: null, external: false });
      }
      cursor = index + raw.length;
    }
    if (cursor < text.length) {
      parts.push({ text: text.slice(cursor), href: null, external: false });
    }
    return parts.length ? parts : [{ text, href: null, external: false }];
  }

  canShowMessageInfo(message: ChatMessageVm | null | undefined): boolean {
    return Boolean(message?.mine);
  }

  beginEdit(message: ChatMessageVm): void {
    if (!this.canEdit(message)) {
      return;
    }
    this.editingMessage = message;
    this.editDraft = message.payload.text || '';
    this.draft = this.editDraft;
    this.closeMessageActions();
  }

  cancelEdit(): void {
    this.editingMessage = null;
    this.editDraft = '';
    this.draft = '';
  }

  beginReply(message: ChatMessageVm): void {
    if (!this.canReply(message)) return;
    this.replyingMessage = message;
    this.closeMessageActions();
    this.closeChatMenu();
  }

  cancelReply(): void {
    this.replyingMessage = null;
  }

  async submitEdit(): Promise<void> {
    const conversation = this.conversation();
    const message = this.editingMessage;
    const text = this.draft.trim();
    if (!conversation || !message || !text || this.sending) {
      return;
    }
    this.sending = true;
    this.attachmentError = '';
    try {
      await this.chat.editMessage(conversation, message, text);
      this.cancelEdit();
    } catch (error) {
      this.attachmentError = error instanceof Error ? error.message : this.tr('CHAT.ERROR_EDIT_MESSAGE', 'No se pudo editar el mensaje.');
    } finally {
      this.sending = false;
    }
  }

  async deleteForMe(message: ChatMessageVm): Promise<void> {
    if (!window.confirm(this.tr('CHAT.CONFIRM_DELETE_FOR_ME', 'Eliminar este mensaje solo para ti?'))) {
      return;
    }
    await this.runAction(`delete-me:${message.id}`, async () => {
      await this.chat.deleteMessage(message, false);
      this.closeMessageActions();
      this.notice = this.tr('CHAT.MESSAGE_DELETED_FOR_ME', 'Mensaje eliminado para ti.');
    });
  }

  async deleteForEveryone(message: ChatMessageVm): Promise<void> {
    if (!message.mine || !window.confirm(this.tr('CHAT.CONFIRM_DELETE_FOR_EVERYONE', 'Eliminar este mensaje para todos?'))) {
      return;
    }
    await this.runAction(`delete-all:${message.id}`, async () => {
      await this.chat.deleteMessage(message, true);
      this.closeMessageActions();
      this.notice = this.tr('CHAT.MESSAGE_DELETED_FOR_EVERYONE', 'Mensaje eliminado para todos.');
    });
  }

  openForward(message: ChatMessageVm): void {
    const availability = this.chat.forwardAvailability(message);
    if (!availability.ok) {
      this.attachmentError = availability.reason || this.tr('CHAT.CANNOT_FORWARD', 'Ese mensaje no se puede reenviar.');
      return;
    }
    this.forwardingMessage = message;
    this.forwardingSelectionIds=[];this.forwardingCompleted?.clear();
    this.forwardQuery = '';
    this.selectedForwardIds.clear();
    this.closeMessageActions();
    this.closeChatMenu();
  }

  closeForward(): void {
    if(this.bulkBusy&&this.forwardingSelectionIds?.length){this.selectionEpoch++;this.bulkBusy=false;}
    this.forwardingMessage = null;
    this.forwardQuery = '';
    this.selectedForwardIds.clear();
    this.forwardingSelectionIds=[];this.forwardingCompleted?.clear();
  }

  forwardTargets(): Conversation[] {
    const message = this.forwardingMessage;
    return message ? this.chat.forwardTargets(message.conversationId, this.forwardQuery) : [];
  }

  toggleForwardTarget(conversation: Conversation): void {
    if(this.bulkBusy)return;
    if (this.selectedForwardIds.has(conversation.id)) {
      this.selectedForwardIds.delete(conversation.id);
    } else {
      this.selectedForwardIds.add(conversation.id);
    }
  }

  async sendForward(): Promise<void> {
    if(this.forwardingSelectionIds?.length){await this.sendSelectionForward();return;}
    const message = this.forwardingMessage;
    if (!message || !this.selectedForwardIds.size) {
      return;
    }
    await this.runAction('forward', async () => {
      const sent = await this.chat.forwardMessageToConversations(message, [...this.selectedForwardIds]);
      this.notice = sent ? `${this.tr('CHAT.FORWARDED_TO', 'Reenviado a')} ${sent} ${sent === 1 ? this.tr('CHAT.CHAT_SINGULAR', 'chat') : this.tr('CHAT.CHAT_PLURAL', 'chats')}.` : this.tr('CHAT.ERROR_FORWARD', 'No se pudo reenviar.');
      this.closeForward();
    });
  }

  async clearChat(scope: 'me' | 'everyone'): Promise<void> {
    const conversation = this.conversation();
    if (scope === 'everyone' && !this.canClearChatForEveryone()) return;
    if (!conversation || !window.confirm(scope === 'everyone' ? this.tr('CHAT.CONFIRM_CLEAR_EVERYONE', 'Vaciar este chat para todos?') : this.tr('CHAT.CONFIRM_CLEAR_ME', 'Vaciar este chat solo para ti?'))) {
      return;
    }
    await this.runAction(`clear:${scope}`, async () => {
      await this.chat.clearConversation(conversation, scope);
      this.closeChatMenu();
      this.notice = scope === 'everyone' ? this.tr('CHAT.CLEARED_EVERYONE', 'Chat vaciado para todos.') : this.tr('CHAT.CLEARED_ME', 'Chat vaciado para ti.');
    });
  }

  async deleteChat(scope: 'me' | 'everyone'): Promise<void> {
    const conversation = this.conversation();
    if (!conversation || !this.canDeleteChat(scope)) return;
    const confirmation = scope === 'everyone'
      ? this.tr('CHAT.CONFIRM_DELETE_CHAT_EVERYONE', '¿Eliminar este chat para todos?')
      : this.chat.isGroup(conversation)
        ? this.tr('CHAT.CONFIRM_LEAVE_AND_DELETE_GROUP', '¿Salir del grupo y eliminar tu copia del chat?')
        : this.tr('CHAT.CONFIRM_DELETE_CHAT_ME', '¿Eliminar este chat solo para ti?');
    if (!window.confirm(confirmation)) {
      return;
    }
    await this.runAction(`delete-chat:${scope}`, async () => {
      await this.chat.deleteConversation(conversation, scope);
      this.closeChatMenu();
      await this.router.navigateByUrl('/app/chats');
    });
  }

  canClearChatForEveryone(): boolean {
    return !this.isGroupConversation() || this.isCurrentUserGroupAdmin();
  }

  canDeleteChat(scope: 'me' | 'everyone'): boolean {
    const conversation = this.conversation();
    if (!conversation) return false;
    if (!this.chat.isGroup(conversation)) return true;
    const communities = this.injector?.get(CommunityService)?.items() ?? [];
    if (communities.some(community => community.id === conversation.id)) return false;
    return scope === 'me' || this.groupParticipants().some(member => this.isCurrentParticipant(member) && this.isGroupOwner(member))
      && !communities.some(community => community.groups.some(group => group.id === conversation.id));
  }

  blockActionLabel(): string {
    if (this.isGroupConversation()) return this.isBlocked()
      ? this.tr('CHAT.UNBLOCK_GROUP_DEVICE', 'Desbloquear en este dispositivo')
      : this.tr('CHAT.BLOCK_GROUP_DEVICE', 'Bloquear en este dispositivo');
    return this.isBlocked() ? this.tr('CHAT.UNBLOCK', 'Desbloquear') : this.tr('CHAT.BLOCK_CONTACT', 'Bloquear contacto');
  }

  async toggleArchive(): Promise<void> {
    const conversation = this.conversation();
    if (!conversation) {
      return;
    }
    const archived = !this.chat.isConversationArchived(conversation.id);
    await this.runAction(`archive:${conversation.id}`, async () => {
      await this.chat.setConversationArchived(conversation, archived);
      this.closeChatMenu();
      this.notice = archived ? this.tr('CHAT.ARCHIVED_DEVICE', 'Chat archivado en este dispositivo.') : this.tr('CHAT.UNARCHIVED', 'Chat desarchivado.');
    });
  }

  async toggleBlock(): Promise<void> {
    if (this.chat.isSelfConversation(this.conversation())) return;
    const conversation = this.conversation();
    if (!conversation) {
      return;
    }
    const blocked = !this.chat.isConversationBlocked(conversation.id);
    if (blocked && !this.chat.isGroup(conversation) && !window.confirm(this.tr('CHAT.CONFIRM_BLOCK_CONTACT', '¿Bloquear este contacto? No podrán enviarse mensajes ni llamadas directas. Los grupos compartidos se conservan.'))) return;
    await this.runAction(`block:${conversation.id}`, async () => {
      await this.chat.setConversationBlocked(conversation, blocked);
      this.closeChatMenu();
      this.notice = blocked
        ? this.chat.isGroup(conversation) ? this.tr('CHAT.BLOCKED_DEVICE', 'Chat bloqueado en este dispositivo.') : this.tr('CHAT.CONTACT_BLOCKED', 'Contacto bloqueado en tu cuenta.')
        : this.tr('CHAT.UNBLOCKED', 'Chat desbloqueado.');
    });
  }

  async startCall(type: 'Voice' | 'Video'): Promise<void> {
    const conversation = this.conversation();
    if (!conversation || this.isBlocked() || this.chat.isSelfConversation(conversation)) {
      return;
    }
    const currentUserId = this.auth.session()?.user.id;
    const participantUserIds = conversation.participants
      .filter((participant) => !participant.removedAt && participant.userId !== currentUserId)
      .map((participant) => participant.userId);
    await this.runAction('call:start', async () => {
      const room = this.chat.isGroup(conversation) ? await this.calls.refreshActiveGroupRoom(conversation.id) : null;
      if (room) { await this.calls.joinGroupRoom(room); }
      else { await this.calls.start(type, conversation.id, participantUserIds); }
      if (this.calls.activeCall()) { await this.router.navigateByUrl('/app/calls'); }
    });
  }

  directCallInProgress(): CallSession | null {
    const conversation = this.conversation();
    if (!conversation || this.chat.isGroup(conversation) || this.chat.isSelfConversation(conversation)) return null;
    const call = this.calls.activeCall() ?? this.calls.resumableCall();
    return call && call.conversationId === conversation.id && !call.endedAt && call.status !== 'Ended' ? call : null;
  }

  async returnToDirectCall(): Promise<void> {
    const call = this.directCallInProgress();
    if (!call) return;
    await this.runAction('call:return', async () => {
      if (this.calls.activeCall()?.id === call.id) {
        if (this.calls.phase() === 'failed') await this.calls.retryConnection();
        await this.router.navigateByUrl('/app/calls');
      } else if (this.calls.resumableCall()?.id === call.id) await this.calls.resumeHere();
    });
  }

  async joinGroupCall(): Promise<void> {
    const room = this.calls.activeGroupRoomForConversation(this.conversation()?.id);
    if (!room) {
      return;
    }
    await this.runAction('call:join', async () => {
      await this.calls.joinGroupRoom(room);
      if (this.calls.activeCall()) { await this.router.navigateByUrl('/app/calls'); }
    });
  }

  private refreshActiveGroupCallBanner(conversationId: string | null | undefined): void {
    if (!conversationId) {
      return;
    }
    void this.calls.refreshActiveGroupRoom(conversationId).catch(() => undefined);
  }

  async toggleVoiceNote(): Promise<void> {
    if (this.voiceMode === 'locked') {
      await this.sendLockedVoiceNote();
      return;
    }
    if (this.recordingVoice || this.voiceMode === 'holding') {
      await this.cancelVoiceGesture();
      return;
    }
    this.beginVoiceHold();
  }

  async startVoiceNote(): Promise<void> {
    if (this.recordingVoice || this.voiceStarting || this.sending || this.chat.uploading() || this.destroyed || this.isBlocked()) {
      return;
    }
    const conversation = this.conversation();
    const session = this.auth.session();
    if (!conversation || !session || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      this.attachmentError = this.tr('CHAT.ERROR_RECORDING_UNSUPPORTED', 'Este dispositivo no permite grabar audio desde la app.');
      return;
    }
    if (!this.canSendMessages()) {
      this.attachmentError = this.tr('CHAT.ADMINS_ONLY_VOICE', 'Solo los admins pueden enviar notas de voz en este grupo.');
      return;
    }
    const request = ++this.voiceGeneration;
    const context = { conversationId: conversation.id, userId: session.user.id, deviceId: session.device.id, composerGeneration: this.composerGeneration };
    const current = () => request === this.voiceGeneration && this.composerContextCurrent(context.conversationId, context.userId, context.deviceId, context.composerGeneration)
      && !this.isBlocked() && this.canSendMessages();
    this.voiceContext = context;
    this.voiceStarting = true;
    this.attachmentError = '';
    try {
      if (this.appSettings.settings().pauseMediaOnRecord) {
        await this.nativeDevice.setAudioFocus(true, 'record');
        if (!current()) {
          if (!this.voiceContext || this.voiceContext === context) void this.nativeDevice.setAudioFocus(false, 'record');
          return;
        }
        this.pauseAmbientMedia();
      }
      if (!current()) return;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      // A permission dialog may outlive the finger, route, account or page.
      if (!current()) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      this.voiceStream = stream;
      const mimeType = this.supportedVoiceMimeType();
      this.voiceRecorder = mimeType
        ? new MediaRecorder(this.voiceStream, { mimeType })
        : new MediaRecorder(this.voiceStream);
      this.voiceChunks = [];
      this.voiceStartedAt = Date.now();
      this.voicePausedDurationMs = 0;
      this.voicePauseStartedAt = 0;
      this.voicePaused = false;
      this.voiceElapsedSeconds = 0;
      const recorder = this.voiceRecorder;
      recorder.ondataavailable = (event) => {
        if (this.voiceRecorder === recorder && event.data.size > 0) {
          this.voiceChunks.push(event.data);
        }
      };
      this.voiceRecorder.start();
      this.recordingVoice = true;
      this.startVoiceTimer();
      this.cdr.detectChanges();
    } catch (error) {
      if (current()) {
        this.cleanupVoiceRecorder();
        this.resetVoiceUi();
        this.attachmentError = error instanceof Error ? error.message : this.tr('CHAT.ERROR_OPEN_MIC', 'No se pudo abrir el microfono.');
      }
    } finally {
      if (request === this.voiceGeneration) {
        this.voiceStarting = false;
        if (!this.recordingVoice) this.cleanupVoiceRecorder();
        if (!this.destroyed) this.cdr.detectChanges();
      }
    }
  }

  async stopVoiceNote(): Promise<void> {
    const conversation = this.conversation();
    const context = this.voiceContext;
    const request = this.voiceGeneration;
    const current = () => !!context && request === this.voiceGeneration && this.composerContextCurrent(context.conversationId, context.userId, context.deviceId, context.composerGeneration);
    if (this.sending) return;
    if (!conversation || !this.voiceRecorder || !current() || this.isBlocked() || !this.canSendMessages()) {
      await this.cancelVoiceNote();
      return;
    }
    this.sending = true;
    try {
      const file = await this.stopVoiceCapture(true);
      if (!file || !current() || this.isBlocked() || !this.canSendMessages()) return;
      await this.chat.sendFile(conversation, file, { voiceNote: true, policy: this.currentPolicy(), mode: 'document' });
      if (current()) {
        this.resetMessagePolicy();
        this.scrollBottom();
      }
    } catch (error) {
      if (current()) this.attachmentError = error instanceof Error ? error.message : this.tr('CHAT.ERROR_SEND_VOICE', 'No se pudo enviar la nota de voz.');
    } finally {
      if (current()) {
        this.sending = false;
        this.resetVoiceUi();
      }
    }
  }

  async cancelVoiceNote(): Promise<void> {
    const request = ++this.voiceGeneration;
    this.voiceStarting = false;
    this.voiceContext = null;
    await this.stopVoiceCapture(false);
    if (request === this.voiceGeneration) this.resetVoiceUi();
  }

  voiceComposerActive(): boolean {
    return this.voiceMode !== 'idle';
  }

  voiceTimerLabel(): string {
    return this.formatAudioTime(this.voiceElapsedSeconds);
  }

  voiceSlideTransform(): string {
    return `translateX(${Math.round(this.voiceSlideX)}px)`;
  }

  async sendLockedVoiceNote(): Promise<void> {
    if (this.voiceMode !== 'locked' || !this.recordingVoice || this.voiceStarting || this.sending) {
      return;
    }
    await this.stopVoiceNote();
  }

  async cancelLockedVoiceNote(): Promise<void> {
    await this.cancelVoiceGesture();
  }

  toggleVoicePause(): void {
    const recorder = this.voiceRecorder;
    if (!recorder || this.voiceMode !== 'locked') {
      return;
    }
    if (recorder.state === 'recording') {
      recorder.pause();
      this.voicePaused = true;
      this.voicePauseStartedAt = Date.now();
    } else if (recorder.state === 'paused') {
      recorder.resume();
      if (this.voicePauseStartedAt) {
        this.voicePausedDurationMs += Date.now() - this.voicePauseStartedAt;
      }
      this.voicePauseStartedAt = 0;
      this.voicePaused = false;
    }
    this.cdr.detectChanges();
  }

  onDraftInput(): void {
    const conversationId = this.conversation()?.id;
    if (!conversationId) {
      return;
    }
    if (this.draft.trim()) {
      void this.chat.sendTyping(conversationId, 'typing');
    } else {
      void this.chat.sendTyping(conversationId, 'stopped', { force: true });
    }
  }

  async appendEmoji(value: string): Promise<void> {
    if (this.sending || !this.canSendMessages() || this.isBlocked()) return;
    const conversationId = this.conversation()?.id;
    const session = this.auth.session();
    const generation = this.composerGeneration;
    const input = await this.draftInput?.getInputElement();
    if (!session || !this.composerContextCurrent(conversationId || '', session.user.id, session.device.id, generation)
      || this.sending || !this.canSendMessages() || this.isBlocked()) return;
    const insertion = insertComposerEmoji(this.draft, value, input?.selectionStart ?? this.draft.length, input?.selectionEnd ?? this.draft.length);
    this.draft = insertion.text;
    this.onDraftInput();
    this.cdr.detectChanges();
    window.requestAnimationFrame(() => input?.setSelectionRange(insertion.caret, insertion.caret));
  }

  async sendSticker(file: File): Promise<void> {
    const conversation = this.conversation();
    const session = this.auth.session();
    const generation = this.composerGeneration;
    if (!conversation || !session || this.destroyed || this.sending || this.chat.uploading() || this.isBlocked() || !this.canSendMessages()
      || this.editingMessage || file.type !== 'image/png' || !file.size || file.size > 2 * 1024 * 1024) return;
    this.sending = true;
    this.attachmentError = '';
    try {
      await this.chat.sendFile(conversation, file, { mode: 'document', sticker: true, policy: this.currentPolicy() });
      if (this.composerContextCurrent(conversation.id, session.user.id, session.device.id, generation)) {
        this.replyingMessage = null;
        this.emojiPanelOpen = false;
        this.resetMessagePolicy();
        this.scrollBottom();
      }
    } catch (error) {
      if (this.composerContextCurrent(conversation.id, session.user.id, session.device.id, generation)) {
        this.attachmentError = error instanceof Error ? error.message : this.tr('CHAT.ERROR_SEND_MESSAGE', 'No se pudo enviar el mensaje.');
      }
    } finally {
      if (this.composerContextCurrent(conversation.id, session.user.id, session.device.id, generation)) this.sending = false;
    }
  }

  private composerContextCurrent(conversationId: string, userId: string, deviceId: string, generation: number): boolean {
    return !this.destroyed && this.composerGeneration === generation && this.conversation()?.id === conversationId
      && this.auth.session()?.user.id === userId && this.auth.session()?.device.id === deviceId;
  }

  toggleExpressionPicker(): void {
    this.closeAttachmentMenu();
    this.closeChatMenu();
    this.emojiPanelOpen = !this.emojiPanelOpen;
    if (this.emojiPanelOpen) void this.draftInput?.getInputElement().then(input => input.blur());
  }

  openSearch(): void {
    this.closeChatMenu();
    this.emojiPanelOpen = false;
    this.searchOpen = true;
    this.stopInitialScroll();
    window.requestAnimationFrame(() => {
      if (!this.destroyed && this.threadViewActive && this.searchOpen) this.threadSearchInput?.nativeElement.focus();
    });
  }

  closeSearch(): void {
    ++this.messageScrollRequest;
    this.searchOpen = false;
    this.searchQuery.set('');
    this.searchIndex = 0;
  }

  updateSearch(query: string): void {
    ++this.messageScrollRequest;
    this.searchQuery.set(query.slice(0, 160));
    this.searchIndex = 0;
    const id = this.searchResults()[0];
    if (id) this.scrollToMessage(id);
  }

  navigateSearch(delta: number): void {
    const ids = this.searchResults();
    if (!ids.length) return;
    this.searchIndex = (this.searchIndex + delta + ids.length) % ids.length;
    this.scrollToMessage(ids[this.searchIndex]);
  }

  onSearchEnter(event: Event): void {
    if ((event as KeyboardEvent).isComposing) return;
    event.preventDefault();
    this.navigateSearch((event as KeyboardEvent).shiftKey ? -1 : 1);
  }

  isSearchResult(messageId: string): boolean {
    return this.searchOpen && this.searchHitIds().has(messageId);
  }

  showMessageDay(index: number): boolean {
    const messages = this.messages();
    const day = localMessageDay(messages[index]?.at || '');
    if (!day) return false;
    return day !== localMessageDay(messages[index - 1]?.at || '');
  }

  deliveryState(message: ChatMessageVm): 'pending' | 'sent' | 'delivered' | 'read' {
    if (message.status === 'sending') return 'pending';
    const at = Date.parse(message.at);
    const recipients = (this.conversation()?.participants ?? []).filter(p =>
      (!p.joinedAt || Date.parse(p.joinedAt) <= at) && (!p.removedAt || Date.parse(p.removedAt) > at));
    return messageDeliveryState(message, this.auth.session()?.user.id || '', recipients.map(p => p.userId));
  }

  deliveryLabel(message: ChatMessageVm): string {
    const state = this.deliveryState(message);
    if (state === 'pending') return this.tr('CHAT.SENDING', 'Enviando…');
    return state === 'read' ? this.tr('CHAT.READ', 'Leído') : state === 'delivered' ? this.tr('CHAT.DELIVERED', 'Entregado') : this.tr('CHAT.SENT', 'Enviado');
  }

  onThreadScroll(): void {
    const content = this.content;
    const conversationId = this.conversation()?.id;
    void content?.getScrollElement().then(element => {
      if (this.destroyed || !this.threadViewActive || this.content !== content || this.conversation()?.id !== conversationId) return;
      const remaining = element.scrollHeight - element.scrollTop - element.clientHeight;
      this.followingLatest = remaining <= 72;
      this.showScrollToLatest = !this.followingLatest;
      this.scheduleVisibleRead();
    }).catch(() => undefined);
  }

  jumpToLatest(): void {
    this.closeSearch();
    this.stopInitialScroll();
    this.followingLatest = true;
    this.scrollBottom();
  }

  private scheduleVisibleRead(): void {
    const content = this.content;
    const conversationId = this.conversation()?.id;
    const current = () => !this.destroyed && this.threadViewActive && !this.openingLatest
      && content === this.content && conversationId === this.conversation()?.id
      && document.visibilityState !== 'hidden' && (typeof document.hasFocus !== 'function' || document.hasFocus())
      && !this.privateChatLocked() && !this.privateChats.appLock.isContentLocked();
    if (!content || !conversationId || this.threadReadFrame !== null || !current()) return;
    this.threadReadFrame = window.requestAnimationFrame(() => {
      void content.getScrollElement().then(scroll => {
        if (!current()) return;
        if (this.unreadReminderCheckedFor !== conversationId) {
          this.unreadReminderCheckedFor = conversationId;
          void this.chat.clearConversationUnreadReminder(conversationId).catch(() => undefined);
        }
        const unread = new Set(this.messages().filter(message => this.chat.isUnreadMessage(message)).map(message => message.id));
        if (!unread.size) return;
        const viewport = scroll.getBoundingClientRect();
        const top = Math.max(0, viewport.top);
        const bottom = Math.min(window.innerHeight, viewport.bottom);
        const seen = new Set<string>();
        for (const row of Array.from(this.threadTimelineElement?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [])) {
          const id = row.dataset['messageId'];
          if (!id || !unread.has(id)) continue;
          const bounds = row.getBoundingClientRect();
          const height = Math.min(bottom, bounds.bottom) - Math.max(top, bounds.top);
          if (height > 0 && height >= Math.min(32, bounds.height / 2)) seen.add(id);
        }
        if (seen.size && current()) void this.chat.markConversationRead(conversationId, seen);
      }).catch(() => undefined).finally(() => { this.threadReadFrame = null; });
    });
  }

  private followLatestAfterLayout(): void {
    const content = this.content;
    const conversationId = this.conversation()?.id;
    const shouldFollow = () => !this.destroyed && this.threadViewActive && this.followingLatest && !this.searchOpen
      && !this.selectionMode && !this.loadingOlderHistory && content === this.content && this.conversation()?.id === conversationId;
    if (!content || !conversationId || this.threadFollowFrame !== null || !shouldFollow()) return;
    this.threadFollowFrame = window.requestAnimationFrame(() => {
      this.threadFollowFrame = null;
      if (shouldFollow()) void content.scrollToBottom(0);
    });
  }

  reactions(message: ChatMessageVm): string[] {
    const reactions = message.payload.reactions ?? [];
    return [...new Set(reactions.map((reaction) => reaction.emoji).filter(Boolean))].slice(0, 4);
  }

  reactionRows(message: ChatMessageVm | null = this.reactionViewerMessage): MessageReaction[] {
    return message?.payload.reactions ?? [];
  }

  reactionDisplayName(reaction: MessageReaction): string {
    return reaction.displayName
      || reaction.alias
      || this.chat.participantDisplayName(reaction.userId)
      || this.tr('COMMON.SOMEONE', 'Alguien');
  }

  reactionSubtitle(reaction: MessageReaction): string {
    const alias = reaction.alias || this.chat.participantAlias(reaction.userId);
    const at = reaction.at ? this.shortDateTime(reaction.at) : '';
    return [alias ? `@${alias.replace(/^@/, '')}` : '', at].filter(Boolean).join(' - ');
  }

  reactionAvatar(reaction: MessageReaction): string {
    return reaction.profilePhotoDataUrl || this.chat.participantPhoto(reaction.userId);
  }

  reactionInitials(reaction: MessageReaction): string {
    return this.initialsFromName(this.reactionDisplayName(reaction));
  }

  messageInfoCurrent(): ChatMessageVm | null {
    const selected = this.messageInfoMessage, owner = this.auth.session()?.user.id;
    if (!selected || selected.senderUserId !== owner || this.privateChatLocked() || this.conversation()?.id !== selected.conversationId) return null;
    return this.messages().find(message => message.mine && message.senderUserId === owner &&
      (message.id === selected.id || Boolean(selected.clientMessageId && message.clientMessageId === selected.clientMessageId))) ?? null;
  }

  forwardedLabel(message: ChatMessageVm): string {
    const value = message.payload.forwardedFrom;
    if (typeof value === 'object' && value !== null && 'senderAlias' in value) {
      return `${this.tr('CHAT.FORWARDED_FROM', 'Reenviado de')} ${String((value as { senderAlias?: unknown }).senderAlias || 'Nivra')}`;
    }
    return value ? this.tr('CHAT.FORWARDED', 'Reenviado') : '';
  }

  replyPreview(message: ChatMessageVm | null): string {
    return canQuoteMessage(message) ? this.chat.preview(message!.payload) : '';
  }

  canReply(message: ChatMessageVm): boolean {
    return message.status !== 'sending' && canQuoteMessage(message) && message.conversationId === this.conversation()?.id && this.canSendMessages() && !this.isBlocked();
  }

  quotedReply(message: ChatMessageVm): QuotedReplyVm | null {
    if (!message.payload.replyTo) {
      return null;
    }
    return this.quotedReplies[message.id] ?? this.replyQuoteFromReference(this.replyReferenceVm(message));
  }

  quotedReplyIcon(quote: QuotedReplyVm): string {
    if (quote.kind === 'image' || quote.kind === 'story') {
      return 'image-outline';
    }
    if (quote.kind === 'video') {
      return 'videocam-outline';
    }
    if (quote.kind === 'audio') {
      return 'mic-outline';
    }
    if (quote.kind === 'file') {
      return 'document-attach-outline';
    }
    return 'return-down-back-outline';
  }

  async jumpToReply(quote: QuotedReplyVm, event?: Event): Promise<void> {
    event?.preventDefault();
    event?.stopPropagation();
    if (!quote.messageId) {
      return;
    }
    const element = document.getElementById(this.messageElementId(quote.messageId));
    if (element) {
      this.scrollToMessage(quote.messageId);
      element.classList.add('reply-target-highlight');
      window.setTimeout(() => element.classList.remove('reply-target-highlight'), 1400);
      return;
    }
    await this.showPremiumToast(this.tr('CHAT.ORIGINAL_MESSAGE_NOT_VISIBLE', 'Mensaje original no visible en este momento.'));
  }

  replyReference(message: ChatMessageVm | null): unknown {
    if (!canQuoteMessage(message)) {
      return null;
    }
    return {
      messageId: message!.id,
      senderUserId: message!.senderUserId,
      at: message!.at,
      preview: this.chat.preview(message!.payload).slice(0, 120),
    };
  }

  private refreshQuotedReplies(conversationId: string, messages: ChatMessageVm[]): void {
    if (!conversationId) {
      this.quotedReplyCache.clear();
      this.syncQuotedReplySnapshot();
      return;
    }

    const currentMessageIds = new Set(messages.map((message) => message.id));
    const localMessages = new Map(messages.map((message) => [message.id, message]));
    let changed = false;
    for (const key of [...this.quotedReplyCache.keys()]) {
      if (!currentMessageIds.has(key)) {
        this.quotedReplyCache.delete(key);
        changed = true;
      }
    }

    for (const message of messages) {
      const reference = this.replyReferenceVm(message);
      if (!reference) {
        if (this.quotedReplyCache.delete(message.id)) {
          changed = true;
        }
        continue;
      }

      const local = reference.messageId ? localMessages.get(reference.messageId) : null;
      if (local) {
        const quote = this.replyQuoteFromMessage(local, reference);
        const previous = this.quotedReplyCache.get(message.id);
        this.quotedReplyCache.set(message.id, quote);
        changed = changed || JSON.stringify(previous) !== JSON.stringify(quote);
        continue;
      }

      if (!this.quotedReplyCache.has(message.id)) {
        const fallback = this.replyQuoteFromReference(reference);
        if (fallback) {
          this.quotedReplyCache.set(message.id, fallback);
          changed = true;
        }
      }

      if (reference.messageId && !this.quotedReplyLoads.has(message.id)) {
        this.quotedReplyLoads.add(message.id);
        void this.loadQuotedReplyFromHistory(conversationId, message.id, reference);
      }
    }

    if (changed) {
      this.syncQuotedReplySnapshot();
    }
  }

  private async loadQuotedReplyFromHistory(conversationId: string, ownerMessageId: string, reference: ReplyReferenceVm): Promise<void> {
    try {
      const original = await this.chat.localMessageById(conversationId, reference.messageId);
      if (!original || this.destroyed || this.conversation()?.id !== conversationId || this.privateChatLocked()) {
        return;
      }
      // A live repair can finish before this older cache lookup.
      if (original.decryptError && this.quotedReplyCache.get(ownerMessageId)?.found) return;
      this.quotedReplyCache.set(ownerMessageId, this.replyQuoteFromMessage(original, reference));
      this.syncQuotedReplySnapshot();
      this.cdr.detectChanges();
    } finally {
      this.quotedReplyLoads.delete(ownerMessageId);
    }
  }

  private syncQuotedReplySnapshot(): void {
    this.quotedReplies = Object.fromEntries(this.quotedReplyCache.entries());
  }

  private replyReferenceVm(message: ChatMessageVm): ReplyReferenceVm | null {
    const value = message.payload.replyTo;
    if (!value || typeof value !== 'object') {
      return null;
    }
    const reference = value as {
      messageId?: unknown;
      senderUserId?: unknown;
      preview?: unknown;
      kind?: unknown;
      mediaMime?: unknown;
    };
    return {
      messageId: this.stringValue(reference.messageId),
      senderUserId: this.stringValue(reference.senderUserId),
      preview: this.stringValue(reference.preview),
      kind: this.stringValue(reference.kind),
      mediaMime: this.stringValue(reference.mediaMime),
    };
  }

  private replyQuoteFromMessage(message: ChatMessageVm, reference: ReplyReferenceVm | null): QuotedReplyVm {
    if (message.decryptError) {
      // A local recovery placeholder is not part of the original message.
      return {
        messageId: message.id, found: false, senderName: this.senderName(message.senderUserId, message.mine),
        isMine: message.mine, kind: 'unavailable', thumbnailUrl: null,
        snippet: this.tr('CHAT.ORIGINAL_MESSAGE_UNAVAILABLE', 'Mensaje original no disponible'),
        fallbackText: this.tr('CHAT.ORIGINAL_MESSAGE_UNAVAILABLE', 'Mensaje original no disponible'),
      };
    }
    const file = this.chat.asFile(message.payload);
    const kind = this.replyKindForMessage(message);
    const fileId = file ? (file.fileId || file.downloadFile || file.previewFile || '') : '';
    const media = kind === 'image' || kind === 'video' ? this.chat.mediaPreview(fileId) : null;
    return {
      messageId: message.id,
      found: true,
      senderName: this.senderName(message.senderUserId, message.mine),
      isMine: message.mine,
      kind,
      snippet: this.replySnippetForMessage(message, reference),
      thumbnailUrl: media?.url ?? null,
      fallbackText: this.tr('CHAT.ORIGINAL_MESSAGE_UNAVAILABLE', 'Mensaje original no disponible'),
    };
  }

  private replyQuoteFromReference(reference: ReplyReferenceVm | null): QuotedReplyVm | null {
    if (!reference) {
      return null;
    }
    if (reference.kind === 'story') {
      const preview = reference.preview || reference.mediaMime || this.tr('STORY.SNAPSHOT', 'Instantanea');
      return {
        messageId: reference.messageId || '',
        found: true,
        senderName: this.tr('STORY.TITLE', 'Historia'),
        isMine: false,
        kind: 'story',
        snippet: preview,
        thumbnailUrl: null,
        fallbackText: this.tr('CHAT.ORIGINAL_MESSAGE_UNAVAILABLE', 'Mensaje original no disponible'),
      };
    }

    const kind = this.replyKindForMime(reference.mediaMime);
    return {
      messageId: reference.messageId || '',
      found: false,
      senderName: this.senderName(reference.senderUserId, false),
      isMine: reference.senderUserId === this.auth.session()?.user.id,
      kind: reference.preview ? kind : 'unavailable',
      snippet: reference.preview || this.tr('CHAT.ORIGINAL_MESSAGE_UNAVAILABLE', 'Mensaje original no disponible'),
      thumbnailUrl: null,
      fallbackText: this.tr('CHAT.ORIGINAL_MESSAGE_UNAVAILABLE', 'Mensaje original no disponible'),
    };
  }

  private replyKindForMessage(message: ChatMessageVm): QuotedReplyKind {
    const file = this.chat.asFile(message.payload);
    if (!file) {
      return 'text';
    }
    if (this.chat.isImage(file)) {
      return 'image';
    }
    if (this.chat.isVideo(file)) {
      return 'video';
    }
    if (this.chat.isAudio(file) || file.voiceNote) {
      return 'audio';
    }
    return 'file';
  }

  private replyKindForMime(mime: string | undefined): QuotedReplyKind {
    if (!mime) {
      return 'text';
    }
    if (mime.startsWith('image/')) {
      return 'image';
    }
    if (mime.startsWith('video/')) {
      return 'video';
    }
    if (mime.startsWith('audio/')) {
      return 'audio';
    }
    return 'file';
  }

  private replySnippetForMessage(message: ChatMessageVm, reference: ReplyReferenceVm | null): string {
    const file = this.chat.asFile(message.payload);
    if (!file) {
      return this.chat.preview(message.payload);
    }
    const caption = typeof file.text === 'string' && file.text.trim() ? file.text.trim() : '';
    if (this.chat.isImage(file)) {
      return caption || this.tr('CHAT.PHOTO', 'Foto');
    }
    if (this.chat.isVideo(file)) {
      return caption || this.tr('CHAT.VIDEO', 'Video');
    }
    if (this.chat.isAudio(file) || file.voiceNote) {
      return caption || (file.voiceNote ? this.tr('CHAT.VOICE_NOTE', 'Nota de voz') : this.chat.fileName(file));
    }
    return caption || reference?.preview || this.chat.fileName(file);
  }

  private senderName(userId: string | undefined, isMine: boolean): string {
    const currentUserId = this.auth.session()?.user.id;
    if (isMine || (userId && userId === currentUserId)) {
      return this.tr('COMMON.YOU', 'Tu');
    }
    return this.chat.participantDisplayName(userId || '') || this.tr('COMMON.CONTACT', 'Contacto');
  }

  private stringValue(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  }

  isBlocked(): boolean {
    return this.privateChatLocked() || this.chat.isConversationBlocked(this.conversation()?.id);
  }

  isArchived(): boolean {
    return this.chat.isConversationArchived(this.conversation()?.id);
  }

  conversationPhoto(): string {
    return this.chat.conversationPhoto(this.conversation());
  }

  conversationAlias(): string {
    return this.chat.conversationAlias(this.conversation());
  }

  conversationPhone(): string {
    return this.chat.conversationPhone(this.conversation());
  }

  conversationBio(): string {
    return this.chat.conversationBio(this.conversation());
  }

  isGroupConversation(): boolean {
    return this.chat.isGroup(this.conversation());
  }

  canEditGroup(): boolean {
    return this.chat.canEditGroup(this.conversation());
  }

  canSendMessages(): boolean {
    const conversation = this.conversation();
    return (!this.composerConversationId || this.composerConversationId === conversation?.id)
      && this.chat.canSendToConversation(conversation);
  }

  canAddGroupMembers(): boolean {
    return this.chat.canAddGroupMembers(this.conversation());
  }

  isCurrentUserGroupAdmin(): boolean {
    return this.chat.isGroupAdmin(this.conversation());
  }

  isGroupAdmin(userId: string | null | undefined): boolean {
    return this.chat.isGroupAdmin(this.conversation(), userId || undefined);
  }

  isGroupOwner(participant: Participant): boolean {
    return String(participant.role || '').toLowerCase() === 'owner';
  }

  isCurrentParticipant(participant: Participant): boolean {
    return participant.userId === this.auth.session()?.user.id;
  }

  canToggleParticipantAdmin(participant: Participant): boolean {
    return this.isCurrentUserGroupAdmin() &&
      !this.isGroupOwner(participant) &&
      !this.isCurrentParticipant(participant);
  }

  canRemoveParticipant(participant: Participant): boolean {
    return this.chat.supportsGroupManagement(this.conversation()) && this.canToggleParticipantAdmin(participant) && (!this.isGroupAdmin(participant.userId)
      || this.groupParticipants().some(member => this.isCurrentParticipant(member) && this.isGroupOwner(member)));
  }

  canShareRecentGroupHistory(): boolean {
    return this.selectedGroupAddIds.size === 1 && this.isCurrentUserGroupAdmin() && this.chat.supportsGroupManagement(this.conversation());
  }

  async removeGroupParticipant(participant: Participant): Promise<void> {
    const conversation = this.conversation();
    if (!conversation || !this.canRemoveParticipant(participant)) return;
    const confirmation = this.tr('CHAT.CONFIRM_REMOVE_GROUP_PARTICIPANT', '¿Quitar a esta persona del grupo?');
    if (!window.confirm(`${confirmation}\n\n${this.participantLabel(participant)}`)) return;
    await this.runGroupInfoAction(async () => {
      await this.chat.removeGroupParticipant(conversation, participant.userId);
      this.notice = this.tr('CHAT.GROUP_PARTICIPANT_REMOVED', 'Participante eliminado del grupo.');
    });
  }

  groupParticipants(): Participant[] {
    return (this.conversation()?.participants ?? []).filter((participant) => !participant.removedAt);
  }

  participantLabel(participant: Participant): string {
    return this.chat.participantDisplayName(participant.userId, participant);
  }

  participantSubtitle(participant: Participant): string {
    const role = this.isGroupAdmin(participant.userId) ? this.tr('CHAT.ADMIN', 'Admin') : this.tr('CHAT.MEMBER', 'Miembro');
    const alias = this.chat.participantAlias(participant.userId, participant);
    const phone = participant.phone || '';
    return [role, alias || phone].filter(Boolean).join(' - ');
  }

  participantPhoto(participant: Participant): string {
    return this.chat.participantPhoto(participant.userId, participant);
  }

  participantInitials(participant: Participant): string {
    return this.participantLabel(participant)
      .split(/\s|,|-/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase())
      .join('') || 'N';
  }

  async onGroupAvatarSelected(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    input.value = '';
    if (!file) {
      return;
    }
    if (!file.type.startsWith('image/')) {
      this.groupInfoError = this.tr('CHAT.ERROR_GROUP_PHOTO', 'Selecciona una imagen valida para el grupo.');
      return;
    }
    this.groupInfoError = '';
    this.groupAvatarCropFile = file;
  }

  applyGroupAvatarCrop(dataUrl: string): void {
    this.groupAvatarDraft = dataUrl;
    this.groupAvatarCropFile = null;
    this.notice = this.tr('CHAT.GROUP_PHOTO_READY', 'Foto centrada. Pulsa Guardar para publicarla.');
  }

  cancelGroupAvatarCrop(): void {
    this.groupAvatarCropFile = null;
  }

  async saveGroupInfo(): Promise<void> {
    const conversation = this.conversation();
    if (!conversation || !this.canEditGroup()) {
      return;
    }
    await this.runGroupInfoAction(async () => {
      await this.chat.updateGroupInfo(conversation, {
        groupName: this.groupNameDraft.trim(),
        groupAvatar: this.groupAvatarDraft,
      });
      this.notice = this.tr('CHAT.GROUP_UPDATED', 'Grupo actualizado.');
      this.prepareGroupInfoDraft(this.conversation() ?? conversation);
    });
  }

  async updateGroupSetting(key: keyof GroupSettings, value: GroupSettings[keyof GroupSettings]): Promise<void> {
    const conversation = this.conversation();
    if (!conversation || !this.isCurrentUserGroupAdmin()) {
      return;
    }
    const next: GroupSettings = {
      ...this.groupSettingsDraft,
      [key]: value,
    };
    await this.runGroupInfoAction(async () => {
      try {
        await this.chat.updateGroupSettings(conversation, next);
      } finally {
        this.prepareGroupInfoDraft(this.conversation() ?? conversation);
      }
    });
  }

  async toggleParticipantAdmin(participant: Participant): Promise<void> {
    const conversation = this.conversation();
    if (!conversation || !this.canToggleParticipantAdmin(participant)) {
      return;
    }
    const nextAdmin = !this.isGroupAdmin(participant.userId);
    await this.runGroupInfoAction(async () => {
      await this.chat.setGroupParticipantAdmin(conversation, participant.userId, nextAdmin);
      this.prepareGroupInfoDraft(this.conversation() ?? conversation);
    });
  }

  activeGroupStories(): Story[] {
    return this.conversationStories();
  }

  async openGroupStory(story: Story): Promise<void> {
    await this.openConversationStories(story);
  }

  conversationStories(): Story[] {
    const conversation = this.conversation();
    if (!conversation) {
      return [];
    }
    const stories = this.chat.isGroup(conversation)
      ? this.social.activeStoriesForGroup(conversation.id)
      : this.social.activeStoriesForOwner(this.directConversationPeerId(conversation));
    return stories
      .slice()
      .sort((left, right) => Date.parse(left.createdAt || '') - Date.parse(right.createdAt || ''));
  }

  hasConversationStories(): boolean {
    return this.conversationStories().length > 0;
  }

  hasUnviewedConversationStories(): boolean {
    return this.conversationStories().some((story) => !story.viewedByMe && !this.isOwnStory(story));
  }

  async openConversationStories(explicitStory: Story | null = null, event?: Event): Promise<void> {
    event?.preventDefault();
    event?.stopPropagation();
    const infoDismissed = this.dismissContactInfoForStory();
    await this.refreshConversationStories();
    const stories = this.conversationStories();
    await infoDismissed;
    if (!stories.length) {
      if (this.conversationPhoto()) {
        this.openProfilePhotoViewer(event);
      }
      return;
    }
    this.storyViewerQueue = stories;
    const explicitIndex = explicitStory
      ? stories.findIndex((story) => story.id === explicitStory.id)
      : -1;
    const firstUnviewed = stories.findIndex((story) => !story.viewedByMe && !this.isOwnStory(story));
    this.storyViewerIndex = explicitIndex >= 0 ? explicitIndex : firstUnviewed >= 0 ? firstUnviewed : 0;
    await this.openQueuedStory();
  }

  private async refreshConversationStories(conversation = this.conversation()): Promise<void> {
    if (!conversation) {
      return;
    }
    if (this.chat.isGroup(conversation)) {
      await this.social.loadGroupStories(conversation.id).catch(() => []);
      return;
    }
    await this.social.load().catch(() => undefined);
  }

  async previousStory(): Promise<void> {
    if (this.storyViewerIndex > 0) {
      this.storyViewerIndex -= 1;
      await this.openQueuedStory();
      return;
    }
    this.restartStoryProgress();
  }

  async nextStory(): Promise<void> {
    if (this.storyViewerIndex < this.storyViewerQueue.length - 1) {
      this.storyViewerIndex += 1;
      await this.openQueuedStory();
      return;
    }
    this.closeStoryViewer();
  }

  closeStoryViewer(): void {
    this.stopStoryProgress();
    this.social.closeStory('chat-detail');
    this.storyViewerQueue = [];
    this.storyViewerIndex = 0;
    this.storyReply = '';
    this.storyReactionsOpen = false;
    this.storyStatsOpen = false;
    this.storyViewerUiHidden = false;
    this.storyError = '';
  }

  storyProgressValues(): number[] {
    return this.storyViewerQueue.map((_story, index) => {
      if (index < this.storyViewerIndex) {
        return 100;
      }
      if (index > this.storyViewerIndex) {
        return 0;
      }
      return this.storyViewerProgress;
    });
  }

  onStoryPointerDown(event: PointerEvent): void {
    this.storyPointerStartedAt = Date.now();
    this.storyPointerStartY = event.clientY;
    this.storyViewerUiHidden = true;
    this.pauseStoryProgress();
  }

  onStoryPointerUp(event: PointerEvent, side: 'left' | 'right'): void {
    const held = Date.now() - this.storyPointerStartedAt > 420;
    const swipedUp = this.storyPointerStartY - event.clientY > 58;
    this.storyViewerUiHidden = false;
    this.resumeStoryProgress();
    if (swipedUp) {
      const story = this.social.activeStory();
      if (story && this.isOwnStory(story)) {
        this.openStoryStats();
      }
      return;
    }
    if (!held) {
      void (side === 'left' ? this.previousStory() : this.nextStory());
    }
  }

  onStoryPointerCancel(): void {
    this.storyViewerUiHidden = false;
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

  openStoryStats(): void {
    this.pauseStoryProgress();
    this.storyStatsOpen = true;
    const story = this.social.activeStory();
    if (story) void this.social.refreshStoryActivity(story).catch(() => undefined);
  }

  closeStoryStats(): void {
    this.storyStatsOpen = false;
    this.resumeStoryProgress();
  }

  toggleStoryReactions(): void {
    this.storyReactionsOpen = !this.storyReactionsOpen;
    if (this.storyReactionsOpen) {
      this.pauseStoryProgress();
    } else {
      this.resumeStoryProgress();
    }
  }

  async reactToStory(story: Story, emoji: string): Promise<void> {
    if (this.isOwnStory(story)) {
      return;
    }
    await this.runStoryAction(`react:${story.id}`, async () => {
      await this.social.reactStory(story, emoji);
      this.storyReactionsOpen = false;
      this.resumeStoryProgress();
    });
  }

  async repostStory(story: Story): Promise<void> {
    if (this.isOwnStory(story) || !this.canRepostStory(story)) {
      return;
    }
    await this.runStoryAction(`repost:${story.id}`, async () => {
      await this.social.repostStory(story);
    });
  }

  async sendStoryReply(story: Story): Promise<void> {
    const text = this.storyReply.trim();
    if (!text || this.isOwnStory(story)) {
      return;
    }
    await this.runStoryAction(`reply:${story.id}`, async () => {
      const conversation = await this.chat.createDirectConversation(story.owner);
      const message = await this.chat.sendText(conversation, text, {
        replyTo: this.storyReplyReference(story),
      });
      // Sending committed before activity metadata; retrying must not duplicate the reply.
      await this.social.commentStory(story, message?.id ?? null).catch(() => undefined);
      this.storyReply = '';
    });
  }

  isOwnStory(story: Story): boolean {
    return story.owner.id === this.auth.session()?.user.id;
  }

  canRepostStory(story: Story): boolean {
    return !this.isOwnStory(story) && !story.viewOnce && story.allowReposts !== false && story.owner.allowStoryReposts !== false;
  }

  storyViewerSubtitle(story: Story): string {
    if (story.originalAuthor?.alias) {
      return `${this.tr('WORLD.REPOSTED_FROM', 'Reposteado de')} @${story.originalAuthor.alias}`;
    }
    return story.expiresAt
      ? `${this.tr('STORY.AVAILABLE_UNTIL', 'Hasta')} ${new Date(story.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
      : '';
  }

  storyViews(story: Story): number {
    return Math.max(story.views?.length || 0, story.viewCount || 0);
  }

  storyReactions(story: Story): number {
    return story.reactions?.length || 0;
  }

  storyComments(story: Story): number {
    return story.comments?.length || 0;
  }

  availableGroupContacts(): Contact[] {
    const currentIds = new Set(this.groupParticipants().map((participant) => participant.userId));
    return this.chat.contacts()
      .filter((contact) => !currentIds.has(contact.userId))
      .sort((left, right) => (left.displayName || left.alias).localeCompare(right.displayName || right.alias));
  }

  toggleGroupAddContact(contact: Contact): void {
    if (this.groupInfoBusy) return;
    this.shareRecentGroupHistory = false;
    if (this.selectedGroupAddIds.has(contact.userId)) {
      this.selectedGroupAddIds.delete(contact.userId);
    } else {
      this.selectedGroupAddIds.add(contact.userId);
    }
  }

  async addSelectedGroupParticipants(): Promise<void> {
    const conversation = this.conversation();
    if (!conversation || !this.selectedGroupAddIds.size) {
      return;
    }
    await this.runGroupInfoAction(async () => {
      const includeHistory = this.shareRecentGroupHistory && this.canShareRecentGroupHistory();
      const result = await this.chat.addGroupParticipants(conversation, [...this.selectedGroupAddIds], includeHistory);
      this.selectedGroupAddIds.clear();
      this.groupAddOpen = false;
      this.notice = result === 'shared'
        ? this.tr('CHAT.PARTICIPANT_ADDED_WITH_HISTORY', 'Participante agregado y resumen cifrado enviado.')
        : result === 'history-unavailable'
          ? this.tr('CHAT.PARTICIPANT_ADDED_HISTORY_UNAVAILABLE', 'Participante agregado. El envío del resumen no se confirmó.')
          : this.tr('CHAT.PARTICIPANTS_ADDED', 'Participantes agregados.');
      this.prepareGroupInfoDraft(this.conversation() ?? conversation);
    });
  }

  async leaveGroup(): Promise<void> {
    const conversation = this.conversation();
    if (!conversation || !this.isGroupConversation()) {
      return;
    }
    const title = this.chat.conversationTitle(conversation);
    const confirmCopy = this.tr('CHAT.LEAVE_GROUP_CONFIRM', 'Salir de este grupo? No podras volver a entrar a menos que un administrador te agregue.');
    if (!window.confirm(`${confirmCopy}\n\n${title}`)) {
      return;
    }
    await this.runGroupInfoAction(async () => {
      await this.chat.leaveGroupConversation(conversation);
      this.notice = this.tr('CHAT.LEFT_GROUP', 'Saliste del grupo.');
      this.closeContactInfo();
      await this.router.navigateByUrl('/app/chats');
    });
  }

  sharedMediaMessages(): ChatMessageVm[] {
    return this.messages()
      .filter((message) => {
        if (this.isPendingViewOnce(message)) {
          return false;
        }
        const file = this.chat.asFile(message.payload);
        return Boolean(file && (
          this.chat.isImage(file) ||
          this.chat.isVideo(file) ||
          this.chat.isAudio(file) ||
          file.voiceNote
        ));
      })
      .reverse();
  }

  async openViewOnce(message: ChatMessageVm): Promise<void> {
    if (!this.canOpenMessageViewer(message)) return;
    if (this.chat.asFile(message.payload)) {
      await this.openMediaItem(message);
      return;
    }
    if (!this.isPendingViewOnce(message)) {
      return;
    }
    const request=this.beginMessageViewerRequest(message);if(!request)return;
    try{
      if(!await this.claimMessageViewer(message,request)||!request.current())return;
      this.activeViewOnceTextMessage = message;
      this.scheduleViewerExpiry(message);
    }catch(error){if(request.current())this.attachmentError=error instanceof Error?error.message:this.tr('CHAT.ERROR_OPEN_ATTACHMENT','No se pudo abrir el mensaje.');}
    finally{request.finish();if(request.contextCurrent())this.clearMessageViewerTracking();}
  }

  async closeViewOnceText(): Promise<void> {
    const message = this.activeViewOnceTextMessage;
    const shouldMark = Boolean(message && !this.ownsMessageViewerLease(message) && this.viewerScope === this.messageViewerScope() && this.canOpenMessageViewer(message) && this.shouldMarkViewOnceOpened(message));
    this.activeViewOnceTextMessage = null;
    this.clearMessageViewerTracking();
    if (message && shouldMark) {
      await this.chat.markMessageOpened(message).catch(() => {
        this.notice = this.tr('CHAT.ERROR_MARK_VIEW_ONCE', 'No se pudo confirmar la apertura. Intenta nuevamente.');
      });
    }
  }

  isPendingViewOnce(message: ChatMessageVm | null | undefined): boolean {
    return Boolean(message?.deleteAfterRead && !this.chat.isViewOnceOpened(message));
  }

  private messageViewerScope(): string {
    const session = this.auth.session();
    const conversationId = this.conversation()?.id;
    if (this.destroyed || !session || !conversationId || this.privateChatLocked() || this.privateChats?.appLock?.isContentLocked?.()) return '';
    return JSON.stringify([session.user.id, session.device?.id, this.auth.sessionGeneration?.(), conversationId]);
  }

  private canOpenMessageViewer(message: ChatMessageVm): boolean {
    const expiry = message.expiresAt ? Date.parse(message.expiresAt) : null;
    return !!this.messageViewerScope() && message.conversationId === this.conversation()?.id
      && !message.decryptError && !this.chat.isViewOnceOpened(message)
      && (expiry === null || Number.isFinite(expiry) && expiry > Date.now());
  }

  private beginMessageViewerRequest(message: ChatMessageVm): { current: () => boolean; contextCurrent:()=>boolean; finish: () => void } | null {
    if (!this.canOpenMessageViewer(message)) return null;
    const epoch = ++this.viewerRequestEpoch, scope = this.messageViewerScope();
    this.viewerScope = scope;
    this.viewerWasListed = this.messages().some(item => item.id === message.id);
    const contextCurrent=()=>epoch === this.viewerRequestEpoch && scope === this.messageViewerScope()&&this.canOpenMessageViewer(message);
    const current = () => contextCurrent() && this.viewerMessageStillCurrent(message,this.messages().find(item => item.id === message.id));
    return { current, contextCurrent, finish: () => { if (epoch === this.viewerRequestEpoch) this.downloadingId = null; } };
  }

  private reconcileMessageViewers(messages: ChatMessageVm[]): void {
    if (!this.messageViewerScope() || this.viewerScope && this.viewerScope !== this.messageViewerScope()) {
      this.discardMessageViewers(); return;
    }
    const active = this.activeViewOnceTextMessage ?? this.activeMediaMessage ?? this.activeAudioMessage;
    if (!active) return;
    const current = messages.find(message => message.id === active.id);
    if (!this.canOpenMessageViewer(active) || !this.viewerMessageStillCurrent(active,current) || !current && this.viewerWasListed) this.discardMessageViewers();
  }

  private ownsMessageViewerLease(message:ChatMessageVm):boolean {
    return this.viewerOnceLease?.messageId===message.id&&this.viewerOnceLease.scope===this.messageViewerScope();
  }
  private viewerMessageStillCurrent(message:ChatMessageVm,current:ChatMessageVm|undefined):boolean {
    if(!this.chat.isViewOnceOpened(current))return true;
    const lease=this.viewerOnceLease;
    // The first reader may retain only its own in-memory view. A different
    // device's consumption or any other tombstone still closes it immediately.
    return !!lease&&this.ownsMessageViewerLease(message)&&current?.payload['deviceId']===lease.deviceId&&current.payload['at']===lease.openedAt
      &&!(current.receipts??[]).some(receipt=>receipt.userId===lease.userId&&receipt.deviceId!==lease.deviceId&&!!receipt.deletedAt);
  }
  private async claimMessageViewer(message:ChatMessageVm,request:{current:()=>boolean;contextCurrent:()=>boolean}):Promise<boolean>{
    if (!message.deleteAfterRead) return request.current();
    await this.privacyEnforcement?.protectSingleView(this);
    if (!request.current() || message.mine) return request.current();
    const claim=this.chat.claimViewOnceOpen;
    if(!claim)return request.current(); // Old isolated component fixtures do not own a message store.
    const scope=this.messageViewerScope();
    const lease=await claim.call(this.chat,message,true);
    if(!lease||!scope||scope!==this.messageViewerScope()||!request.contextCurrent())return false;
    this.viewerOnceLease={messageId:message.id,openedAt:lease.openedAt,userId:lease.userId,deviceId:lease.deviceId,scope};
    this.viewerOnceMessage=message;
    return request.current();
  }

  private scheduleViewerExpiry(message: ChatMessageVm): void {
    if (this.viewerExpiryTimer !== null) window.clearTimeout(this.viewerExpiryTimer);
    this.viewerExpiryTimer = null;
    const at = Date.parse(message.expiresAt ?? '');
    if (!Number.isFinite(at)) return;
    this.viewerExpiryTimer = window.setTimeout(() => {
      this.viewerExpiryTimer = null;
      if (!this.canOpenMessageViewer(message)) this.discardMessageViewers();
      else this.scheduleViewerExpiry(message);
    }, Math.min(Math.max(0, at - Date.now()), 2_147_483_647));
  }

  private clearMessageViewerTracking(): void {
    if (this.activeViewOnceTextMessage || this.activeMediaMessage || this.activeAudioMessage) return;
    this.privacyEnforcement?.releaseSingleView(this);
    this.viewerOnceLease=null;
    const consumed=this.viewerOnceMessage;this.viewerOnceMessage=null;
    if(consumed)this.chat.releaseViewOncePreview?.(consumed);
    ++this.viewerRequestEpoch; this.viewerScope = ''; this.viewerWasListed = false;
    if (this.viewerExpiryTimer !== null) window.clearTimeout(this.viewerExpiryTimer);
    this.viewerExpiryTimer = null;
  }

  private discardMessageViewers(): void {
    for(const message of [this.activeMediaMessage,this.activeAudioMessage])if(message?.deleteAfterRead)this.chat.releaseViewOncePreview?.(message);
    this.activeViewOnceTextMessage = null;
    this.activeMediaMessage = null; this.activeMediaPreview = null; this.activeMediaFile = null;
    this.activeAudioMessage = null; this.activeAudioPreview = null; this.activeAudioName = ''; this.activeAudioStarted = false;
    this.downloadingId = null;
    this.clearMessageViewerTracking();
  }

  viewOnceMediaIcon(file: FileChatPayload): string {
    if (this.chat.isImage(file)) {
      return 'image-outline';
    }
    if (this.chat.isVideo(file)) {
      return 'videocam-outline';
    }
    if (this.chat.isAudio(file) || file.voiceNote) {
      return file.voiceNote ? 'mic-outline' : 'volume-high-outline';
    }
    return 'document-attach-outline';
  }

  viewOnceMediaLabel(file: FileChatPayload): string {
    if (this.chat.isImage(file)) {
      return this.tr('CHAT.VIEW_ONCE_PHOTO', 'Foto');
    }
    if (this.chat.isVideo(file)) {
      return this.tr('CHAT.VIEW_ONCE_VIDEO', 'Video');
    }
    if (this.chat.isAudio(file) || file.voiceNote) {
      return this.tr('CHAT.VIEW_ONCE_AUDIO', 'Audio');
    }
    return this.tr('CHAT.VIEW_ONCE_FILE', 'Archivo');
  }

  onComposerEnter(event: Event): void {
    const keyboardEvent = event as KeyboardEvent;
    if (!this.appSettings.settings().enterToSend || keyboardEvent.shiftKey || keyboardEvent.isComposing) {
      return;
    }
    keyboardEvent.preventDefault();
    void this.send();
  }

  canTranslate(message: ChatMessageVm | null): boolean {
    return Boolean(message && this.canCopyMessage(message) && this.appSettings.settings().showTranslateButton
      && (message.payload.text || this.chat.preview(message.payload).trim()));
  }

  messageElementId(messageId: string): string {
    return `nivra-message-${this.safeDomId(messageId)}`;
  }

  shouldShowUnreadDivider(messageId: string): boolean {
    return this.initialUnreadMessageId === messageId && this.messages().some(message => message.id === messageId && this.chat.isUnreadMessage(message));
  }

  async translateMessage(message: ChatMessageVm): Promise<void> {
    if (!this.canTranslate(message)) return;
    const text = (message.payload.text || this.chat.preview(message.payload)).trim();
    if (!text) {
      return;
    }
    const target = this.targetTranslateLanguage();
    const url = `https://translate.google.com/?sl=auto&tl=${encodeURIComponent(target)}&text=${encodeURIComponent(text)}&op=translate`;
    const opened = window.open(url, '_blank', 'noopener,noreferrer');
    if (!opened) {
      await navigator.clipboard.writeText(text).catch(() => undefined);
      this.notice = this.tr('CHAT.TEXT_COPIED', 'Texto copiado.');
    }
    this.closeMessageActions();
  }

  private scheduleInitialScroll(conversationId: string | null | undefined, options: { force?: boolean } = {}): void {
    const id = conversationId || this.conversation()?.id;
    if (!id) {
      return;
    }
    if (!options.force && this.initialScrollDoneForConversation === id) {
      return;
    }
    this.initialScrollDoneForConversation = id;
    this.clearInitialScrollTimers();
    this.openingLatest = true;
    [0, 80, 220, 520, 1000].forEach((delay, index) => {
      const timer = window.setTimeout(() => {
        this.scrollToInitialPosition(id);
        if (index === 4) { this.openingLatest = false; this.clearInitialScrollTimers(); this.scheduleVisibleRead(); }
      }, delay);
      this.initialScrollTimers.push(timer);
    });
  }

  private scrollToInitialPosition(conversationId: string | null | undefined): void {
    const id = conversationId || this.conversation()?.id;
    if (this.destroyed || !id || this.conversation()?.id !== id) return;
    // Keep the unread separator available when scrolling back, but open at the
    // newest message. Search/reply navigation continues to target exact messages.
    this.initialUnreadMessageId = this.chat.initialScrollMessageId(id);
    void this.content?.scrollToBottom(0);
  }
  stopInitialScroll(): void { this.openingLatest = false; this.clearInitialScrollTimers(); this.scheduleVisibleRead(); }

  private scrollToMessage(messageId: string): void {
    this.stopInitialScroll();
    this.followingLatest = false;
    const request = ++this.messageScrollRequest;
    const conversationId = this.conversation()?.id;
    const content = this.content;
    const current = () => !this.destroyed && this.threadViewActive && this.messageScrollRequest === request
      && this.conversation()?.id === conversationId && this.content === content;
    const run = async (attempt: number) => {
      if (!current()) return;
      const element = document.getElementById(this.messageElementId(messageId));
      if (element && content) {
        const scrollElement = await content.getScrollElement().catch(() => null);
        if (!scrollElement || !element.isConnected || !current()) return;
        const elementRect = element.getBoundingClientRect();
        const scrollRect = scrollElement.getBoundingClientRect();
        const elementTop = elementRect.top - scrollRect.top + scrollElement.scrollTop;
        const topOffset = Math.max(72, Math.round(scrollElement.clientHeight * 0.28));
        const targetTop = Math.max(0, elementTop - topOffset);
        await content.scrollToPoint(0, targetTop, this.performanceMode.efficiencyMode() || attempt ? 0 : 180);
        return;
      }
      if (attempt < 8) {
        window.setTimeout(() => void run(attempt + 1), 80);
      }
    };
    window.setTimeout(() => void run(0), 60);
  }

  private scrollBottom(): void {
    const conversationId = this.conversation()?.id;
    const content = this.content;
    const request = this.initialScrollRequestId;
    window.setTimeout(() => {
      if (this.destroyed || !this.threadViewActive || this.content !== content || this.initialScrollRequestId !== request
        || this.conversation()?.id !== conversationId) return;
      const duration = this.performanceMode.efficiencyMode() ? 0 : 220;
      void content?.scrollToBottom(duration);
    }, 40);
  }

  private clearInitialScrollTimers(): void {
    this.initialScrollTimers.forEach((timer) => window.clearTimeout(timer));
    this.initialScrollTimers = [];
  }

  private safeDomId(value: string): string {
    return String(value || '').replace(/[^a-zA-Z0-9_-]/g, '-');
  }

  private bindVoiceGesture(): void {
    const element = this.micButton?.nativeElement;
    if (!element) {
      return;
    }
    this.micGesture?.destroy();
    this.micGesture = this.gestureController.create({
      el: element,
      gestureName: 'nivra-voice-recorder',
      threshold: 0,
      disableScroll: true,
      onStart: () => this.beginVoiceHold(),
      onMove: (event: { deltaX: number; deltaY: number }) => this.handleVoiceMove(event.deltaX, event.deltaY),
      onEnd: () => void this.finishVoiceHold(),
    }, true);
    this.micGesture.enable(true);
  }

  private beginVoiceHold(): void {
    if (this.voiceMode !== 'idle' || this.sending || this.isBlocked() || !this.canSendMessages()) {
      return;
    }
    this.voiceMode = 'holding';
    this.voiceSlideX = 0;
    this.attachmentError = '';
    this.notice = '';
    const pending = this.startVoiceNote();
    this.voiceStartPromise = pending;
    void pending.finally(() => {
      if (this.voiceStartPromise !== pending || this.destroyed) return;
      if (!this.recordingVoice && this.voiceMode !== 'cancelling') {
        this.resetVoiceUi();
      }
      this.cdr.detectChanges();
    });
    this.cdr.detectChanges();
  }

  private handleVoiceMove(deltaX: number, deltaY: number): void {
    if (this.voiceMode !== 'holding') {
      return;
    }
    this.voiceSlideX = Math.max(-96, Math.min(0, deltaX));
    if (deltaX <= -82) {
      void this.cancelVoiceGesture();
      return;
    }
    if (deltaY <= -72 && this.recordingVoice && !this.voiceStarting) {
      this.voiceMode = 'locked';
      this.voiceSlideX = 0;
    }
    this.cdr.detectChanges();
  }

  private async finishVoiceHold(): Promise<void> {
    if (this.voiceMode === 'locked' || this.voiceMode === 'cancelling' || this.voiceMode === 'idle') {
      return;
    }
    if (!this.recordingVoice || this.voiceStarting) {
      await this.cancelVoiceNote();
      return;
    }
    if (this.voiceMode !== 'holding') {
      return;
    }
    await this.stopVoiceNote();
  }

  private async cancelVoiceGesture(): Promise<void> {
    if (this.voiceMode === 'idle' || this.sending) {
      return;
    }
    await this.cancelVoiceNote();
    if (this.destroyed) return;
    this.voiceMode = 'cancelling';
    this.voiceSlideX = -110;
    this.cdr.detectChanges();
    window.setTimeout(() => {
      if (this.voiceMode === 'cancelling' && !this.destroyed) {
        this.resetVoiceUi();
        this.cdr.detectChanges();
      }
    }, 260);
  }

  private resetVoiceUi(): void {
    this.voiceMode = 'idle';
    this.voiceSlideX = 0;
    this.voiceStartPromise = null;
    this.voiceElapsedSeconds = 0;
    this.voicePaused = false;
    this.voicePauseStartedAt = 0;
    this.voicePausedDurationMs = 0;
    if (!this.destroyed) window.requestAnimationFrame(() => { if (!this.destroyed) this.bindVoiceGesture(); });
  }

  private startVoiceTimer(): void {
    this.stopVoiceTimer();
    this.voiceTimer = window.setInterval(() => {
      if (!this.recordingVoice) {
        this.stopVoiceTimer();
        return;
      }
      this.voiceElapsedSeconds = Math.floor(this.currentVoiceDurationMs() / 1000);
      this.cdr.detectChanges();
    }, 250);
  }

  private stopVoiceTimer(): void {
    if (this.voiceTimer !== null) {
      window.clearInterval(this.voiceTimer);
      this.voiceTimer = null;
    }
  }

  private currentVoiceDurationMs(): number {
    if (!this.voiceStartedAt) {
      return 0;
    }
    const now = Date.now();
    const activePauseMs = this.voicePaused && this.voicePauseStartedAt ? now - this.voicePauseStartedAt : 0;
    return Math.max(0, now - this.voiceStartedAt - this.voicePausedDurationMs - activePauseMs);
  }

  private clearPendingAttachments(restoreDraft: boolean): void {
    this.pendingAttachmentFiles.forEach((item) => {
      if (item.url) {
        URL.revokeObjectURL(item.url);
      }
    });
    if (restoreDraft && this.pendingAttachmentDraftSeed && !this.draft.trim()) {
      this.draft = this.pendingAttachmentDraftSeed;
    }
    this.pendingAttachmentFiles = [];
    this.pendingAttachmentMode = 'document';
    this.pendingAttachmentCaption = '';
    this.pendingAttachmentDraftSeed = '';
  }

  private preparePendingAttachments(files: File[], mode: AttachmentMode): void {
    if (this.pendingAttachmentFiles.length && mode === this.pendingAttachmentMode) {
      this.addPendingAttachments(files);
      return;
    }
    this.clearPendingAttachments(false);
    this.pendingAttachmentMode = mode;
    this.pendingAttachmentDraftSeed = this.draft.trim();
    this.pendingAttachmentCaption = this.pendingAttachmentDraftSeed;
    this.pendingAttachmentFiles = this.pendingPreviews(files);
  }

  private pendingPreviews(files: File[]): PendingAttachmentPreview[] {
    return files.filter(file => file.size > 0).map(file => ({
      id: ++this.pendingAttachmentSequence, file, originalFile: file,
      url: this.canPreviewPendingFile(file) ? URL.createObjectURL(file) : null,
    }));
  }

  private clipboardImageFiles(event: ClipboardEvent): File[] {
    const clipboard = event.clipboardData;
    if (!clipboard) {
      return [];
    }
    const files: File[] = [];
    const items = Array.from(clipboard.items ?? []);
    for (const item of items) {
      if (item.kind !== 'file' || !item.type.toLowerCase().includes('image')) {
        continue;
      }
      const file = item.getAsFile();
      if (file) {
        files.push(this.normalizeClipboardImageFile(file, files.length));
      }
    }
    if (files.length) {
      return files;
    }
    for (const file of Array.from(clipboard.files ?? [])) {
      if (file.type.toLowerCase().startsWith('image/')) {
        files.push(this.normalizeClipboardImageFile(file, files.length));
      }
    }
    return files;
  }

  private normalizeClipboardImageFile(file: File, index: number): File {
    if (file.name?.trim()) {
      return file;
    }
    const mime = file.type || 'image/png';
    const extension = this.clipboardImageExtension(mime);
    const suffix = index > 0 ? `-${index + 1}` : '';
    return new File([file], `nivra-clipboard-${Date.now()}${suffix}.${extension}`, {
      type: mime,
      lastModified: file.lastModified || Date.now(),
    });
  }

  private clipboardImageExtension(mime: string): string {
    const normalized = mime.toLowerCase();
    if (normalized.includes('jpeg') || normalized.includes('jpg')) {
      return 'jpg';
    }
    if (normalized.includes('webp')) {
      return 'webp';
    }
    if (normalized.includes('gif')) {
      return 'gif';
    }
    if (normalized.includes('heic')) {
      return 'heic';
    }
    if (normalized.includes('bmp')) {
      return 'bmp';
    }
    return 'png';
  }

  private canPreviewPendingFile(file: File): boolean {
    return file.type.startsWith('image/') || file.type.startsWith('video/') || file.type.startsWith('audio/');
  }

  private async clipboardImageBlob(url: string): Promise<Blob> {
    const source = await fetch(url).then((response) => response.blob());
    if (source.type === 'image/png') {
      return source;
    }
    const objectUrl = URL.createObjectURL(source);
    try {
      const image = await new Promise<HTMLImageElement>((resolve, reject) => {
        const element = new Image();
        element.onload = () => resolve(element);
        element.onerror = () => reject(new Error('image_decode_failed'));
        element.src = objectUrl;
      });
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d');
      if (!context) {
        throw new Error('canvas_unavailable');
      }
      context.drawImage(image, 0, 0);
      return await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('image_encode_failed')), 'image/png');
      });
    } finally {
      URL.revokeObjectURL(objectUrl);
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

  private shortDateTime(value: string | null | undefined): string {
    if (!value) {
      return '';
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return '';
    }
    return date.toLocaleString([], {
      hour: 'numeric',
      minute: '2-digit',
      day: '2-digit',
      month: 'short',
    });
  }

  private initialsFromName(value: string): string {
    return value
      .split(/\s|,|-/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase())
      .join('') || 'N';
  }

  private pauseOtherAudio(active: HTMLAudioElement): void {
    document.querySelectorAll<HTMLAudioElement>('audio.voice-source').forEach((audio) => {
      if (audio !== active && !audio.paused) {
        audio.pause();
      }
    });
  }

  private setAudioState(messageId: string, audio: HTMLAudioElement, playing: boolean): void {
    this.audioState = {
      ...this.audioState,
      [messageId]: {
        current: Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
        duration: Number.isFinite(audio.duration) ? audio.duration : 0,
        playing,
      },
    };
  }

  private formatAudioTime(secondsValue: number): string {
    const total = Math.max(0, Math.floor(secondsValue || 0));
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
  }

  private async bindRaiseGestures(): Promise<void> {
    await this.raiseGestureHandle?.remove().catch(() => undefined);
    this.raiseGestureHandle = await this.nativeDevice.onRaiseGesture((event) => {
      void this.handleRaiseGesture(event);
    }).catch(() => null);
  }

  private async handleRaiseGesture(event: RaiseGestureEvent): Promise<void> {
    if (!event.near || !this.conversation()) {
      return;
    }
    const settings = this.appSettings.settings();
    if (event.kind === 'talk' && settings.raiseToTalk) {
      await this.startLockedVoiceFromRaise();
      return;
    }
    if (settings.raiseToListen) {
      await this.playLatestIncomingVoice();
    }
  }

  private async startLockedVoiceFromRaise(): Promise<void> {
    if (this.voiceMode !== 'idle' || this.recordingVoice || this.sending || this.draft.trim() || this.isBlocked() || !this.canSendMessages()) {
      return;
    }
    this.voiceMode = 'locked';
    this.voiceSlideX = 0;
    this.attachmentError = '';
    this.notice = '';
    const pending = this.startVoiceNote();
    this.voiceStartPromise = pending;
    await pending.catch(() => undefined);
    if (this.voiceStartPromise !== pending || this.destroyed) return;
    if (!this.recordingVoice) {
      this.resetVoiceUi();
    }
    this.cdr.detectChanges();
  }

  private async playLatestIncomingVoice(): Promise<void> {
    const audios = Array.from(document.querySelectorAll<HTMLAudioElement>('article.message:not(.mine) audio.voice-source'));
    const audio = audios.reverse().find((item) => item.src && !item.ended) ?? audios[0];
    if (!audio) {
      return;
    }
    const messageId = audio.dataset['messageId'] || '';
    const message = this.messages().find((item) => item.id === messageId);
    if (this.appSettings.settings().pauseMediaOnPlayback) {
      await this.nativeDevice.setAudioFocus(true, 'playback');
      this.pauseAmbientMedia(audio);
    } else {
      this.pauseOtherAudio(audio);
    }
    await audio.play().catch(() => undefined);
    if (message) {
      this.markAudioPlaying(message, audio);
    }
  }

  private isUploadLimitError(message: string): boolean {
    return message.includes('limite robusto de cifrado local') || message.includes('local encryption limit');
  }

  private async showPremiumToast(message: string): Promise<void> {
    const toast = await this.toastController.create({
      message,
      duration: 2500,
      animated: true,
      position: 'top',
      cssClass: 'nivra-premium-toast nivra-safe-toast',
    });
    await toast.present();
  }

  defaultMessageTtl(): number | null {
    return accountMessageDuration(this.account?.effectivePrivacy() ?? this.auth.session()?.user.privacySettings);
  }

  defaultMessageDurationLabel(): string {
    const ttl = this.defaultMessageTtl();
    return ttl === null ? this.tr('CHAT.TTL_PENDING_SYNC', 'Por sincronizar') : this.messageDurationLabel(ttl);
  }

  messageDurationLabel(seconds: number): string {
    const option = this.ttlOptions.find(item => item.value === seconds);
    return option ? this.tr(option.labelKey, option.label) : seconds + ' s';
  }

  captureRestrictionNotice(): string {
    switch (this.privacyEnforcement.restriction()) {
      case 'safe-mode': return this.tr('CHAT.CAPTURES_SAFE_MODE', 'Modo Seguro protege las capturas de esta pantalla.');
      case 'account': return this.tr('CHAT.CAPTURES_ACCOUNT_BLOCKED', 'Las capturas están desactivadas en tu cuenta.');
      case 'participant': return this.tr('CHAT.CAPTURES_PEER_BLOCKED', 'Un participante de este chat ha desactivado las capturas.');
      default: return '';
    }
  }

  hasMessagePrivacyOverride(): boolean {
    return this.deleteAfterRead === true || this.ttlSeconds >= 0;
  }

  private resetMessagePolicy(): void {
    this.deleteAfterRead = false;
    this.ttlSeconds = -1;
    this.policyPanelOpen = false;
  }

  private currentPolicy(): MessagePolicyOptions {
    const ttlSeconds = this.ttlSeconds < 0 ? this.defaultMessageTtl() : this.ttlSeconds;
    if (ttlSeconds === null) {
      void this.account?.refreshPrivacy().catch(() => undefined);
      throw new Error(this.tr('CHAT.TTL_SYNC_REQUIRED', 'Sincroniza los ajustes de la cuenta o elige una caducidad para este mensaje.'));
    }
    return {
      deleteAfterRead: this.deleteAfterRead,
      ttlSeconds: ttlSeconds > 0 ? ttlSeconds : null,
      replyTo: this.replyReference(this.replyingMessage),
    };
  }

  private targetTranslateLanguage(): string {
    const language = this.appSettings.settings().language;
    if (language === 'zh-Hans') {
      return 'zh-CN';
    }
    if (language === 'zh-Hant') {
      return 'zh-TW';
    }
    return language.split('-')[0] || 'es';
  }

  private pauseAmbientMedia(except?: HTMLMediaElement): void {
    document.querySelectorAll<HTMLMediaElement>('audio, video').forEach((media) => {
      if (media !== except && !media.paused) {
        media.pause();
      }
    });
  }

  private shouldMarkViewOnceOpened(message: ChatMessageVm): boolean {
    if (!message.deleteAfterRead || this.chat.isViewOnceOpened(message)) {
      return false;
    }
    if (message.mine) {
      return false;
    }
    return true;
  }

  private prepareGroupInfoDraft(conversation: Conversation): void {
    this.shareRecentGroupHistory = false;
    if (!this.chat.isGroup(conversation)) {
      this.groupInfoError = '';
      this.selectedGroupAddIds.clear();
      this.groupAddOpen = false;
      return;
    }
    this.groupNameDraft = this.chat.conversationTitle(conversation);
    this.groupAvatarDraft = this.chat.conversationPhoto(conversation) || null;
    this.groupSettingsDraft = {
      editInfo: conversation.settings?.editInfo === 'all' ? 'all' : 'admins',
      sendMessages: conversation.settings?.sendMessages === 'admins' ? 'admins' : 'all',
      addMembers: conversation.settings?.addMembers === 'all' ? 'all' : 'admins',
    };
    this.groupInfoError = '';
    this.selectedGroupAddIds.clear();
  }

  private async runGroupInfoAction(action: () => Promise<void>): Promise<void> {
    if (this.groupInfoBusy) {
      return;
    }
    this.groupInfoBusy = true;
    this.groupInfoError = '';
    try {
      await action();
    } catch (error) {
      this.groupInfoError = error instanceof Error ? error.message : this.tr('CHAT.ERROR_UPDATE_GROUP', 'No se pudo actualizar el grupo.');
    } finally {
      this.groupInfoBusy = false;
    }
  }

  private usesTouchAvatarPattern(): boolean {
    return this.nativeDevice.native || (typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches);
  }

  private async presentAvatarActionSheet(photoUrl: string): Promise<void> {
    const sheet = await this.actionSheetController.create({
      header: this.chat.isGroup(this.conversation())
        ? this.tr('CHAT.GROUP_PHOTO_AND_STORIES', 'Foto e historias del grupo')
        : this.tr('CHAT.PROFILE_PHOTO_AND_STORIES', 'Foto e historias'),
      cssClass: 'nivra-avatar-action-sheet',
      buttons: [
        {
          text: this.tr('CHAT.OPEN_STORIES', 'Ver historia'),
          icon: 'play-circle-outline',
          handler: () => {
            void this.openConversationStories();
          },
        },
        {
          text: this.chat.isGroup(this.conversation())
            ? this.tr('CHAT.VIEW_GROUP_PHOTO', 'Ver foto del grupo')
            : this.tr('CHAT.VIEW_PROFILE_PHOTO', 'Ver foto de perfil'),
          icon: 'image-outline',
          handler: () => this.openProfilePhotoViewer(undefined, photoUrl),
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

  private stopVoiceCapture(send: boolean): Promise<File | null> {
    if (this.voiceStopPromise) return this.voiceStopPromise;
    const recorder = this.voiceRecorder;
    if (!recorder) {
      this.cleanupVoiceRecorder();
      return Promise.resolve(null);
    }
    const durationMs = this.currentVoiceDurationMs();
    const chunks = this.voiceChunks;
    let finished = false;
    const pending = new Promise<File | null>((resolve) => {
      const finish = (stopped: boolean) => {
        if (finished) return;
        finished = true;
        window.clearTimeout(timeout);
        recorder.onstop = null;
        recorder.onerror = null;
        recorder.ondataavailable = null;
        const mime = recorder.mimeType || this.supportedVoiceMimeType() || 'audio/webm';
        if (this.voiceRecorder === recorder) this.cleanupVoiceRecorder();
        if (!send || !stopped || durationMs < 800 || !chunks.length) {
          resolve(null);
          return;
        }
        const blob = new Blob(chunks, { type: mime });
        if (blob.size < 128 || !mime.startsWith('audio/')) {
          resolve(null);
          return;
        }
        const extension = mime.includes('mp4') ? 'm4a' : mime.includes('ogg') ? 'ogg' : 'webm';
        resolve(new File([blob], `nivra-voice-${Math.max(1, Math.round(durationMs / 1000))}s.${extension}`, { type: mime }));
      };
      const timeout = window.setTimeout(() => finish(false), 3000);
      recorder.onstop = () => finish(true);
      recorder.onerror = () => finish(false);
      try {
        if (recorder.state === 'inactive') finish(true);
        else recorder.stop();
      } catch { finish(false); }
    });
    this.voiceStopPromise = pending;
    void pending.finally(() => { if (this.voiceStopPromise === pending) this.voiceStopPromise = null; });
    return pending;
  }

  private cleanupVoiceRecorder(): void {
    this.voiceRecorder = null;
    this.voiceStream?.getTracks().forEach((track) => track.stop());
    this.voiceStream = null;
    this.voiceChunks = [];
    this.voiceStartedAt = 0;
    this.voicePauseStartedAt = 0;
    this.voicePausedDurationMs = 0;
    this.voicePaused = false;
    this.stopVoiceTimer();
    this.recordingVoice = false;
    void this.nativeDevice.setAudioFocus(false, 'record');
  }

  private supportedVoiceMimeType(): string {
    const candidates = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'];
    return candidates.find((candidate) => MediaRecorder.isTypeSupported(candidate)) ?? '';
  }

  private async openQueuedStory(): Promise<void> {
    const story = this.storyViewerQueue[this.storyViewerIndex];
    if (!story) {
      this.closeStoryViewer();
      return;
    }
    this.storyReactionsOpen = false;
    this.storyStatsOpen = false;
    this.storyReply = '';
    this.storyError = '';
    try {
      await this.social.viewStory(story, 'chat-detail');
      if (this.social.activeStory()?.id !== story.id || this.social.storyReadyId() !== story.id) return;
      const active = this.social.activeStory();
      if (active) {
        this.storyViewerQueue = this.storyViewerQueue.map((item) => item.id === active.id ? active : item);
      }
      this.restartStoryProgress();
      this.preloadAdjacentStories();
    } catch (error) {
      this.storyError = error instanceof Error
        ? error.message
        : this.tr('STORY.NOT_AVAILABLE', 'Esta historia ya no esta disponible.');
      // Keep the viewer at this item so the user can retry safely.
    }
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

  private dismissContactInfoForStory(): Promise<void> {
    if (this.contactInfoDismissPromise) {
      return this.contactInfoDismissPromise;
    }
    if (!this.contactInfoOpen) {
      return Promise.resolve();
    }
    this.contactInfoDismissPromise = new Promise<void>((resolve) => {
      this.contactInfoDismissResolver = resolve;
    });
    this.contactInfoOpen = false;
    this.contactInfoDismissTimer = window.setTimeout(() => this.finishContactInfoDismiss(), 700);
    return this.contactInfoDismissPromise;
  }

  private finishContactInfoDismiss(): void {
    if (this.contactInfoDismissTimer !== null) {
      window.clearTimeout(this.contactInfoDismissTimer);
      this.contactInfoDismissTimer = null;
    }
    const resolve = this.contactInfoDismissResolver;
    this.contactInfoDismissResolver = null;
    this.contactInfoDismissPromise = null;
    resolve?.();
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
    if (!this.storyPaused || this.storyStatsOpen || this.storyProgressTimer === null) {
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

  private async runStoryAction(id: string, action: () => Promise<void>): Promise<void> {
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

  private directConversationPeerId(conversation: Conversation): string | null {
    const currentUserId = this.auth.session()?.user.id;
    return conversation.participants.find((participant) =>
      participant.userId !== currentUserId && !participant.removedAt)?.userId ?? null;
  }

  private tr(key: string, fallback: string): string {
    return this.translate.instant(key, fallback);
  }

  private async runAction(id: string, action: () => Promise<void>): Promise<void> {
    this.busyAction = id;
    this.attachmentError = '';
    this.notice = '';
    try {
      await action();
    } catch (error) {
      this.attachmentError = error instanceof Error ? error.message : this.tr('COMMON.ACTION_ERROR', 'No se pudo completar la accion.');
    } finally {
      this.busyAction = '';
    }
  }
}
