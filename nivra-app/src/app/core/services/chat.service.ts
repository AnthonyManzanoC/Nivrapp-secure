import { DestroyRef, Injectable, OnDestroy, computed, effect, inject, signal, untracked } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { earliestReceiptTime, mergeReceiptEvidence } from '../utils/receipt-time';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom, from, fromEvent, timeout } from 'rxjs';
import {
  ChatMessageVm,
  ChatPayload,
  Contact,
  Conversation,
  ConversationInboxState,
  DeliveryReceipt,
  DirectorySearchResponse,
  FileChatPayload,
  FileResponse,
  GroupSettings,
  LocalProfile,
  MediaPreview,
  MessageReaction,
  MessageHistoryRecoveryResponse,
  MessageResponse,
  MessageSyncResponse,
  PresenceResponse,
  PublicKeyDirectory,
  RecipientCipherRequest,
  StoredDeviceKeys,
  SyncBootstrapResponse,
  UserSummary,
} from '../models/nivra.models';
import { AuthService } from './auth.service';
import { ContactBlockService } from './contact-block.service';
import { PrivateChatLockService } from './private-chat-lock.service';
import { IdentityTrustService } from './identity-trust.service';
import { CryptoService, PublicKeyRecipient } from './crypto.service';
import { LocalHistoryService } from './local-history.service';
import { ChatLaunchCacheService } from './chat-launch-cache.service';
import { E2EE_UPLOAD_LIMIT_BYTES, EncryptedUploadMode, MediaOptimizerService } from './media-optimizer.service';
import { NivraApiService } from './nivra-api.service';
import { EncryptedDownloadService } from './encrypted-download.service';
import { SignalrService } from './signalr.service';
import { AccountReadOutboxService } from './account-read-outbox.service';
import { AppSettingsService } from './app-settings.service';
import { NativeDeviceService } from './native-device.service';
import { HistoryDeviceSyncService } from './history-device-sync.service';
import { HistoryArchiveService, ImportedChatHistory } from './history-archive.service';
import { AccountHistorySyncService } from './account-history-sync.service';
import { NetworkPolicyService } from './network-policy.service';
import { ForegroundSyncRecovery, isRecoverableSyncError } from './foreground-sync-recovery';
import { uniqueCallSummaries, validatedCallSummary } from './call-summary.helpers';
import { identityDisplayName, isNivraIdAccount } from '../utils/nivra-identity';
import { QueuedText, TextOutboxService } from './text-outbox.service';
import { ViewOnceOpenOutboxService, ViewOnceOpenRecord } from './view-once-open-outbox.service';
import { RatchetMessagingService, RatchetTarget } from './ratchet-messaging.service';
import { ratchetTransport } from './ratchet-runtime';

const MAX_ATTACHMENT_BYTES = E2EE_UPLOAD_LIMIT_BYTES;
const LARGE_ATTACHMENT_CHUNK_THRESHOLD_BYTES = 50 * 1024 * 1024;
const QUICK_REACTIONS = ['\u{1F44D}', '\u2764\uFE0F', '\u{1F602}', '\u{1F62E}', '\u{1F64F}'];
const DEFAULT_GROUP_SETTINGS: GroupSettings = {
  editInfo: 'admins',
  sendMessages: 'all',
  addMembers: 'admins',
};
const INTERNAL_CALL_SUMMARY = Symbol('authenticated-call-summary-path');

type ProfileSourceKind = 'authoritative' | 'summary' | 'cache' | 'launch';

type ProfileSource = {
  id?: string | null;
  userId?: string | null;
  nivraNumber?: string | null;
  isPrivateAccount?: boolean;
  alias?: string | null;
  displayName?: string | null;
  phone?: string | null;
  bio?: string | null;
  profilePhotoDataUrl?: string | null;
  isDiscoverable?: boolean;
  allowStoryReposts?: boolean;
  isContact?: boolean;
  isMutualContact?: boolean;
  isFavorite?: boolean;
  friendshipState?: string | null;
  updatedAt?: string;
  cachedAt?: string;
};

interface SendPayloadOptions {
  queueManaged?: boolean;
  clientMessageId?: string;
  suppressLocalMessage?: boolean;
  encryptedPolicy?: string | null;
  expiresAt?: string | null;
  prepareScheduledExpiry?: () => Promise<string | null>;
  deleteAfterRead?: boolean;
  internalCallSummary?: symbol;
  groupHistory?: { recipientUserId: string; sourceMessageIds: string[] };
}

interface ChatSendContext {
  userId: string;
  deviceId: string;
  generation?: number;
}

interface MessageSyncCursor {
  at: string;
  id: string;
  caughtUp?: boolean;
}

export interface MessagePolicyOptions {
  deleteAfterRead?: boolean;
  ttlSeconds?: number | null;
  replyTo?: unknown;
}

export interface GroupConversationOptions {
  name: string;
  participantUserIds: string[];
  groupAvatar?: string | null;
}

export type ChatFolderFilter = 'all' | 'pinned' | 'unread' | 'archived';

type ConversationFlagKind = 'archived' | 'blocked' | 'pinned' | 'muted';

interface ConversationPageState {
  oldestLoadedAt: string | null;
  oldestLoadedId: string | null;
  hasMore: boolean;
  loadingOlder: boolean;
  olderRemoteCursor?: { at: string; id: string } | null;
  olderRequest?: symbol;
}

const TTL_SWEEP_INTERVAL_MS = 30_000;
const CHAT_AUTO_SYNC_INTERVAL_MS = 30_000;
const CHAT_READ_TIMEOUT_MS = 45_000;
const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;
const KEY_DIRECTORY_TTL_MS = 45_000;
const CHAT_PAGE_SIZE = 30;
const ACCOUNT_READ_BATCH_SIZE = 100;
const MAX_PENDING_READ_EVIDENCE = 4096;
interface AccountReadEvidence { conversationId: string; userId: string; deviceId: string; at: string; opened: boolean }
interface PublicReceiptEvidence {
  ownerUserId: string;
  generation: number | undefined;
  receipts: DeliveryReceipt[];
  opening?: { userId: string; deviceId: string; at: string };
}
const MESSAGE_PADDING_BUCKET_BYTES = 2048;
const MESSAGE_PADDING_MAX_BYTES = 16384;
const CHAT_PAYLOAD_TEXT_ENCODER = new TextEncoder();

@Injectable({ providedIn: 'root' })
export class ChatService implements OnDestroy {
  private readonly textOutbox = inject(TextOutboxService);
  private readonly api = inject(NivraApiService);
  private readonly network = inject(NetworkPolicyService);
  private readonly downloads = inject(EncryptedDownloadService);
  private readonly auth = inject(AuthService);
  private readonly contactBlocks = inject(ContactBlockService);
  readonly privateChats = inject(PrivateChatLockService);
  private readonly identityTrust = inject(IdentityTrustService);
  private readonly crypto = inject(CryptoService);
  private readonly ratchet = inject(RatchetMessagingService);
  private readonly history = inject(LocalHistoryService);
  private readonly onceOpens = inject(ViewOnceOpenOutboxService);
  private readonly launchCache = inject(ChatLaunchCacheService);
  private readonly mediaOptimizer = inject(MediaOptimizerService);
  private readonly signalr = inject(SignalrService);
  private readonly accountReadOutbox = inject(AccountReadOutboxService);
  private readonly appSettings = inject(AppSettingsService);
  private readonly nativeDevice = inject(NativeDeviceService);
  readonly deviceHistory = inject(HistoryDeviceSyncService);
  private readonly historyArchive = inject(HistoryArchiveService);
  private readonly accountArchive = inject(AccountHistorySyncService);
  private readonly pendingDeviceRetries = new Set<string>();
  private deviceRetryTimer?: number;
  private readonly pendingHistoryEnvelopes = new Map<string, MessageResponse>();
  private readonly linkedMessageHints = new Map<string, { conversationId: string; revision: number; attempts?: number; retryAt?: number }>();
  private readonly recentLiveMessageIds = new Set<string>();
  private linkedHintTimer?: number;
  private linkedHintDue = 0;
  private linkedHintRunning = false;
  private readonly recoveredControlIds = new Set<string>();
  private readonly removedHistoryMessageIds = new Set<string>();
  private readonly conversationHistoryGenerations = new Map<string, number>();
  private readonly destroyRef = inject(DestroyRef);
  private readonly directories = new Map<string, PublicKeyDirectory>();
  private readonly directoryCachedAt = new Map<string, number>();
  private readonly readReceiptSentIds = new Set<string>();
  private readonly accountReadEvidence = new Map<string, AccountReadEvidence>();
  private readonly pendingPublicReceipts = new Map<string, PublicReceiptEvidence>();
  private readonly missingReceiptMessageIds = new Set<string>();
  private readonly pendingReactionSends = new Set<string>();
  private readonly pendingReactionsByMessageId = new Map<string, MessageReaction[]>();
  private readonly profileFetchInFlight = new Map<string, number>();
  private readonly profileRetryAfter = new Map<string, number>();
  private profileUpdateRevisions = new Map<string, number>();
  private contactsFetchInFlight: { epoch: number; promise: Promise<void> } | null = null;
  private contactsUpdateRevision = 0;
  private directoryRequestRevision = 0;
  private profileRequestsActive = 0;
  private readonly profileRequestWaiters: (() => void)[] = [];
  private readonly profileSources = new Map<string, ProfileSourceKind>();
  private readonly directConversationInFlight = new Map<string, Promise<Conversation>>();
  private readonly typingTimers = new Map<string, number>();
  private readonly typingEventAt = new Map<string, number>();
  private readonly expiryTimers = new Map<string, number>();
  private readonly openScrollAnchors = new Map<string, string>();
  private ttlSweepTimer: number | null = null;
  private lastTypingSentAt = 0;
  private bootstrapInFlight: Promise<void> | null = null;
  private bootstrapScope = '';
  private activeChatScope = '';
  private automaticSyncTimer: number | null = null;
  private listUpdateCount = 0;
  private refreshChatsInFlight: Promise<boolean> | null = null;
  private refreshChatsScope = '';
  private messageSyncInFlight: Promise<boolean> | null = null;
  private messageSyncScope = '';
  private lastMessageSyncError: unknown = null;
  private syncCatchupPending = false;
  private catchupTimer?: number;
  private messageSyncCursors = new Map<string, MessageSyncCursor>();
  private hasBootstrappedSession = false;
  private launchCacheSaveTimer: number | null = null;
  private launchCacheSaveTask: Promise<void> = Promise.resolve();
  private launchCacheEpoch = 0;
  private readonly launchPreviews = signal<Record<string, string>>({});
  private readonly launchPreviewAt = signal<Record<string, string | null>>({});
  private syncInFlight = false;
  private selectedConversationLoadId = 0;
  private messageLoadGeneration = 0;
  private readonly messageLoadCounts = signal<Record<string, number>>({});
  private historyRecoveryInFlight: Promise<void> | null = null;
  private historyRecoveryScope: ChatSendContext | null = null;
  readonly historyWake = signal(0);
  private historyRecoveryRevision = 0;
  readonly localHistoryCheckState = signal<'idle' | 'checking' | 'retryable' | 'unavailable'>('idle');
  private lastHistoryRecoveryError: unknown = null;
  private historyRecoveryAutomaticAttempts = 0;
  private readonly historyRecoveryNetwork = this.createHistoryRecoveryNetwork();
  private fileSendSequence = 0;
  private readonly networkRecovery = new ForegroundSyncRecovery({
    scope: () => {
      const session = this.auth.session();
      return session ? `${this.messageLoadGeneration}:${session.user.id}:${session.device.id}` : '';
    },
    canRun: () => document.visibilityState !== 'hidden' && this.network.onlineHint() && this.auth.isAuthenticated(),
    sync: () => this.resumeSoftSync(),
    retryDelay: attempt => this.network.retryDelayMs(attempt, 2500, 30_000),
  });

  readonly quickReactions = QUICK_REACTIONS;
  readonly conversations = signal<Conversation[]>([]);
  readonly contacts = signal<Contact[]>([]);
  readonly profilesByUserId = signal<Record<string, LocalProfile>>({});
  readonly messagesByConversation = signal<Record<string, ChatMessageVm[]>>({});
  private readonly orderedConversationIndex = computed(() =>
    this.dedupeVisibleConversations(this.conversations(), this.messagesByConversation()));
  readonly conversationPaging = signal<Record<string, ConversationPageState>>({});
  readonly visibleConversations = computed(() => this.chatFolderConversations('all'));
  readonly mediaPreviews = signal<Record<string, MediaPreview>>({});
  readonly directoryResults = signal<UserSummary[]>([]);
  readonly typingByConversation = signal<Record<string, string[]>>({});
  readonly presenceByUser = signal<Record<string, PresenceResponse>>({});
  readonly loading = signal(false);
  readonly listUpdating = signal(false);
  readonly syncError = signal('');
  readonly lastSyncedAt = signal<number | null>(null);
  private remoteIndexRevision = 0;
  private readonly liveIndexChanges = new Map<string, { revision: number; removed: boolean }>();
  private pendingInboxStates = new Map<string, ConversationInboxState>();
  readonly uploading = signal(false);
  readonly uploadStatus = signal('');
  readonly selectedConversationId = signal<string | null>(this.initialSelectedConversationId());
  readonly selectedConversation = computed(() => {
    const id = this.selectedConversationId();
    return this.conversations().find((conversation) => conversation.id === id) ?? null;
  });
  readonly selectedMessages = computed(() => {
    const id = this.selectedConversationId();
    return id ? uniqueCallSummaries(this.messagesByConversation()[id] ?? []) : [];
  });
  readonly selectedMessagesLoading = computed(() => this.loading()
    || Boolean(this.messageLoadCounts()[this.selectedConversationId() ?? '']));

  constructor() {
    this.onceOpens.acknowledged$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(event => {
      const current=this.auth.session();
      if(current?.user.id===event.userId&&current.device.id===event.deviceId&&this.auth.sessionGeneration?.()===event.generation)
        this.mergeMessageReceipts(event.message.id,event.message.receipts??[]);
    });
    this.textOutbox.configure(entry => {
      const conversation = this.conversations().find(row => row.id === entry.conversationId);
      if (!conversation) throw new Error('La conversación no está disponible.');
      const { __nivraOutbox: _localBinding, ...payload } = entry.payload;
      return this.sendPayload(conversation, payload, 'Text', null, {
        clientMessageId: entry.clientMessageId, deleteAfterRead: entry.deleteAfterRead,
        expiresAt: entry.expiresAt, queueManaged: true,
        ...(entry.scheduledFor ? { prepareScheduledExpiry: () => this.textOutbox.startScheduledDelivery(entry.id) } : {}),
      });
    }, entry => {
      const current = this.auth.session();
      const conversation = this.conversations().find(row => row.id === entry.conversationId);
      return Boolean(current && current.user.id === entry.senderUserId && current.device.id === entry.senderDeviceId
        && conversation && !this.privateChats.isLocked(entry.conversationId)
        && !this.isConversationBlocked(entry.conversationId) && this.canSendToConversation(conversation));
    }, entry => {
      const conversation = this.conversations().find(row => row.id === entry.conversationId);
      if (conversation) entry.payload = this.normalizeOutgoingPayload(conversation, entry.payload);
    }, entry => this.ratchet.discardPending(entry.conversationId, entry.clientMessageId!),
    entry => this.recoverQueuedSend(entry));
    this.deviceHistory.recovered$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => {
      void this.retryRecoveredHistory();
    });
    this.historyArchive.importedMessages$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(event => {
      this.applyImportedChatHistory(event);
    });
    effect(() => {
      const pendingChats = new Set(this.textOutbox.entries().map(entry => entry.conversationId));
      if (!pendingChats.size) return;
      const messages = this.messagesByConversation();
      untracked(() => this.textOutbox.reconcile([...pendingChats].flatMap(id => messages[id] ?? [])));
    });
    effect(() => {
      const userId = this.auth.session()?.user.id;
      const conversations = this.conversations();
      this.privateChats.protectedIdsForUser(userId ?? '');
      this.contacts();
      this.profilesByUserId();
      this.messagesByConversation();
      if (userId && conversations.length) {
        untracked(() => this.scheduleLaunchCacheSave(userId));
      }
    });
    this.signalr.events$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((event) => {
      if (event.type === 'message.available') {
        const hint = event.payload as { conversationId?: unknown; messageId?: unknown } | null;
        if (typeof hint?.messageId === 'string' && typeof hint.conversationId === 'string') {
          this.queueLinkedMessages(hint.conversationId, [hint.messageId]);
        }
      }
      if (event.type === 'message.received' && this.auth.session()) {
        const context = this.captureSendContext();
        const message = event.payload as MessageResponse;
        void this.ingestMessageBatch([message], true, context).then(() => {
          // The first message can beat conversation.created, or the latter
          // can have been lost while the socket was joining.
          if (this.isSendContextCurrent(context) && message.recipients?.some(item =>
              item.userId === context.userId && item.deviceId === context.deviceId)
              && !this.conversations().some(item => item.id === message.conversationId)) {
            this.networkRecovery.wake();
          }
        }).catch(() => {
          if (this.isSendContextCurrent(context)) this.networkRecovery.wake();
        });
      }
      if (event.type === 'ratchet.binding.ready') {
        const userId = (event.payload as { userId?: unknown } | null)?.userId;
        if (typeof userId === 'string') this.textOutbox.recipientReady(id => this.conversations().find(conversation => conversation.id === id)?.participants
          .some(participant => participant.userId === userId && !participant.removedAt) ?? false);
      }
      if (event.type === 'message.receipt') {
        this.applyReceipt(event.payload);
      }
      if (event.type === 'sync_read_receipts') {
        this.applyReadSync(event.payload);
      }
      if (event.type === 'MessageDeleted') {
        this.applyMessageDeleted(event.payload);
      }
      if (event.type === 'ChatCleared') {
        this.applyChatCleared(event.payload);
      }
      if (event.type === 'conversation.inboxState') {
        this.applyConversationInboxEvent(event.payload);
      }
      if (event.type === 'conversation.created') {
        const conversation = this.applyLocalConversationState([event.payload as Conversation])[0];
        if (conversation?.id) {
          this.recordLiveIndexChange(conversation.id, false);
          this.rememberConversationParticipants([conversation]);
          this.conversations.update((items) => [conversation, ...items.filter((item) => item.id !== conversation.id)].sort(this.compareConversations));
          void this.hydrateConversationProfiles([conversation]);
        }
      }
      if (event.type === 'conversation.updated') {
        const conversation = this.applyLocalConversationState([event.payload as Conversation])[0];
        if (conversation?.id) {
          if (!this.isCurrentUserActiveInConversation(conversation)) {
            this.recordLiveIndexChange(conversation.id, true);
            void this.removeConversationLocally(conversation.id);
            return;
          }
          this.recordLiveIndexChange(conversation.id, false);
          this.rememberConversationParticipants([conversation]);
          this.conversations.update(items => [conversation, ...items.filter(item => item.id !== conversation.id)].sort(this.compareConversations));
          void this.hydrateConversationProfiles([conversation]);
        }
      }
      if (event.type === 'conversation.removed') {
        const { conversationId, removedAt } = event.payload as { conversationId?: string; removedAt?: string };
        const conversation = this.conversations().find(item => item.id === conversationId);
        const ownMember = conversation?.participants.find(member => member.userId === this.auth.session()?.user.id);
        if (conversationId && removedAt && Number.isFinite(Date.parse(removedAt))) {
          if (!ownMember?.joinedAt || Date.parse(ownMember.joinedAt) <= Date.parse(removedAt)) {
            this.recordLiveIndexChange(conversationId, true);
            void this.removeConversationLocally(conversationId);
          }
        } else {
          void this.bootstrap().catch(() => undefined);
        }
      }
      if (event.type === 'conversation.typing') {
        void this.applyTyping(event.payload);
      }
      if (event.type === 'profile.updated') {
        this.applyProfileUpdate(event.payload);
      }
      if (event.type === 'contacts.updated') {
        void this.refreshContacts().catch(() => undefined);
      }
      if (event.type === 'presence.changed') {
        this.applyPresence(event.payload as PresenceResponse);
      }
      if (event.type === 'account.historyUpdated') {
        const change = event.payload as { userId?: string; sourceDeviceId?: string; messageIds?: unknown };
        const session = this.auth.session();
        if (session && change?.userId === session.user.id && change.sourceDeviceId && change.sourceDeviceId !== session.device.id
          && Array.isArray(change.messageIds) && change.messageIds.length <= 8) {
          const ids = new Set(change.messageIds);
          if (this.selectedMessages().some(row => row.decryptError && ids.has(row.id))) this.historyWake.update(n => n + 1);
        }
      }
      if (event.type === 'connected' || event.type === 'reconnected') {
        this.historyWake.update(n => n + 1);
        void this.handleRealtimeConnected().catch(() => undefined);
      }
      if (event.type === 'device.listChanged') {
        const owner = (event.payload as { userId?: string } | undefined)?.userId;
        this.invalidateKeyDirectories(owner ? [owner] : undefined);
        if (!owner || owner === this.auth.session()?.user.id) this.auth.invalidateDeviceIdentity();
        void this.syncMissedMessages().catch(() => undefined);
      }
    });

    fromEvent(document, 'visibilitychange')
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        if (document.visibilityState === 'visible') {
          this.networkRecovery.wake();
          this.scheduleLinkedMessages();
          this.wakeHistoryRecovery();
        } else { this.networkRecovery.pause(); this.historyRecoveryNetwork.pause(); }
      });

    fromEvent(window, 'online')
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        void this.signalr.connect().catch(() => undefined);
        this.networkRecovery.wake();
        this.scheduleLinkedMessages();
        this.wakeHistoryRecovery(true);
      });
    fromEvent(window, 'offline')
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => { this.networkRecovery.pause(); this.historyRecoveryNetwork.pause(); });

    effect(() => {
      const session = this.auth.session();
      const scope = session ? `${session.user.id}:${session.device.id}` : '';
      if (this.auth.isAuthenticated()) {
        untracked(() => {
          if (scope === this.activeChatScope) return;
          if (this.activeChatScope) this.resetInMemoryState();
          this.activeChatScope = scope;
          this.startTtlSweep();
          this.startAutomaticSync();
          const generation = this.messageLoadGeneration;
          void this.bootstrap().catch(error => {
            if (this.activeChatScope === scope && generation === this.messageLoadGeneration) {
              this.syncError.set('refresh');
              this.networkRecovery.failed(error);
            }
          });
          void this.signalr.connect().catch(() => undefined);
        });
      } else {
        untracked(() => {
          this.activeChatScope = '';
          this.stopAutomaticSync();
          this.stopTtlSweep();
          this.resetInMemoryState();
        });
      }
    });
  }

  ngOnDestroy(): void {
    this.stopAutomaticSync();
    this.stopTtlSweep();
    this.resetInMemoryState();
  }

  async bootstrap(): Promise<void> {
    if (!this.auth.isAuthenticated()) {
      return;
    }
    const session = this.auth.session()!;
    const scope = `${session.user.id}:${session.device.id}`;
    if (this.bootstrapInFlight && this.bootstrapScope === scope) {
      return this.bootstrapInFlight;
    }
    this.bootstrapScope = scope;
    const operation = this.bootstrapCore().finally(() => {
      if (this.bootstrapInFlight === operation) this.bootstrapInFlight = null;
    });
    this.bootstrapInFlight = operation;
    return operation;
  }

  /** A user refresh includes the open conversation as well as the list. */
  refreshChats(): Promise<boolean> {
    const session = this.auth.session();
    if (!session) return Promise.resolve(false);
    const scope = `${session.user.id}:${session.device.id}`;
    const generation = this.messageLoadGeneration;
    if (this.refreshChatsInFlight && this.refreshChatsScope === scope) return this.refreshChatsInFlight;
    this.refreshChatsScope = scope;
    const operation = this.withListUpdating(async () => {
      const localReady = await this.history.retryNativeStorage();
      if (generation !== this.messageLoadGeneration || this.auth.session()?.user.id !== session.user.id) return false;
      await this.auth.ensureDeviceIdentity();
      if (generation !== this.messageLoadGeneration || this.auth.session()?.user.id !== session.user.id) return false;
      const context = this.captureSendContext();
      await this.bootstrap();
      if (generation !== this.messageLoadGeneration || !this.isSendContextCurrent(context)) return false;
      const updated = await this.syncMissedMessages();
      if (generation !== this.messageLoadGeneration || !this.isSendContextCurrent(context)) return false;
      if (!updated) throw this.lastMessageSyncError ?? new Error('No se pudieron actualizar todos los mensajes disponibles.');
      const selected = this.selectedConversationId();
      if (selected) await this.loadMessages(selected);
      if (generation !== this.messageLoadGeneration || !this.isSendContextCurrent(context)) return false;
      if (this.deviceHistory.state() !== 'idle') this.deviceHistory.retry();
      else if (this.hasUnreadableHistory()) void this.checkLocalHistory();
      this.syncError.set('');
      this.lastSyncedAt.set(Date.now());
      this.networkRecovery?.recovered();
      return localReady && !this.history.storageError();
    }).catch(error => {
      const current = this.auth.session();
      if (generation === this.messageLoadGeneration && current?.user.id === session.user.id) {
        this.syncError.set('refresh');
        this.networkRecovery?.failed(error);
      }
      throw error;
    }).finally(() => {
      if (this.refreshChatsInFlight === operation) this.refreshChatsInFlight = null;
    });
    this.refreshChatsInFlight = operation;
    return operation;
  }

  private async withListUpdating<T>(work: () => Promise<T>): Promise<T> {
    const generation = this.messageLoadGeneration;
    this.listUpdateCount += 1;
    this.listUpdating.set(true);
    try { return await work(); }
    finally {
      if (generation === this.messageLoadGeneration) {
        this.listUpdateCount = Math.max(0, this.listUpdateCount - 1);
        this.listUpdating.set(this.listUpdateCount > 0);
      }
    }
  }

  private resumeSyncInFlight: Promise<void> | null = null;
  private resumeSyncScope = '';

  resumeSoftSync(take = CHAT_PAGE_SIZE): Promise<void> {
    const session = this.auth.session();
    if (!session) return Promise.resolve();
    const scope = `${session.user.id}:${session.device.id}`;
    const generation = this.messageLoadGeneration;
    if (this.resumeSyncInFlight && this.resumeSyncScope === scope) return this.resumeSyncInFlight;
    this.resumeSyncScope = scope;
    const operation = this.resumeSoftSyncCore(take).catch(error => {
      const current = this.auth.session();
      if (generation === this.messageLoadGeneration && current?.user.id === session.user.id && current?.device.id === session.device.id) {
        this.syncError.set('refresh');
        this.networkRecovery?.failed(error);
      }
      throw error;
    }).finally(() => {
      if (this.resumeSyncInFlight === operation) this.resumeSyncInFlight = null;
    });
    this.resumeSyncInFlight = operation;
    return operation;
  }

  private async resumeSoftSyncCore(take = CHAT_PAGE_SIZE): Promise<void> {
    if (!this.auth.isAuthenticated()) {
      return;
    }
    const session = this.auth.session();
    const generation = this.messageLoadGeneration;
    const current = () => generation === this.messageLoadGeneration
      && this.auth.session()?.user.id === session?.user.id && this.auth.session()?.device.id === session?.device.id;
    const pending = this.refreshChatsInFlight ?? this.bootstrapInFlight;
    if (pending) {
      // An online/resume event can arrive while the previous offline request
      // is failing. Joining that failure must not consume the recovery wake.
      await pending.catch(() => undefined);
      if (!current()) return;
    }
    if (!this.hasLoadedChatState()) {
      await this.bootstrap();
      return;
    }
    const userId = this.auth.session()?.user.id;
    try {
      await this.auth.ensureDeviceIdentity();
      if (generation !== this.messageLoadGeneration || this.auth.session()?.user.id !== userId) return;
      const context = this.captureSendContext();
      // Realtime handshakes may remain pending on mobile networks. HTTP and
      // cached conversations must continue to refresh independently.
      void this.rejoinSelectedConversation().catch(() => undefined);
      // On a returning device the local index is already usable. A slow list
      // request must not block the authenticated, device-scoped envelope scan.
      const [index, messages] = await Promise.allSettled([
        this.refreshRemoteConversationIndex(context, generation),
        this.syncMissedMessages(take),
      ]);
      if (generation !== this.messageLoadGeneration || !this.isSendContextCurrent(context)) return;
      if (messages.status === 'rejected') throw messages.reason;
      if (!messages.value) throw this.lastMessageSyncError ?? new Error('No se pudieron actualizar los mensajes.');
      void this.refreshAccountReadState().catch(() => undefined);
      if (index.status === 'rejected') throw index.reason;
      this.syncError.set('');
      this.lastSyncedAt.set(Date.now());
      this.networkRecovery?.recovered();
      void this.refreshPresenceForConversations().catch(() => undefined);
    } catch (error) {
      if (generation === this.messageLoadGeneration && this.auth.session()?.user.id === userId) this.syncError.set('refresh');
      throw error;
    }
  }

  private recordLiveIndexChange(id: string, removed: boolean): void {
    this.liveIndexChanges.delete(id);
    this.liveIndexChanges.set(id, { revision: ++this.remoteIndexRevision, removed });
    while (this.liveIndexChanges.size > 512) this.liveIndexChanges.delete(this.liveIndexChanges.keys().next().value!);
  }

  private mergeLiveIndex(snapshot: Conversation[], revision: number): Conversation[] {
    if (revision === this.remoteIndexRevision || !this.liveIndexChanges?.size) return snapshot;
    const byId = new Map(snapshot.map(row => [row.id, row]));
    const current = new Map(this.conversations().map(row => [row.id, row]));
    for (const [id, change] of this.liveIndexChanges) {
      if (change.revision <= revision) continue;
      const live = current.get(id);
      if (change.removed || !live) byId.delete(id);
      else byId.set(id, live);
    }
    return [...byId.values()];
  }

  private async refreshRemoteConversationIndex(context: ChatSendContext, generation = this.messageLoadGeneration): Promise<void> {
    const revision = this.remoteIndexRevision;
    const items = await firstValueFrom(this.api.get<Conversation[]>('/conversations').pipe(timeout(this.chatReadTimeoutMs())));
    if (generation !== this.messageLoadGeneration || !this.isSendContextCurrent(context)) return;
    const conversations = this.applyLocalConversationState(this.mergeLiveIndex(items ?? [], revision)).sort(this.compareConversations);
    this.remoteIndexRevision += 1;
    this.rememberConversationParticipants(conversations);
    this.conversations.set(conversations);
    this.ensureSelectedConversation();
    void this.persistChatIndex(conversations, this.contacts());
    void this.hydrateConversationProfiles(conversations);
  }

  private startAutomaticSync(): void {
    if (this.automaticSyncTimer !== null) return;
    this.automaticSyncTimer = window.setInterval(() => {
      if (document.visibilityState === 'hidden' || navigator.onLine === false || !this.auth.isAuthenticated()) return;
      if (this.networkRecovery?.pending) return;
      if (this.bootstrapInFlight || this.refreshChatsInFlight || this.resumeSyncInFlight) return;
      if (!this.syncError() && !this.syncCatchupPending && this.signalr.connected() && Date.now() - (this.lastSyncedAt() ?? 0) < 60_000) return;
      void this.resumeSoftSync().catch(() => undefined);
    }, CHAT_AUTO_SYNC_INTERVAL_MS);
  }

  private stopAutomaticSync(): void {
    this.cancelCatchup();
    if (this.automaticSyncTimer !== null) window.clearInterval(this.automaticSyncTimer);
    this.automaticSyncTimer = null;
  }

  private cancelCatchup(): void {
    if (this.catchupTimer !== undefined) window.clearTimeout(this.catchupTimer);
    this.catchupTimer = undefined;
  }

  // The bootstrap is a latest-page preview. Fill the gap from the durable
  // cursor even if the socket never finishes its first handshake. Long gaps
  // continue in bounded bursts without fetching the entire chat list again.
  private scheduleCatchup(context: ChatSendContext, generation: number): void {
    if (this.catchupTimer !== undefined || this.messageSyncInFlight) return;
    this.catchupTimer = window.setTimeout(() => {
      this.catchupTimer = undefined;
      const active = () => generation === this.messageLoadGeneration && this.isSendContextCurrent(context)
        && this.auth.isAuthenticated() && !this.privateChats?.appLock?.isContentLocked?.();
      if (!active() || document.visibilityState === 'hidden' || navigator.onLine === false
          || this.networkRecovery?.pending || this.messageSyncInFlight) return;
      void this.syncMissedMessages().then(updated => {
        if (!active()) return;
        if (updated) void this.refreshAccountReadState().catch(() => undefined);
        else this.networkRecovery?.failed(this.lastMessageSyncError);
      }).catch(error => { if (active()) this.networkRecovery?.failed(error); });
    }, 2500);
  }

  private async bootstrapCore(): Promise<void> {
    if (!this.auth.isAuthenticated()) {
      return;
    }
    // A background reconciliation must not cover already available chats.
    this.loading.set(!this.hasLoadedChatState());
    const generation = this.messageLoadGeneration;
    let context: ChatSendContext | null = null;
    const current = () => generation === this.messageLoadGeneration && (!context || this.isSendContextCurrent(context));
    try {
      context = this.captureSendContext();
      this.restoreSelectedConversationId();
      if (!this.hasBootstrappedSession) {
        await this.loadLaunchCache();
        if (!current()) return;
        await this.loadCachedChatIndex();
        if (!current()) return;
      }
      await this.loadCachedSelectedMessages();
      if (!current()) return;
      await this.purgeExpiredLocalMessages();
      if (!current()) return;
      await this.auth.ensureDeviceIdentity();
      if (!current()) return;
      if (!await this.auth.ensureFreshSession()) {
        throw new Error('No se pudo actualizar la conexión de la cuenta.');
      }
      if (!current()) return;
      const historyGenerations = new Map(this.conversationHistoryGenerations);
      const profileRevisions = new Map(this.profileUpdateRevisions);
      const revision = this.remoteIndexRevision;
      const bootstrap = await firstValueFrom(this.api.get<SyncBootstrapResponse>(`/sync/bootstrap?messageTake=${CHAT_PAGE_SIZE}`).pipe(timeout(this.chatReadTimeoutMs())));
      if (!current()) return;
      const contacts = this.keepNewerProfileVisibility(bootstrap.contacts ?? [], profileRevisions);
      const conversations = this.applyLocalConversationState(this.mergeLiveIndex(bootstrap.conversations ?? [], revision));
      this.remoteIndexRevision += 1;
      this.contacts.set(contacts);
      // ContactResponse is authoritative, including a null photo when its
      // owner removes/restricts it. A genuinely omitted field stays cached.
      this.rememberProfiles(contacts, true);
      this.rememberConversationParticipants(conversations);
      this.conversations.set(conversations.sort(this.compareConversations));
      this.ensureSelectedConversation();
      await this.persistChatIndex(conversations, contacts);
      if (!current()) return;
      void this.hydrateConversationProfiles(conversations);
      const messages = bootstrap.messages ?? [];
      for (const deleted of bootstrap.deletedMessages ?? []) this.applyMessageDeleted(deleted);
      await this.ingestMessageBatch(messages, false, context, historyGenerations);
      if (!current()) return;
      void this.refreshPresenceForConversations().catch(() => undefined);
      const firstBootstrap = !this.hasBootstrappedSession;
      this.hasBootstrappedSession = true;
      if (firstBootstrap && (messages.length || !this.auth.isFirstUseOfNewAccount?.())) this.scheduleCatchup(context, generation);
      void this.refreshAccountReadState().catch(() => undefined);
      this.syncError.set('');
      this.lastSyncedAt.set(Date.now());
      this.networkRecovery?.recovered();
      // Cached placeholders can predate the small bootstrap page after a
      // restart. Recover their original envelopes even without a new key event.
      if (firstBootstrap && Object.values(this.messagesByConversation()).some(items => items.some(item => item.decryptError))) {
        queueMicrotask(() => { if (current()) void this.retryRecoveredHistory(); });
      }
    } finally {
      if (current()) this.loading.set(false);
    }
  }

  syncMissedMessages(take = CHAT_PAGE_SIZE): Promise<boolean> {
    const session = this.auth.session();
    if (!session || !this.auth.isAuthenticated()) return Promise.resolve(false);
    const scope = `${session.user.id}:${session.device.id}`;
    if (this.messageSyncInFlight && this.messageSyncScope === scope) return this.messageSyncInFlight;
    this.cancelCatchup();
    const generation = this.messageLoadGeneration;
    const context = this.captureSendContext();
    this.messageSyncScope = scope;
    const operation = this.syncMissedMessagesCore(take).then(updated => {
      if (this.messageSyncInFlight === operation) {
        this.messageSyncInFlight = null;
        if (updated && this.syncCatchupPending && generation === this.messageLoadGeneration && this.isSendContextCurrent(context)) {
          this.scheduleCatchup(context, generation);
        }
      }
      return updated;
    }, error => {
      if (this.messageSyncInFlight === operation) this.messageSyncInFlight = null;
      throw error;
    });
    this.messageSyncInFlight = operation;
    return operation;
  }

  private async syncMissedMessagesCore(take: number): Promise<boolean> {
    const context = this.captureSendContext();
    const generation = this.messageLoadGeneration;
    const current = () => generation === this.messageLoadGeneration && this.isSendContextCurrent(context);
    this.lastMessageSyncError = null;
    if (!await this.auth.ensureFreshSession()) {
      return false;
    }
    if (!current()) return false;
    this.syncInFlight = true;
    try {
      const accountKey = this.localAccountKey();
      // This cursor tracks only a contiguous HTTP scan. A newer realtime event
      // or a latest-page bootstrap must never skip the offline gap before it.
      const cursorKey = JSON.stringify(['message-sync-v2', accountKey, context.deviceId]);
      const memoryCursors = this.messageSyncCursors ??= new Map<string, MessageSyncCursor>();
      const memoryCursor = memoryCursors.get(cursorKey);
      const saved = memoryCursor ? JSON.stringify(memoryCursor)
        : accountKey ? await this.history.getSyncWatermark(cursorKey).catch(() => null) : null;
      if (!current()) return false;
      let cursor: MessageSyncCursor = { at: '1970-01-01T00:00:00.000Z', id: '' };
      let completedCursor: MessageSyncCursor | null = null;
      try {
        const parsed = JSON.parse(saved ?? 'null') as MessageSyncCursor | null;
        if (parsed && typeof parsed.at === 'string' && Number.isFinite(Date.parse(parsed.at))
          && typeof parsed.id === 'string' && parsed.id.length <= 64) {
          cursor = parsed;
          // Replay a small completed window for transactions that committed
          // after a newer envelope was observed. A partial backlog resumes
          // exactly where it stopped instead of continually rewinding.
          if (parsed.caughtUp) {
            completedCursor = parsed;
            cursor = { at: new Date(Math.max(0, Date.parse(parsed.at) - 5 * 60_000)).toISOString(), id: '' };
          }
        }
      } catch { /* Legacy cursors are intentionally not used for this full scan. */ }
      const limit = Math.max(1, Math.min(take, 100));
      for (let page = 0; page < 8; page++) {
        const params = new URLSearchParams({ take: String(limit), cursorVersion: '2', since: cursor.at, sinceId: cursor.id });
        const historyGenerations = new Map(this.conversationHistoryGenerations);
        const sync = await firstValueFrom(this.api.get<MessageSyncResponse>(`/messages/sync?${params.toString()}`).pipe(timeout(this.chatReadTimeoutMs())));
        if (!current()) return false;
        await this.ingestMessageBatch(sync.messages ?? [], false, context, historyGenerations);
        if (!current()) return false;
        // Old APIs remain usable, but cannot certify a stable composite scan.
        // Leave its cursor intact until the updated backend is deployed.
        if (typeof sync.hasMore !== 'boolean') return false;
        if (sync.messages?.length) {
          if (!Number.isFinite(Date.parse(sync.syncedAt)) || typeof sync.cursorId !== 'string' || !sync.cursorId || sync.cursorId.length > 64
            || (cursor.at === sync.syncedAt && cursor.id === sync.cursorId)) return false;
          cursor = { at: sync.syncedAt, id: sync.cursorId, caughtUp: !sync.hasMore };
        } else if (sync.hasMore) return false;
        else cursor = { ...cursor, caughtUp: true };
        if (!sync.hasMore && completedCursor && Date.parse(cursor.at) <= Date.parse(completedCursor.at)) {
          cursor = Date.parse(cursor.at) < Date.parse(completedCursor.at) || cursor.id < completedCursor.id
            ? completedCursor : cursor;
        }
        memoryCursors.set(cursorKey, cursor);
        // Local recovery and network delivery are separate operations. Keep
        // an in-memory checkpoint while a retained native database is being
        // migrated; a local write failure is not a failed HTTP update.
        if (accountKey) await this.history.setSyncWatermark(cursorKey, JSON.stringify(cursor)).catch(() => undefined);
        if (!current()) return false;
        this.syncCatchupPending = sync.hasMore;
        if (!sync.hasMore) break;
      }
      void this.refreshPresenceForConversations().catch(() => undefined);
      return true;
    } catch (error) {
      if (current()) this.lastMessageSyncError = error;
      return false;
    } finally {
      if (current()) {
        void this.purgeExpiredLocalMessages().catch(() => undefined);
        this.syncInFlight = false;
      }
    }
  }

  private async handleRealtimeConnected(): Promise<void> {
    this.invalidateKeyDirectories();
    // A SignalR rejoin is often the only connectivity event after Android
    // wakes or a server restarts. The browser can stay online throughout.
    this.textOutbox?.resumeNetwork?.();
    // A completed HTTP cursor may be well past a protected row, even when
    // reconnecting without a browser "online" event. Recheck its exact ID.
    if (this.hasUnreadableHistory()) this.wakeHistoryRecovery(true);
    this.scheduleLinkedMessages();
    // A request already underway may have taken its snapshot before SignalR
    // rejoined. Finish that work, then cover the gap with one shared scan.
    const pending = [this.resumeSyncInFlight, this.messageSyncInFlight].filter(Boolean);
    if (pending.length) {
      const generation = this.messageLoadGeneration;
      const context = this.captureSendContext();
      await Promise.allSettled(pending);
      if (generation !== this.messageLoadGeneration || !this.isSendContextCurrent(context)) return;
    }
    await this.resumeSoftSync();
  }

  async hydrateConversationProfile(conversation: Conversation | null | undefined): Promise<void> {
    if (conversation) {
      await this.hydrateConversationProfiles([conversation]);
    }
  }

  async selectConversation(conversationId: string): Promise<void> {
    const loadId = ++this.selectedConversationLoadId;
    this.selectedConversationId.set(conversationId);
    this.persistSelectedConversationId(conversationId);
    // HTTP and the local vault remain usable while realtime reconnects.
    void this.signalr.joinConversation(conversationId).catch(() => undefined);
    await this.withMessageLoading(conversationId, async () => {
      await this.loadCachedMessages(conversationId);
      if (loadId !== this.selectedConversationLoadId || this.selectedConversationId() !== conversationId) return;
      await this.loadMessages(conversationId).catch(() => undefined);
      if (loadId !== this.selectedConversationLoadId || this.selectedConversationId() !== conversationId) return;
      this.rememberOpenScrollAnchor(conversationId);
    });
    void this.refreshPresenceForConversations().catch(() => undefined);
  }

  initialScrollMessageId(conversationId: string | null | undefined): string | null {
    if (!conversationId) {
      return null;
    }
    return this.openScrollAnchors.get(conversationId) ?? null;
  }

  clearSelectedConversation(): void {
    this.selectedConversationLoadId += 1;
    this.selectedConversationId.set(null);
    this.persistSelectedConversationId(null);
  }

  async loadMessages(conversationId: string): Promise<void> {
    await this.withMessageLoading(conversationId, () => this.loadRemoteMessagesPage(conversationId));
  }

  private async withMessageLoading<T>(conversationId: string, task: () => Promise<T>): Promise<T> {
    const generation = this.messageLoadGeneration;
    this.messageLoadCounts.update(counts => ({ ...counts, [conversationId]: (counts[conversationId] ?? 0) + 1 }));
    try { return await task(); }
    finally {
      if (generation === this.messageLoadGeneration) {
        this.messageLoadCounts.update(counts => {
          const next = { ...counts };
          if ((next[conversationId] ?? 0) > 1) next[conversationId] -= 1;
          else delete next[conversationId];
          return next;
        });
      }
    }
  }

  async loadOlderMessages(conversationId: string): Promise<boolean> {
    if (!conversationId) {
      return false;
    }
    const paging = this.conversationPaging()[conversationId];
    if (paging?.loadingOlder || paging?.hasMore === false) {
      return false;
    }
    const oldest = this.oldestLoadedMessage(conversationId);
    if (!oldest) {
      await this.loadMessages(conversationId);
      return true;
    }
    const context = this.captureSendContext();
    const generation = this.historyGeneration(conversationId);
    const current = () => this.isSendContextCurrent(context) && generation === this.historyGeneration(conversationId);
    let olderRemoteCursor = paging?.olderRemoteCursor;
    if (olderRemoteCursor === undefined) olderRemoteCursor = { at: oldest.at, id: oldest.id };
    const olderRequest = Symbol();
    this.patchConversationPageState(conversationId, { loadingOlder: true, olderRequest });
    try {
      const cached = await this.loadCachedMessages(conversationId, {
        before: oldest.at,
        beforeId: oldest.id,
        limit: CHAT_PAGE_SIZE,
      });
      if (!current()) return false;
      let remote: MessageResponse[] = [];
      if (olderRemoteCursor) {
        try {
          remote = await this.loadRemoteMessagesPage(conversationId, { before: olderRemoteCursor.at, beforeId: olderRemoteCursor.id });
          if (!current()) return false;
          olderRemoteCursor = remote.length >= CHAT_PAGE_SIZE ? { at: remote[0].serverReceivedAt, id: remote[0].id } : null;
        } catch (error) {
          if (!current()) return false;
          // Cache and server can cover different ranges. Retry the same server boundary after a failed page.
          this.patchConversationPageState(conversationId, { olderRemoteCursor, hasMore: true });
          if (!cached.length) throw error;
          return true;
        }
      }
      this.patchConversationPageState(conversationId, { olderRemoteCursor, hasMore: !!olderRemoteCursor || cached.length >= CHAT_PAGE_SIZE });
      return cached.length + remote.length > 0;
    } finally {
      if (this.conversationPaging()[conversationId]?.olderRequest === olderRequest) {
        this.patchConversationPageState(conversationId, { loadingOlder: false, olderRequest: undefined });
      }
    }
  }

  hasOlderMessages(conversationId: string | null | undefined): boolean {
    if (!conversationId) {
      return false;
    }
    const state = this.conversationPaging()[conversationId];
    return Boolean(state?.hasMore && !state.loadingOlder);
  }

  private async loadRemoteMessagesPage(
    conversationId: string,
    options: { before?: string | null; beforeId?: string | null } = {},
  ): Promise<MessageResponse[]> {
    const context = this.captureSendContext();
    const historyGeneration = this.historyGeneration(conversationId);
    const params = new URLSearchParams({ take: String(CHAT_PAGE_SIZE) });
    if (options.before) {
      params.set('before', options.before);
    }
    if (options.beforeId) {
      params.set('beforeId', options.beforeId);
    }
    const messages = await firstValueFrom(
      this.api.get<MessageResponse[]>(`/conversations/${encodeURIComponent(conversationId)}/messages?${params.toString()}`).pipe(timeout(this.chatReadTimeoutMs())),
    );
    if (!this.isSendContextCurrent(context) || historyGeneration !== this.historyGeneration(conversationId)) return [];
    await this.ingestMessageBatch(messages ?? [], false, context);
    if (!this.isSendContextCurrent(context) || historyGeneration !== this.historyGeneration(conversationId)) return [];
    const existingHasMore = this.conversationPaging()[conversationId]?.hasMore === true;
    this.refreshConversationPageState(conversationId, (messages ?? []).length >= CHAT_PAGE_SIZE || (!options.before && existingHasMore));
    return messages ?? [];
  }

  async sendTyping(conversationId: string, kind: 'typing' | 'stopped' = 'typing', options: { force?: boolean } = {}): Promise<void> {
    const conversation = this.conversations().find((item) => item.id === conversationId);
    if (!conversationId || !conversation || !this.auth.isAuthenticated()) {
      return;
    }
    const now = Date.now();
    if (!options.force && kind === 'typing' && now - this.lastTypingSentAt < 900) {
      return;
    }
    this.lastTypingSentAt = now;
    const at = new Date().toISOString();
    const recipients = await this.encryptedRecipients(conversation, {
      type: 'typing-state',
      kind,
      at,
      nonce: this.base64Url(crypto.getRandomValues(new Uint8Array(12))),
    }).catch(() => []);
    if (!recipients.length) {
      return;
    }
    await this.signalr.typing(conversationId, JSON.stringify({
      v: 1,
      recipients: recipients.map((recipient) => ({
        userId: recipient.userId,
        deviceId: recipient.deviceId,
        ciphertext: recipient.ciphertext,
        header: recipient.header,
      })),
    }));
    if (kind === 'typing') {
      const existing = this.typingTimers.get(conversationId);
      if (existing) {
        window.clearTimeout(existing);
      }
      this.typingTimers.set(conversationId, window.setTimeout(() => {
        this.typingTimers.delete(conversationId);
        void this.sendTyping(conversationId, 'stopped', { force: true });
      }, 1500));
    }
  }

  typingLabel(conversationId: string): string {
    const names = this.typingByConversation()[conversationId] ?? [];
    if (!names.length) {
      return '';
    }
    return names.length === 1 ? `${names[0]} esta escribiendo` : `${names.length} personas estan escribiendo`;
  }

  presenceLabel(conversation: Conversation | null | undefined): string {
    if (this.isSelfConversation(conversation)) return 'Mensajes para ti';
    if (!conversation) {
      return this.signalr.connected() ? 'online' : 'reconectando';
    }
    const currentUserId = this.auth.session()?.user.id;
    const otherUserId = conversation.participants.find((participant) => participant.userId !== currentUserId && !participant.removedAt)?.userId;
    const typing = this.typingLabel(conversation.id);
    if (typing) {
      return typing;
    }
    if (this.isGroupConversation(conversation)) {
      const count = conversation.participants.filter((participant) => !participant.removedAt).length;
      return `${Math.max(count, 1)} participantes`;
    }
    const presence = otherUserId ? this.presenceByUser()[otherUserId] : null;
    if (presence?.online) {
      return 'online';
    }
    if (presence?.lastSeenAt) {
      return `visto ${this.relativeTime(presence.lastSeenAt)}`;
    }
    return this.signalr.connected() ? 'cifrado extremo a extremo' : 'reconectando';
  }

  async searchPeople(query: string): Promise<UserSummary[]> {
    const normalized = query.trim();
    const accountId = this.auth.session()?.user.id;
    const epoch = this.launchCacheEpoch;
    const revision = this.directoryRequestRevision = (this.directoryRequestRevision || 0) + 1;
    const profileRevisions = new Map(this.profileUpdateRevisions);
    if (normalized.length < 2) {
      this.directoryResults.set([]);
      return [];
    }
    const result = await firstValueFrom(
      this.api.get<DirectorySearchResponse>(`/directory/search?q=${encodeURIComponent(normalized)}`),
    );
    if (this.auth.session()?.user.id !== accountId || this.launchCacheEpoch !== epoch || revision !== this.directoryRequestRevision) return [];
    const people = this.keepNewerProfileVisibility(result.people ?? [], profileRevisions);
    this.directoryResults.set(people);
    this.rememberProfiles(people, true);
    return people;
  }

  async createDirectConversation(person: UserSummary): Promise<Conversation> {
    const context = this.captureSendContext();
    this.rememberProfiles([this.profileSummary(person)], true);
    const existing = await this.findExistingDirectConversation(person.id);
    this.assertSendContext(context);
    if (existing) {
      await this.selectConversation(existing.id);
      return existing;
    }

    const requestKey = JSON.stringify([context.userId, context.deviceId, context.generation, person.id]);
    const pending = this.directConversationInFlight.get(requestKey);
    if (pending) {
      const conversation = await pending;
      this.assertSendContext(context);
      await this.selectConversation(conversation.id);
      return conversation;
    }

    const creation = this.createDirectConversationCore(person);
    this.directConversationInFlight.set(requestKey, creation);
    try {
      return await creation;
    } finally {
      if (this.directConversationInFlight.get(requestKey) === creation) this.directConversationInFlight.delete(requestKey);
    }
  }

  /** Resolve a normal private chat without changing the conversation on screen. */
  async conversationForBroadcast(userId: string): Promise<Conversation> {
    const context = this.captureSendContext();
    if (!userId || userId === context.userId) throw new Error('El destinatario no es válido.');
    const existing = await this.findExistingDirectConversation(userId);
    this.assertSendContext(context);
    if (existing) return existing;
    const response = await firstValueFrom(this.api.post<Conversation>('/conversations', {
      type: 'Direct', participantUserIds: [userId], titleCiphertext: null, privacySettings: null,
    }));
    this.assertSendContext(context);
    if (!this.isDirectConversationWith(response, userId)
      || response.participants.filter(participant => !participant.removedAt).some(participant => ![userId, context.userId].includes(participant.userId))) {
      throw new Error('No se pudo confirmar la conversación privada.');
    }
    const conversation = this.applyLocalConversationState([response])[0];
    this.rememberConversationParticipants([conversation]);
    this.conversations.update(items => [conversation, ...items.filter(item => item.id !== conversation.id)].sort(this.compareConversations));
    await this.persistChatIndex(this.conversations(), this.contacts());
    this.assertSendContext(context);
    return conversation;
  }

  private async createDirectConversationCore(person: UserSummary): Promise<Conversation> {
    const context = this.captureSendContext();
    // Looking up a person is private. Only the explicit Save contact action
    // may extend contacts-only profile visibility to that person.
    const response = await firstValueFrom(this.api.post<Conversation>('/conversations', {
      type: 'Direct',
      participantUserIds: [person.id],
      titleCiphertext: null,
      privacySettings: null,
    }).pipe(timeout(this.chatReadTimeoutMs())));
    this.assertSendContext(context);
    if (!response?.id || !Array.isArray(response.participants) || !this.isDirectConversationWith(response, person.id)
        || !response.participants.some(item => item.userId === context.userId && !item.removedAt)
        || response.participants.some(item => !item.removedAt && ![context.userId, person.id].includes(item.userId))) {
      throw new Error('No se pudo confirmar la conversación privada.');
    }
    this.recordLiveIndexChange(response.id, false);
    const conversation = this.applyLocalConversationState([response])[0];
    this.rememberConversationParticipants([conversation]);
    this.conversations.update((items) => [conversation, ...items.filter((item) => item.id !== conversation.id)].sort(this.compareConversations));
    await this.selectConversation(conversation.id);
    return conversation;
  }

  private defaultGroupName(participantUserIds: string[]): string {
    const names = participantUserIds
      .map((userId) => this.displayProfileName(this.profileForUser(userId) ?? this.normalizeProfile(this.contacts().find((contact) => contact.userId === userId))))
      .filter(Boolean)
      .slice(0, 3);
    return names.length ? names.join(', ') : 'Grupo Nivra';
  }

  async createGroupConversation(options: GroupConversationOptions): Promise<Conversation> {
    const scope = this.captureSendContext();
    const participantUserIds = [...new Set((options.participantUserIds ?? []).filter(Boolean).map(userId => userId.trim())
      .filter(userId => userId && userId !== scope.userId))];
    if (!participantUserIds.length) {
      throw new Error('Selecciona al menos un contacto para crear el grupo.');
    }
    const groupName = options.name.trim() || this.defaultGroupName(participantUserIds);
    const conversation = await firstValueFrom(this.api.post<Conversation>('/conversations', {
      type: 'Group',
      participantUserIds,
      titleCiphertext: null,
      privacySettings: null,
      groupName,
      groupAvatar: options.groupAvatar || null,
      admins: [scope.userId],
      settings: { ...DEFAULT_GROUP_SETTINGS },
    }));
    this.assertSendContext(scope);
    if (!conversation?.id || !this.isGroupConversation(conversation) || !this.isCurrentUserActiveInConversation(conversation)) {
      throw new Error('No pudimos confirmar la creación del grupo.');
    }

    const normalized = this.applyLocalConversationState([conversation])[0];
    this.rememberConversationParticipants([normalized]);
    this.conversations.update((items) => [normalized, ...items.filter((item) => item.id !== normalized.id)].sort(this.compareConversations));
    void this.hydrateConversationProfiles([normalized]);
    const accountKey = this.localAccountKey();
    if (accountKey) {
      await this.history.putConversations(accountKey, [normalized]).catch(() => undefined);
    }
    this.assertSendContext(scope);
    await this.selectConversation(normalized.id).catch(() => {
      this.assertSendContext(scope);
      this.selectedConversationId.set(normalized.id);
      this.persistSelectedConversationId(normalized.id);
    });
    this.assertSendContext(scope);
    return normalized;
  }

  async sendText(conversation: Conversation, text: string, policy: MessagePolicyOptions = {}, clientMessageId?: string): Promise<MessageResponse | null> {
    const body = text.trim();
    if (!body) {
      return null;
    }
    const payload: ChatPayload = {
      type: 'text',
      text: body,
      forwardingAllowed: this.currentUserAllowsForwarding(),
    };
    if (policy.replyTo) {
      payload.replyTo = policy.replyTo;
    }
    return this.sendPayload(conversation, payload, 'Text', null, {
      ...this.policyToSendOptions(policy), ...(clientMessageId ? { clientMessageId } : {}),
    });
  }

  enqueueText(conversation: Conversation, text: string, policy: MessagePolicyOptions = {}) {
    this.assertPrivateChatUnlocked(conversation.id);
    return this.textOutbox.enqueue(conversation, text, policy);
  }

  async sendFile(
    conversation: Conversation,
    file: File,
    options: { forwardedFrom?: unknown; voiceNote?: boolean; sticker?: boolean; policy?: MessagePolicyOptions; mode?: EncryptedUploadMode; caption?: string } = {},
  ): Promise<MessageResponse | null> {
    if (options.policy?.deleteAfterRead && !/^(image|audio|video)\//i.test(file.type)) {
      throw new Error('«Ver una vez» admite fotos, video y audio. Quita este archivo o cambia la privacidad antes de enviarlo.');
    }
    this.assertPrivateChatUnlocked(conversation.id);
    const requestedUserId = this.auth.session()?.user.id;
    const identity = await this.auth.ensureDeviceIdentity();
    if (this.auth.session()?.user.id !== requestedUserId || identity.userId !== requestedUserId
      || identity.deviceId !== this.auth.session()?.device.id) {
      throw new Error('La cuenta o el dispositivo cambió durante el envío. Vuelve al chat y reintenta.');
    }
    const context = this.captureSendContext();
    this.assertPrivateChatUnlocked(conversation.id);
    const uploadSequence = this.fileSendSequence = (this.fileSendSequence || 0) + 1;
    this.uploading.set(true);
    this.uploadStatus.set('Optimizando y sellando (E2EE)...');
    try {
      const sendOptions = this.policyToSendOptions(options.policy ?? {});
      const prepared = await this.mediaOptimizer.prepareForEncryptedUpload(file, {
        mode: options.mode ?? 'document',
        maxBytes: MAX_ATTACHMENT_BYTES,
      });
      this.assertSendContext(context);
      this.assertPrivateChatUnlocked(conversation.id);
      const uploadFile = prepared.file;
      let encrypted;
      if (uploadFile.size > LARGE_ATTACHMENT_CHUNK_THRESHOLD_BYTES) {
        encrypted = await this.crypto.encryptAttachmentFile(uploadFile, {
          onProgress: ({ processedBytes, totalBytes }) => {
            if (this.isSendContextCurrent(context) && this.fileSendSequence === uploadSequence) {
              this.uploadStatus.set(`Sellando archivo grande (E2EE) ${Math.min(99, Math.round((processedBytes / Math.max(1, totalBytes)) * 100))}%...`);
            }
          },
        });
      } else {
        const plain = await uploadFile.arrayBuffer();
        this.assertSendContext(context);
        this.assertPrivateChatUnlocked(conversation.id);
        encrypted = await this.crypto.encryptAttachment(plain);
      }
      this.assertSendContext(context);
      this.assertPrivateChatUnlocked(conversation.id);
      const allowedUserIds = conversation.participants
        .filter((participant) => !participant.removedAt)
        .map((participant) => participant.userId);
      const mime = uploadFile.type || 'application/octet-stream';
      const fileRecord = await firstValueFrom(this.api.post<FileResponse>('/files', {
        encryptedSize: 'body' in encrypted ? encrypted.encryptedSize : encrypted.bytes.byteLength,
        mimeTypeCiphertext: this.crypto.b64(new TextEncoder().encode(mime)),
        clientSha256: null,
        allowedUserIds,
        expiresAt: sendOptions.expiresAt,
      }));
      this.assertSendContext(context);
      this.assertPrivateChatUnlocked(conversation.id);
      this.uploadStatus.set(uploadFile.size > LARGE_ATTACHMENT_CHUNK_THRESHOLD_BYTES ? 'Subiendo archivo grande cifrado...' : 'Subiendo archivo cifrado...');
      await firstValueFrom(this.api.putRaw<FileResponse>(
        `/files/${encodeURIComponent(fileRecord.id)}/blob`,
        'body' in encrypted ? encrypted.body : encrypted.bytes,
      ));
      this.assertSendContext(context);
      this.assertPrivateChatUnlocked(conversation.id);
      this.rememberMediaPreview(fileRecord.id, uploadFile, mime, uploadFile.name);

      return await this.sendPayload(
        conversation,
        {
          type: 'file',
          text: options.caption?.trim() || undefined,
          fileId: fileRecord.id,
          fileName: uploadFile.name,
          mime,
          size: uploadFile.size,
          fileKey: encrypted.key,
          fileIv: encrypted.iv,
          voiceNote: options.voiceNote ?? false,
          ...(options.sticker && mime.startsWith('image/') ? { sticker: true } : {}),
          ...(options.policy?.replyTo ? { replyTo: options.policy.replyTo } : {}),
          forwardedFrom: options.forwardedFrom,
        },
        this.fileKind(uploadFile),
        fileRecord.id,
        sendOptions,
      );
    } finally {
      if (this.fileSendSequence === uploadSequence) {
        this.uploading.set(false);
        this.uploadStatus.set('');
      }
    }
  }

  private async recoverQueuedSend(entry: QueuedText): Promise<boolean> {
    if (!entry.clientMessageId || entry.deleteAfterRead || !entry.mine) return false;
    const context = this.captureSendContext();
    if (entry.senderUserId !== context.userId || entry.senderDeviceId !== context.deviceId) return false;
    const conversationId = entry.conversationId;
    const generation = this.historyGeneration(conversationId);
    const available = () => this.isSendContextCurrent(context) && generation === this.historyGeneration(conversationId)
      && !this.isConversationBlocked(conversationId) && !this.privateChats.isLocked(conversationId)
      && !this.privateChats.appLock?.isContentLocked?.() && !this.isExpiredMessage(entry);
    if (!available()) return false;
    let status: { messageId?: string } | null;
    try {
      status = await firstValueFrom(this.api.post<{ messageId?: string } | null>('/messages/sent-status',
        { conversationId, clientMessageId: entry.clientMessageId }).pipe(timeout(this.chatReadTimeoutMs())));
    } catch (error) {
      // Older API nodes lack this optional route. The regular send continues
      // with its original idempotency key, never with a new message identity.
      if ([404, 405].includes((error as HttpErrorResponse)?.status)) return false;
      throw error;
    }
    if (!available() || !status?.messageId || typeof status.messageId !== 'string' || status.messageId.length > 64) return false;
    try {
      const recovered = await firstValueFrom(this.api.post<MessageHistoryRecoveryResponse>('/messages/history-recovery',
        { messageIds: [status.messageId] }).pipe(timeout(this.chatReadTimeoutMs())));
      const message = recovered.messages.find(row => row.id === status!.messageId && row.conversationId === conversationId
        && row.clientMessageId === entry.clientMessageId && row.senderUserId === context.userId && row.senderDeviceId === context.deviceId
        && !row.deleteAfterRead && (!row.expiresAt || Date.parse(row.expiresAt) > Date.now())
        && row.recipients.some(target => target.userId === context.userId && target.deviceId === context.deviceId));
      if (!message || !available()) throw new Error('La copia cambió durante la comprobación.');
      const { __nivraOutbox: _binding, ...payload } = entry.payload;
      await this.ratchet.confirmSent(message, payload, available);
      if (available()) await this.ingestLocalSent(message, payload);
      return true;
    } catch (error) {
      this.assertSendContext(context);
      if ([401, 403, 429].includes((error as HttpErrorResponse)?.status)) throw error;
      throw Object.assign(new Error('Falta sincronizar la confirmación de envío.'), { retryable: true, code: 'send_confirmation_pending' });
    }
  }

  async sendPayload(
    conversation: Conversation,
    payload: ChatPayload,
    _kind: string = 'Text',
    fileObjectId: string | null = null,
    options: SendPayloadOptions = {},
  ): Promise<MessageResponse | null> {
    const deadline = Date.now() + this.chatReadTimeoutMs();
    const historyGeneration = this.historyGeneration(conversation.id);
    const bounded = <T>(work: Promise<T>): Promise<T> => options.queueManaged
      ? firstValueFrom(from(work).pipe(timeout(Math.max(1, deadline - Date.now())))) : work;
    // The private module capability is granted only by recordCallSystemMessage.
    // A reserved-looking clientMessageId can never authorize a text/control send.
    const internalSummary = options.internalCallSummary === INTERNAL_CALL_SUMMARY
      && !!options.clientMessageId?.startsWith('call-summary:')
      && !!validatedCallSummary(options.clientMessageId, payload, conversation.id);
    const requireAccess = () => { if (!internalSummary) this.assertPrivateChatUnlocked(conversation.id, options.queueManaged); };
    requireAccess();
    const context = this.captureSendContext();
    const identity = await bounded(this.auth.ensureDeviceIdentity());
    this.assertSendContext(context);
    if (identity.userId !== context.userId || identity.deviceId !== context.deviceId) {
      throw new Error('La cuenta o el dispositivo cambió durante el envío. Vuelve al chat y reintenta.');
    }
    requireAccess();
    if (this.isConversationBlocked(conversation.id)) {
      throw new Error('Desbloquea este contacto o chat antes de enviar mensajes.');
    }
    if (!this.canSendToConversation(conversation) && !options.clientMessageId?.startsWith('call-summary:')) {
      throw new Error('Solo los admins pueden enviar mensajes en este grupo.');
    }
    const outgoingPayload = validatedCallSummary(options.clientMessageId, this.normalizeOutgoingPayload(conversation, payload), conversation.id);
    if (!outgoingPayload) throw new Error('El resumen de llamada no es válido.');
    const clientMessageId = options.clientMessageId ?? `web-${crypto.randomUUID()}`;
    const alreadySent = this.ratchet ? await bounded(this.ratchet.confirmed(conversation.id, clientMessageId)) : null;
    if (alreadySent) {
      this.assertSendContext(context); requireAccess();
      if (!options.suppressLocalMessage) await this.ingestMessage(alreadySent, false);
      return alreadySent;
    }
    const wirePayload = this.withUniformMessagePadding(outgoingPayload);
    const recipients = await bounded(this.encryptedRecipients(conversation, wirePayload, fileObjectId, context, clientMessageId,
      options.groupHistory?.recipientUserId));
    this.assertSendContext(context);
    requireAccess();
    if (!recipients.length) {
      throw new Error('No hay llaves publicas disponibles para enviar.');
    }
    const expiresAt = options.prepareScheduledExpiry ? await options.prepareScheduledExpiry() : options.expiresAt ?? null;
    this.assertSendContext(context); requireAccess();
    const request = {
      clientMessageId,
      // El tipo funcional vive dentro del payload E2EE; el transporte usa una
      // categoria uniforme para no revelar si es texto, audio, archivo o control.
      kind: options.clientMessageId?.startsWith('call-summary:') ? 'System' : 'Text',
      ...ratchetTransport(recipients),
      encryptedPolicy: options.encryptedPolicy ?? null,
      expiresAt,
      deleteAfterRead: options.deleteAfterRead ?? false,
      ...(options.groupHistory ? { groupHistory: options.groupHistory } : {}),
    };
    const hybrid = recipients.some(recipient => this.ratchet?.isEnvelope(recipient.header));
    if (options.groupHistory && (!hybrid || historyGeneration !== this.historyGeneration(conversation.id))) {
      throw new Error('El resumen requiere cifrado actualizado e historial disponible.');
    }
    const endpoint = `/conversations/${conversation.id}/messages${options.groupHistory ? '/group-history/ratchet' : hybrid ? '/ratchet' : ''}`;
    if (options.queueManaged && (Date.now() >= deadline || historyGeneration !== this.historyGeneration(conversation.id))) {
      const error = new Error('El intento de envío venció o el historial del chat cambió.');
      error.name = 'TimeoutError'; throw error;
    }
    let response: MessageResponse;
    try {
      const sending = this.api.post<MessageResponse>(endpoint, request);
      response = await firstValueFrom(options.queueManaged ? sending.pipe(timeout(Math.max(1, deadline - Date.now()))) : sending);
    } catch (error) {
      this.assertSendContext(context);
      // The outbox rechecks access before every attempt. Preserve the actual
      // server verdict even if the user left the protected chat during HTTP.
      if (!options.queueManaged) requireAccess();
      if (hybrid && (error as HttpErrorResponse).status === 404 && !(error as HttpErrorResponse).error?.code) throw Object.assign(new Error('Este servidor necesita completar la actualización del cifrado. El mensaje sigue pendiente.'), { retryable: true, code: 'ratchet_protocol_unavailable' });
      if (options.queueManaged || !this.isTransientMessageSendError(error)) {
        throw error;
      }
      await new Promise<void>((resolve) => window.setTimeout(resolve, 350));
      this.assertSendContext(context);
      requireAccess();
      if (options.groupHistory && historyGeneration !== this.historyGeneration(conversation.id)) throw error;
      response = await firstValueFrom(this.api.post<MessageResponse>(endpoint, request));
    }
    this.assertSendContext(context);
    const exactConfirmation = response?.id && response.conversationId === conversation.id && response.clientMessageId === clientMessageId
      && response.senderUserId === context.userId && response.senderDeviceId === context.deviceId;
    if (options.queueManaged && !exactConfirmation) {
      throw Object.assign(new Error('La respuesta no confirma este envío.'), { retryable: true, status: 0 });
    }
    try {
      await this.ratchet?.confirmSent(response, outgoingPayload,
        () => this.isSendContextCurrent(context) && historyGeneration === this.historyGeneration(conversation.id));
    } catch (error) {
      this.assertSendContext(context);
      if (!options.queueManaged || !exactConfirmation) throw error;
      // A local persistence failure after a successful POST is not a rejection.
      // Keep the encrypted original until the device can record the exact receipt.
      throw Object.assign(new Error('Falta sincronizar la confirmación de envío.'), { retryable: true, code: 'send_confirmation_pending' });
    }
    this.assertSendContext(context);
    if (historyGeneration !== this.historyGeneration(conversation.id)
      || !internalSummary && this.privateChats?.isLocked(conversation.id)) return response;
    if (!options.suppressLocalMessage) {
      if (options.clientMessageId?.startsWith('call-summary:') && response.senderUserId !== context.userId) await this.ingestMessage(response, false);
      else await this.ingestLocalSent(response, outgoingPayload);
    }
    return response;
  }

  async sendReaction(conversation: Conversation, message: ChatMessageVm, emoji: string): Promise<void> {
    if (message.payload.groupHistorySummary) return;
    this.assertPrivateChatUnlocked(conversation.id);
    const current = this.auth.session();
    if (!current || !emoji) {
      return;
    }
    const reaction: MessageReaction = {
      emoji,
      userId: current.user.id,
      deviceId: current.device.id,
      alias: current.user.alias,
      displayName: current.user.displayName || current.user.alias,
      profilePhotoDataUrl: '',
      at: new Date().toISOString(),
      reactionId: `local-${crypto.randomUUID()}`,
    };
    const actorKey = this.reactionActorKey(reaction);
    const previous = (message.payload.reactions ?? []).find((item) => this.reactionActorKey(item) === actorKey);
    const reactionAction: 'set' | 'remove' = previous?.emoji === emoji ? 'remove' : 'set';
    const pendingKey = `${message.id}:${actorKey}`;
    if (this.pendingReactionSends.has(pendingKey)) {
      return;
    }
    const applied = this.applyReaction(message.id, reaction, conversation.id, reactionAction);
    if (!applied) {
      return;
    }
    this.persistExistingMessage(message.id);

    this.pendingReactionSends.add(pendingKey);
    try {
      await this.sendPayload(
        conversation,
        {
          type: 'reaction',
          targetMessageId: message.id,
          emoji,
          reactionAction,
          userId: reaction.userId,
          deviceId: reaction.deviceId,
          alias: reaction.alias,
          displayName: reaction.displayName,
          reactionAt: reaction.at,
        },
        'System',
        null,
        {
          suppressLocalMessage: true,
          deleteAfterRead: false,
          expiresAt: null,
        },
      );
    } finally {
      this.pendingReactionSends.delete(pendingKey);
    }
  }

  async recordCallSystemMessage(
    call: { id: string; conversationId?: string | null; type?: string; startedAt?: string; endedAt?: string | null; initiatorUserId?: string | null },
    event: 'call-rejected' | 'call-ended' | 'missed-call' | 'call-failed',
    durationMs = 0,
  ): Promise<void> {
    if (!call.conversationId) {
      return;
    }
    const conversation = this.conversations().find((item) => item.id === call.conversationId);
    if (!conversation) {
      return;
    }
    const group = this.isGroupConversation(conversation);
    const groupMissed = event === 'missed-call' && group;
    const groupEnded = event === 'call-ended' && group;
    const payload: ChatPayload = {
      type: group ? 'system-call' : 'call_log',
      event,
      title: groupMissed
        ? (call.type === 'Video' ? 'Videollamada grupal perdida' : 'Llamada grupal perdida')
        : groupEnded
          ? (call.type === 'Video' ? 'Videollamada finalizada' : 'Llamada grupal finalizada')
          : event === 'call-rejected'
            ? 'Llamada rechazada'
            : event === 'call-failed'
              ? 'Llamada fallida'
              : event === 'missed-call' ? 'Llamada perdida' : 'Llamada finalizada',
      text: event === 'call-ended' ? `Duracion ${this.formatCallDuration(durationMs)}` : this.callEventText(event),
      status: event === 'call-ended' ? 'ended' : event === 'missed-call' ? 'missed' : event === 'call-rejected' ? 'rejected' : 'failed',
      durationMs,
      callId: call.id,
      callType: call.type || 'Voice',
      conversationId: call.conversationId,
      initiatorUserId: call.initiatorUserId || '',
      startedAt: call.startedAt || new Date().toISOString(),
      endedAt: call.endedAt || new Date().toISOString(),
      groupCall: group,
    };
    await this.sendPayload(conversation, payload, 'System', null, {
      clientMessageId: `call-summary:${call.id}:${event}`,
      encryptedPolicy: null,
      deleteAfterRead: false,
      suppressLocalMessage: false,
      internalCallSummary: INTERNAL_CALL_SUMMARY,
    });
  }

  async editMessage(conversation: Conversation, message: ChatMessageVm, newText: string): Promise<void> {
    this.assertPrivateChatUnlocked(conversation.id);
    const text = newText.trim();
    if (!message.mine || !text || this.asFile(message.payload) || message.payload.type === 'system' || message.payload.groupHistorySummary) {
      throw new Error('Ese mensaje no se puede editar.');
    }
    this.applyEditPayload(
      { type: 'edit', targetMessageId: message.id, newText: text },
      conversation.id,
      message.senderUserId,
    );
    this.persistExistingMessage(message.id);
    await this.sendPayload(
      conversation,
      { type: 'edit', targetMessageId: message.id, newText: text },
      'System',
      null,
      { suppressLocalMessage: true, deleteAfterRead: false, expiresAt: null },
    );
  }

  async deleteMessage(message: ChatMessageVm, forEveryone: boolean): Promise<void> {
    const current=this.auth.session(),generation=this.auth.sessionGeneration?.();
    if(!current)throw new Error('Inicia sesión para eliminar mensajes.');
    this.assertPrivateChatUnlocked(message.conversationId);
    await firstValueFrom(this.api.delete(`/api/messages/${encodeURIComponent(message.id)}?forEveryone=${forEveryone ? 'true' : 'false'}`));
    if(this.auth.session()?.user.id!==current.user.id||this.auth.session()?.device.id!==current.device.id||this.auth.sessionGeneration?.()!==generation)return;
    this.applyMessageDeleted({ messageId: message.id, conversationId: message.conversationId });
    const accountKey = this.localAccountKey();
    if (accountKey) {
      await this.history.removeMessage(accountKey, message.conversationId, message.id).catch(() => undefined);
    }
  }

  async clearConversation(conversation: Conversation, scope: 'me' | 'everyone'): Promise<void> {
    const context = this.captureSendContext();
    const resume = await this.textOutbox?.pauseConversation(conversation.id);
    try {
    this.assertSendContext(context);
    await firstValueFrom(this.api.post(`/api/chats/${encodeURIComponent(conversation.id)}/clear`, { scope }));
    this.assertSendContext(context);
    this.forgetConversationHistory(conversation.id);
    this.messagesByConversation.update((state) => ({ ...state, [conversation.id]: [] }));
    this.patchConversationPageState(conversation.id, {
      oldestLoadedAt: null,
      oldestLoadedId: null,
      hasMore: false,
      loadingOlder: false,
    });
    const accountKey = this.localAccountKey();
    if (accountKey) {
      await this.history.removeConversationMessages(accountKey, conversation.id).catch(() => undefined);
    }
    } finally { resume?.(); }
  }

  async deleteConversation(conversation: Conversation, scope: 'me' | 'everyone'): Promise<void> {
    const context = this.captureSendContext();
    const resume = await this.textOutbox?.pauseConversation(conversation.id);
    try {
    this.assertSendContext(context);
    await firstValueFrom(this.api.delete(`/api/chats/${encodeURIComponent(conversation.id)}?scope=${encodeURIComponent(scope)}`));
    this.assertSendContext(context);
    this.forgetConversationHistory(conversation.id);
    this.conversations.update((items) => items.filter((item) => item.id !== conversation.id));
    this.messagesByConversation.update((state) => {
      const next = { ...state };
      delete next[conversation.id];
      return next;
    });
    const accountKey = this.localAccountKey();
    if (accountKey) {
      await this.history.removeConversationMessages(accountKey, conversation.id).catch(() => undefined);
    }
    if (this.selectedConversationId() === conversation.id) {
      const nextId = this.conversations()[0]?.id ?? null;
      this.selectedConversationId.set(nextId);
      this.persistSelectedConversationId(nextId);
    }
    } finally { resume?.(); }
  }

  forwardAvailability(message: ChatMessageVm | null | undefined): { ok: boolean; reason?: string } {
    if (!message) {
      return { ok: false, reason: 'Mensaje no disponible.' };
    }
    if(message.status==='sending'||message.decryptError||(message.expiresAt&&Date.parse(message.expiresAt)<=Date.now()))return {ok:false,reason:'Este mensaje no está disponible para reenviar.'};
    if (this.privateChats?.isLocked(message.conversationId)) {
      return { ok: false, reason: 'Desbloquea el chat protegido antes de reenviar mensajes.' };
    }
    if (['reaction', 'edit', 'delete', 'system', 'view-once-opened'].includes(message.payload?.type)) {
      return { ok: false, reason: 'Ese evento no se puede reenviar.' };
    }
    if (message.deleteAfterRead) {
      return { ok: false, reason: 'Los mensajes de una sola vez no se pueden reenviar.' };
    }
    if (message.payload?.groupHistorySummary) return { ok: false, reason: 'El resumen solo se puede leer en el grupo.' };
    if (!message.mine && (message.payload?.forwardingAllowed === false || this.senderAllowsForwarding(message) === false)) {
      return { ok: false, reason: 'El remitente bloqueo el reenvio.' };
    }
    return { ok: true };
  }

  forwardTargets(sourceConversationId: string, query = ''): Conversation[] {
    const normalized = query.trim().toLowerCase();
    return [...this.visibleConversations()]
      .filter((conversation) => conversation.id !== sourceConversationId)
      .filter((conversation) => !this.privateChats?.isLocked(conversation.id))
      .filter((conversation) => conversation.participants.some((participant) => !participant.removedAt))
      .sort(this.compareConversations)
      .filter((conversation) => !normalized || this.conversationTitle(conversation).toLowerCase().includes(normalized));
  }

  async forwardMessageToConversations(message: ChatMessageVm, conversationIds: string[]): Promise<number> {
    const context = this.captureSendContext();
    const generation = this.auth.sessionGeneration?.();
    const uniqueIds = [...new Set(conversationIds.filter(Boolean))];
    let sent = 0;
    for (const conversationId of uniqueIds) {
      if (!this.isSendContextCurrent(context) || generation !== this.auth.sessionGeneration?.() || !this.forwardAvailability(message).ok) break;
      const target = this.conversations().find((conversation) => conversation.id === conversationId);
      if (!target) {
        continue;
      }
      if (await this.forwardMessageToConversation(message, target).catch(() => false)) {
        sent += 1;
      }
      await this.yieldToMainThread();
    }
    return sent;
  }

  asFile(payload: ChatPayload): FileChatPayload | null {
    if (payload.type !== 'file' && !payload['fileId'] && !payload['downloadFile']) {
      return null;
    }
    return payload as FileChatPayload;
  }

  mediaPreview(fileId?: string | null): MediaPreview | null {
    return fileId ? this.mediaPreviews()[fileId] ?? null : null;
  }

  async localMessageById(conversationId: string | null | undefined, messageId: string | null | undefined): Promise<ChatMessageVm | null> {
    if (!conversationId || !messageId || this.privateChats?.isLocked(conversationId)) {
      return null;
    }
    const current = this.auth.session();
    if (!current) return null;
    const generation = this.auth.sessionGeneration?.();
    const stillOpen = () => this.auth.session()?.user.id === current.user.id && this.auth.session()?.device.id === current.device.id
      && generation === this.auth.sessionGeneration?.() && !this.privateChats?.isLocked(conversationId);

    const inMemory = this.messagesByConversation()[conversationId]?.find((message) => message.id === messageId);
    if (inMemory?.payload && !inMemory.decryptError) {
      return inMemory;
    }

    const accountKeys = await this.localAccountKeys();
    if (!stillOpen()) return null;
    for (const accountKey of accountKeys) {
      const cached = await this.history.messageById(accountKey, conversationId, messageId).catch(() => null);
      if (!stillOpen()) return null;
      if (cached?.payload && !cached.decryptError) {
        return cached;
      }
    }
    return null;
  }

  releaseMediaPreview(fileId?: string | null): void {
    if (!fileId) {
      return;
    }
    const previous = this.mediaPreviews()[fileId];
    if (!previous) {
      return;
    }
    if (previous.url) {
      URL.revokeObjectURL(previous.url);
    }
    this.mediaPreviews.update((items) => {
      const { [fileId]: _released, ...rest } = items;
      return rest;
    });
  }

  async ensureMediaPreview(payload: ChatPayload, inline?: { current: () => boolean; maxEncryptedBytes: number }): Promise<MediaPreview | null> {
    const file = this.asFile(payload);
    const fileId = this.fileId(file);
    if (!file || !fileId || !file.fileKey || !file.fileIv || (inline && !inline.current())) return null;

    const cached = this.mediaPreview(fileId);
    if (cached) return cached;

    const context = this.captureSendContext();
    const current = () => this.isSendContextCurrent(context) && (!inline || inline.current());
    const encrypted = inline
      ? await this.downloads.file(fileId, current, inline.maxEncryptedBytes)
      : await this.downloads.file(fileId, current);
    if (!current()) return null;
    const plain = await this.crypto.decryptAttachment(encrypted, file.fileKey, file.fileIv);
    if (!current()) return null;
    // Another preview may have opened while this download was decoding.
    return this.mediaPreview(fileId)
      ?? this.rememberMediaPreview(fileId, new Blob([plain], { type: this.fileMime(file) }), this.fileMime(file), this.fileName(file));
  }

  async downloadAttachment(payload: ChatPayload, conversation?: Conversation | null, saveToDevice = false): Promise<void> {
    const context = this.captureSendContext();
    const preview = await this.ensureMediaPreview(payload);
    const file = this.asFile(payload);
    if (!preview || !file || !this.isSendContextCurrent(context)) {
      return;
    }

    const mimeType = this.fileMime(file);
    const fileName = this.fileName(file);
    if (this.nativeDevice.native) {
      const blob = await fetch(preview.url).then((response) => response.blob());
      if (!this.isSendContextCurrent(context)) return;
      await this.nativeDevice.saveBlob(
        blob,
        fileName,
        mimeType,
        saveToDevice || this.shouldSaveAttachmentPublic(file, conversation ?? this.selectedConversation()),
        this.mediaKindForMime(mimeType),
        () => this.isSendContextCurrent(context),
      );
      return;
    }

    const link = document.createElement('a');
    link.href = preview.url;
    link.download = fileName;
    link.click();
  }

  conversationTitle(conversation: Conversation): string {
    if (this.isSelfConversation(conversation)) return `${this.auth.session()?.user.displayName || this.auth.session()?.user.alias || 'Nivra'} (Tú)`;
    const people = this.conversationPeople(conversation);
    if (this.isGroupConversation(conversation)) {
      const explicit = this.firstText(conversation.groupName, conversation.title);
      if (explicit) {
        return explicit;
      }
      const title = people.map((person) => this.displayProfileName(person)).filter(Boolean).join(', ');
      return title || 'Grupo Nivra';
    }
    return this.displayProfileName(people[0]) || 'Contacto Nivra';
  }

  conversationPhoto(conversation: Conversation | null | undefined): string {
    if (conversation && this.isGroupConversation(conversation)) {
      return conversation.groupAvatar || '';
    }
    return conversation ? this.conversationPrimaryPerson(conversation)?.profilePhotoDataUrl || '' : '';
  }

  conversationPhone(conversation: Conversation | null | undefined): string {
    const person = conversation ? this.conversationPrimaryPerson(conversation) : null;
    return person?.phone || '';
  }

  conversationAlias(conversation: Conversation | null | undefined): string {
    const person = conversation ? this.conversationPrimaryPerson(conversation) : null;
    return person?.alias ? `@${person.alias}` : '';
  }

  conversationIsNivraId(conversation: Conversation): boolean {
    return !this.isGroupConversation(conversation) && isNivraIdAccount(this.conversationPrimaryPerson(conversation));
  }

  conversationBio(conversation: Conversation | null | undefined): string {
    const person = conversation ? this.conversationPrimaryPerson(conversation) : null;
    return person?.bio || '';
  }

  conversationProfile(conversation: Conversation | null | undefined): LocalProfile | null {
    return conversation ? this.conversationPrimaryPerson(conversation) : null;
  }

  conversationSubtitle(conversation: Conversation): string {
    if (this.privateChats?.isProtected(conversation.id)) return 'Chat protegido';
    const messages = this.messagesByConversation()[conversation.id] ?? [];
    const last = messages[messages.length - 1];
    const state = this.isConversationBlocked(conversation.id)
      ? 'Bloqueado'
      : this.isConversationArchived(conversation.id) ? 'Archivado' : '';
    if (!last) {
      const cached = this.launchPreviews()[conversation.id];
      if (cached && this.launchPreviewAt()[conversation.id] === (conversation.lastMessageAt ?? null)) return cached;
      const fallback = this.isGroupConversation(conversation) ? 'Grupo cifrado listo' : 'Cifrado extremo a extremo';
      return state ? `${state} - ${fallback}` : fallback;
    }
    let preview: string;
    if (last.expiresAt && Date.parse(last.expiresAt) <= Date.now()) {
      preview = 'Mensaje caducado';
    } else if (last.deleteAfterRead && !this.isViewOnceOpened(last)) {
      preview = 'Mensaje de una sola vista';
    } else {
      preview = this.preview(last.payload);
    }
    return state ? `${state} - ${preview}` : preview;
  }

  conversationListPresence(conversation: Conversation): string {
    if (this.privateChats?.isProtected(conversation.id)) return '';
    const presence = this.presenceLabel(conversation);
    const normalize = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
    const preview = normalize(this.conversationSubtitle(conversation));
    const status = normalize(presence);
    return status && preview !== status && !preview.endsWith(` - ${status}`) ? presence : '';
  }

  preview(payload: ChatPayload): string {
    if (this.isViewOnceOpenedPayload(payload)) {
      return 'Mensaje de una vez abierto';
    }
    if (payload.type === 'system') {
      return payload.text || payload.title || 'Evento de sistema';
    }
    if (this.isCallLog(payload)) {
      return payload.title || (payload.event === 'missed-call' ? 'Llamada perdida' : 'Llamada finalizada');
    }
    if (payload.type === 'reaction') {
      return `Reaccion ${payload.emoji ?? ''}`.trim();
    }
    const file = this.asFile(payload);
    if (file) {
      const caption = typeof file.text === 'string' && file.text.trim() ? file.text.trim() : '';
      const label = file.voiceNote ? 'Nota de voz' : this.fileName(file);
      return caption ? `${label}: ${caption}` : label;
    }
    return payload.text || payload.title || 'Mensaje cifrado';
  }

  isCallLog(payload: ChatPayload): boolean {
    return payload.type === 'call_log'
      || payload.type === 'system-call'
      || (payload.type === 'system' && ['missed-call', 'call-ended'].includes(String(payload.event || '')));
  }

  callLogTitle(payload: ChatPayload): string {
    if (payload.type === 'system-call') {
      return payload.title || (payload['status'] === 'missed' ? 'Llamada grupal perdida' : 'Llamada grupal finalizada');
    }
    const missed = payload.event === 'missed-call' || payload['status'] === 'missed';
    const rejected = payload.event === 'call-rejected' || payload['status'] === 'rejected';
    const failed = payload.event === 'call-failed' || payload['status'] === 'failed';
    return payload.title || (rejected ? 'Llamada rechazada' : failed ? 'Llamada fallida' : missed ? 'Llamada perdida' : 'Llamada finalizada');
  }

  callLogText(payload: ChatPayload): string {
    if (payload.type === 'system-call') {
      return payload.text || (payload['status'] === 'missed' ? 'Nadie se unio' : 'Registro grupal cifrado');
    }
    const missed = payload.event === 'missed-call' || payload['status'] === 'missed';
    const rejected = payload.event === 'call-rejected' || payload['status'] === 'rejected';
    const failed = payload.event === 'call-failed' || payload['status'] === 'failed';
    return payload.text || (rejected ? 'Rechazada' : failed ? 'No se pudo conectar' : missed ? 'No hubo respuesta' : 'Registro de llamada cifrado');
  }

  reactionGroups(message: ChatMessageVm): { emoji: string; count: number }[] {
    const groups = new Map<string, number>();
    for (const reaction of message.payload.reactions ?? []) {
      if (reaction.emoji) {
        groups.set(reaction.emoji, (groups.get(reaction.emoji) ?? 0) + 1);
      }
    }
    return [...groups.entries()].map(([emoji, count]) => ({ emoji, count })).slice(0, 4);
  }

  reactionSummary(message: ChatMessageVm): string {
    return (message.payload.reactions ?? [])
      .map((reaction) => `${reaction.displayName || reaction.alias || 'Alguien'} ${reaction.emoji}`.trim())
      .filter(Boolean)
      .join(', ');
  }

  avatarLabel(conversation: Conversation): string {
    const title = this.conversationTitle(conversation);
    return title.split(/\s|,|-/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase()).join('') || 'N';
  }

  chatFolderConversations(folder: ChatFolderFilter): Conversation[] {
    const conversations = this.orderedConversationIndex();
    return conversations
      .filter((conversation) => {
        const archived = this.isArchivedConversationRecord(conversation);
        if (folder === 'archived') {
          return archived;
        }
        if (archived) {
          return false;
        }
        if (folder === 'pinned') {
          return this.isPinnedConversationRecord(conversation);
        }
        if (folder === 'unread') {
          return this.hasUnreadConversation(conversation);
        }
        return true;
      });
  }

  hasUnreadConversation(conversation: Conversation | null | undefined): boolean {
    return Boolean(conversation?.id && (conversation.inboxState?.markedUnread
      || this.messagesByConversation()[conversation.id]?.some(message => this.isUnreadMessage(message))));
  }

  async setConversationUnread(conversationId: string, unread: boolean): Promise<void> {
    await this.updateConversationInbox(conversationId, unread ? 'unread' : 'read');
  }

  async clearConversationUnreadReminder(conversationId: string): Promise<void> {
    await this.updateConversationInbox(conversationId, 'opened');
  }

  private async updateConversationInbox(conversationId: string, action: 'read' | 'unread' | 'opened'): Promise<void> {
    const conversation = this.conversations().find(item => item.id === conversationId);
    if (!conversation || (action === 'opened' && !conversation.inboxState?.markedUnread)) return;
    this.assertPrivateChatUnlocked(conversationId);
    const owner = this.captureSendContext();
    const expectedRevision = conversation.inboxState?.revision ?? 0;
    try {
      const route = '/conversations/' + encodeURIComponent(conversationId) + '/inbox-state';
      const state = await firstValueFrom(this.api.put<ConversationInboxState & { read?: unknown }>(route, { action, expectedRevision })
        .pipe(timeout(this.chatReadTimeoutMs())));
      if (!this.isSendContextCurrent(owner)) return;
      this.applyConversationInboxState(conversationId, state);
      if (action === 'read') await this.reconcileInboxRead(conversationId, state.read);
    } catch (error) {
      if (!this.isSendContextCurrent(owner)) return;
      if (error instanceof HttpErrorResponse && error.status === 409) {
        this.applyConversationInboxState(conversationId, error.error);
        void this.refreshAccountReadState(conversationId).catch(() => undefined);
        throw new Error('El estado del chat cambió en otro dispositivo. Vuelve a elegir la opción.');
      }
      if (error instanceof HttpErrorResponse && error.status === 404) {
        throw new Error('No se pudo actualizar el estado de este chat. Comprueba que la API esté actualizada.');
      }
      throw error;
    }
  }

  private applyConversationInboxEvent(payload: unknown): void {
    const value = payload as { userId?: string; conversationId?: string; state?: unknown; markedRead?: boolean; read?: unknown } | null;
    const userId = this.auth.session()?.user.id;
    if (!userId || value?.userId !== userId || typeof value.conversationId !== 'string'
      || !value.conversationId || !this.validConversationInboxState(value.state)) return;
    this.applyConversationInboxState(value.conversationId, value.state);
    // Reminder revisions can overtake a read in transit. The reminder must
    // never roll back, but evidence for an exact read remains valid.
    if (value.markedRead === true) void this.reconcileInboxRead(value.conversationId, value.read);
  }

  private async reconcileInboxRead(conversationId: string, read: unknown): Promise<void> {
    const evidence = read as { at?: string; messageIds?: unknown } | null;
    const session = this.auth.session();
    if (session && Array.isArray(evidence?.messageIds) && typeof evidence.at === 'string' && Number.isFinite(Date.parse(evidence.at))) {
      const at = evidence.at;
      this.recordAccountReadState(evidence.messageIds.slice(0, 256)
        .filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 64)
        .map(messageId => ({ messageId, conversationId, userId: session.user.id, deviceId: session.device.id, at, opened: false })));
    }
    // Older hosts and large conversations still reconcile any remaining
    // locally unread IDs. Never infer a read from a wall-clock cutoff.
    await this.refreshAccountReadState(conversationId).catch(() => undefined);
  }

  private applyConversationInboxState(conversationId: string, state: unknown): boolean {
    if (!this.validConversationInboxState(state)) return false;
    const conversation = this.conversations().find(item => item.id === conversationId);
    if (!conversation) {
      // A linked device can mark a newly created chat read before its row
      // arrives here. Preserve the newest revision, including false.
      const userId = this.auth.session()?.user.id;
      if (!userId) return false;
      const key = JSON.stringify([userId, conversationId]);
      const pending = this.pendingInboxStates ??= new Map<string, ConversationInboxState>();
      if (state.revision <= (pending.get(key)?.revision ?? -1)) return false;
      pending.set(key, { markedUnread: state.markedUnread, revision: state.revision });
      if (pending.size > 256) pending.delete(pending.keys().next().value!);
      return true;
    }
    if (state.revision <= (conversation.inboxState?.revision ?? -1)) return false;
    const next = { ...conversation, inboxState: { markedUnread: state.markedUnread, revision: state.revision } };
    this.conversations.update(items => items.map(item => item.id === conversationId ? next : item));
    const accountKey = this.localAccountKey();
    if (accountKey) void this.history.putConversations(accountKey, [next]).catch(() => undefined);
    return true;
  }

  private validConversationInboxState(value: unknown): value is ConversationInboxState {
    const state = value as Partial<ConversationInboxState> | null | undefined;
    return typeof state?.markedUnread === 'boolean' && typeof state.revision === 'number'
      && Number.isSafeInteger(state.revision) && state.revision >= 0;
  }

  isUnreadMessage(message: ChatMessageVm): boolean {
    return !message.decryptError && this.needsAccountReadEvidence(message);
  }

  private needsAccountReadEvidence(message: ChatMessageVm): boolean {
    const userId = this.auth.session()?.user.id;
    return Boolean(userId && !message.mine && !this.isExpiredMessage(message)
      && !(message.deleteAfterRead && this.isViewOnceOpened(message))
      && !message.receipts?.some(receipt => receipt.userId === userId && receipt.readAt));
  }

  isConversationArchived(conversationId: string | null | undefined): boolean {
    if (!conversationId) {
      return false;
    }
    const conversation = this.conversations().find((item) => item.id === conversationId);
    return Boolean(conversation && this.isArchivedConversationRecord(conversation))
      || this.readConversationFlag('archived').has(conversationId);
  }

  async setConversationArchived(conversation: Conversation, archived: boolean): Promise<void> {
    this.writeConversationFlag('archived', conversation.id, archived);
    await this.updateConversationLocalState(conversation, {
      archivedAt: archived ? new Date().toISOString() : null,
      isArchived: archived,
    });
  }

  isConversationPinned(conversationId: string | null | undefined): boolean {
    if (!conversationId) {
      return false;
    }
    const conversation = this.conversations().find((item) => item.id === conversationId);
    return Boolean(conversation && this.isPinnedConversationRecord(conversation))
      || this.readConversationFlag('pinned').has(conversationId);
  }

  async setConversationPinned(conversation: Conversation, pinned: boolean): Promise<void> {
    this.writeConversationFlag('pinned', conversation.id, pinned);
    await this.updateConversationLocalState(conversation, {
      pinnedAt: pinned ? new Date().toISOString() : null,
      isPinned: pinned,
    });
  }

  isConversationMuted(conversationId: string | null | undefined): boolean {
    if (!conversationId) {
      return false;
    }
    const conversation = this.conversations().find((item) => item.id === conversationId);
    return Boolean(conversation && this.isMutedConversationRecord(conversation))
      || this.readConversationFlag('muted').has(conversationId);
  }

  async setConversationMuted(conversation: Conversation, muted: boolean): Promise<void> {
    this.writeConversationFlag('muted', conversation.id, muted);
    await this.updateConversationLocalState(conversation, {
      mutedAt: muted ? new Date().toISOString() : null,
      isMuted: muted,
    });
  }

  isConversationBlocked(conversationId: string | null | undefined): boolean {
    if (!conversationId) {
      return false;
    }
    const conversation = this.conversations().find(item => item.id === conversationId);
    const self = this.auth.session()?.user.id;
    const peer = conversation && !this.isGroupConversation(conversation)
      ? conversation.participants.find(person => person.userId !== self && !person.removedAt)?.userId : null;
    if (peer && this.contactBlocks) {
      if (this.contactBlocks.isBlocked(peer)) return true;
      // A complete account snapshot, including an empty list, supersedes old
      // device-only direct-chat flags left by earlier releases.
      if (this.contactBlocks.hasAccountSnapshot()) return false;
    }
    return Boolean(conversation?.blockedAt) || this.readConversationFlag('blocked').has(conversationId);
  }

  async setConversationBlocked(conversation: Conversation, blocked: boolean): Promise<void> {
    if (!this.isGroupConversation(conversation)) {
      const scope = this.captureSendContext();
      const peer = conversation.participants.find(person => person.userId !== scope.userId && !person.removedAt)?.userId;
      if (!peer) throw new Error('No se encontró el contacto de este chat.');
      await this.contactBlocks.setBlocked(peer, blocked);
      this.assertSendContext(scope);
      // Retire old device-only flags only after the server confirms this edit.
      // New direct blocks belong to the account and follow it to other devices.
      const related = this.conversations().filter(item => !this.isGroupConversation(item) &&
        item.participants.some(person => person.userId === peer && !person.removedAt));
      for (const item of related) {
        this.assertSendContext(scope);
        this.writeConversationFlag('blocked', item.id, false);
        await this.updateConversationLocalState(item, { blockedAt: null });
      }
      return;
    }
    this.writeConversationFlag('blocked', conversation.id, blocked);
    await this.updateConversationLocalState(conversation, {
      blockedAt: blocked ? new Date().toISOString() : null,
    });
  }

  isGroup(conversation: Conversation | null | undefined): boolean {
    return this.isGroupConversation(conversation);
  }

  isGroupAdmin(conversation: Conversation | null | undefined, userId = this.auth.session()?.user.id): boolean {
    if (!conversation || !userId) {
      return false;
    }
    if (!this.isGroupConversation(conversation)) {
      return true;
    }
    return this.normalizedGroupAdmins(conversation).includes(userId);
  }

  participantProfile(userId: string | null | undefined): LocalProfile | null {
    if (!userId) {
      return null;
    }
    if (userId === this.auth.session()?.user.id) {
      return this.normalizeProfile(this.auth.session()?.user);
    }
    return this.profileForUser(userId) ?? this.normalizeProfile(this.contacts().find((contact) => contact.userId === userId));
  }

  participantDisplayName(userId: string | null | undefined, fallback?: ProfileSource | null): string {
    const current = this.auth.session()?.user;
    const profile = this.participantProfile(userId) ?? this.normalizeProfile(fallback);
    const name = this.displayProfileName(profile) || this.firstText(fallback?.displayName, fallback?.phone, fallback?.alias) || 'Contacto';
    if (userId && current?.id === userId) {
      const ownName = this.displayProfileName(this.normalizeProfile(current));
      return ownName ? `${ownName} (Tu)` : 'Tu';
    }
    return name;
  }

  participantPhoto(userId: string | null | undefined, fallback?: ProfileSource | null): string {
    const profile = this.participantProfile(userId);
    // An explicit removal/visibility restriction must not revive an older
    // photo still present in a conversation participant snapshot.
    if (profile?.profilePhotoDataUrl !== undefined) return profile.profilePhotoDataUrl || '';
    return this.normalizeProfile(fallback)?.profilePhotoDataUrl || '';
  }

  participantAlias(userId: string | null | undefined, fallback?: ProfileSource | null): string {
    const alias = this.participantProfile(userId)?.alias || this.normalizeProfile(fallback)?.alias || '';
    return alias ? `@${alias}` : '';
  }

  participantPrivacyPolicy(userId: string | null | undefined, conversation?: Conversation | null) {
    if (!userId) {
      return null;
    }
    const source = conversation ?? this.selectedConversation() ?? this.conversations().find((item) =>
      item.participants.some((participant) => participant.userId === userId && !participant.removedAt));
    return source?.participants.find((participant) => participant.userId === userId)?.privacyPolicy ?? null;
  }

  canEditGroup(conversation: Conversation | null | undefined): boolean {
    if (!conversation || !this.isGroupConversation(conversation) || !this.isCurrentUserActiveInConversation(conversation)) {
      return false;
    }
    return this.normalizedGroupSettings(conversation.settings).editInfo === 'all' || this.isGroupAdmin(conversation);
  }

  canSendToConversation(conversation: Conversation | null | undefined): boolean {
    if (!conversation || !this.isGroupConversation(conversation)) {
      return true;
    }
    return this.isCurrentUserActiveInConversation(conversation) && (this.normalizedGroupSettings(conversation.settings).sendMessages === 'all' || this.isGroupAdmin(conversation));
  }

  canAddGroupMembers(conversation: Conversation | null | undefined): boolean {
    if (!conversation || !this.isGroupConversation(conversation) || !this.isCurrentUserActiveInConversation(conversation)) {
      return false;
    }
    return this.normalizedGroupSettings(conversation.settings).addMembers === 'all' || this.isGroupAdmin(conversation);
  }

  supportsGroupManagement(conversation: Conversation | null | undefined): boolean {
    return this.isGroupConversation(conversation) && (conversation?.groupManagementVersion ?? 0) >= 1;
  }

  async updateGroupInfo(conversation: Conversation, patch: { groupName?: string; groupAvatar?: string | null }): Promise<void> {
    if (!this.canEditGroup(conversation)) {
      throw new Error('No tienes permisos para editar este grupo.');
    }
    const next = {
      ...conversation,
      groupName: this.firstText(patch.groupName, conversation.groupName, conversation.title),
      title: this.firstText(patch.groupName, conversation.title, conversation.groupName),
      groupAvatar: patch.groupAvatar !== undefined ? patch.groupAvatar : conversation.groupAvatar ?? null,
      updatedAt: new Date().toISOString(),
    };
    await this.persistGroupConversation(next, {
      groupName: next.groupName,
      groupAvatar: next.groupAvatar,
      title: next.title,
    });
  }

  async updateGroupSettings(conversation: Conversation, settings: GroupSettings): Promise<void> {
    if (!this.isGroupAdmin(conversation)) {
      throw new Error('Solo los admins pueden cambiar la configuracion del grupo.');
    }
    const next = {
      ...conversation,
      settings: this.normalizedGroupSettings(settings),
      updatedAt: new Date().toISOString(),
    };
    await this.persistGroupConversation(next, { settings: next.settings });
  }

  async setGroupParticipantAdmin(conversation: Conversation, userId: string, admin: boolean): Promise<void> {
    if (!this.isGroupAdmin(conversation) || !userId) {
      throw new Error('Solo los admins pueden asignar moderadores.');
    }
    const scope = this.captureSendContext();
    const path = `/conversations/${encodeURIComponent(conversation.id)}`;
    const current = this.supportsGroupManagement(conversation) ? conversation : this.mergeGroupConversationConfirmation(
      conversation, await firstValueFrom(this.api.get<Conversation>(path)));
    this.assertSendContext(scope);
    if (!this.isGroupAdmin(current)) throw new Error('Solo los admins pueden asignar moderadores.');
    const target = current.participants.find(participant => participant.userId === userId && !participant.removedAt);
    if (!target || userId === scope.userId || String(target.role).toLowerCase() === 'owner') return;
    let confirmed: Conversation;
    if (this.supportsGroupManagement(current)) {
      confirmed = await firstValueFrom(this.api.put<Conversation>(`${path}/roles/participant`, { participantUserId: userId, admin }));
    } else {
      // Servers predating single-member role changes require the full list.
      const adminUserIds = new Set(this.normalizedGroupAdmins(current));
      if (admin) adminUserIds.add(userId);
      else adminUserIds.delete(userId);
      confirmed = await firstValueFrom(this.api.put<Conversation>(`${path}/roles`, { adminUserIds: [...adminUserIds] }));
    }
    this.assertSendContext(scope);
    await this.setGroupConversationLocal(this.mergeGroupConversationConfirmation(conversation, confirmed));
  }

  async addGroupParticipants(conversation: Conversation, userIds: string[], shareHistory = false): Promise<'added' | 'shared' | 'history-unavailable'> {
    if (!this.canAddGroupMembers(conversation)) {
      throw new Error('No tienes permisos para agregar participantes.');
    }
    const scope = this.captureSendContext();
    const activeIds = new Set(conversation.participants.filter(participant => !participant.removedAt).map(participant => participant.userId));
    const normalizedIds = [...new Set(userIds.map(userId => userId.trim()).filter(Boolean))]
      .filter(userId => userId !== scope.userId && !activeIds.has(userId));
    if (!normalizedIds.length) {
      return 'added';
    }
    const confirmed = await firstValueFrom(this.api.post<Conversation>(`/conversations/${encodeURIComponent(conversation.id)}/participants`, {
      participantUserIds: normalizedIds,
    }));
    // Only confirmed membership may enter a recipient list. A stale account or a
    // rejected admission must never change the current account's local chat.
    this.assertSendContext(scope);
    const updated = this.mergeGroupConversationConfirmation(conversation, confirmed);
    await this.setGroupConversationLocal(updated);
    if (!shareHistory) return 'added';
    const member = updated.participants.find(participant => participant.userId === normalizedIds[0] && !participant.removedAt);
    if (!this.supportsGroupManagement(updated) || normalizedIds.length !== 1 || !member || !this.isGroupAdmin(updated)) return 'history-unavailable';
    try {
      const joined = Date.parse(member.joinedAt);
      const source = this.groupHistoryCandidates(updated.id, scope.userId, joined);
      if (!source.length) return 'history-unavailable';
      const address = CHAT_PAYLOAD_TEXT_ENCODER.encode(`${updated.id}\u001f${member.userId}\u001f${joined}`);
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', address));
      const clientMessageId = 'group-history:' + Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
      this.assertSendContext(scope);
      this.assertPrivateChatUnlocked(updated.id);
      const currentIds = this.groupHistoryCandidates(updated.id, scope.userId, joined).map(message => message.id);
      if (!source.every(message => currentIds.includes(message.id))) return 'history-unavailable';
      const dates = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' });
      const text = source.map(message => {
        const excerpt = message.payload.text!.trim();
        return `${dates.format(new Date(message.at))}\n${excerpt.length > 500 ? excerpt.slice(0, 500) + '…' : excerpt}`;
      }).join('\n\n');
      const sent = await this.sendPayload(updated, { type: 'text', text, groupHistorySummary: true, forwardingAllowed: false },
        'Text', null, { clientMessageId, groupHistory: { recipientUserId: member.userId, sourceMessageIds: source.map(message => message.id) } });
      return sent ? 'shared' : 'history-unavailable';
    } catch {
      // Admission has already been committed even if the optional send failed.
      return 'history-unavailable';
    }
  }

  private groupHistoryCandidates(conversationId: string, userId: string, joined: number): ChatMessageVm[] {
    const cutoff = joined - 7 * 24 * 60 * 60 * 1000;
    return (this.messagesByConversation()[conversationId] ?? []).filter(message => {
      const at = Date.parse(message.at);
      return message.mine && message.senderUserId === userId && at >= cutoff && at < joined
        && !message.decryptError && message.status !== 'sending' && !message.expiresAt && !message.deleteAfterRead
        && message.payload?.type === 'text' && typeof message.payload.text === 'string' && !!message.payload.text.trim()
        && !message.payload.forwardedFrom && !message.payload.groupHistorySummary && !message.payload.replyTo;
    }).slice(-10);
  }

  async removeGroupParticipant(conversation: Conversation, userId: string): Promise<void> {
    if (!this.supportsGroupManagement(conversation)) throw new Error('La gestión de miembros requiere actualizar el servidor.');
    const scope = this.captureSendContext();
    const confirmed = await firstValueFrom(this.api.delete<Conversation>(`/conversations/${encodeURIComponent(conversation.id)}/participants/${encodeURIComponent(userId)}`));
    this.assertSendContext(scope);
    await this.setGroupConversationLocal(this.mergeGroupConversationConfirmation(conversation, confirmed));
  }

  async leaveGroupConversation(conversation: Conversation): Promise<void> {
    if (!this.isGroupConversation(conversation)) {
      throw new Error('Solo puedes salir de chats grupales.');
    }
    const scope = this.captureSendContext();
    if (!conversation.id.startsWith('local-group-')) {
      await firstValueFrom(this.api.post<Conversation>(`/conversations/${encodeURIComponent(conversation.id)}/leave`, {}));
    }
    this.assertSendContext(scope);
    await this.removeConversationLocally(conversation.id);
  }

  private applyImportedChatHistory(event: ImportedChatHistory): void {
    const session = this.auth.session();
    if (session?.user.id !== event.userId || session.device.id !== event.deviceId) return;
    const knownConversations = new Set(this.conversations().map(conversation => conversation.id));
    let needsConversationIndex = false;
    for (const message of event.messages) {
      if (this.discardHistoryEnvelope(message) || message.deleteAfterRead || message.decryptError) continue;
      const payload = validatedCallSummary(message.clientMessageId, this.stripMessagePadding(message.payload), message.conversationId);
      if (!payload) continue;
      this.upsertMessage({ ...message, payload }, { persist: false });
      needsConversationIndex ||= !knownConversations.has(message.conversationId);
    }
    if (needsConversationIndex) void this.resumeSoftSync().catch(() => undefined);
    this.reconcileHistoryReadability();
  }

  // Sibling devices can receive a read event or a commit hint before the
  // encrypted packet. Give real-time delivery a head start, then repair just
  // the missing IDs without changing the continuous scan's cursor.
  private queueLinkedMessages(conversationId: string, ids: string[]): void {
    if (!this.linkedMessageHints || !conversationId || conversationId.length > 64
        || !this.auth.session() || this.privateChats?.appLock?.isContentLocked?.()
        || this.privateChats?.isLocked?.(conversationId)) return;
    const revision = this.historyGeneration(conversationId);
    for (const id of ids) {
      if (!id || id.length > 64 || id !== id.trim() || this.removedHistoryMessageIds?.has(id) || this.recentLiveMessageIds?.has(id)) continue;
      if (this.linkedMessageHints.size >= 500) {
        this.networkRecovery?.wake();
        break;
      }
      const previous = this.linkedMessageHints.get(id);
      if (previous?.conversationId !== conversationId || previous.revision !== revision) {
        this.linkedMessageHints.set(id, { conversationId, revision });
      }
    }
    this.scheduleLinkedMessages();
  }

  private scheduleLinkedMessages(): void {
    if (!this.linkedMessageHints?.size || this.linkedHintRunning || navigator.onLine === false
        || this.privateChats?.appLock?.isContentLocked?.()) return;
    const earliest = Math.min(...Array.from(this.linkedMessageHints.values(), hint => hint.retryAt ?? 0));
    const delay = Math.max(350, earliest - Date.now());
    if (this.linkedHintTimer !== undefined) {
      // A new live message must not wait behind a delayed retry.
      if (this.linkedHintDue <= Date.now() + delay) return;
      window.clearTimeout(this.linkedHintTimer);
    }
    this.linkedHintDue = Date.now() + delay;
    const context = this.captureSendContext();
    const generation = this.messageLoadGeneration;
    const current = () => generation === this.messageLoadGeneration && this.isSendContextCurrent(context);
    this.linkedHintTimer = window.setTimeout(() => {
      this.linkedHintTimer = undefined;
      if (!current() || navigator.onLine === false || this.privateChats?.appLock?.isContentLocked?.()) return;
      this.linkedHintRunning = true;
      void this.recoverLinkedMessages(context, current).catch(() => {
        if (current()) this.networkRecovery?.wake();
      }).finally(() => {
        if (!current()) return;
        this.linkedHintRunning = false;
        this.scheduleLinkedMessages();
      });
    }, delay);
  }

  private async recoverLinkedMessages(context: ChatSendContext, current: () => boolean): Promise<void> {
    const gaps = new Map<string, string>();
    const retries = new Map<string, { revision: number; attempts: number }>();
    const timeline = this.messagesByConversation();
    const now = Date.now();
    for (const [id, hint] of this.linkedMessageHints) {
      if ((hint.retryAt ?? 0) > now) continue;
      this.linkedMessageHints.delete(id);
      if (this.historyGeneration(hint.conversationId) !== hint.revision || this.removedHistoryMessageIds.has(id)
          || this.privateChats?.isLocked?.(hint.conversationId) || this.recoveredControlIds?.has(id)) continue;
      const row = timeline[hint.conversationId]?.find(message => message.id === id);
      if (row && (!row.decryptError || row.deleteAfterRead || this.isExpiredMessage(row))) continue;
      gaps.set(id, hint.conversationId);
      retries.set(id, { revision: hint.revision, attempts: hint.attempts ?? 0 });
      if (gaps.size === 100) break;
    }
    if (!gaps.size || this.privateChats?.appLock?.isContentLocked?.()) return;
    // A live hint can outrun a read replica or a connection can drop after
    // the continuous cursor has passed this ID. Retain only the missing IDs,
    // never the payload, and never extend a retry across a clear or logout.
    const retryMissing = (received: Set<string>, rateLimited = false) => {
      if (!current() || this.privateChats?.appLock?.isContentLocked?.()) return;
      for (const [id, conversationId] of gaps) {
        const { revision, attempts } = retries.get(id)!;
        if (received.has(id) || attempts >= 3 || revision !== this.historyGeneration(conversationId)
            || this.removedHistoryMessageIds.has(id) || this.recoveredControlIds.has(id)
            || this.recentLiveMessageIds?.has(id) || this.privateChats?.isLocked?.(conversationId)
            || this.linkedMessageHints.has(id) || this.linkedMessageHints.size >= 500) continue;
        const retryAt = Date.now() + (rateLimited ? 60_000 : 1500 * 2 ** attempts);
        this.linkedMessageHints.set(id, { conversationId, revision, attempts: attempts + 1, retryAt });
      }
    };
    const answered = new Set<string>();
    let envelopes: MessageResponse[];
    try {
      envelopes = await this.fetchHistoryBatch([...gaps.keys()], gaps, context, current, answered);
    } catch (error) {
      if (isRecoverableSyncError(error)) retryMissing(new Set(), (error as { status?: number }).status === 429);
      throw error;
    }
    if (!current()) return;
    retryMissing(answered);
    if (!envelopes.length) return;
    if (envelopes.some(row => !this.conversations().some(chat => chat.id === row.conversationId))) this.networkRecovery?.wake();
  }

  private async fetchHistoryBatch(batch: string[], expected: ReadonlyMap<string, string>, context: ChatSendContext,
      current: () => boolean, answered?: Set<string>): Promise<MessageResponse[]> {
    const requested = new Set(batch);
    const historyGenerations = new Map(this.conversationHistoryGenerations);
    const response = await firstValueFrom(this.api.post<MessageHistoryRecoveryResponse>('/messages/history-recovery', {
      messageIds: batch,
    }).pipe(timeout(this.chatReadTimeoutMs())));
    if (!current() || this.privateChats?.appLock?.isContentLocked?.()) return [];
    if (!Array.isArray(response?.messages) || !Array.isArray(response.deletedMessages)) throw new Error('No se pudo comprobar la respuesta del historial.');
    // A mismatched chat is rejected, not a temporarily absent ID.
    if (answered) for (const row of response.messages) answered.add(row.id);
    const eligible = (id: string, conversationId: string) => requested.has(id) && expected.get(id) === conversationId
      && this.historyGeneration(conversationId) === (historyGenerations.get(conversationId) ?? 0)
      && !this.privateChats?.isLocked?.(conversationId);
    for (const deleted of response.deletedMessages) {
      const tombstone = deleted as { messageId?: unknown; conversationId?: unknown } | null;
      if (typeof tombstone?.messageId === 'string') answered?.add(tombstone.messageId);
      if (typeof tombstone?.messageId === 'string' && typeof tombstone.conversationId === 'string'
          && eligible(tombstone.messageId, tombstone.conversationId)) this.applyMessageDeleted(deleted);
    }
    const envelopes = response.messages.filter(message => eligible(message.id, message.conversationId)
      && !this.removedHistoryMessageIds?.has(message.id));
    await this.ingestMessageBatch(envelopes, false, context, historyGenerations);
    return envelopes;
  }

  private async ingestMessage(message: MessageResponse, markDelivered: boolean, historyGeneration = this.historyGeneration(message.conversationId)): Promise<boolean> {
    if (this.discardHistoryEnvelope(message, historyGeneration)) return true;
    const current = this.auth.session();
    if (!current) {
      return false;
    }
    const ingestContext: ChatSendContext = { userId: current.user.id, deviceId: current.device.id, generation: this.auth.sessionGeneration?.() };
    const recipients = this.ownRecipientCandidates(message.recipients, current.user.id, current.device.id);
    if (!recipients.length) return false;
    const recipient = recipients[0];
    if (message.clientMessageId?.startsWith('call-summary:') &&
        (message.encryptedPolicy?.startsWith('system:') || recipient?.header?.startsWith('system:'))) return false;
    let payload: ChatPayload;
    let decryptError = false;
    if (message.encryptedPolicy?.startsWith('system:') || recipient?.header?.startsWith('system:')) {
      payload = this.decodeSystemPayload(recipient?.ciphertext);
    } else if (recipients.some((item) => item.ciphertext)) {
      const decrypted = await this.decryptOwnRecipientPayload(
        current.user.id,
        current.user.alias,
        current.device.id,
        recipients,
        message,
      );
      if (decrypted) {
        payload = decrypted;
      } else {
        const cached = await this.cachedReadableMessage(message);
        if (cached?.payload && !cached.decryptError) {
          payload = cached.payload;
        } else {
          decryptError = true;
          payload = { type: 'system', title: 'Historial protegido', text: 'Este mensaje aún no se pudo abrir con las llaves disponibles.' };
        }
      }
    } else {
      // A receipt-only envelope must not shadow a later archive import.
      decryptError = true;
      payload = { type: 'system', title: 'Historial protegido' };
    }
    if (!this.isSendContextCurrent(ingestContext)) return false;
    if (this.discardHistoryEnvelope(message, historyGeneration)) return true;
    if (decryptError) {
      if (this.recoveredControlIds?.has(message.id)) return true;
      const firstFailure = !this.pendingHistoryEnvelopes.has(message.id);
      this.pendingHistoryEnvelopes.set(message.id, message);
      if (!message.deleteAfterRead) this.accountArchive?.requestMissingCopy(current.user.id, current.device.id, message.id);
      if (firstFailure && recipients.some(item => item.deviceId === current.device.id && this.ratchet?.isEnvelope(item.header))) {
        this.scheduleDeviceRetry(message.id, ingestContext);
      }
      void Promise.resolve(this.deviceHistory.requestHistory({ userId: current.user.id, deviceId: current.device.id,
        message, reason: 'undecryptable-ciphertext' })).catch(() => undefined);
    } else {
      this.pendingHistoryEnvelopes.delete(message.id);
    }
    payload = this.stripMessagePadding(payload);
    if (!decryptError) {
      const validated = validatedCallSummary(message.clientMessageId, payload, message.conversationId);
      if (!validated) return false;
      payload = validated;
      if (markDelivered && this.recentLiveMessageIds) {
        this.recentLiveMessageIds.add(message.id);
        if (this.recentLiveMessageIds.size > 512) this.recentLiveMessageIds.delete(this.recentLiveMessageIds.values().next().value!);
        this.linkedMessageHints?.delete(message.id);
      }
    }

    let vm: ChatMessageVm = {
      id: message.id,
      clientMessageId: message.clientMessageId,
      conversationId: message.conversationId,
      mine: message.senderUserId === current.user.id,
      senderUserId: message.senderUserId,
      senderDeviceId: message.senderDeviceId,
      at: message.serverReceivedAt,
      payload,
      receipts: message.receipts,
      expiresAt: message.expiresAt,
      deleteAfterRead: message.deleteAfterRead,
      decryptError,
    };
    if(vm.deleteAfterRead&&!vm.mine&&this.onceOpens){
      const consumed=await this.onceOpens.consumed(vm.id,vm.conversationId);
      if(!this.isSendContextCurrent(ingestContext))return false;
      if(consumed)vm=this.viewOnceTombstone(vm,consumed.openedAt,{deletedByUserId:current.user.id,deviceId:current.device.id});
    }
    if (vm.mine) {
      vm = this.withLocalReadReceipt(vm, current.user.id, current.device.id, message.serverReceivedAt);
      this.readReceiptSentIds.add(vm.id);
    }
    const openedByRecipient = this.viewOnceOpenedReceipt(message, current.user.id);
    if (openedByRecipient && !this.isViewOnceOpened(vm)) {
      vm = this.viewOnceTombstone(vm, openedByRecipient.deletedAt!, {
        deletedByUserId: openedByRecipient.userId,
        deviceId: openedByRecipient.deviceId,
      });
    }
    // A protected control packet was temporarily shown as a message. Once
    // authenticated, it updates its target and must no longer occupy a row.
    // Keep the ratchet delivery so future replays can still apply the action.
    if ((payload.type === 'reaction' || payload.type === 'edit' || payload.type === 'delete')
        && this.messagesByConversation()[message.conversationId]?.some(row => row.id === message.id && row.decryptError)) {
      const keys = await this.localAccountKeys();
      if (!this.isSendContextCurrent(ingestContext)) return false;
      if (this.discardHistoryEnvelope(message, historyGeneration)) return true;
      await Promise.all(keys.map(key => this.history.removeProtectedPlaceholder(key, message.conversationId, message.id)));
      if (!this.isSendContextCurrent(ingestContext)) return false;
      if (this.discardHistoryEnvelope(message, historyGeneration)) return true;
      this.recoveredControlIds.add(message.id);
      this.pendingHistoryEnvelopes.delete(message.id);
      this.clearMessageExpiryTimer(message.conversationId, message.id);
      this.messagesByConversation.update(state => ({
        ...state, [message.conversationId]: (state[message.conversationId] ?? []).filter(row => row.id !== message.id || !row.decryptError),
      }));
    }
    const acknowledgeLive = markDelivered && !decryptError && !this.isViewOnceOpened(vm)
      && this.needsDeviceReceipt(message, ingestContext);
    if (payload.type === 'reaction') {
      this.applyReactionPayload(
        payload,
        message.conversationId,
        message.id,
        message.serverReceivedAt,
        message.senderUserId,
        message.senderDeviceId,
      );
      this.persistExistingMessage(this.stringPayload(payload, 'targetMessageId'));
      if (acknowledgeLive) {
        void this.sendReceipt(message.id, 'Delivered').catch(() => undefined);
      }
      return !decryptError;
    }
    if (payload.type === 'edit') {
      this.applyEditPayload(payload, message.conversationId, message.senderUserId);
      this.persistExistingMessage(this.stringPayload(payload, 'targetMessageId'));
      if (acknowledgeLive) {
        void this.sendReceipt(message.id, 'Delivered').catch(() => undefined);
      }
      return !decryptError;
    }
    if (payload.type === 'delete') {
      const targetMessageId = this.stringPayload(payload, 'targetMessageId');
      if (this.canControlMessage(targetMessageId, message.conversationId, message.senderUserId)) {
        this.applyMessageDeleted({
          messageId: targetMessageId,
          conversationId: message.conversationId,
        });
        this.removeLocalMessage(message.conversationId, targetMessageId);
      }
      if (acknowledgeLive) {
        void this.sendReceipt(message.id, 'Delivered').catch(() => undefined);
      }
      return !decryptError;
    }
    this.upsertMessage(vm);
    if (acknowledgeLive) {
      void this.sendReceipt(message.id, 'Delivered').catch(() => undefined);
    }
    return !decryptError;
  }

  // A directory timeout, simultaneous tab commit or out-of-order first
  // packet is not proof that another device must transfer its history.
  private scheduleDeviceRetry(id: string, context: ChatSendContext): void {
    this.pendingDeviceRetries.add(id);
    while (this.pendingDeviceRetries.size > 32) this.pendingDeviceRetries.delete(this.pendingDeviceRetries.values().next().value!);
    if (this.deviceRetryTimer !== undefined) return;
    const generation = this.messageLoadGeneration;
    this.deviceRetryTimer = window.setTimeout(() => {
      this.deviceRetryTimer = undefined;
      const ids = [...this.pendingDeviceRetries];
      this.pendingDeviceRetries.clear();
      if (generation !== this.messageLoadGeneration || !this.isSendContextCurrent(context)
          || this.privateChats?.appLock?.isContentLocked?.()) return;
      const batch = ids.flatMap(key => this.pendingHistoryEnvelopes.get(key) ?? [])
        .filter(row => !this.discardHistoryEnvelope(row))
        .sort((a,b) => Date.parse(a.serverReceivedAt) - Date.parse(b.serverReceivedAt));
      if (batch.length) void this.ingestMessageBatch(batch, false, context).catch(() => {
        if (generation === this.messageLoadGeneration && this.isSendContextCurrent(context)) this.networkRecovery.wake();
      });
    }, 1800);
  }

  private createHistoryRecoveryNetwork(): ForegroundSyncRecovery {
    return new ForegroundSyncRecovery({
      scope: () => {
        const session = this.auth.session();
        return session ? `${this.messageLoadGeneration}:${session.user.id}:${session.device.id}` : '';
      },
      canRun: () => this.historyRecoveryAutomaticAttempts < 3 && document.visibilityState !== 'hidden'
        && this.network.onlineHint() && this.auth.isAuthenticated(),
      sync: async () => {
        this.historyRecoveryAutomaticAttempts++;
        await this.retryRecoveredHistory();
        if (this.localHistoryCheckState() === 'retryable' && this.lastHistoryRecoveryError) throw this.lastHistoryRecoveryError;
      },
      retryDelay: attempt => this.network.retryDelayMs(attempt, 2500, 10_000),
    });
  }

  revisitHistory(conversationId: string): void {
    const session = this.auth.session();
    if (!session || conversationId !== this.selectedConversationId() || !this.network.onlineHint()
      || this.privateChats?.appLock?.isContentLocked?.() || this.privateChats?.isLocked?.(conversationId)) return;
    const ids = this.selectedMessages().filter(row => row.conversationId === conversationId && row.decryptError
      && !row.deleteAfterRead && !this.isExpiredMessage(row) && !this.removedHistoryMessageIds.has(row.id)).map(row => row.id);
    if (!ids.length) return;
    this.accountArchive?.revisitConversation(session.user.id, session.device.id, ids);
    // A missing backup is common on first contact. Re-fetch the original
    // authorized envelopes, including gaps older than the HTTP cursor. This
    // shares live hint deduplication and lets a simultaneous import win.
    this.queueLinkedMessages(conversationId, ids.slice(-50));
  }

  private wakeHistoryRecovery(reconnected = false): void {
    const state = this.localHistoryCheckState();
    if (this.historyRecoveryInFlight || this.privateChats?.appLock?.isContentLocked?.()) return;
    if (state === 'retryable') {
      if (!isRecoverableSyncError(this.lastHistoryRecoveryError)) return;
    } else if (!reconnected || !this.hasUnreadableHistory()) return;
    this.historyRecoveryAutomaticAttempts = 0;
    this.historyRecoveryNetwork.wake();
  }

  /** Recheck known messages using this account's retained keys; never approve a transfer. */
  checkLocalHistory(manualMessageId?: string): Promise<void> {
    const session = this.auth.session();
    const selected = this.selectedConversationId();
    if (session && selected && manualMessageId && !this.privateChats?.appLock?.isContentLocked?.()
        && !this.privateChats?.isLocked?.(selected)) {
      const row = this.messagesByConversation()[selected]?.find(message => message.id === manualMessageId);
      if (row?.decryptError && !row.deleteAfterRead && !this.isExpiredMessage(row) && !this.removedHistoryMessageIds.has(row.id)) {
        this.accountArchive?.requestMissingCopy(session.user.id, session.device.id, row.id, true);
      }
    }
    this.historyRecoveryAutomaticAttempts = 0;
    this.historyRecoveryNetwork?.recovered();
    return this.retryRecoveredHistory();
  }

  private retryRecoveredHistory(): Promise<void> {
    if (!this.auth.session()) return Promise.resolve();
    const context = this.captureSendContext();
    this.historyRecoveryRevision += 1;
    if (this.historyRecoveryInFlight && this.historyRecoveryScope?.userId === context.userId
      && this.historyRecoveryScope.deviceId === context.deviceId) return this.historyRecoveryInFlight;
    this.historyRecoveryScope = context;
    this.localHistoryCheckState.set('checking');
    this.lastHistoryRecoveryError = null;
    const generation = this.messageLoadGeneration;
    const current = () => generation === this.messageLoadGeneration && this.isSendContextCurrent(context);
    const recovery = (async () => {
      let revision: number;
      do {
        revision = this.historyRecoveryRevision;
        try {
          const pending = [...this.pendingHistoryEnvelopes.values()];
          // Recovery concerns known protected messages. A separate bootstrap or
          // selected-page load must not hold approved local keys hostage. Late
          // failed decryptions cannot replace readable rows (upsertMessage).
          await this.ingestMessageBatch(pending, false, context);
          if (!current()) return;
          // After a restart, a protected cache row has no in-memory envelope.
          // Its ciphertext can be older than every recent page we just fetched.
          // Retrieve those exact authorized IDs instead of polling the same page.
          const unresolved = new Map<string, string>();
          for (const message of this.pendingHistoryEnvelopes.values()) {
            if (!this.discardHistoryEnvelope(message)) unresolved.set(message.id, message.conversationId);
          }
          for (const messages of Object.values(this.messagesByConversation())) {
            for (const message of messages) {
              if (message.decryptError && !this.isExpiredMessage(message) && !this.removedHistoryMessageIds?.has(message.id)) {
                // A cache-only placeholder has no envelope to trigger the
                // account archive lookup, and the HTTP response can omit it.
                if (!message.deleteAfterRead && !unresolved.has(message.id)) {
                  this.accountArchive?.requestMissingCopy(context.userId, context.deviceId, message.id);
                }
                unresolved.set(message.id, message.conversationId);
              }
            }
          }
          const unresolvedIds = [...unresolved.keys()];
          for (let index = 0; index < unresolvedIds.length; index += 100) {
            const batch = unresolvedIds.slice(index, index + 100);
            await this.fetchHistoryBatch(batch, unresolved, context, current);
            if (!current()) return;
          }
          const unreadable = this.hasUnreadableHistory();
          if (revision === this.historyRecoveryRevision) {
            this.lastHistoryRecoveryError = null;
            this.historyRecoveryAutomaticAttempts = 0;
            this.historyRecoveryNetwork?.recovered();
            if (!unreadable) this.deviceHistory.markHistoryReadable();
            else this.deviceHistory.markHistoryRecoveryIncomplete();
            // Omitted ciphertext is not proof of a missing key, nor success.
            this.localHistoryCheckState.set(unreadable && this.deviceHistory.state?.() === 'idle' ? 'unavailable' : 'idle');
          }
        } catch (error) {
          if (current() && revision === this.historyRecoveryRevision) {
            this.lastHistoryRecoveryError = error;
            this.localHistoryCheckState.set('retryable');
            this.deviceHistory.markHistoryRecoveryIncomplete({ retryable: true });
            this.historyRecoveryNetwork?.failed(error);
          }
        }
      } while (current() && revision !== this.historyRecoveryRevision);
    })().finally(() => {
      if (this.historyRecoveryInFlight === recovery) {
        this.historyRecoveryInFlight = null;
        this.historyRecoveryScope = null;
      }
    });
    this.historyRecoveryInFlight = recovery;
    return recovery;
  }

  private hasUnreadableHistory(): boolean {
    return [...this.pendingHistoryEnvelopes.values()].some(message => !this.discardHistoryEnvelope(message))
      || Object.values(this.messagesByConversation()).some(messages => messages.some(message =>
        message.decryptError && !this.isExpiredMessage(message) && !this.removedHistoryMessageIds?.has(message.id)));
  }

  private chatReadTimeoutMs(): number {
    return Math.max(CHAT_READ_TIMEOUT_MS, this.network?.readTimeoutMs() ?? 0);
  }

  private reconcileHistoryReadability(): void {
    // Normal HTTP/cache loads can resolve the final placeholder after a reload,
    // without a new transfer event. A network receipt alone proves nothing.
    if (!this.historyRecoveryInFlight && !this.hasUnreadableHistory()) {
      this.deviceHistory?.markHistoryReadable?.();
      this.localHistoryCheckState?.set('idle');
      this.lastHistoryRecoveryError = null;
      this.historyRecoveryNetwork?.recovered();
    }
  }

  private async ingestMessageBatch(messages: MessageResponse[], markDelivered: boolean, context = this.captureSendContext(), historyGenerations: ReadonlyMap<string, number> = new Map(this.conversationHistoryGenerations)): Promise<boolean> {
    let hadDecryptError = false;
    const delivered: MessageResponse[] = [];
    let index = 0;
    for (const message of messages ?? []) {
      if (!this.isSendContextCurrent(context)) return false;
      const generation = historyGenerations.get(message.conversationId) ?? 0;
      const opened = await this.ingestMessage(message, markDelivered, generation);
      if (!this.isSendContextCurrent(context)) return false;
      if (!opened) hadDecryptError = true;
      else if (!markDelivered && !this.discardHistoryEnvelope(message, generation)
        && this.needsDeviceReceipt(message, context)) delivered.push(message);
      if (++index % 8 === 0) {
        await this.yieldToMainThread();
        if (!this.isSendContextCurrent(context)) return false;
      }
    }
    // A receipt is evidence for this device. An unreadable placeholder is
    // retried, including on chat open, and acknowledged only once it opens.
    // Keep slow or unavailable receipt endpoints out of the message path.
    if (delivered.length) void this.ackDelivered(delivered).catch(() => undefined);
    this.reconcileHistoryReadability();
    return !hadDecryptError;
  }

  private historyGeneration(conversationId: string): number {
    return this.conversationHistoryGenerations?.get(conversationId) ?? 0;
  }

  private discardHistoryEnvelope(message: Pick<MessageResponse, 'id' | 'expiresAt' | 'conversationId'>, historyGeneration?: number): boolean {
    if (historyGeneration !== undefined && historyGeneration !== this.historyGeneration(message.conversationId)) {
      this.forgetHistoryMessage(message.id); return true;
    }
    if (!this.removedHistoryMessageIds?.has(message.id)
      && !(message.expiresAt && Date.parse(message.expiresAt) <= Date.now())) return false;
    this.pendingHistoryEnvelopes.delete(message.id);
    return true;
  }

  private forgetHistoryMessage(id: string): void {
    this.pendingHistoryEnvelopes.delete(id);
    this.removedHistoryMessageIds.add(id);
  }

  private forgetConversationHistory(conversationId: string): void {
    void this.ratchet?.forgetConversation(conversationId).catch(() => undefined);
    this.conversationHistoryGenerations.set(conversationId, this.historyGeneration(conversationId) + 1);
    for (const message of this.pendingHistoryEnvelopes.values()) {
      if (message.conversationId === conversationId) this.forgetHistoryMessage(message.id);
    }
    for (const message of this.messagesByConversation()[conversationId] ?? []) this.forgetHistoryMessage(message.id);
  }

  private ownRecipientCandidates(
    recipients: RecipientCipherRequest[],
    userId: string,
    preferredDeviceId: string,
  ): RecipientCipherRequest[] {
    const own = (recipients ?? []).filter((recipient) => recipient.userId === userId);
    return [
      ...own.filter((recipient) => recipient.deviceId === preferredDeviceId),
      ...own.filter((recipient) => recipient.deviceId !== preferredDeviceId),
    ];
  }

  private async decryptOwnRecipientPayload(
    userId: string,
    alias: string,
    deviceId: string,
    recipients: RecipientCipherRequest[],
    message?: MessageResponse,
  ): Promise<ChatPayload | null> {
    if (message && this.ratchet) {
      const transferred = await this.ratchet.transferredPayload(message);
      if (transferred) return transferred;
      const recipient = recipients.find(item => item.deviceId === deviceId && this.ratchet.isEnvelope(item.header));
      if (recipient) {
        const historyGeneration = this.historyGeneration(message.conversationId);
        try { return await this.ratchet.decrypt(message, recipient, () => !this.discardHistoryEnvelope(message, historyGeneration)); }
        catch { return null; } // Never reinterpret a ratchet envelope as legacy ciphertext.
      }
      // A hybrid packet addressed exclusively to another session has no
      // legacy representation. Avoid scanning every old local private key.
      recipients = recipients.filter(item => !this.ratchet.isEnvelope(item.header));
      if (!recipients.length) return null;
    }
    const own = await this.crypto.currentKeyMaterial(alias, deviceId);
    // The habitual device can read its current envelopes immediately. Do not
    // scan every historical key, or depend on that scan, for normal delivery.
    if (own) {
      for (const recipient of recipients) {
        if (!recipient?.ciphertext) continue;
        try { return await this.crypto.decryptEnvelope<ChatPayload>(own, recipient.header, recipient.ciphertext); }
        catch { /* Historical ciphertext may need an older retained key. */ }
      }
    }
    const keys = await this.localDecryptKeyCandidates(userId, alias, deviceId, own);
    for (const recipient of recipients) {
      if (!recipient?.ciphertext) {
        continue;
      }
      for (const key of keys) {
        if (own && key.publicJwk.x === own.publicJwk.x && key.publicJwk.y === own.publicJwk.y
          && key.privateJwk.d === own.privateJwk.d) continue;
        try {
          return await this.crypto.decryptEnvelope<ChatPayload>(key, recipient.header, recipient.ciphertext);
        } catch {
          // Try the next local key/device envelope.
        }
      }
    }
    return null;
  }

  private async localDecryptKeyCandidates(userId: string, alias: string, deviceId: string, own?: StoredDeviceKeys): Promise<StoredDeviceKeys[]> {
    const candidates: StoredDeviceKeys[] = [];
    const current = own ?? await this.crypto.currentKeyMaterial(alias, deviceId);
    if (current) {
      candidates.push(current);
    }
    candidates.push(...await this.crypto.deviceKeyMaterialsForUser(userId, alias, { requireReadable: true }));

    const seen = new Set<string>();
    return candidates.filter((key) => {
      const fingerprint = `${JSON.stringify(key.publicJwk)}:${JSON.stringify(key.privateJwk)}`;
      if (seen.has(fingerprint)) {
        return false;
      }
      seen.add(fingerprint);
      return true;
    });
  }

  private async cachedReadableMessage(message: MessageResponse): Promise<ChatMessageVm | null> {
    const inMemory = this.messagesByConversation()[message.conversationId]?.find((item) => item.id === message.id);
    if (inMemory?.payload && !inMemory.decryptError) {
      return inMemory;
    }

    const accountKeys = await this.localAccountKeys();
    for (const accountKey of accountKeys) {
      const cached = await this.history.messageById(accountKey, message.conversationId, message.id).catch(() => null);
      if (cached?.payload && !cached.decryptError) {
        return cached;
      }
    }
    return null;
  }

  private async shouldSkipUnavailableEnvelope(
    message: MessageResponse,
    userId: string,
    alias: string,
    deviceId: string,
    recipients: RecipientCipherRequest[],
  ): Promise<boolean> {
    const hasCurrentDeviceEnvelope = recipients.some((item) => item.userId === userId && item.deviceId === deviceId);
    if (!hasCurrentDeviceEnvelope) {
      return true;
    }

    const currentKey = await this.crypto.getDeviceKeys(alias, deviceId).catch(() => null);
    const keyCreatedAt = Date.parse(currentKey?.createdAt || '');
    const messageAt = Date.parse(message.serverReceivedAt || '');
    return Number.isFinite(keyCreatedAt) &&
      Number.isFinite(messageAt) &&
      keyCreatedAt > messageAt;
  }

  private async ingestLocalSent(response: MessageResponse, payload: ChatPayload): Promise<void> {
    const current = this.auth.session();
    if (!current) {
      return;
    }
    this.upsertMessage(this.withLocalReadReceipt({
      id: response.id,
      clientMessageId: response.clientMessageId,
      conversationId: response.conversationId,
      mine: true,
      senderUserId: current.user.id,
      senderDeviceId: current.device.id,
      at: response.serverReceivedAt,
      status: 'enviado',
      payload,
      receipts: response.receipts,
      expiresAt: response.expiresAt,
      deleteAfterRead: response.deleteAfterRead,
    }, current.user.id, current.device.id, response.serverReceivedAt));
  }

  isViewOnceOpened(message: ChatMessageVm | null | undefined): boolean {
    return this.isViewOnceOpenedPayload(message?.payload);
  }

  profileSummary(person: UserSummary): UserSummary {
    const profile = this.profileForUser(person.id);
    if (!profile) {
      return person;
    }
    return {
      ...person,
      nivraNumber: profile.nivraNumber ?? person.nivraNumber,
      isPrivateAccount: profile.isPrivateAccount ?? person.isPrivateAccount,
      alias: profile.alias || person.alias,
      displayName: profile.displayName !== undefined ? profile.displayName : person.displayName,
      phone: profile.phone !== undefined ? profile.phone : person.phone,
      bio: profile.bio !== undefined ? profile.bio : person.bio,
      profilePhotoDataUrl: profile.profilePhotoDataUrl !== undefined
        ? profile.profilePhotoDataUrl
        : person.profilePhotoDataUrl,
      isDiscoverable: profile.isDiscoverable ?? person.isDiscoverable,
      allowStoryReposts: profile.allowStoryReposts ?? person.allowStoryReposts,
      isContact: profile.isContact ?? person.isContact,
      isMutualContact: profile.isMutualContact ?? person.isMutualContact,
      isFavorite: profile.isFavorite ?? person.isFavorite,
      friendshipState: profile.friendshipState ?? person.friendshipState,
    };
  }

  async refreshProfiles(userIds: Array<string | null | undefined>): Promise<void> {
    const uniqueIds = [...new Set(userIds.filter((userId): userId is string => Boolean(userId)))];
    await Promise.all(uniqueIds.map((userId) => this.refreshProfile(userId)));
  }

  private applyProfileUpdate(payload: unknown): void {
    const update = payload as { userId?: unknown; profilePhotoDataUrl?: unknown; phone?: unknown } | null;
    const userId = typeof update?.userId === 'string' ? update.userId : '';
    if (!userId || !this.auth.session()?.user.id || userId === this.auth.session()?.user.id) return;
    this.profileUpdateRevisions ??= new Map();
    this.profileUpdateRevisions.set(userId, (this.profileUpdateRevisions.get(userId) ?? 0) + 1);
    const visible: ProfileSource = { userId };
    if (Object.prototype.hasOwnProperty.call(update, 'profilePhotoDataUrl')
      && (update?.profilePhotoDataUrl === null || typeof update?.profilePhotoDataUrl === 'string')) {
      visible.profilePhotoDataUrl = update.profilePhotoDataUrl;
    }
    if (Object.prototype.hasOwnProperty.call(update, 'phone')
      && (update?.phone === null || typeof update?.phone === 'string')) {
      visible.phone = update.phone;
    }
    // The server sends each recipient only fields they may still see. Apply
    // explicit removals now, even during a slow request or an offline retry.
    this.rememberProfiles([visible], true);
    this.profileRetryAfter.delete(userId);
    void this.refreshProfile(userId);
  }

  private keepNewerProfileVisibility<T extends ProfileSource>(profiles: T[], revisions: Map<string, number>): T[] {
    return profiles.map(profile => {
      const id = profile.userId || profile.id || '';
      if ((this.profileUpdateRevisions?.get(id) ?? 0) === (revisions.get(id) ?? 0)) return profile;
      const latest = this.profileForUser(id);
      return latest ? { ...profile, phone: latest.phone, profilePhotoDataUrl: latest.profilePhotoDataUrl } : profile;
    });
  }

  private refreshContacts(): Promise<void> {
    const userId = this.auth.session()?.user.id;
    if (!userId) return Promise.resolve();
    const epoch = this.launchCacheEpoch;
    this.contactsUpdateRevision = (this.contactsUpdateRevision || 0) + 1;
    if (this.contactsFetchInFlight?.epoch === epoch) return this.contactsFetchInFlight.promise;
    const fetch = async () => {
      let revision: number;
      do {
        revision = this.contactsUpdateRevision;
        const profileRevisions = new Map(this.profileUpdateRevisions);
        const contacts = await firstValueFrom(this.api.get<Contact[]>('/contacts'));
        if (this.auth.session()?.user.id !== userId || this.launchCacheEpoch !== epoch) return;
        if (revision !== this.contactsUpdateRevision) continue;
        const visible = this.keepNewerProfileVisibility(contacts ?? [], profileRevisions);
        this.contacts.set(visible);
        this.rememberProfiles(visible, true);
        await this.persistChatIndex(this.conversations(), visible);
      } while (revision !== this.contactsUpdateRevision && this.auth.session()?.user.id === userId && this.launchCacheEpoch === epoch);
    };
    const promise = fetch().finally(() => {
      if (this.contactsFetchInFlight?.promise === promise) this.contactsFetchInFlight = null;
    });
    this.contactsFetchInFlight = { epoch, promise };
    return promise;
  }

  private upsertMessage(message: ChatMessageVm, options: { persist?: boolean } = {}): void {
    if (this.removedHistoryMessageIds?.has(message.id) || (message.decryptError && this.recoveredControlIds?.has(message.id))) return;
    const existing = this.messagesByConversation()[message.conversationId]?.find(item => item.id === message.id);
    if (message.payload && !message.decryptError) this.pendingHistoryEnvelopes.delete(message.id);
    let receiptOnly = false;
    if (existing?.payload && !existing.decryptError && (message.decryptError || options.persist === false
        || this.isViewOnceOpened(existing) || (existing.status === 'editado' && !this.isViewOnceOpened(message)))) {
      this.pendingHistoryEnvelopes.delete(message.id);
      const incoming = message.receipts ?? [];
      const existingReceipts = existing.receipts ?? [];
      // A delayed cache, recovery or duplicate delivery may contribute
      // receipts, but must not resurrect opened media or revert an edit.
      const advancesReceipt = incoming.some(receipt => {
        if (!receipt.userId || !receipt.deviceId) return false;
        const previous = existingReceipts.find(row => row.userId === receipt.userId && row.deviceId === receipt.deviceId);
        return (['deliveredAt', 'readAt', 'deletedAt'] as const).some(field =>
          earliestReceiptTime(previous?.[field], receipt[field]) !== earliestReceiptTime(previous?.[field], null));
      });
      if (!advancesReceipt) return;
      message = { ...existing, receipts: incoming };
      receiptOnly = true;
    }
    // A delayed cache read must not undo a message already supplied by the
    // network or recovered from an approved key transfer in this session.
    if (!receiptOnly && options.persist === false && existing && message.decryptError) return;
    const withReceipts = existing?.receipts?.length ? { ...message, receipts: mergeReceiptEvidence(existing.receipts, message.receipts ?? []) } : message;
    const withAccountRead = this.applyAccountReadEvidence(withReceipts);
    const pendingPublic = this.pendingPublicReceipts?.get(message.id);
    if (pendingPublic) this.pendingPublicReceipts.delete(message.id);
    const withPublicRead = pendingPublic ? this.applyPublicReceiptEvidence(withAccountRead, pendingPublic) : withAccountRead;
    const messageWithPendingReactions = this.applyPendingReactions(this.withOutgoingStatus(withPublicRead));
    this.messagesByConversation.update((state) => {
      const current = state[messageWithPendingReactions.conversationId] ?? [];
      const next = [...current.filter((item) => item.id !== messageWithPendingReactions.id), messageWithPendingReactions]
        .sort((left, right) => new Date(left.at).getTime() - new Date(right.at).getTime());
      return { ...state, [messageWithPendingReactions.conversationId]: next };
    });
    if (receiptOnly || options.persist !== false || withPublicRead !== withReceipts) {
      this.persistLocalMessage(messageWithPendingReactions);
    }
    this.touchConversationFromMessage(messageWithPendingReactions);
    this.scheduleMessageExpiry(messageWithPendingReactions);
  }

  async markConversationRead(conversationId: string, visibleMessageIds?: ReadonlySet<string>): Promise<void> {
    const current = this.auth.session();
    const canRead = () => document.visibilityState !== 'hidden' && !this.privateChats?.isLocked(conversationId)
      && !this.privateChats?.appLock?.isContentLocked?.();
    if (!current || !canRead()) return;
    const generation = this.auth.sessionGeneration?.();
    const stillOpen = () => this.auth.session()?.user.id === current.user.id && this.auth.session()?.device.id === current.device.id
      && generation === this.auth.sessionGeneration?.() && canRead();
    const unread = (this.messagesByConversation()[conversationId] ?? []).filter(message =>
      (!visibleMessageIds || visibleMessageIds.has(message.id)) && this.isUnreadMessage(message));
    if (!unread.length) return;

    this.applyOptimisticReadState(conversationId, unread, current.user.id, current.device.id, new Date().toISOString());
    for (let offset = 0; offset < unread.length; offset += ACCOUNT_READ_BATCH_SIZE) {
      if (!stillOpen()) return;
      const ids = unread.slice(offset, offset + ACCOUNT_READ_BATCH_SIZE).map(message => message.id);
      if (this.accountReadOutbox) await this.accountReadOutbox.publish(conversationId, ids).catch(() => undefined);
      else await this.signalr.syncReadReceipts(conversationId, ids, { openedMessageIds: [] }).catch(() => undefined);
    }
    if (!stillOpen() || this.auth.session()?.user.privacySettings?.readReceipts === false) return;
    for (const message of unread) {
      if (!stillOpen() || this.auth.session()?.user.privacySettings?.readReceipts === false) return;
      // Seeing the one-view card clears the account badge. Only an explicit
      // open may notify the sender or consume the one-view content.
      if (!message.deleteAfterRead) await this.sendReceipt(message.id, 'Read').catch(() => this.readReceiptSentIds.delete(message.id));
    }
  }

  private rememberOpenScrollAnchor(conversationId: string): void {
    const current = this.auth.session();
    if (!current) {
      this.openScrollAnchors.delete(conversationId);
      return;
    }
    const firstUnread = (this.messagesByConversation()[conversationId] ?? []).find(message => this.isUnreadMessage(message));
    if (firstUnread?.id) {
      this.openScrollAnchors.set(conversationId, firstUnread.id);
    } else {
      this.openScrollAnchors.delete(conversationId);
    }
  }

  async markMessageOpened(message: ChatMessageVm | null | undefined): Promise<void> {
    if (!message?.deleteAfterRead || message.mine || this.privateChats?.isLocked(message.conversationId)) {
      return;
    }
    const current = this.auth.session();
    if (!current) {
      return;
    }
    await this.claimViewOnceOpen(message);
  }

  /** A durable claim is written before a viewer receives its first, in-memory lease. */
  async claimViewOnceOpen(message: ChatMessageVm,preservePreview=false): Promise<(ViewOnceOpenRecord & { userId:string; deviceId:string })|null> {
    if(!message.deleteAfterRead||message.mine||this.privateChats?.isLocked(message.conversationId)||this.isViewOnceOpened(message))return null;
    const current=this.auth.session();if(!current)return null;
    const generation=this.auth.sessionGeneration?.();
    const same=()=>this.auth.session()?.user.id===current.user.id&&this.auth.session()?.device.id===current.device.id&&this.auth.sessionGeneration?.()===generation&&!this.privateChats?.isLocked(message.conversationId);
    const result=await this.onceOpens.claim(message);if(!same())return null;
    const tombstone=this.viewOnceTombstone(message,result.record.openedAt,{deletedByUserId:current.user.id,deviceId:current.device.id,preservePreview:preservePreview&&result.first});
    await this.history.putMessages(current.user.id,[tombstone],same);if(!same())return null;
    this.readReceiptSentIds.add(message.id);
    this.applyViewOnceTombstones(message.conversationId,[message.id],result.record.openedAt,{includeMine:true,deletedByUserId:current.user.id,deviceId:current.device.id,preservePreview:preservePreview&&result.first});
    void this.onceOpens.flush();
    return result.first?{...result.record,userId:current.user.id,deviceId:current.device.id}:null;
  }

  releaseViewOncePreview(message:ChatMessageVm):void { this.releaseMediaPreview(this.fileId(this.asFile(message.payload))); }

  private touchConversationFromMessage(message: ChatMessageVm): void {
    const messageAt = Date.parse(message.at || '');
    if (!Number.isFinite(messageAt)) {
      return;
    }
    this.conversations.update((items) => {
      let changed = false;
      const next = items.map((conversation) => {
        if (conversation.id !== message.conversationId) {
          return conversation;
        }
        const currentAt = Date.parse(conversation.lastMessageAt || '') || 0;
        if (messageAt <= currentAt) {
          return conversation;
        }
        changed = true;
        return { ...conversation, lastMessageAt: message.at };
      });
      return changed ? next.sort(this.compareConversations) : items;
    });
  }

  private viewOnceOpenedReceipt(message: MessageResponse, currentUserId: string): DeliveryReceipt | null {
    if (!message.deleteAfterRead || message.senderUserId !== currentUserId) {
      return null;
    }
    return (message.receipts ?? [])
      .filter((receipt) => receipt.userId !== currentUserId && Boolean(receipt.deletedAt))
      .sort((left, right) => Date.parse(left.deletedAt || '') - Date.parse(right.deletedAt || ''))[0] ?? null;
  }

  fileName(payload: FileChatPayload): string {
    return payload.fileName || 'nivra-file.bin';
  }

  fileMime(payload: FileChatPayload): string {
    return payload.fileMime || payload.mime || 'application/octet-stream';
  }

  fileSize(payload: FileChatPayload): string {
    const size = Number(payload.size || 0);
    if (!size) {
      return 'Archivo cifrado';
    }
    if (size < 1024) {
      return `${size} B`;
    }
    if (size < 1024 * 1024) {
      return `${(size / 1024).toFixed(1)} KB`;
    }
    return `${(size / 1024 / 1024).toFixed(1)} MB`;
  }

  isImage(payload: FileChatPayload): boolean {
    return this.fileMime(payload).startsWith('image/');
  }

  isAudio(payload: FileChatPayload): boolean {
    return this.fileMime(payload).startsWith('audio/');
  }

  isVideo(payload: FileChatPayload): boolean {
    return this.fileMime(payload).startsWith('video/');
  }

  private shouldSaveAttachmentPublic(file: FileChatPayload, conversation: Conversation | null | undefined): boolean {
    const mimeType = this.fileMime(file);
    if (!mimeType.startsWith('image/') && !mimeType.startsWith('video/')) {
      return false;
    }
    const settings = this.appSettings.settings();
    const type = String(conversation?.type || '').toLowerCase();
    if (type === 'group') {
      return settings.saveGroupMedia;
    }
    if (type === 'channel') {
      return settings.saveChannelMedia;
    }
    return settings.savePrivateMedia;
  }

  private mediaKindForMime(mimeType: string): 'image' | 'video' | 'audio' | 'document' {
    if (mimeType.startsWith('image/')) {
      return 'image';
    }
    if (mimeType.startsWith('video/')) {
      return 'video';
    }
    if (mimeType.startsWith('audio/')) {
      return 'audio';
    }
    return 'document';
  }

  private async loadCachedSelectedMessages(): Promise<void> {
    const conversationId = this.selectedConversationId();
    if (conversationId) {
      await this.loadCachedMessages(conversationId);
    }
  }

  private async loadCachedChatIndex(): Promise<void> {
    const userId = this.auth.session()?.user.id;
    if (!userId) return;
    const epoch = this.launchCacheEpoch;
    const revision = this.remoteIndexRevision;
    const current = () => this.auth.session()?.user.id === userId && this.launchCacheEpoch === epoch;
    const canPublishIndex = () => current() && this.remoteIndexRevision === revision;
    const profilesReady = this.history.profiles(userId).then(profiles => {
      if (current() && profiles.length) this.rememberProfiles(profiles, false, 'cache');
    }).catch(() => undefined);
    const publish = (items: Conversation[]) => {
      if (!items.length || !canPublishIndex()) return;
      const existing = new Set(items.map(item => item.id));
      const cached = this.applyLocalConversationState([
        ...items,
        ...this.conversations().filter(item => !existing.has(item.id)),
      ]);
      this.rememberConversationParticipants(cached, 'cache');
      this.conversations.set(cached.sort(this.compareConversations));
      this.ensureSelectedConversation();
      void this.hydrateConversationProfiles(cached);
    };

    const primaryConversations = await this.history.conversations(userId).catch(() => []);
    if (!this.conversations().length && primaryConversations.length) {
      // Let the viewer-scoped IndexedDB records join the first visible SQLite
      // rows. The wait is bounded so an unavailable store cannot stall launch.
      let timer = 0;
      try {
        await Promise.race([profilesReady, new Promise<void>(resolve => { timer = window.setTimeout(resolve, 180); })]);
      } finally {
        window.clearTimeout(timer);
      }
    }
    publish(primaryConversations);
    if (!canPublishIndex()) return;
    const accountKeys = await this.localAccountKeys();
    if (!canPublishIndex()) return;
    const legacyGroups = await Promise.all(accountKeys.filter((key) => key !== userId).map((key) =>
      this.history.conversations(key).catch(() => [])));
    if (!canPublishIndex()) return;
    const conversations = this.uniqueConversations([...primaryConversations, ...legacyGroups.flat()]);
    if (legacyGroups.some((group) => group.length)) publish(conversations);

    // A delayed contact list can replace only the cache. Profile records merge
    // field by field even if the remote index has already arrived.
    void Promise.all(accountKeys.map((key) => this.history.contacts(key).catch(() => []))).then(contactGroups => {
      if (!canPublishIndex()) return;
      // Old SQL contact rows can include fields once merged from an unscoped
      // profile cache. Only the new viewer-scoped profile store owns these.
      const contacts = this.uniqueContacts(contactGroups.flat()).map(contact => ({ ...contact, phone: undefined, profilePhotoDataUrl: undefined }));
      if (contacts.length) {
        this.contacts.set(contacts);
        this.rememberProfiles(contacts, false, 'cache');
        if (accountKeys.some((key) => key !== userId)) {
          void this.history.putContacts(userId, contacts).catch(() => undefined);
        }
      }
    }).catch(() => undefined);
    if (conversations.length) {
      // Read list previews in small batches so WebView/SQLite stays responsive.
      void (async () => {
        for (let index = 0; index < Math.min(conversations.length, 30); index += 3) {
          if (!canPublishIndex()) return;
          await Promise.all(conversations.slice(index, index + 3).map(async (conversation) => {
            const pages = await Promise.all(accountKeys.map((key) =>
              this.history.conversationMessagesPage(key, conversation.id, { limit: 1 }).catch(() => [])));
            if (!canPublishIndex()
              || !this.conversations().some((item) => item.id === conversation.id)) return;
            for (const message of this.uniqueMessages(pages.flat()).filter((item) => !this.isExpiredMessage(item, Date.now()))) {
              // A remote bootstrap may already have delivered a fresher copy.
              if (this.messagesByConversation()[conversation.id]?.some((current) => current.id === message.id)) continue;
              this.upsertMessage(message, { persist: false });
            }
          }));
        }
      })().catch(() => undefined);
      if (legacyGroups.some((group) => group.length)) {
        void this.history.putConversations(userId, conversations).catch(() => undefined);
      }
    }
  }

  private async loadLaunchCache(): Promise<void> {
    const userId = this.auth.session()?.user.id;
    if (!userId) return;
    const epoch = this.launchCacheEpoch;
    const revision = this.remoteIndexRevision;
    const cached = await this.launchCache.load(userId);
    if (!cached?.conversations.length || this.auth.session()?.user.id !== userId || this.launchCacheEpoch !== epoch
      || this.remoteIndexRevision !== revision || this.conversations().length) return;
    const conversations = this.applyLocalConversationState(cached.conversations);
    this.launchPreviews.set(cached.previews);
    this.launchPreviewAt.set(Object.fromEntries(cached.conversations.map((conversation) =>
      [conversation.id, conversation.lastMessageAt ?? null])));
    this.rememberConversationParticipants(conversations, cached.participantProfilesScoped ? 'launch' : 'cache');
    if (cached.contacts.length) {
      this.contacts.set(cached.contacts);
      this.rememberProfiles(cached.contacts, false, 'cache');
    }
    this.conversations.set(conversations.sort(this.compareConversations));
    this.ensureSelectedConversation();
  }

  private scheduleLaunchCacheSave(userId: string): void {
    const epoch = this.launchCacheEpoch;
    if (this.launchCacheSaveTimer !== null) window.clearTimeout(this.launchCacheSaveTimer);
    this.launchCacheSaveTimer = window.setTimeout(() => {
      this.launchCacheSaveTimer = null;
      if (this.auth.session()?.user.id !== userId || this.launchCacheEpoch !== epoch) return;
      const profiles = this.profilesByUserId();
      const conversations = this.conversations().slice(0, 80).map((conversation) => ({
        ...conversation,
        participants: conversation.participants.map((participant) => {
          const profile = profiles[participant.userId];
          if (!profile) return { ...participant, phone: undefined, profilePhotoDataUrl: undefined };
          return {
            ...participant,
            nivraNumber: profile.nivraNumber ?? participant.nivraNumber,
            isPrivateAccount: profile.isPrivateAccount ?? participant.isPrivateAccount,
            alias: profile.alias ?? participant.alias,
            displayName: profile.displayName !== undefined ? profile.displayName : participant.displayName,
            phone: profile.phone,
            profilePhotoDataUrl: profile.profilePhotoDataUrl,
            cachedAt: profile.cachedAt,
            updatedAt: profile.updatedAt,
          };
        }),
      }));
      if (!conversations.length) return;
      const previews = Object.fromEntries(conversations.flatMap((conversation) => {
        const messages = this.messagesByConversation()[conversation.id] ?? [];
        const last = messages[messages.length - 1];
        // A temporary or view-once message must never survive its lifetime in
        // a separate launch snapshot, even when the app stays closed at expiry.
        if (last?.expiresAt || last?.deleteAfterRead) return [];
        return [[conversation.id, this.conversationSubtitle(conversation)]];
      }));
      const snapshot = { conversations, contacts: this.contacts().slice(0, 200), previews, participantProfilesScoped: true as const };
      this.launchCacheSaveTask = this.launchCacheSaveTask.catch(() => undefined)
        .then(() => this.auth.session()?.user.id === userId && this.launchCacheEpoch === epoch
          ? this.launchCache.save(userId, snapshot) : undefined);
    }, 350);
  }

  private async persistChatIndex(conversations: Conversation[], contacts: Contact[]): Promise<void> {
    const accountKey = this.localAccountKey();
    if (!accountKey) {
      return;
    }
    await Promise.all([
      this.history.putConversations(accountKey, conversations).catch(() => undefined),
      this.history.putContacts(accountKey, contacts).catch(() => undefined),
      this.history.putProfiles(accountKey, Object.values(this.profilesByUserId())).catch(() => undefined),
    ]);
  }

  private async rememberSyncWatermark(messages: MessageResponse[]): Promise<void> {
    const accountKey = this.localAccountKey();
    const watermark = this.latestMessageResponseAt(messages);
    if (!accountKey || !watermark) {
      return;
    }
    await this.history.setSyncWatermark(accountKey, watermark).catch(() => undefined);
  }

  private latestMessageResponseAt(messages: MessageResponse[]): string | null {
    return this.newestIso(...(messages ?? []).map((message) => message.serverReceivedAt));
  }

  private latestLoadedMessageAt(): string | null {
    const timestamps = Object.values(this.messagesByConversation())
      .flat()
      .map((message) => message.at);
    return this.newestIso(...timestamps);
  }

  private newestIso(...values: Array<string | null | undefined>): string | null {
    let newestValue: string | null = null;
    let newestTime = Number.NEGATIVE_INFINITY;
    for (const value of values) {
      const time = Date.parse(value || '');
      if (Number.isFinite(time) && time > newestTime) {
        newestTime = time;
        newestValue = value ?? null;
      }
    }
    return newestValue;
  }

  private hasLoadedChatState(): boolean {
    return this.hasBootstrappedSession
      || this.conversations().length > 0
      || this.contacts().length > 0
      || Object.values(this.messagesByConversation()).some((messages) => messages.length > 0);
  }

  private async loadCachedMessages(
    conversationId: string,
    options: { before?: string | null; beforeId?: string | null; limit?: number } = {},
  ): Promise<ChatMessageVm[]> {
    const context = this.captureSendContext();
    const historyGeneration = this.historyGeneration(conversationId);
    const accountKeys = await this.localAccountKeys();
    if (!this.isSendContextCurrent(context) || historyGeneration !== this.historyGeneration(conversationId)) return [];
    if (!accountKeys.length || !conversationId) {
      return [];
    }
    const limit = Math.max(1, Math.min(options.limit ?? CHAT_PAGE_SIZE, 100));
    const groups = await Promise.all(accountKeys.map((accountKey) =>
      this.history.conversationMessagesPage(accountKey, conversationId, {
        before: options.before ?? null,
        beforeId: options.beforeId ?? null,
        limit,
      }).catch(() => [])));
    if (!this.isSendContextCurrent(context) || historyGeneration !== this.historyGeneration(conversationId)) return [];
    const now = Date.now();
    let messages = this.uniqueMessages(groups.flat())
      .filter((message) => !this.isExpiredMessage(message, now) && !this.removedHistoryMessageIds?.has(message.id))
      .slice(-limit);
    if(this.onceOpens)messages=await Promise.all(messages.map(async message=>{
      if(!message.deleteAfterRead||message.mine)return message;
      const consumed=await this.onceOpens.consumed(message.id,message.conversationId);
      return consumed?this.viewOnceTombstone(message,consumed.openedAt,{deletedByUserId:context?.userId,deviceId:context?.deviceId}):message;
    }));
    if(!this.isSendContextCurrent(context)||historyGeneration!==this.historyGeneration(conversationId))return [];
    for (const message of messages) {
      this.upsertMessage(message, { persist: false });
    }
    this.reconcileHistoryReadability();
    this.refreshConversationPageState(conversationId, messages.length >= limit);
    const primary = this.localAccountKey();
    if (primary && messages.length) {
      const ids = new Set(messages.map(message => message.id));
      const resolved = (this.messagesByConversation()[conversationId] ?? []).filter(message => ids.has(message.id));
      // A cache-only placeholder can be older than both the conversation page
      // and the account archive cursor. Ask for it as soon as this page is
      // opened, even if the initial recovery pass finished in another chat.
      if (!this.privateChats?.appLock?.isContentLocked?.() && !this.privateChats?.isLocked?.(conversationId)) {
        for (const row of resolved) {
          if (row.decryptError && !row.deleteAfterRead && !this.isExpiredMessage(row)
              && !this.removedHistoryMessageIds?.has(row.id)) {
            this.accountArchive?.requestMissingCopy(context.userId, context.deviceId, row.id);
          }
        }
      }
      // Migrate legacy cache rows without replacing the current account
      // copy if a newer receipt or message edit is written in parallel.
      void this.history.mergeArchiveMessages(primary, resolved, () => this.isSendContextCurrent(context)
        && historyGeneration === this.historyGeneration(conversationId)
        && !resolved.some(message => this.removedHistoryMessageIds?.has(message.id))).catch(() => undefined);
    }
    void this.purgeExpiredLocalMessages();
    return messages;
  }

  private oldestLoadedMessage(conversationId: string): ChatMessageVm | null {
    const messages = this.messagesByConversation()[conversationId] ?? [];
    return messages.length ? messages[0] : null;
  }

  private refreshConversationPageState(conversationId: string, hasMore?: boolean): void {
    const oldest = this.oldestLoadedMessage(conversationId);
    const current = this.conversationPaging()[conversationId];
    this.patchConversationPageState(conversationId, {
      oldestLoadedAt: oldest?.at ?? null,
      oldestLoadedId: oldest?.id ?? null,
      hasMore: Boolean(current?.olderRemoteCursor)
        || (hasMore ?? current?.hasMore ?? Boolean(oldest && (this.messagesByConversation()[conversationId] ?? []).length >= CHAT_PAGE_SIZE)),
      loadingOlder: current?.loadingOlder ?? false,
    });
  }

  private patchConversationPageState(conversationId: string, patch: Partial<ConversationPageState>): void {
    if (!conversationId) {
      return;
    }
    this.conversationPaging.update((state) => {
      const current = state[conversationId] ?? {
        oldestLoadedAt: null,
        oldestLoadedId: null,
        hasMore: true,
        loadingOlder: false,
      };
      return {
        ...state,
        [conversationId]: {
          ...current,
          ...patch,
        },
      };
    });
  }

  private async purgeExpiredLocalMessages(): Promise<void> {
    const accountKeys = await this.localAccountKeys();
    if (!accountKeys.length) {
      return;
    }
    const now = Date.now();
    const groups = await Promise.all(accountKeys.map((accountKey) => this.history.purgeExpired(accountKey).catch(() => [])));
    const expired = this.uniqueMessages([...groups.flat(), ...this.expiredInMemoryMessages(now)]);
    if (!expired.length) {
      return;
    }
    const idsByConversation = new Map<string, Set<string>>();
    for (const message of expired) {
      const ids = idsByConversation.get(message.conversationId) ?? new Set<string>();
      ids.add(message.id);
      idsByConversation.set(message.conversationId, ids);
    }
    this.messagesByConversation.update((state) => {
      const next = { ...state };
      for (const [conversationId, ids] of idsByConversation) {
        next[conversationId] = (next[conversationId] ?? []).filter((message) => !ids.has(message.id));
      }
      return next;
    });
    for (const message of expired) {
      this.releaseMediaPreview(this.fileId(this.asFile(message.payload)));
      this.forgetHistoryMessage(message.id);
      this.clearMessageExpiryTimer(message.conversationId, message.id);
      this.removeLocalMessage(message.conversationId, message.id);
    }
  }

  private persistLocalMessage(message: ChatMessageVm): void {
    const accountKey = this.localAccountKey();
    if (accountKey) {
      void this.history.putMessage(accountKey, message).catch(() => undefined);
    }
  }

  private persistExistingMessage(messageId: string): void {
    if (!messageId) {
      return;
    }
    const message = this.findMessage(messageId);
    if (message) {
      this.persistLocalMessage(message);
    }
  }

  private removeLocalMessage(conversationId: string, messageId: string): void {
    const accountKey = this.localAccountKey();
    if (accountKey && conversationId && messageId) {
      void this.history.removeMessage(accountKey, conversationId, messageId).catch(() => undefined);
    }
  }

  private removeMessageFromUiAndLocal(conversationId: string, messageId: string): void {
    if (!conversationId || !messageId) {
      return;
    }
    const expired = (this.messagesByConversation()[conversationId] ?? []).find(message => message.id === messageId);
    if (expired) this.releaseMediaPreview(this.fileId(this.asFile(expired.payload)));
    this.forgetHistoryMessage(messageId);
    this.clearMessageExpiryTimer(conversationId, messageId);
    this.messagesByConversation.update((state) => ({
      ...state,
      [conversationId]: (state[conversationId] ?? []).filter((message) => message.id !== messageId),
    }));
    this.removeLocalMessage(conversationId, messageId);
  }

  private expiredInMemoryMessages(now = Date.now()): ChatMessageVm[] {
    return Object.values(this.messagesByConversation())
      .flat()
      .filter((message) => this.isExpiredMessage(message, now));
  }

  private isExpiredMessage(message: ChatMessageVm | null | undefined, now = Date.now()): boolean {
    const expiresAtMs = message?.expiresAt ? Date.parse(message.expiresAt) : NaN;
    return Number.isFinite(expiresAtMs) && expiresAtMs <= now;
  }

  private clearMessageExpiryTimer(conversationId: string, messageId: string): void {
    const timerKey = `${conversationId}:${messageId}`;
    const timer = this.expiryTimers.get(timerKey);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      this.expiryTimers.delete(timerKey);
    }
  }

  private scheduleMessageExpiry(message: ChatMessageVm): void {
    if (!message?.id || !message.conversationId) {
      return;
    }
    const timerKey = `${message.conversationId}:${message.id}`;
    const existing = this.expiryTimers.get(timerKey);
    if (existing !== undefined) {
      window.clearTimeout(existing);
      this.expiryTimers.delete(timerKey);
    }
    const expiresAtMs = message.expiresAt ? Date.parse(message.expiresAt) : NaN;
    if (!Number.isFinite(expiresAtMs)) {
      return;
    }
    const delay = Math.max(0, expiresAtMs - Date.now());
    const timer = window.setTimeout(() => {
      this.expiryTimers.delete(timerKey);
      if (this.isExpiredMessage(message)) {
        this.removeMessageFromUiAndLocal(message.conversationId, message.id);
      } else {
        this.scheduleMessageExpiry(message);
      }
    }, Math.min(delay, MAX_TIMEOUT_DELAY_MS));
    this.expiryTimers.set(timerKey, timer);
  }

  private startTtlSweep(): void {
    if (this.ttlSweepTimer !== null) {
      return;
    }
    void this.purgeExpiredLocalMessages();
    this.ttlSweepTimer = window.setInterval(() => {
      void this.purgeExpiredLocalMessages();
    }, TTL_SWEEP_INTERVAL_MS);
  }

  private stopTtlSweep(): void {
    if (this.ttlSweepTimer === null) {
      return;
    }
    window.clearInterval(this.ttlSweepTimer);
    this.ttlSweepTimer = null;
  }

  private findMessage(messageId: string): ChatMessageVm | null {
    for (const messages of Object.values(this.messagesByConversation())) {
      const found = messages.find((message) => message.id === messageId);
      if (found) {
        return found;
      }
    }
    return null;
  }

  private localAccountKey(): string | null {
    const session = this.auth.session();
    return session?.user.id ?? null;
  }

  private async localAccountKeys(): Promise<string[]> {
    const userId = this.auth.session()?.user.id;
    if (!userId) {
      return [];
    }
    const keys = await this.history.accountKeysForUser(userId).catch(() => [userId]);
    const legacy = this.auth.session()?.device.id ? `${userId}:${this.auth.session()!.device.id}` : '';
    return [...new Set([userId, legacy, ...keys].filter(Boolean))];
  }

  private uniqueConversations(conversations: Conversation[]): Conversation[] {
    const map = new Map<string, Conversation>();
    for (const conversation of conversations) {
      if (!conversation?.id) {
        continue;
      }
      const previous = map.get(conversation.id);
      if (!previous || this.compareConversations(conversation, previous) < 0) {
        map.set(conversation.id, conversation);
      }
    }
    return [...map.values()].sort(this.compareConversations);
  }

  private dedupeVisibleConversations(
    conversations: Conversation[],
    messagesByConversation: Record<string, ChatMessageVm[]>,
  ): Conversation[] {
    const map = new Map<string, Conversation>();
    for (const conversation of conversations) {
      if (!conversation?.id) {
        continue;
      }
      const key = this.visibleConversationKey(conversation);
      const previous = map.get(key);
      map.set(key, previous
        ? this.preferredConversation(previous, conversation, messagesByConversation)
        : conversation);
    }
    return [...map.values()].sort(this.compareConversations);
  }

  private visibleConversationKey(conversation: Conversation): string {
    const currentUserId = this.auth.session()?.user.id;
    if (this.isDirectConversation(conversation)) {
      const peers = conversation.participants
        .filter((participant) => !participant.removedAt && participant.userId !== currentUserId)
        .map((participant) => participant.userId)
        .filter(Boolean)
        .sort();
      if (peers.length === 1) {
        return `direct:${peers[0]}`;
      }
    }
    return `conversation:${conversation.id}`;
  }

  private preferredConversation(
    left: Conversation,
    right: Conversation,
    messagesByConversation: Record<string, ChatMessageVm[]>,
  ): Conversation {
    const leftMessages = messagesByConversation[left.id]?.length ?? 0;
    const rightMessages = messagesByConversation[right.id]?.length ?? 0;
    if (leftMessages !== rightMessages) {
      return leftMessages > rightMessages ? left : right;
    }
    return this.compareConversations(left, right) <= 0 ? left : right;
  }

  private async findExistingDirectConversation(userId: string): Promise<Conversation | null> {
    const candidates = this.conversations()
      .filter((conversation) => this.isDirectConversationWith(conversation, userId));
    if (!candidates.length) {
      return null;
    }
    if (candidates.length === 1) {
      return candidates[0];
    }

    const messagesByConversation = this.messagesByConversation();
    const accountKeys = await this.localAccountKeys();
    let best: { conversation: Conversation; score: number; time: number } | null = null;
    for (const conversation of candidates) {
      const loadedCount = messagesByConversation[conversation.id]?.length ?? 0;
      const cachedCount = loadedCount || await this.cachedMessageCount(accountKeys, conversation.id);
      const time = Date.parse(conversation.lastMessageAt || conversation.updatedAt || conversation.createdAt || '') || 0;
      const score = (cachedCount > 0 ? 1_000_000 : 0) + Math.min(cachedCount, 999);
      if (!best || score > best.score || (score === best.score && time > best.time)) {
        best = { conversation, score, time };
      }
    }
    return best?.conversation ?? candidates.sort(this.compareConversations)[0] ?? null;
  }

  private isDirectConversationWith(conversation: Conversation, userId: string): boolean {
    if (userId === this.auth.session()?.user.id) return this.isSelfConversation(conversation);
    return this.isDirectConversation(conversation)
      && conversation.participants.some((participant) => !participant.removedAt && participant.userId === userId);
  }

  private async cachedMessageCount(accountKeys: string[], conversationId: string): Promise<number> {
    if (!accountKeys.length || !conversationId) {
      return 0;
    }
    const groups = await Promise.all(accountKeys.map((accountKey) =>
      this.history.conversationMessagesPage(accountKey, conversationId, 2).catch(() => [])));
    return groups.reduce((total, group) => total + group.length, 0);
  }

  private uniqueContacts(contacts: Contact[]): Contact[] {
    const map = new Map<string, Contact>();
    for (const contact of contacts) {
      if (!contact?.userId) {
        continue;
      }
      map.set(contact.userId, { ...(map.get(contact.userId) ?? {}), ...contact });
    }
    return [...map.values()];
  }

  private uniqueMessages(messages: ChatMessageVm[]): ChatMessageVm[] {
    const map = new Map<string, ChatMessageVm>();
    for (const message of messages) {
      if (!message?.id) {
        continue;
      }
      // The account cache is read first, followed by legacy per-device
      // records. A failed decryption must never shadow a readable copy.
      const previous = map.get(message.id);
      if (!previous || (previous.decryptError && !message.decryptError)) map.set(message.id, message);
    }
    return [...map.values()].sort((left, right) => new Date(left.at).getTime() - new Date(right.at).getTime());
  }

  private normalizeOutgoingPayload(conversation: Conversation, payload: ChatPayload): ChatPayload {
    const outgoing = { ...(payload || {}) };
    const controlTypes = new Set(['reaction', 'edit', 'delete', 'system', 'call_log', 'system-call']);
    if (outgoing.type && !controlTypes.has(outgoing.type) && outgoing.forwardingAllowed === undefined) {
      outgoing.forwardingAllowed = this.currentUserAllowsForwarding();
    }
    return outgoing;
  }

  private withUniformMessagePadding(payload: ChatPayload): ChatPayload {
    const clean = this.stripMessagePadding(payload);
    const baseSize = CHAT_PAYLOAD_TEXT_ENCODER.encode(JSON.stringify(clean)).length;
    if (baseSize >= MESSAGE_PADDING_MAX_BYTES) {
      return clean;
    }
    const targetSize = Math.min(
      MESSAGE_PADDING_MAX_BYTES,
      Math.ceil(Math.max(baseSize + 16, MESSAGE_PADDING_BUCKET_BYTES) / MESSAGE_PADDING_BUCKET_BYTES) * MESSAGE_PADDING_BUCKET_BYTES,
    );
    let padded: ChatPayload = { ...clean, _padding: '' };
    let missing = targetSize - CHAT_PAYLOAD_TEXT_ENCODER.encode(JSON.stringify(padded)).length;
    while (missing > 0) {
      const bytes = crypto.getRandomValues(new Uint8Array(Math.max(8, Math.ceil(missing * 0.75) + 8)));
      const nextPadding = `${typeof padded['_padding'] === 'string' ? padded['_padding'] : ''}${this.base64Url(bytes)}`;
      padded = { ...clean, _padding: nextPadding };
      missing = targetSize - CHAT_PAYLOAD_TEXT_ENCODER.encode(JSON.stringify(padded)).length;
    }
    return padded;
  }

  private base64Url(bytes: Uint8Array): string {
    return this.crypto.b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  private stripMessagePadding(payload: ChatPayload): ChatPayload {
    if (!payload || typeof payload !== 'object' || !('_padding' in payload)) {
      return payload;
    }
    const clean = { ...payload };
    delete clean['_padding'];
    return clean as ChatPayload;
  }

  private currentUserAllowsForwarding(): boolean {
    return this.auth.session()?.user.privacySettings?.allowForwarding !== false;
  }

  private senderAllowsForwarding(message: ChatMessageVm): boolean | null {
    const conversation = this.conversations().find((item) => item.id === message.conversationId) ?? this.selectedConversation();
    const policy = this.participantPrivacyPolicy(message.senderUserId, conversation);
    return policy?.allowForwarding === undefined ? null : policy.allowForwarding !== false;
  }

  private policyToSendOptions(policy: MessagePolicyOptions): SendPayloadOptions {
    const ttlSeconds = Number(policy.ttlSeconds || 0);
    return {
      deleteAfterRead: Boolean(policy.deleteAfterRead),
      expiresAt: ttlSeconds > 0 ? new Date(Date.now() + ttlSeconds * 1000).toISOString() : null,
      encryptedPolicy: null,
    };
  }

  private needsDeviceReceipt(message: MessageResponse, context: ChatSendContext): boolean {
    return message.senderUserId !== context.userId
      && message.recipients?.some(recipient => recipient.userId === context.userId && recipient.deviceId === context.deviceId)
      && !message.receipts?.some(receipt => receipt.userId === context.userId && receipt.deviceId === context.deviceId
        && (receipt.deliveredAt || receipt.deletedAt));
  }

  private async ackDelivered(messages: MessageResponse[]): Promise<void> {
    const context = this.captureSendContext();
    const ids = [...new Set(messages.filter(message => this.needsDeviceReceipt(message, context)
      && !this.pendingHistoryEnvelopes.has(message.id) && !this.discardHistoryEnvelope(message)).map(message => message.id))];
    // The API accepts at most 500 IDs. A full keyring replay may span several pages.
    for (let start = 0; start < ids.length && this.isSendContextCurrent(context); start += 500) {
      const messageIds = ids.slice(start, start + 500).filter(id => !this.removedHistoryMessageIds?.has(id));
      if (messageIds.length) await firstValueFrom(this.api.post('/messages/sync/ack', { messageIds })
        .pipe(timeout(this.chatReadTimeoutMs()))).catch(() => null);
    }
  }

  private async sendReceipt(messageId: string, kind: 'Delivered' | 'Read' | 'Deleted', options: { opened?: boolean } = {}): Promise<void> {
    if (this.missingReceiptMessageIds.has(messageId)) {
      return;
    }

    try {
      const response = await firstValueFrom(this.api.post(`/messages/${encodeURIComponent(messageId)}/receipt`, {
        kind,
        opened: options.opened === true,
      }));
      const message = response as MessageResponse;
      if (message?.id) {
        this.mergeMessageReceipts(message.id, message.receipts ?? []);
      }
    } catch (error) {
      if (this.isMissingMessageReceipt(error)) {
        this.missingReceiptMessageIds.add(messageId);
        return;
      }
      throw error;
    }
  }

  private isMissingMessageReceipt(error: unknown): boolean {
    return error instanceof HttpErrorResponse && (error.status === 404 || error.status === 410);
  }

  private applyReceipt(payload: unknown): void {
    const value = payload as { messageId?: string; userId?: string; deviceId?: string; kind?: string; opened?: boolean; at?: string };
    const ownerUserId = this.auth.session()?.user.id;
    const kind = String(value?.kind ?? '').toLowerCase();
    if (!ownerUserId || !value?.messageId || !value.userId || !value.deviceId || value.userId === ownerUserId
      || !['delivered', 'read', 'deleted'].includes(kind) || this.removedHistoryMessageIds?.has(value.messageId)) return;

    const at = value.at && Number.isFinite(Date.parse(value.at)) ? value.at : new Date().toISOString();
    const opening = kind === 'read' && value.opened === true ? { userId: value.userId, deviceId: value.deviceId, at } : undefined;
    const generation = this.auth.sessionGeneration?.();
    const message = this.findMessage(value.messageId);
    const pending = this.pendingPublicReceipts.get(value.messageId);
    const previous = pending?.ownerUserId === ownerUserId && pending.generation === generation ? pending : undefined;
    const evidence: PublicReceiptEvidence = {
      ownerUserId, generation, opening: previous?.opening ?? opening,
      receipts: this.mergeReceipt(previous?.receipts ?? [], value.userId, value.deviceId, kind, at).slice(-128),
    };
    if (!message) {
      // Realtime can deliver the receipt while a linked device is still
      // decrypting the message frame. Buffer only within the current account.
      this.pendingPublicReceipts.set(value.messageId, evidence);
      if (this.pendingPublicReceipts.size > MAX_PENDING_READ_EVIDENCE) {
        this.pendingPublicReceipts.delete(this.pendingPublicReceipts.keys().next().value!);
      }
      return;
    }
    this.pendingPublicReceipts.delete(value.messageId);
    const updated = this.applyPublicReceiptEvidence(message, evidence);
    if (updated === message) return;
    this.messagesByConversation.update(state => ({
      ...state, [message.conversationId]: state[message.conversationId].map(row => row.id === message.id ? updated : row),
    }));
    this.persistLocalMessage(updated);
  }

  private applyPublicReceiptEvidence(message: ChatMessageVm, evidence: PublicReceiptEvidence): ChatMessageVm {
    if (!message.mine || evidence.ownerUserId !== this.auth.session()?.user.id
      || evidence.generation !== this.auth.sessionGeneration?.()) return message;
    const receipts = mergeReceiptEvidence(message.receipts ?? [], evidence.receipts);
    const opening = evidence.opening;
    if (message.deleteAfterRead && opening && !this.isViewOnceOpened(message)) {
      return this.viewOnceTombstone({ ...message, receipts }, opening.at, {
        deletedByUserId: opening.userId, deviceId: opening.deviceId,
      });
    }
    return this.withOutgoingStatus({ ...message, receipts });
  }

  private withOutgoingStatus(message: ChatMessageVm): ChatMessageVm {
    if (!message.mine || !message.receipts?.length || message.decryptError || this.isViewOnceOpened(message)
        || message.status === 'editado' || message.status === 'sending') return message;
    const owner = this.auth.session()?.user.id;
    if (!owner || owner !== message.senderUserId) return message;
    const peer = message.receipts.filter(receipt => receipt.userId && receipt.userId !== owner);
    const status = !message.deleteAfterRead && peer.some(receipt => earliestReceiptTime(receipt.readAt, null)) ? 'visto'
      : peer.some(receipt => earliestReceiptTime(receipt.deliveredAt, null)) ? 'entregado' : message.status;
    return status === message.status ? message : { ...message, status };
  }

  private applyReadSync(payload: unknown): void {
    const current = this.auth.session();
    const event = payload as {
      conversationId?: string; messageIds?: string[]; openedMessageIds?: string[];
      userId?: string; sourceDeviceId?: string; at?: string;
    } | null;
    if (!current || event?.userId !== current.user.id || typeof event.conversationId !== "string"
      || !event.conversationId || !Array.isArray(event.messageIds)) return;
    const ids = event.messageIds.filter(id => typeof id === "string" && id.length > 0).slice(0, 500);
    const opened = new Set(Array.isArray(event.openedMessageIds) ? event.openedMessageIds : []);
    const at = event.at && Number.isFinite(Date.parse(event.at)) ? event.at : new Date().toISOString();
    this.recordAccountReadState(ids.map(messageId => ({
      messageId, conversationId: event.conversationId!, userId: current.user.id,
      deviceId: event.sourceDeviceId || current.device.id, at, opened: opened.has(messageId),
    })));
    if (event.sourceDeviceId !== current.device.id) {
      this.queueLinkedMessages(event.conversationId, ids.filter(id => !opened.has(id)));
    }
  }

  private async refreshAccountReadState(conversationId?: string): Promise<void> {
    const session = this.auth.session();
    if (!session) return;
    const context = this.captureSendContext();
    const timeline = this.messagesByConversation();
    const messages = conversationId ? timeline[conversationId] ?? [] : Object.values(timeline).flat();
    // A placeholder stays out of the unread filter. Still reconcile its
    // exact receipt so recovery does not revive a badge for a read message.
    const candidates = messages.filter(message => this.needsAccountReadEvidence(message)).map(message => message.id);
    for (let offset = 0; offset < candidates.length; offset += 500) {
      if (!this.isSendContextCurrent(context)) return;
      const ids = candidates.slice(offset, offset + 500);
      const expected = new Set(ids);
      const state = await firstValueFrom(this.api.post<Array<{ messageId: string; conversationId: string; readAt: string }>>(
        '/messages/sync/read-state', { messageIds: ids }).pipe(timeout(this.chatReadTimeoutMs())));
      if (!this.isSendContextCurrent(context)) return;
      this.recordAccountReadState((state ?? []).filter(record => expected.has(record.messageId))
        .map(record => ({ messageId: record.messageId, conversationId: record.conversationId,
          userId: session.user.id, deviceId: session.device.id, at: record.readAt, opened: false })));
    }
  }

  private recordAccountReadState(records: Array<AccountReadEvidence & { messageId: string }>): void {
    if (!records.length) return;
    const affected = new Map<string, Set<string>>();
    const evidence = this.accountReadEvidence;
    for (const { messageId, ...record } of records) {
      const key = JSON.stringify([record.conversationId, messageId]);
      const previous = evidence.get(key);
      if (!previous || record.opened && !previous.opened
          || record.opened === previous.opened && Date.parse(record.at) < Date.parse(previous.at)) {
        evidence.set(key, record);
      }
      const ids = affected.get(record.conversationId) ?? new Set<string>();
      ids.add(messageId);
      affected.set(record.conversationId, ids);
    }
    const persisted: ChatMessageVm[] = [];
    this.messagesByConversation.update(state => {
      let changed = false;
      const next = { ...state };
      for (const [conversationId, ids] of affected) {
        const messages = state[conversationId];
        if (!messages?.length) continue;
        next[conversationId] = messages.map(message => {
          if (!ids.has(message.id)) return message;
          const updated = this.applyAccountReadEvidence(message);
          if (updated !== message) { changed = true; persisted.push(updated); }
          return updated;
        });
      }
      return changed ? next : state;
    });
    for (const message of persisted) this.persistLocalMessage(message);
    while (evidence.size > MAX_PENDING_READ_EVIDENCE) evidence.delete(evidence.keys().next().value!);
  }

  private applyAccountReadEvidence(message: ChatMessageVm): ChatMessageVm {
    const evidence = this.accountReadEvidence?.get(JSON.stringify([message.conversationId, message.id]));
    if (!evidence || evidence.conversationId !== message.conversationId || evidence.userId !== this.auth.session()?.user.id
      || (message.mine && !evidence.opened)) return message;
    const opening = message.deleteAfterRead && evidence.opened && !this.isViewOnceOpened(message);
    const knownReadAt = message.receipts?.find(receipt => receipt.userId === evidence.userId && receipt.deviceId === evidence.deviceId)?.readAt;
    if (!opening && knownReadAt && Date.parse(knownReadAt) <= Date.parse(evidence.at)) return message;
    // A linked session's read clears our badge even before we can open the envelope.
    // It does not establish a delivery timestamp on this installation.
    const read: ChatMessageVm = {
      ...message, status: message.mine ? message.status : 'visto',
      receipts: mergeReceiptEvidence(message.receipts ?? [], [
        { userId: evidence.userId, deviceId: evidence.deviceId, readAt: evidence.at },
      ]),
    };
    return opening ? this.viewOnceTombstone(read, evidence.at, { deletedByUserId: evidence.userId, deviceId: evidence.deviceId }) : read;
  }

  private mergeMessageReceipts(messageId: string, receipts: DeliveryReceipt[]): void {
    this.messagesByConversation.update((state) => {
      let changed = false;
      const nextState: Record<string, ChatMessageVm[]> = {};
      for (const [conversationId, messages] of Object.entries(state)) {
        nextState[conversationId] = messages.map((message) => {
          if (message.id !== messageId) {
            return message;
          }
          changed = true;
          return this.withOutgoingStatus({ ...message, receipts: mergeReceiptEvidence(message.receipts ?? [], receipts) });
        });
      }
      return changed ? nextState : state;
    });
    this.persistExistingMessage(messageId);
  }

  private withLocalReadReceipt(message: ChatMessageVm, userId: string, deviceId: string, at: string): ChatMessageVm {
    return {
      ...message,
      receipts: this.mergeReceipt(message.receipts ?? [], userId, deviceId, 'read', at),
      status: message.mine ? message.status : 'visto',
    };
  }

  private applyOptimisticReadState(
    conversationId: string,
    unread: ChatMessageVm[],
    userId: string,
    deviceId: string,
    at: string,
    openedMessageIds: string[] = [],
  ): void {
    const unreadIds = new Set(unread.map((message) => message.id));
    const openedIds = new Set(openedMessageIds.filter((id) => unreadIds.has(id)));
    const persistedMessages: ChatMessageVm[] = [];
    this.messagesByConversation.update((state) => {
      const messages = state[conversationId] ?? [];
      if (!messages.length) {
        return state;
      }
      let changed = false;
      const next = messages.map((message) => {
        if (!unreadIds.has(message.id)) {
          return message;
        }
        this.readReceiptSentIds.add(message.id);
        const withReceipt = this.withLocalReadReceipt(message, userId, deviceId, at);
        const nextMessage = message.deleteAfterRead && openedIds.has(message.id) && !this.isViewOnceOpened(message)
          ? this.viewOnceTombstone(withReceipt, at, { deletedByUserId: userId, deviceId })
          : withReceipt;
        persistedMessages.push(nextMessage);
        changed = true;
        return nextMessage;
      });
      return changed ? { ...state, [conversationId]: next } : state;
    });
    persistedMessages.forEach((message) => this.persistLocalMessage(message));
  }

  private applyViewOnceTombstones(
    conversationId: string | null | undefined,
    messageIds: string[],
    at: string,
    options: { includeMine?: boolean; deletedByUserId?: string; deviceId?: string; preservePreview?:boolean } = {},
  ): void {
    const ids = new Set(messageIds.filter(Boolean));
    if (!ids.size) {
      return;
    }
    const persistedMessages: ChatMessageVm[] = [];
    this.messagesByConversation.update((state) => {
      const conversationIds = conversationId ? [conversationId] : Object.keys(state);
      let changed = false;
      const nextState = { ...state };
      for (const id of conversationIds) {
        const messages = state[id] ?? [];
        const next = messages.map((message) => {
          if (!ids.has(message.id) || (!options.includeMine && message.mine) || this.isViewOnceOpened(message)) {
            return message;
          }
          changed = true;
          const tombstone = this.viewOnceTombstone(message, at, options);
          persistedMessages.push(tombstone);
          return tombstone;
        });
        nextState[id] = next;
      }
      return changed ? nextState : state;
    });
    persistedMessages.forEach((message) => this.persistLocalMessage(message));
  }

  private viewOnceTombstone(
    message: ChatMessageVm,
    at: string,
    options: { deletedByUserId?: string; deviceId?: string; preservePreview?:boolean } = {},
  ): ChatMessageVm {
    const file = this.asFile(message.payload);
    if(!options.preservePreview)this.releaseMediaPreview(this.fileId(file));
    const accountKey = this.localAccountKey();
    if (accountKey) void this.history.removeMessage(accountKey, `ratchet-receipt:${message.conversationId}`, message.id).catch(() => undefined);
    return {
      ...message,
      deleteAfterRead: false,
      expiresAt: null,
      decryptError: false,
      status: message.mine ? 'abierto' : 'visto',
      payload: this.viewOnceOpenedPayload(at, options),
    };
  }

  private viewOnceOpenedPayload(
    at: string,
    options: { deletedByUserId?: string; deviceId?: string } = {},
  ): ChatPayload {
    return {
      type: 'view-once-opened',
      event: 'view_once_opened',
      text: 'Mensaje de una vez abierto',
      title: 'Mensaje de una vez abierto',
      at,
      deletedByUserId: options.deletedByUserId ?? null,
      deviceId: options.deviceId ?? null,
    };
  }

  private isViewOnceOpenedPayload(payload: ChatPayload | null | undefined): boolean {
    return payload?.type === 'view-once-opened' || payload?.event === 'view_once_opened';
  }

  private mergeReceipt(
    receipts: DeliveryReceipt[],
    userId: string,
    deviceId: string,
    kind: string,
    at: string,
  ): DeliveryReceipt[] {
    const next = [...receipts];
    let receipt = next.find((item) => item.userId === userId && item.deviceId === deviceId);
    if (!receipt) {
      receipt = { userId, deviceId };
      next.push(receipt);
    }
    const index = next.indexOf(receipt);
    const updated: DeliveryReceipt = { ...receipt };
    if (kind.includes('read')) {
      updated.readAt = earliestReceiptTime(updated.readAt, at);
      updated.deliveredAt = earliestReceiptTime(updated.deliveredAt, at);
    } else if (kind.includes('deliver')) {
      updated.deliveredAt = earliestReceiptTime(updated.deliveredAt, at);
    } else if (kind.includes('delete')) {
      updated.deletedAt = at;
    }
    next[index] = updated;
    return next;
  }

  private applyReactionPayload(
    payload: ChatPayload,
    conversationId: string,
    reactionMessageId: string,
    fallbackAt: string,
    senderUserId: string,
    senderDeviceId: string,
  ): void {
    const targetMessageId = this.stringPayload(payload, 'targetMessageId');
    const emoji = typeof payload.emoji === 'string' ? payload.emoji.trim().slice(0, 16) : '';
    const reactionAction = this.stringPayload(payload, 'reactionAction') === 'remove' ? 'remove' : 'set';
    if (!senderUserId || !targetMessageId || (!emoji && reactionAction !== 'remove')) {
      return;
    }
    const reaction: MessageReaction = {
      emoji,
      userId: senderUserId,
      deviceId: senderDeviceId,
      alias: this.participantAlias(senderUserId).replace(/^@/, ''),
      displayName: this.participantDisplayName(senderUserId),
      profilePhotoDataUrl: this.participantPhoto(senderUserId),
      at: fallbackAt,
      reactionId: reactionMessageId,
    };
    const applied = this.applyReaction(targetMessageId, reaction, conversationId, reactionAction);
    if (!applied) {
      this.queuePendingReaction(targetMessageId, reaction);
    }
  }

  private applyReaction(
    targetMessageId: string,
    reaction: MessageReaction,
    conversationId?: string | null,
    action: 'set' | 'remove' = 'set',
  ): boolean {
    let found = false;
    this.messagesByConversation.update((state) => {
      const conversationIds = conversationId ? [conversationId] : Object.keys(state);
      const nextState = { ...state };
      for (const id of conversationIds) {
        const messages = state[id] ?? [];
        const index = messages.findIndex((message) => message.id === targetMessageId);
        if (index < 0) {
          continue;
        }
        found = true;
        const target = messages[index];
        const existing = target.payload.reactions ?? [];
        const actorKey = this.reactionActorKey(reaction);
        const withoutActor = existing.filter((item) => this.reactionActorKey(item) !== actorKey);
        const nextReactions = action === 'remove' ? withoutActor : [...withoutActor, reaction];
        if (
          existing.length === nextReactions.length &&
          existing.every((item, itemIndex) =>
            item.emoji === nextReactions[itemIndex]?.emoji &&
            this.reactionActorKey(item) === this.reactionActorKey(nextReactions[itemIndex] ?? item))
        ) {
          return state;
        }
        const nextMessages = [...messages];
        nextMessages[index] = {
          ...target,
          payload: {
            ...target.payload,
            reactions: nextReactions,
          },
        };
        nextState[id] = nextMessages;
        break;
      }
      return found ? nextState : state;
    });
    return found;
  }

  private applyEditPayload(payload: ChatPayload, conversationId: string, senderUserId: string): void {
    const targetMessageId = this.stringPayload(payload, 'targetMessageId');
    const newText = this.stringPayload(payload, 'newText').trim();
    if (!targetMessageId || !newText) {
      return;
    }
    this.messagesByConversation.update((state) => {
      const messages = state[conversationId] ?? [];
      let changed = false;
      const next = messages.map((message) => {
        if (
          message.id !== targetMessageId ||
          message.senderUserId !== senderUserId ||
          this.asFile(message.payload) ||
          message.payload.type === 'system'
        ) {
          return message;
        }
        changed = true;
        return {
          ...message,
          status: 'editado',
          payload: {
            ...message.payload,
            text: newText,
          },
        };
      });
      return changed ? { ...state, [conversationId]: next } : state;
    });
  }

  private canControlMessage(messageId: string, conversationId: string, senderUserId: string): boolean {
    const target = (this.messagesByConversation()[conversationId] ?? []).find((message) => message.id === messageId);
    return Boolean(target && target.senderUserId === senderUserId);
  }

  private applyMessageDeleted(payload: unknown): void {
    const value = payload as {
      messageId?: unknown;
      conversationId?: unknown;
      reason?: unknown;
      deletedByUserId?: unknown;
      deviceId?: unknown;
      at?: unknown;
    };
    const messageId = typeof value?.messageId === 'string' ? value.messageId : null;
    const conversationId = typeof value?.conversationId === 'string' ? value.conversationId : null;
    if (!messageId) {
      return;
    }
    this.forgetHistoryMessage(messageId);
    if (String(value.reason || '').toLowerCase() === 'view_once') {
      this.applyViewOnceTombstones(conversationId, [messageId], typeof value.at === 'string' ? value.at : new Date().toISOString(), {
        includeMine: true,
        deletedByUserId: typeof value.deletedByUserId === 'string' ? value.deletedByUserId : undefined,
        deviceId: typeof value.deviceId === 'string' ? value.deviceId : undefined,
      });
      return;
    }
    this.messagesByConversation.update((state) => {
      const ids = conversationId ? [conversationId] : Object.keys(state);
      let changed = false;
      const nextState = { ...state };
      for (const id of ids) {
        const nextMessages = (state[id] ?? []).filter((message) => message.id !== messageId);
        if (nextMessages.length !== (state[id] ?? []).length) {
          nextState[id] = nextMessages;
          changed = true;
        }
      }
      return changed ? nextState : state;
    });
    if (conversationId) {
      this.removeLocalMessage(conversationId, messageId);
    } else {
      for (const id of Object.keys(this.messagesByConversation())) {
        this.removeLocalMessage(id, messageId);
      }
    }
  }

  private applyChatCleared(payload: unknown): void {
    const value = payload as { conversationId?: unknown; mode?: unknown };
    const conversationId = typeof value?.conversationId === 'string' ? value.conversationId : null;
    if (!conversationId) {
      return;
    }
    this.forgetConversationHistory(conversationId);
    void this.textOutbox?.pauseConversation(conversationId).then(resume => resume()).catch(() => undefined);
    if (value.mode === 'deleted') {
      this.conversations.update((items) => items.filter((conversation) => conversation.id !== conversationId));
      if (this.selectedConversationId() === conversationId) {
        this.selectedConversationId.set(null);
        this.persistSelectedConversationId(null);
      }
    }
    this.messagesByConversation.update((state) => ({ ...state, [conversationId]: [] }));
    this.conversationPaging.update((state) => {
      const next = { ...state };
      delete next[conversationId];
      return next;
    });
    const accountKey = this.localAccountKey();
    if (accountKey) {
      void this.history.removeConversationMessages(accountKey, conversationId).catch(() => undefined);
    }
  }

  private async applyTyping(payload: unknown): Promise<void> {
    const current = this.auth.session();
    const value = payload as {
      conversationId?: string;
      senderUserId?: string;
      senderDeviceId?: string;
      encryptedState?: string;
    };
    if (!current || !value?.conversationId || !value.senderUserId || value.senderUserId === current.user.id) {
      return;
    }

    let state: { kind?: unknown; at?: unknown } | null = null;
    try {
      const envelope = JSON.parse(value.encryptedState || '{}') as {
        v?: number;
        kind?: unknown;
        at?: unknown;
        recipients?: RecipientCipherRequest[];
      };
      if (envelope.v === 1 && Array.isArray(envelope.recipients)) {
        const recipients = this.ownRecipientCandidates(envelope.recipients, current.user.id, current.device.id);
        state = await this.decryptOwnRecipientPayload(
          current.user.id,
          current.user.alias,
          current.device.id,
          recipients,
        );
      } else if (envelope.kind === 'typing' || envelope.kind === 'stopped') {
        // Compatibilidad temporal con clientes anteriores; los nuevos siempre envian sobres E2EE.
        state = envelope;
      }
    } catch {
      return;
    }
    const kind = state?.kind === 'stopped' ? 'stopped' : state?.kind === 'typing' ? 'typing' : null;
    if (!kind) {
      return;
    }

    const timerKey = `typing:${value.conversationId}:${value.senderUserId}:${value.senderDeviceId || ''}`;
    const eventAt = Date.parse(typeof state?.at === 'string' ? state.at : '') || Date.now();
    if (eventAt < (this.typingEventAt.get(timerKey) ?? 0)) {
      return;
    }
    this.typingEventAt.set(timerKey, eventAt);

    const label = this.contactLabel(value.senderUserId);
    this.typingByConversation.update((state) => {
      const names = new Set(state[value.conversationId!] ?? []);
      if (kind === 'stopped') {
        names.delete(label);
      } else {
        names.add(label);
      }
      return { ...state, [value.conversationId!]: [...names] };
    });

    const existing = this.typingTimers.get(timerKey);
    if (existing) {
      window.clearTimeout(existing);
      this.typingTimers.delete(timerKey);
    }
    if (kind !== 'stopped') {
      this.typingTimers.set(timerKey, window.setTimeout(() => {
        this.typingTimers.delete(timerKey);
        this.typingEventAt.delete(timerKey);
        this.typingByConversation.update((state) => {
          const names = new Set(state[value.conversationId!] ?? []);
          names.delete(label);
          return { ...state, [value.conversationId!]: [...names] };
        });
      }, 3700));
    }
  }

  private applyPresence(payload: PresenceResponse | unknown): void {
    const value = payload as PresenceResponse;
    if (!value?.userId) {
      return;
    }
    this.presenceByUser.update((state) => ({ ...state, [value.userId]: value }));
  }

  private async refreshPresenceForConversations(): Promise<void> {
    if (!this.auth.isAuthenticated() || !this.signalr.connected()) {
      return;
    }
    const currentUserId = this.auth.session()?.user.id;
    const userIds = this.conversations()
      .flatMap((conversation) => conversation.participants)
      .filter((participant) => !participant.removedAt && participant.userId !== currentUserId)
      .map((participant) => participant.userId);
    const presence = await this.signalr.presence(userIds).catch(() => []);
    if (presence.length) {
      this.presenceByUser.update((state) => ({
        ...state,
        ...Object.fromEntries(presence.map((item) => [item.userId, item])),
      }));
    }
  }

  private async rejoinSelectedConversation(): Promise<void> {
    const conversationId = this.selectedConversationId();
    if (conversationId) {
      await this.signalr.joinConversation(conversationId).catch(() => undefined);
    }
  }

  private contactLabel(userId: string): string {
    return this.displayProfileName(this.profileForUser(userId)) || 'Contacto';
  }

  private conversationPrimaryPerson(conversation: Conversation): LocalProfile | null {
    const currentUserId = this.auth.session()?.user.id;
    if (currentUserId && this.isSelfConversation(conversation)) return this.participantProfile(currentUserId);
    const other = conversation.participants.find((participant) => participant.userId !== currentUserId && !participant.removedAt);
    return other ? this.participantProfile(other.userId) : null;
  }

  private isGroupConversation(conversation: Conversation | null | undefined): boolean {
    return String(conversation?.type || '').toLowerCase() === 'group';
  }

  private isDirectConversation(conversation: Conversation | null | undefined): boolean {
    return String(conversation?.type || '').toLowerCase() === 'direct';
  }

  isSelfConversation(conversation: Conversation | null | undefined): boolean {
    const userId = this.auth.session()?.user.id;
    return !!conversation && !!userId && this.isDirectConversation(conversation)
      && conversation.participants.length === 1
      && conversation.participants[0].userId === userId && !conversation.participants[0].removedAt;
  }

  private normalizedGroupSettings(settings: Partial<GroupSettings> | null | undefined): GroupSettings {
    return {
      editInfo: settings?.editInfo === 'all' ? 'all' : 'admins',
      sendMessages: settings?.sendMessages === 'admins' ? 'admins' : 'all',
      addMembers: settings?.addMembers === 'all' ? 'all' : 'admins',
    };
  }

  private normalizedGroupAdmins(conversation: Conversation | null | undefined): string[] {
    const activeParticipants = (conversation?.participants ?? []).filter(participant => !participant.removedAt);
    const roleAdmins = (conversation?.participants ?? [])
      .filter((participant) => !participant.removedAt && ['owner', 'admin'].includes(String(participant.role || '').toLowerCase()))
      .map((participant) => participant.userId)
      .filter(Boolean);
    if (!conversation?.id.startsWith('local-group-')) return [...new Set(roleAdmins)];
    const explicit = (conversation.admins ?? []).filter(userId => activeParticipants.some(participant => participant.userId === userId));
    const fallback = roleAdmins.length || explicit.length ? [] : [activeParticipants[0]?.userId].filter(Boolean);
    return [...new Set([...roleAdmins, ...explicit, ...fallback])];
  }

  private async setGroupConversationLocal(conversation: Conversation): Promise<Conversation> {
    const next = this.applyLocalConversationState([conversation])[0];
    this.rememberConversationParticipants([next]);
    this.conversations.update((items) => items.map((item) => item.id === next.id ? next : item).sort(this.compareConversations));
    const accountKey = this.localAccountKey();
    if (accountKey) {
      await this.history.putConversations(accountKey, [next]).catch(() => undefined);
    }
    return next;
  }

  private mergeGroupConversationConfirmation(local: Conversation, confirmed: Conversation | null | undefined): Conversation {
    if (!confirmed || confirmed.id !== local.id || !this.isGroupConversation(confirmed)
      || !confirmed.participants?.length || !this.isCurrentUserActiveInConversation(confirmed)) {
      throw new Error('No pudimos confirmar el cambio del grupo.');
    }
    return {
      ...local,
      ...confirmed,
      groupName: confirmed.groupName ?? confirmed.title ?? local.groupName ?? null,
      groupAvatar: confirmed.groupAvatar === undefined ? local.groupAvatar ?? null : confirmed.groupAvatar,
      title: confirmed.groupName ?? confirmed.title ?? local.title ?? null,
      groupManagementVersion: confirmed.groupManagementVersion ?? 0,
      settings: confirmed.settings ?? local.settings,
      admins: this.normalizedGroupAdmins(confirmed),
      participantIds: confirmed.participants.filter(participant => !participant.removedAt).map(participant => participant.userId),
    };
  }

  private async persistGroupConversation(conversation: Conversation, patch: Record<string, unknown>): Promise<void> {
    const scope = this.captureSendContext();
    const confirmed = await firstValueFrom(this.api.patch<Conversation>(`/conversations/${encodeURIComponent(conversation.id)}`, patch));
    this.assertSendContext(scope);
    await this.setGroupConversationLocal(this.mergeGroupConversationConfirmation(conversation, confirmed));
  }

  private conversationPeople(conversation: Conversation): LocalProfile[] {
    const currentUserId = this.auth.session()?.user.id;
    return conversation.participants
      .filter((participant) => participant.userId !== currentUserId && !participant.removedAt)
      .map((participant) => this.participantProfile(participant.userId) ?? this.normalizeProfile(participant))
      .filter((profile): profile is LocalProfile => Boolean(profile));
  }

  private profileForUser(userId: string | null | undefined): LocalProfile | null {
    if (!userId) {
      return null;
    }
    return this.profilesByUserId()[userId] ?? null;
  }

  private displayProfileName(profile: LocalProfile | null | undefined): string {
    return identityDisplayName(profile);
  }

  private rememberConversationParticipants(conversations: Conversation[], source: 'summary' | 'cache' | 'launch' = 'summary'): void {
    const profiles = conversations.flatMap((conversation) => conversation.participants ?? []).map(participant => source === 'cache'
      ? { ...participant, phone: undefined, profilePhotoDataUrl: undefined } : participant);
    // Participant summaries frequently contain only an alias. Empty fields in
    // these summaries are not evidence that a known photo or name was removed.
    this.rememberProfiles(profiles, source === 'summary', source);
  }

  private rememberProfiles(
    profiles: Array<ProfileSource | null | undefined>,
    persist = false,
    source: ProfileSourceKind = 'authoritative',
  ): LocalProfile[] {
    const normalized = profiles
      .map((profile) => this.normalizeProfile(profile, source === 'authoritative'))
      .filter((profile): profile is LocalProfile => Boolean(profile));
    if (!normalized.length) {
      return [];
    }
    this.profilesByUserId.update((state) => {
      let changed = false;
      const next = { ...state };
      for (const profile of normalized) {
        const previous: LocalProfile = next[profile.userId] ?? { userId: profile.userId };
        const previousSource = this.profileSources.get(profile.userId);
        const previousTime = Date.parse(previous.cachedAt || previous.updatedAt || '') || 0;
        const incomingTime = Date.parse(profile.cachedAt || profile.updatedAt || '') || 0;
        const fromCache = source === 'cache' || source === 'launch';
        const newerCache = fromCache && previousSource !== 'authoritative' && incomingTime > previousTime;
        const field = (key: 'alias' | 'displayName' | 'phone' | 'bio' | 'profilePhotoDataUrl') => {
          if (profile[key] === undefined) return previous[key];
          if (source === 'summary' && !profile[key]) return previous[key];
          // Older client versions stamped sparse SQL records as fresh. Their
          // empty fields cannot remove a known value; a full server response
          // still applies explicit removals immediately.
          if (source === 'cache' && !profile[key] && previous[key]) return previous[key];
          if (source === 'cache' && previousSource === 'launch' && previous[key] === null
            && (key === 'phone' || key === 'profilePhotoDataUrl')) return null;
          if (source !== 'authoritative' && previous[key] !== undefined) {
            // A complete response owns its fields for this session. Otherwise
            // a newer SQL profile may enrich/replace a launch snapshot, while
            // an unversioned empty cache can still be filled by richer cache.
            const fillsUnversionedEmpty = fromCache && previousSource !== 'authoritative'
              && !previous[key] && !previousTime && Boolean(profile[key]);
            if (!newerCache && !fillsUnversionedEmpty) return previous[key];
          }
          return profile[key] || null;
        };
        const alias = field('alias');
        const updateTimes = source === 'authoritative' || newerCache;
        const merged = {
          ...previous,
          ...Object.fromEntries(Object.entries(profile).filter(([, value]) => value !== undefined)),
          alias,
          isPrivateAccount: source === 'authoritative'
            ? profile.isPrivateAccount ?? previous.isPrivateAccount
            : previous.isPrivateAccount ?? profile.isPrivateAccount,
          aliasLower: alias?.toLowerCase() ?? previous.aliasLower,
          displayName: field('displayName'),
          phone: field('phone'),
          bio: field('bio'),
          profilePhotoDataUrl: field('profilePhotoDataUrl'),
          updatedAt: updateTimes ? profile.updatedAt || previous.updatedAt : previous.updatedAt || profile.updatedAt,
          cachedAt: updateTimes ? profile.cachedAt || previous.cachedAt : previous.cachedAt || profile.cachedAt,
        } satisfies LocalProfile;
        next[profile.userId] = merged;
        if (source === 'authoritative' || !previousSource
          || (fromCache && previousSource === 'summary') || (source === 'launch' && newerCache)) {
          this.profileSources.set(profile.userId, source);
        }
        changed = true;
      }
      return changed ? next : state;
    });
    if (persist) {
      // Persist the merged record; writing a sparse participant would erase
      // the richer profile on the next cold launch.
      const merged = this.profilesByUserId();
      const accountKey = this.localAccountKey();
      if (accountKey) void this.history.putProfiles(accountKey, normalized.map((profile) => merged[profile.userId])).catch(() => undefined);
    }
    this.syncProfileCollections(normalized.map((profile) => profile.userId));
    return normalized;
  }

  private normalizeProfile(profile: ProfileSource | null | undefined, timestampIfMissing = true): LocalProfile | null {
    const userId = this.firstText(profile?.userId, profile?.id);
    if (!userId) {
      return null;
    }
    const has = (key: keyof ProfileSource) => profile?.[key] !== undefined;
    const alias = has('alias') ? this.firstText(profile?.alias) : undefined;
    const authoritative = has('displayName') || has('phone') || has('bio') || has('profilePhotoDataUrl');
    return {
      userId,
      id: userId,
      nivraNumber: profile?.nivraNumber,
      isPrivateAccount: profile?.isPrivateAccount,
      alias,
      aliasLower: alias?.toLowerCase() ?? '',
      displayName: has('displayName') ? this.firstText(profile?.displayName) : undefined,
      phone: has('phone') ? this.firstText(profile?.phone) : undefined,
      bio: has('bio') ? this.firstText(profile?.bio) : undefined,
      profilePhotoDataUrl: has('profilePhotoDataUrl') ? this.firstText(profile?.profilePhotoDataUrl) : undefined,
      isDiscoverable: profile?.isDiscoverable,
      allowStoryReposts: profile?.allowStoryReposts,
      isContact: profile?.isContact,
      isMutualContact: profile?.isMutualContact,
      isFavorite: profile?.isFavorite,
      friendshipState: has('friendshipState') ? profile?.friendshipState ?? null : undefined,
      updatedAt: profile?.updatedAt || (authoritative && timestampIfMissing ? new Date().toISOString() : undefined),
      cachedAt: profile?.cachedAt || (authoritative && timestampIfMissing ? new Date().toISOString() : undefined),
    };
  }

  private firstText(...values: unknown[]): string {
    for (const value of values) {
      if (typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }
    return '';
  }

  private async hydrateConversationProfiles(conversations: Conversation[]): Promise<void> {
    if (!this.auth.isAuthenticated()) {
      return;
    }
    const currentUserId = this.auth.session()?.user.id;
    const userIds = [...new Set(conversations
      .flatMap((conversation) => conversation.participants)
      .filter((participant) => !participant.removedAt && participant.userId !== currentUserId)
      .map((participant) => participant.userId)
      .filter(Boolean))];
    for (const userId of userIds) {
      const profile = this.profileForUser(userId);
      const cachedAt = Date.parse(profile?.cachedAt || '') || 0;
      const complete = profile?.alias && profile.displayName !== undefined && profile.profilePhotoDataUrl !== undefined;
      if ((complete && Date.now() - cachedAt < 120_000) || this.profileFetchInFlight.has(userId)) {
        continue;
      }
      void this.refreshProfile(userId);
    }
  }

  private async refreshProfile(userId: string): Promise<void> {
    if (!userId || this.profileFetchInFlight.has(userId) || (this.profileRetryAfter.get(userId) || 0) > Date.now()) {
      return;
    }
    const accountUserId = this.auth.session()?.user.id;
    const epoch = this.launchCacheEpoch;
    const profileRevision = this.profileUpdateRevisions?.get(userId) ?? 0;
    this.profileFetchInFlight.set(userId, epoch);
    // A large group must not open a directory request per member at once and
    // exhaust the shared database pool. Pass completed slots to queued readers.
    if (this.profileRequestsActive >= 3) {
      await new Promise<void>((resolve) => this.profileRequestWaiters.push(resolve));
    } else {
      this.profileRequestsActive += 1;
    }
    try {
      if (this.auth.session()?.user.id !== accountUserId || this.launchCacheEpoch !== epoch) return;
      const person = await firstValueFrom(this.api.get<UserSummary>(`/directory/users/${encodeURIComponent(userId)}`)
        .pipe(timeout(this.chatReadTimeoutMs())));
      if (this.auth.session()?.user.id !== accountUserId || this.launchCacheEpoch !== epoch) return;
      if ((this.profileUpdateRevisions?.get(userId) ?? 0) !== profileRevision) return;
      this.profileRetryAfter.delete(userId);
      this.rememberProfiles([person], true);
    } catch (error) {
      // A timeout/offline response must not erase a verified local photo.
      const status = (error as { status?: number })?.status;
      if ((status === 404 || status === 403) && this.auth.session()?.user.id === accountUserId
        && this.launchCacheEpoch === epoch && (this.profileUpdateRevisions?.get(userId) ?? 0) === profileRevision) {
        this.rememberProfiles([{ userId, profilePhotoDataUrl: null, phone: null }], true);
        this.profileRetryAfter.set(userId, Date.now() + 120_000);
      } else if (this.auth.session()?.user.id === accountUserId && this.launchCacheEpoch === epoch) {
        this.profileRetryAfter.set(userId, Date.now() + 30_000);
      }
    } finally {
      if (this.profileFetchInFlight.get(userId) === epoch) this.profileFetchInFlight.delete(userId);
      const nextReader = this.profileRequestWaiters.shift();
      if (nextReader) nextReader();
      else this.profileRequestsActive -= 1;
      if (this.auth.session()?.user.id === accountUserId && this.launchCacheEpoch === epoch
        && (this.profileUpdateRevisions?.get(userId) ?? 0) !== profileRevision) {
        void this.refreshProfile(userId);
      }
    }
  }

  private syncProfileCollections(userIds: string[]): void {
    const changedIds = new Set(userIds);
    if (!changedIds.size) {
      return;
    }
    const profiles = this.profilesByUserId();
    this.contacts.update((items) => {
      let changed = false;
      const next = items.map((contact) => {
        const profile = changedIds.has(contact.userId) ? profiles[contact.userId] : null;
        if (!profile) {
          return contact;
        }
        changed = true;
        return {
          ...contact,
          nivraNumber: profile.nivraNumber ?? contact.nivraNumber,
          isPrivateAccount: profile.isPrivateAccount ?? contact.isPrivateAccount,
          alias: profile.alias || contact.alias,
          displayName: profile.displayName !== undefined ? profile.displayName : contact.displayName,
          phone: profile.phone !== undefined ? profile.phone : contact.phone,
          bio: profile.bio !== undefined ? profile.bio : contact.bio,
          profilePhotoDataUrl: profile.profilePhotoDataUrl !== undefined
            ? profile.profilePhotoDataUrl
            : contact.profilePhotoDataUrl,
          isFavorite: profile.isFavorite ?? contact.isFavorite,
          isMutualContact: profile.isMutualContact ?? contact.isMutualContact,
        };
      });
      return changed ? next : items;
    });
    this.directoryResults.update((items) => {
      let changed = false;
      const next = items.map((person) => {
        if (!changedIds.has(person.id) || !profiles[person.id]) {
          return person;
        }
        changed = true;
        return this.profileSummary(person);
      });
      return changed ? next : items;
    });
  }

  private isArchivedConversationRecord(conversation: Conversation): boolean {
    return Boolean(conversation.archivedAt || conversation.isArchived);
  }

  private isPinnedConversationRecord(conversation: Conversation): boolean {
    return Boolean(conversation.pinnedAt || conversation.isPinned);
  }

  private isMutedConversationRecord(conversation: Conversation): boolean {
    return Boolean(conversation.mutedAt || conversation.isMuted);
  }

  private readConversationFlag(kind: ConversationFlagKind): Set<string> {
    try {
      const values = JSON.parse(localStorage.getItem(this.conversationFlagKey(kind)) || '[]') as string[];
      return new Set(Array.isArray(values) ? values.filter(Boolean) : []);
    } catch {
      return new Set();
    }
  }

  private writeConversationFlag(kind: ConversationFlagKind, conversationId: string, enabled: boolean): void {
    const values = this.readConversationFlag(kind);
    if (enabled) {
      values.add(conversationId);
    } else {
      values.delete(conversationId);
    }
    localStorage.setItem(this.conversationFlagKey(kind), JSON.stringify([...values]));
  }

  private conversationFlagKey(kind: ConversationFlagKind): string {
    const userId = this.auth.session()?.user.id || 'anonymous';
    return `nivra.${kind}Conversations.${userId}`;
  }

  private applyLocalConversationState(conversations: Conversation[]): Conversation[] {
    const archived = this.readConversationFlag('archived');
    const blocked = this.readConversationFlag('blocked');
    const pinned = this.readConversationFlag('pinned');
    const muted = this.readConversationFlag('muted');
    const now = new Date().toISOString();
    const current = new Map(this.conversations().map(item => [item.id, item.inboxState]));
    const userId = this.pendingInboxStates?.size ? this.auth.session()?.user.id : null;
    return conversations.map((conversation) => {
      let saved = current.get(conversation.id);
      if (userId) {
        const key = JSON.stringify([userId, conversation.id]);
        const pending = this.pendingInboxStates.get(key);
        if (pending && pending.revision > (saved?.revision ?? -1)) saved = pending;
        this.pendingInboxStates.delete(key);
      }
      const incoming = conversation.inboxState;
      const inboxState = this.validConversationInboxState(incoming) && incoming.revision > (saved?.revision ?? -1)
        ? incoming : saved;
      const isArchived = Boolean(conversation.archivedAt || conversation.isArchived || archived.has(conversation.id));
      const isPinned = Boolean(conversation.pinnedAt || conversation.isPinned || pinned.has(conversation.id));
      const isMuted = Boolean(conversation.mutedAt || conversation.isMuted || muted.has(conversation.id));
      const base = {
        ...conversation,
        ...(inboxState || incoming !== undefined ? { inboxState } : {}),
        archivedAt: isArchived ? conversation.archivedAt || now : null,
        blockedAt: conversation.blockedAt ?? (blocked.has(conversation.id) ? now : null),
        pinnedAt: isPinned ? conversation.pinnedAt || now : null,
        mutedAt: isMuted ? conversation.mutedAt || now : null,
        isArchived,
        isPinned,
        isMuted,
      };
      return this.isGroupConversation(base)
        ? {
            ...base,
            admins: this.normalizedGroupAdmins(base),
            settings: this.normalizedGroupSettings(base.settings),
            groupName: this.firstText(base.groupName, base.title) || null,
            groupAvatar: base.groupAvatar ?? null,
          }
        : base;
    });
  }

  private async updateConversationLocalState(
    conversation: Conversation,
    patch: Partial<Pick<Conversation, 'archivedAt' | 'blockedAt' | 'pinnedAt' | 'mutedAt' | 'isArchived' | 'isPinned' | 'isMuted'>>,
  ): Promise<void> {
    const current = this.conversations().find((item) => item.id === conversation.id) ?? conversation;
    const next = this.applyLocalConversationState([{
      ...current,
      ...patch,
    }])[0];
    this.conversations.update((items) => items.map((item) => item.id === next.id ? next : item).sort(this.compareConversations));
    const accountKey = this.localAccountKey();
    if (accountKey) {
      await this.history.putConversations(accountKey, [next]).catch(() => undefined);
    }
  }

  private isCurrentUserActiveInConversation(conversation: Conversation): boolean {
    const currentUserId = this.auth.session()?.user.id;
    if (!currentUserId) {
      return true;
    }
    return conversation.participants.some((participant) => participant.userId === currentUserId && !participant.removedAt);
  }

  private async removeConversationLocally(conversationId: string): Promise<void> {
    if (!conversationId) {
      return;
    }
    this.forgetConversationHistory(conversationId);
    void this.textOutbox?.pauseConversation(conversationId).then(resume => resume()).catch(() => undefined);
    this.messagesByConversation.update(state => {
      const next = { ...state }; delete next[conversationId]; return next;
    });
    this.conversations.update((items) => items.filter((item) => item.id !== conversationId));
    this.conversationPaging.update((state) => {
      const next = { ...state };
      delete next[conversationId];
      return next;
    });
    if (this.selectedConversationId() === conversationId) {
      const nextId = this.conversations()[0]?.id ?? null;
      this.selectedConversationId.set(nextId);
      this.persistSelectedConversationId(nextId);
    }
    const accountKey = this.localAccountKey();
    if (accountKey) {
      await this.history.removeConversation(accountKey, conversationId).catch(() => undefined);
    }
  }

  private restoreSelectedConversationId(): void {
    const conversationId = this.initialSelectedConversationId();
    if (conversationId !== this.selectedConversationId()) {
      this.selectedConversationId.set(conversationId);
    }
  }

  private ensureSelectedConversation(): void {
    const conversations = this.conversations();
    const selected = this.selectedConversationId();
    if (selected && conversations.some((conversation) => conversation.id === selected)) {
      this.persistSelectedConversationId(selected);
      return;
    }
    this.selectedConversationId.set(null);
    this.persistSelectedConversationId(null);
  }

  private initialSelectedConversationId(): string | null {
    return localStorage.getItem(this.selectedConversationStorageKey())
      || localStorage.getItem('nivra.selectedConversationId');
  }

  private persistSelectedConversationId(conversationId: string | null): void {
    const scopedKey = this.selectedConversationStorageKey();
    if (conversationId) {
      localStorage.setItem(scopedKey, conversationId);
      localStorage.setItem('nivra.selectedConversationId', conversationId);
      return;
    }
    localStorage.removeItem(scopedKey);
    localStorage.removeItem('nivra.selectedConversationId');
  }

  private selectedConversationStorageKey(): string {
    const userId = this.auth.session()?.user.id;
    return userId ? `nivra.selectedConversationId.${userId}` : 'nivra.selectedConversationId';
  }

  private relativeTime(value: string): string {
    const delta = Date.now() - Date.parse(value);
    if (!Number.isFinite(delta) || delta < 0) {
      return 'recientemente';
    }
    const minutes = Math.floor(delta / 60000);
    if (minutes < 1) {
      return 'ahora';
    }
    if (minutes < 60) {
      return `hace ${minutes} min`;
    }
    const hours = Math.floor(minutes / 60);
    if (hours < 24) {
      return `hace ${hours} h`;
    }
    const days = Math.floor(hours / 24);
    return `hace ${days} d`;
  }

  private resetInMemoryState(): void {
    this.messageLoadGeneration += 1;
    this.resetRefreshState();
    this.messageLoadCounts.set({});
    this.historyRecoveryInFlight = null;
    this.historyRecoveryScope = null;
    this.pendingHistoryEnvelopes.clear();
    this.removedHistoryMessageIds.clear();
    this.conversationHistoryGenerations.clear();
    this.launchCacheEpoch += 1;
    if (this.launchCacheSaveTimer !== null) window.clearTimeout(this.launchCacheSaveTimer);
    this.launchCacheSaveTimer = null;
    this.launchPreviews.set({});
    this.launchPreviewAt.set({});
    this.revokeMediaPreviews();
    this.hasBootstrappedSession = false;
    this.conversations.set([]);
    this.selectedConversationId.set(null);
    this.contacts.set([]);
    this.messagesByConversation.set({});
    this.conversationPaging.set({});
    this.mediaPreviews.set({});
    this.directoryResults.set([]);
    this.profilesByUserId.set({});
    this.profileSources.clear();
    this.typingByConversation.set({});
    this.presenceByUser.set({});
    this.directories.clear();
    this.readReceiptSentIds.clear();
    this.accountReadEvidence?.clear();
    this.pendingInboxStates?.clear();
    this.pendingPublicReceipts?.clear();
    this.pendingReactionsByMessageId.clear();
    this.pendingReactionSends.clear();
    this.lastTypingSentAt = 0;
    this.syncInFlight = false;
    this.selectedConversationLoadId += 1;
    this.typingTimers.forEach((timer) => window.clearTimeout(timer));
    this.typingTimers.clear();
    this.typingEventAt.clear();
    this.profileFetchInFlight.clear();
    this.profileUpdateRevisions.clear();
    this.contactsFetchInFlight = null;
    this.profileRetryAfter.clear();
    this.expiryTimers.forEach((timer) => window.clearTimeout(timer));
    this.expiryTimers.clear();
    this.directoryCachedAt.clear();
  }

  private pauseForLoggedOutSession(): void {
    this.messageLoadGeneration += 1;
    this.resetRefreshState();
    this.messageLoadCounts.set({});
    this.historyRecoveryInFlight = null;
    this.historyRecoveryScope = null;
    this.pendingHistoryEnvelopes.clear();
    this.removedHistoryMessageIds.clear();
    this.conversationHistoryGenerations.clear();
    this.launchCacheEpoch += 1;
    if (this.launchCacheSaveTimer !== null) window.clearTimeout(this.launchCacheSaveTimer);
    this.launchCacheSaveTimer = null;
    this.launchPreviews.set({});
    this.launchPreviewAt.set({});
    this.hasBootstrappedSession = false;
    this.directories.clear();
    this.directoryCachedAt.clear();
    this.readReceiptSentIds.clear();
    this.accountReadEvidence?.clear();
    this.pendingPublicReceipts?.clear();
    this.pendingReactionsByMessageId.clear();
    this.pendingReactionSends.clear();
    this.conversationPaging.set({});
    this.lastTypingSentAt = 0;
    this.syncInFlight = false;
    this.selectedConversationLoadId += 1;
    this.typingTimers.forEach((timer) => window.clearTimeout(timer));
    this.typingTimers.clear();
    this.typingEventAt.clear();
    this.profileFetchInFlight.clear();
    this.profileUpdateRevisions.clear();
    this.contactsFetchInFlight = null;
    this.profileRetryAfter.clear();
    this.expiryTimers.forEach((timer) => window.clearTimeout(timer));
    this.expiryTimers.clear();
  }

  private revokeMediaPreviews(): void {
    Object.values(this.mediaPreviews()).forEach((preview) => {
      if (preview?.url) {
        URL.revokeObjectURL(preview.url);
      }
    });
  }

  private resetRefreshState(): void {
    this.recentLiveMessageIds?.clear();
    this.linkedMessageHints?.clear();
    if (this.linkedHintTimer !== undefined) window.clearTimeout(this.linkedHintTimer);
    this.linkedHintTimer = undefined;
    this.linkedHintRunning = false;
    this.liveIndexChanges?.clear();
    this.recoveredControlIds?.clear();
    if (this.deviceRetryTimer !== undefined) window.clearTimeout(this.deviceRetryTimer);
    this.deviceRetryTimer = undefined;
    this.pendingDeviceRetries?.clear();
    this.networkRecovery?.reset();
    this.historyRecoveryNetwork?.reset();
    this.localHistoryCheckState?.set('idle');
    this.lastHistoryRecoveryError = null;
    this.historyRecoveryAutomaticAttempts = 0;
    this.lastMessageSyncError = null;
    this.refreshChatsInFlight = null;
    this.resumeSyncInFlight = null;
    this.messageSyncInFlight = null;
    this.cancelCatchup();
    this.syncCatchupPending = false;
    this.messageSyncCursors?.clear();
    this.bootstrapInFlight = null;
    this.listUpdateCount = 0;
    this.listUpdating.set(false);
    this.loading.set(false);
    this.syncError.set('');
    this.lastSyncedAt.set(null);
  }

  private applyPendingReactions(message: ChatMessageVm): ChatMessageVm {
    const pending = this.pendingReactionsByMessageId.get(message.id);
    if (!pending?.length) {
      return message;
    }

    let nextReactions = [...(message.payload.reactions ?? [])];
    let changed = false;
    for (const reaction of pending) {
      const actorKey = this.reactionActorKey(reaction);
      const withoutActor = nextReactions.filter((item) => this.reactionActorKey(item) !== actorKey);
      if (withoutActor.length !== nextReactions.length) {
        changed = true;
      }
      nextReactions = withoutActor;
      if (reaction.emoji) {
        nextReactions.push(reaction);
        changed = true;
      }
    }

    this.pendingReactionsByMessageId.delete(message.id);
    return changed
      ? { ...message, payload: { ...message.payload, reactions: nextReactions } }
      : message;
  }

  private queuePendingReaction(messageId: string, reaction: MessageReaction): void {
    if (!messageId) {
      return;
    }
    const pending = this.pendingReactionsByMessageId.get(messageId) ?? [];
    const actorKey = this.reactionActorKey(reaction);
    this.pendingReactionsByMessageId.set(messageId, [
      ...pending.filter((item) => this.reactionActorKey(item) !== actorKey),
      reaction,
    ]);
  }

  private reactionActorKey(reaction: MessageReaction): string {
    return reaction.userId || reaction.deviceId || reaction.alias || reaction.displayName || 'unknown';
  }

  private stringPayload(payload: ChatPayload, key: string): string {
    const value = payload[key];
    return typeof value === 'string' ? value : '';
  }

  private isTransientMessageSendError(error: unknown): boolean {
    const status = Number((error as { status?: unknown } | null)?.status);
    return status === 0 || [408, 425, 429, 500, 502, 503, 504].includes(status);
  }

  private captureSendContext(): ChatSendContext {
    const current = this.auth.session();
    if (!current?.user.id || !current.device.id) {
      throw new Error('Inicia sesión antes de enviar un mensaje.');
    }
    return { userId: current.user.id, deviceId: current.device.id, generation: this.auth.sessionGeneration?.() };
  }

  private isSendContextCurrent(context: ChatSendContext): boolean {
    const current = this.auth.session();
    return current?.user.id === context.userId && current?.device.id === context.deviceId
      && this.auth.sessionGeneration?.() === context.generation;
  }

  private assertSendContext(context: ChatSendContext): void {
    if (!this.isSendContextCurrent(context)) {
      throw new Error('La cuenta o el dispositivo cambió durante el envío. Vuelve al chat y reintenta.');
    }
  }

  private assertPrivateChatUnlocked(conversationId: string, queued = false): void {
    if (this.privateChats?.isLocked(conversationId) || (queued && this.privateChats?.appLock?.isContentLocked?.())) {
      const error = new Error('Desbloquea el chat protegido antes de continuar.');
      if (queued) Object.assign(error, { retryable: true, code: 'delivery_locked' });
      throw error;
    }
  }

  private async encryptedRecipients(
    conversation: Conversation,
    payload: ChatPayload,
    fileObjectId: string | null = null,
    context?: ChatSendContext,
    clientMessageId?: string,
    historyRecipientUserId?: string,
  ): Promise<RecipientCipherRequest[]> {
    const own = await this.auth.ensureDeviceIdentity();
    const current = this.auth.session();
    if (!current) {
      return [];
    }
    const sendContext = context ?? this.captureSendContext();
    this.assertSendContext(sendContext);
    const recipients: RecipientCipherRequest[] = [];
    const groupRecipients: PublicKeyRecipient[] = [];
    const activeParticipants = conversation.participants.filter(participant => !participant.removedAt
      && (!historyRecipientUserId || participant.userId === current.user.id || participant.userId === historyRecipientUserId));
    if (historyRecipientUserId && activeParticipants.length !== 2) throw new Error('El destinatario ya no está disponible.');
    // Verify the exact fresh directory used to encrypt; never fall back to stale keys.
    const fresh: PublicKeyDirectory[] = [];
    for (let offset = 0; offset < activeParticipants.length; offset += 128) {
      fresh.push(...await firstValueFrom(this.api.post<PublicKeyDirectory[]>('/keys/batch', {
        userIds: activeParticipants.slice(offset, offset + 128).map(participant => participant.userId), aliases: [],
      })));
      this.assertSendContext(sendContext);
    }
    const directories = new Map(fresh.map(directory => [directory.userId, directory]));
    const ownDirectory = directories.get(current.user.id);
    const publishedOwn = ownDirectory?.devices.find(device => device.deviceId === current.device.id);
    const publishedOwnKey = this.crypto.parsePublicJwk(publishedOwn?.keyBundle?.identityKey);
    if (!publishedOwn || !publishedOwnKey || !['kty', 'crv', 'x', 'y'].every(field => publishedOwnKey[field as keyof JsonWebKey] === own.publicJwk[field as keyof JsonWebKey])) {
      // A legacy/phone login can have an authenticated device without a published
      // bundle. Repair only our own device; never substitute a contact's old key.
      await firstValueFrom(this.api.post('/keys/prekeys', own.keyBundle));
      this.assertSendContext(sendContext);
      const refreshed = await firstValueFrom(this.api.post<PublicKeyDirectory[]>('/keys/batch', { userIds: [current.user.id], aliases: [] }));
      this.assertSendContext(sendContext);
      for (const directory of refreshed) directories.set(directory.userId, directory);
    }
    for (const participant of activeParticipants) {
      const directory = directories.get(participant.userId);
      // Legacy sessions without a published identity cannot receive an envelope.
      // Keep every published device; a malformed published key still blocks delivery.
      const publishedDevices = directory?.devices.filter(device => Boolean(device.keyBundle?.identityKey?.trim())) ?? [];
      if (!publishedDevices.length || publishedDevices.some(device => !device.deviceId || !this.crypto.parsePublicJwk(device.keyBundle?.identityKey))) {
        const label = participant.displayName || participant.alias || this.contacts().find(contact => contact.userId === participant.userId)?.displayName || 'Este contacto';
        if (!publishedDevices.length) throw Object.assign(new Error(`${label} no tiene un dispositivo autorizado con llaves disponibles. Debe abrir Nivra e iniciar sesión para recibir mensajes cifrados.`), { retryable: true, code: 'recipient_keys_unavailable' });
        throw new Error(`No se pudieron comprobar las llaves de ${label}. Pídele que actualice Nivra e inicie sesión de nuevo; el mensaje no se ha enviado.`);
      }
      const deliveryDirectory = { ...directory!, devices: publishedDevices };
      directories.set(participant.userId, deliveryDirectory);
    }
    const otherDirectories = activeParticipants.filter(p => p.userId !== current.user.id).map(p => directories.get(p.userId)!);
    const proofs = otherDirectories.length > 1 ? await this.ratchet?.deliveryContinuities?.(otherDirectories) : undefined;
    this.assertSendContext(sendContext);
    for (const deliveryDirectory of otherDirectories) {
      const checked = proofs ? proofs.get(deliveryDirectory.userId) ?? [] :
        await this.ratchet?.deviceContinuities?.(deliveryDirectory) ?? [];
      this.assertSendContext(sendContext);
      const trustedDirectory = await this.identityTrust.forDelivery(JSON.stringify([current.user.id,current.device.id]), deliveryDirectory,
        () => this.isSendContextCurrent(sendContext), checked);
      directories.set(deliveryDirectory.userId, trustedDirectory);
      this.assertSendContext(sendContext);
    }

    if (clientMessageId && this.ratchet) {
      const targets: RatchetTarget[] = [];
      for (const participant of activeParticipants) {
        for (const device of directories.get(participant.userId)?.devices ?? []) {
          const publicJwk = this.crypto.parsePublicJwk(device.keyBundle?.identityKey);
          if (device.deviceId && publicJwk) targets.push({ userId: participant.userId, deviceId: device.deviceId, publicJwk });
        }
      }
      if (!targets.some(target => target.userId === current.user.id && target.deviceId === current.device.id)) targets.push({ userId: current.user.id, deviceId: current.device.id, publicJwk: own.publicJwk });
      const sealed = await this.ratchet.encrypt(conversation.id, clientMessageId, payload, targets, fileObjectId);
      this.assertSendContext(sendContext);
      if (sealed) return sealed;
    }

    if (historyRecipientUserId) throw new Error('Los dispositivos requieren cifrado actualizado para compartir el historial.');

    for (const participant of activeParticipants) {
      const directory = directories.get(participant.userId);
      const usedDeviceIds = new Set<string>();
      for (const device of directory?.devices ?? []) {
        const publicKey = this.crypto.parsePublicJwk(device.keyBundle?.identityKey);
        if (!device.deviceId || !publicKey || usedDeviceIds.has(device.deviceId)) {
          continue;
        }
        if (this.isGroupConversation(conversation)) {
          groupRecipients.push({
            userId: participant.userId,
            deviceId: device.deviceId,
            publicJwk: publicKey,
          });
          usedDeviceIds.add(device.deviceId);
          continue;
        }
        const sealed = await this.crypto.encryptForPublicKey(own, publicKey, payload);
        this.assertSendContext(sendContext);
        recipients.push({
          userId: participant.userId,
          deviceId: device.deviceId,
          ciphertext: sealed.ciphertext,
          header: sealed.header,
          fileObjectId,
        });
        usedDeviceIds.add(device.deviceId);
      }

      if (participant.userId === current.user.id && !usedDeviceIds.has(current.device.id)) {
        if (this.isGroupConversation(conversation)) {
          groupRecipients.push({
            userId: current.user.id,
            deviceId: current.device.id,
            publicJwk: own.publicJwk,
          });
          continue;
        }
        const sealed = await this.crypto.encryptForPublicKey(own, own.publicJwk, payload);
        this.assertSendContext(sendContext);
        recipients.push({
          userId: current.user.id,
          deviceId: current.device.id,
          ciphertext: sealed.ciphertext,
          header: sealed.header,
          fileObjectId,
        });
      }
    }

    if (this.isGroupConversation(conversation)) {
      const sealed = await this.crypto.encryptGroupPayloadForRecipients(own, groupRecipients, payload, fileObjectId);
      this.assertSendContext(sendContext);
      return sealed;
    }
    return recipients;
  }

  private async forwardMessageToConversation(message: ChatMessageVm, conversation: Conversation): Promise<boolean> {
    const availability = this.forwardAvailability(message);
    if (!availability.ok) {
      throw new Error(availability.reason || 'No se puede reenviar.');
    }
    this.assertPrivateChatUnlocked(conversation.id);
    const context = this.captureSendContext();
    const generation = this.auth.sessionGeneration?.();
    const current = this.auth.session();
    const forwardedFrom = {
      messageId: message.id,
      senderAlias: message.mine ? current?.user.alias : this.senderLabel(message),
      at: message.at,
    };
    const file = this.asFile(message.payload);
    if (file) {
      const forwardedFile = await this.fileFromForwardPayload(file);
      this.assertSendContext(context);
      if (generation !== this.auth.sessionGeneration?.() || !this.forwardAvailability(message).ok) throw new Error('La sesión o el acceso al chat cambió durante el reenvío.');
      this.assertPrivateChatUnlocked(conversation.id);
      await this.sendFile(conversation, forwardedFile, {
        forwardedFrom,
        voiceNote: Boolean(file.voiceNote),
        caption: typeof file.text === 'string' ? file.text : '',
      });
      return true;
    }

    const { reactions: _reactions, replyTo: _replyTo, forwardingAllowed: _forwardingAllowed, ...payload } = message.payload;
    await this.sendPayload(
      conversation,
      { ...payload, forwardedFrom, replyTo: null },
      'Text',
      null,
      { deleteAfterRead: false },
    );
    return true;
  }

  private async fileFromForwardPayload(payload: FileChatPayload): Promise<File> {
    const fileId = this.fileId(payload);
    if (!fileId || !payload.fileKey || !payload.fileIv) {
      throw new Error('El adjunto cifrado no tiene metadata completa.');
    }
    const context = this.captureSendContext();
    const encrypted = await this.downloads.file(fileId, () => this.isSendContextCurrent(context));
    const plain = await this.crypto.decryptAttachment(encrypted, payload.fileKey, payload.fileIv);
    this.assertSendContext(context);
    const mime = this.fileMime(payload);
    const name = this.fileName(payload);
    const blob = new Blob([plain], { type: mime });
    this.rememberMediaPreview(fileId, blob, mime, name);
    return new File([blob], name, { type: mime });
  }

  private senderLabel(message: ChatMessageVm): string {
    const contact = this.contacts().find((candidate) => candidate.userId === message.senderUserId);
    return contact?.displayName || contact?.alias || 'Contacto';
  }

  private async directoriesForUsers(userIds: string[]): Promise<Map<string, PublicKeyDirectory>> {
    const uniqueIds = [...new Set(userIds.filter(Boolean))];
    const now = Date.now();
    const stale = uniqueIds.filter((id) => !this.directories.has(id) || now - (this.directoryCachedAt.get(id) ?? 0) > KEY_DIRECTORY_TTL_MS);
    if (stale.length) {
      const directories = await firstValueFrom(
        this.api.post<PublicKeyDirectory[]>('/keys/batch', { userIds: stale, aliases: [] }),
      ).catch(() => []);
      for (const directory of directories ?? []) {
        this.directories.set(directory.userId, directory);
        this.directoryCachedAt.set(directory.userId, Date.now());
      }
    }
    return new Map(uniqueIds.map((id) => [id, this.directories.get(id)]).filter((entry): entry is [string, PublicKeyDirectory] => Boolean(entry[1])));
  }

  async refreshKnownContactIdentity(userId: string, isActive: () => boolean): Promise<void> {
    if (!isActive()) return;
    const context = this.captureSendContext();
    if (context.userId === userId) return;
    const current = () => isActive() && this.isSendContextCurrent(context);
    const directories = await firstValueFrom(this.api.post<PublicKeyDirectory[]>('/keys/batch', { userIds: [userId], aliases: [] })
      .pipe(timeout(this.chatReadTimeoutMs())));
    const directory = directories?.find(item => item.userId === userId);
    if (!directory || !current()) return;
    const proofs = await this.ratchet.deviceContinuities(directory);
    if (!current()) return;
    await this.identityTrust.checkKnown(JSON.stringify([context.userId, context.deviceId]), directory, current, proofs);
  }

  private async ownKeyDirectory(): Promise<PublicKeyDirectory | null> {
    const alias = this.auth.session()?.user.alias;
    if (!alias) {
      return null;
    }
    const directory = await firstValueFrom(this.api.get<PublicKeyDirectory>(`/keys/${encodeURIComponent(alias)}`)).catch(() => null);
    if (directory) {
      this.directories.set(directory.userId, directory);
      this.directoryCachedAt.set(directory.userId, Date.now());
    }
    return directory;
  }

  private invalidateKeyDirectories(userIds?: string[]): void {
    const ids = userIds?.filter(Boolean);
    if (!ids?.length) {
      this.directories.clear();
      this.directoryCachedAt.clear();
      return;
    }
    ids.forEach((id) => {
      this.directories.delete(id);
      this.directoryCachedAt.delete(id);
    });
  }

  private decodeSystemPayload(value?: string): ChatPayload {
    if (!value) {
      return { type: 'system', text: 'Evento de sistema' };
    }
    try {
      return JSON.parse(new TextDecoder().decode(this.crypto.ub64(value))) as ChatPayload;
    } catch {
      return { type: 'system', text: value };
    }
  }

  private callEventText(event: string): string {
    if (event === 'call-rejected') {
      return 'Llamada rechazada';
    }
    if (event === 'call-failed') {
      return 'No se pudo conectar';
    }
    if (event === 'missed-call') {
      return 'No hubo respuesta';
    }
    return 'Registro de llamada cifrado';
  }

  private formatCallDuration(durationMs: number): string {
    const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
  }

  private compareConversations(left: Conversation, right: Conversation): number {
    const leftPinned = Boolean(left.pinnedAt || left.isPinned);
    const rightPinned = Boolean(right.pinnedAt || right.isPinned);
    if (leftPinned !== rightPinned) {
      return leftPinned ? -1 : 1;
    }
    if (leftPinned && rightPinned) {
      const leftPinnedAt = Date.parse(left.pinnedAt || '') || 0;
      const rightPinnedAt = Date.parse(right.pinnedAt || '') || 0;
      if (leftPinnedAt !== rightPinnedAt) {
        return rightPinnedAt - leftPinnedAt;
      }
    }
    const leftAt = left.lastMessageAt || left.updatedAt || left.createdAt;
    const rightAt = right.lastMessageAt || right.updatedAt || right.createdAt;
    return new Date(rightAt).getTime() - new Date(leftAt).getTime();
  }

  private fileId(payload: FileChatPayload | null): string | null {
    return payload?.fileId || payload?.downloadFile || payload?.previewFile || null;
  }

  private fileKind(file: File): 'Image' | 'Video' | 'Audio' | 'Document' {
    if (file.type.startsWith('image/')) {
      return 'Image';
    }
    if (file.type.startsWith('video/')) {
      return 'Video';
    }
    if (file.type.startsWith('audio/')) {
      return 'Audio';
    }
    return 'Document';
  }

  private rememberMediaPreview(fileId: string, fileOrBlob: Blob, mime: string, name: string): MediaPreview {
    const previous = this.mediaPreviews()[fileId];
    if (previous?.url) {
      URL.revokeObjectURL(previous.url);
    }
    const blob = fileOrBlob instanceof Blob ? fileOrBlob : new Blob([fileOrBlob], { type: mime || 'application/octet-stream' });
    const preview: MediaPreview = {
      fileId,
      url: URL.createObjectURL(blob),
      mime: mime || blob.type || 'application/octet-stream',
      name,
      createdAt: Date.now(),
    };
    this.mediaPreviews.update((items) => ({ ...items, [fileId]: preview }));
    return preview;
  }

  private yieldToMainThread(): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }
}
