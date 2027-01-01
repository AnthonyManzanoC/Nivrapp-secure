import { Injectable, OnDestroy, effect, inject, signal, untracked } from '@angular/core';
import { firstValueFrom, timeout } from 'rxjs';
import { ChatMessageVm, ChatPayload, MessageHistoryRecoveryResponse } from '../models/nivra.models';
import { AccountHistoryEnvelope, AccountHistoryUnsupportedMessage } from '../utils/account-history-sync';
import { AuthService } from './auth.service';
import { AppLockService } from './app-lock.service';
import { AccountIdentityService } from './account-identity.service';
import { HistoryArchiveService } from './history-archive.service';
import { LocalHistoryService } from './local-history.service';
import { NetworkPolicyService } from './network-policy.service';
import { NivraApiService } from './nivra-api.service';
import { SignalrService } from './signalr.service';

interface HistoryPage { messages: AccountHistoryEnvelope[]; next: string; hasMore: boolean; recent?: AccountHistoryEnvelope[]; }
interface Scan { account: string; conversation: string; before?: string; beforeId?: string; complete: boolean; }
interface SyncOwner { userId: string; deviceId: string; assert: () => void; }
class UnreadableArchiveRows extends Error {}
const PAGE_SIZE = 8;
const MAX_PAGES_PER_TURN = 3;
const MAX_PENDING_RECENT = 128;
const MINUTE = 60_000;
const MANUAL_LOOKUP_INTERVAL = 5_000;
const REALTIME_RESTORE_INTERVAL = 2500;
const FOREGROUND_LATEST_INTERVAL = 15_000;
const messageIdPattern = /^[a-zA-Z0-9_-]{1,64}$/;
const validCursor = (value: unknown): value is string => typeof value === 'string'
  && /^(?:0|[1-9]\d{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n;
/** Background root-backed history. Device authority is a routing preference, never an encryption privilege. */
@Injectable({ providedIn: 'root' })
export class AccountHistorySyncService implements OnDestroy {
  private readonly auth=inject(AuthService);
  private readonly lock=inject(AppLockService);
  private readonly identity=inject(AccountIdentityService);
  private readonly archive=inject(HistoryArchiveService);
  private readonly history=inject(LocalHistoryService);
  private readonly api=inject(NivraApiService);
  private readonly network=inject(NetworkPolicyService);
  private readonly signalr = inject(SignalrService);
  readonly state=signal<'idle'|'syncing'|'ready'|'unavailable'>('idle');
  private running: { scope: string } | null = null;
  private destroyed=false;
  private scope='';
  private scans:Scan[]=[];
  private scanPrepared=false;
  private scanAt=0;
  private uploaded=new Set<string>();
  private queued=new Map<string,ChatMessageVm>();
  private retryAt=0;
  private nextRestoreAt = 0;
  private restoreComplete = false;
  // Volatile look-ahead only. The durable checkpoint stays before the
  // first unverified row, and each turn retries that page first.
  private lookAhead?: { root: string; blockedAfter: string; after: string };
  private remoteRestoreRequested = false;
  private readonly recentRemoteIds = new Set<string>();
  private readonly retriedRemoteIds = new Set<string>();
  private readonly lastMissingLookup = new Map<string, number>();
  private remoteRestoreTimer: number | null = null;
  private captureTimer: number | null = null;
  private waitingForIdentity = false;
  private lastRestoreAt = 0;
  private restoreLatestOnWake = true;
  private readonly remoteHistory = this.signalr.events$.subscribe(event => {
    if (event.type === 'account.historyUpdated') this.requestRemoteRestore(event.payload);
    if (event.type === 'connected' || event.type === 'reconnected') this.onRealtimeConnected();
  });
  private readonly subscription=this.history.messagesStored$.subscribe(event => this.onMessagesStored(event));
  private onMessagesStored(event: { accountKey: string; messages: ChatMessageVm[] }): void {
    const session=this.auth.session();
    if(this.destroyed||!session||this.lock.isContentLocked()||!(event.accountKey===session.user.id||event.accountKey.startsWith(session.user.id+':')))return;
    this.syncScope();
    let added = false;
    for (const message of event.messages) {
      const normalized = this.normalized(message);
      // Saving a delivery/read receipt can write the same row repeatedly.
      // Only a new immutable envelope needs to wake the uploader.
      if (!normalized || this.uploaded.has(normalized.id) || this.queued.has(normalized.id)) continue;
      this.queued.set(normalized.id, normalized);
      added = true;
    }
    if (!added) return;
    while(this.queued.size>256){
      const oldest=this.queued.keys().next().value!;
      const evicted=this.queued.get(oldest)!;
      this.queued.delete(oldest);
      // These rows are already stored locally. Revisit only their
      // conversation so a full pending queue cannot lose archive work.
      this.scanPrepared=false;
      for(const scan of this.scans){
        if(scan.conversation!==evicted.conversationId)continue;
        scan.before=undefined;
        scan.beforeId=undefined;
        scan.complete=false;
      }
    }
    if(this.queued.size)void this.pump().catch(()=>undefined);
  }
  private readonly timer=window.setInterval(()=>{void this.pump().catch(()=>undefined);},15000);
  private readonly wake = () => this.resume();

  constructor() {
    window.addEventListener('online', this.wake);
    document.addEventListener('visibilitychange', this.wake);
    effect(() => {
      const scope = this.currentScope();
      const ready = this.identity.state();
      untracked(() => {
        this.syncScope(scope);
        if (ready === 'ready' || ready === 'password') {
          if (this.waitingForIdentity) {
            this.waitingForIdentity = false;
            this.retryAt = 0;
          }
          void this.pump();
        }
      });
    });
  }
  resume(): void {
    if (document.visibilityState === 'hidden') return;
    const idle = Date.now() - this.lastRestoreAt;
    if (idle >= FOREGROUND_LATEST_INTERVAL) {
      this.restoreLatestOnWake = true;
      this.nextRestoreAt = 0;
      // A pre-sleep request may still own the lock and set its next poll
      // a minute ahead. Keep this wake until that older response settles.
      if (this.running?.scope === this.currentScope() && this.lastRestoreAt) this.remoteRestoreRequested = true;
    } else if (this.restoreComplete && idle >= REALTIME_RESTORE_INTERVAL) {
      this.nextRestoreAt = 0;
    }
    void this.pump();
    this.scheduleRemoteRestore();
  }

  private onRealtimeConnected(): void {
    if (!this.auth.session() || this.lock.isContentLocked()) return;
    this.syncScope();
    // A replacement hub emits "connected", even if the previous socket was
    // lost during sleep. A scan taken before the join cannot cover that gap.
    if (this.lastRestoreAt || this.uploaded.size) {
      this.remoteRestoreRequested = true;
      this.restoreLatestOnWake = true;
    }
    this.resume();
  }

  ngOnDestroy():void{
    this.destroyed=true;
    window.clearInterval(this.timer);
    window.removeEventListener('online', this.wake);
    document.removeEventListener('visibilitychange', this.wake);
    this.subscription.unsubscribe();
    this.remoteHistory.unsubscribe();
    this.cancelRemoteRestoreTimer();
    this.cancelCaptureTimer();
  }
  private currentScope(): string {
    const session = this.auth.session();
    return JSON.stringify([session?.user.id, session?.device.id, this.auth.sessionGeneration(), this.lock.isContentLocked(), this.lock.lockCycle?.()]);
  }
  private syncScope(scope = this.currentScope()): string {
    if (scope !== this.scope) {
      this.scope = scope;
      this.scans = [];
      this.scanPrepared = false;
      this.scanAt = 0;
      this.uploaded.clear();
      this.queued.clear();
      this.retryAt = 0;
      this.nextRestoreAt = 0;
      this.restoreComplete = false;
      this.lookAhead = undefined;
      this.remoteRestoreRequested = false;
      this.recentRemoteIds.clear();
      this.retriedRemoteIds.clear();
      this.lastMissingLookup.clear();
      this.lastRestoreAt = 0;
      this.restoreLatestOnWake = true;
      this.waitingForIdentity = false;
      this.cancelRemoteRestoreTimer();
      this.cancelCaptureTimer();
      this.state.set('idle');
    }
    return scope;
  }
  // The archive cursor can be ahead of a missing local row (a cleared cache,
  // a new tab or a missed notification). Look up only the affected IDs.
  requestMissingCopy(userId: string, deviceId: string, messageId: string, manual = false): void {
    const session = this.auth.session();
    if (this.destroyed || !session || session.user.id !== userId || session.device.id !== deviceId
        || this.lock.isContentLocked() || !messageIdPattern.test(messageId)) return;
    this.syncScope();
    const now = Date.now();
    const lastLookup = this.lastMissingLookup.get(messageId);
    if (this.recentRemoteIds.has(messageId) || this.queued.has(messageId)
        || lastLookup !== undefined && now - lastLookup < (manual ? MANUAL_LOOKUP_INTERVAL : MINUTE)) return;
    this.lastMissingLookup.set(messageId, now);
    while (this.lastMissingLookup.size > 512) this.lastMissingLookup.delete(this.lastMissingLookup.keys().next().value!);
    this.prioritizeCopy(messageId);
    this.remoteRestoreRequested = true;
    this.scheduleRemoteRestore();
  }

  /** Bounded, explicit priority window. Avoid downloading every chat when just one has gaps. */
  revisitConversation(userId: string, deviceId: string, ids: string[]): void {
    const session = this.auth.session();
    if (this.destroyed || !session || session.user.id !== userId || session.device.id !== deviceId
      || this.lock.isContentLocked() || document.visibilityState === 'hidden' || navigator.onLine === false) return;
    this.syncScope();
    const pending = [...new Set(ids)].filter(id => messageIdPattern.test(id) && !this.queued.has(id)).slice(-50);
    if (!pending.length) return;
    for (const id of pending) this.prioritizeCopy(id);
    this.remoteRestoreRequested = true;
    this.nextRestoreAt = 0;
    // Preserve throttling and the owner's exclusive lock. A newer request
    // arriving mid-page remains queued for the next pass.
    this.cancelRemoteRestoreTimer();
    void this.pump().finally(() => this.scheduleRemoteRestore()).catch(() => undefined);
  }

  private prioritizeCopy(id: string): void {
    this.retriedRemoteIds.delete(id);
    this.recentRemoteIds.add(id);
    while (this.recentRemoteIds.size > MAX_PENDING_RECENT) {
      const oldest = this.recentRemoteIds.values().next().value!;
      this.recentRemoteIds.delete(oldest);
      this.retriedRemoteIds.delete(oldest);
      this.lastMissingLookup.delete(oldest);
    }
  }

  private requestRemoteRestore(payload: unknown): void {
    const session = this.auth.session();
    const event = payload as { userId?: string; sourceDeviceId?: string; messageIds?: unknown } | null;
    if (!session || this.lock.isContentLocked() || event?.userId !== session.user.id
        || !event.sourceDeviceId || event.sourceDeviceId === session.device.id) return;
    this.syncScope();
    if (Array.isArray(event.messageIds) && event.messageIds.length <= PAGE_SIZE) {
      for (const id of event.messageIds) {
        if (typeof id === 'string' && messageIdPattern.test(id) && !this.uploaded.has(id)) {
          this.prioritizeCopy(id);
        }
      }
    }
    this.remoteRestoreRequested = true;
    this.scheduleRemoteRestore();
  }

  private scheduleRemoteRestore(): void {
    if (!this.remoteRestoreRequested || this.running || this.remoteRestoreTimer !== null
        || this.destroyed || this.lock.isContentLocked() || document.visibilityState === 'hidden' || navigator.onLine === false) return;
    const scope = this.scope;
    const delay = Math.max(750, this.lastRestoreAt + REALTIME_RESTORE_INTERVAL - Date.now(), this.retryAt - Date.now());
    this.remoteRestoreTimer = window.setTimeout(() => {
      this.remoteRestoreTimer = null;
      if (scope !== this.currentScope() || document.visibilityState === 'hidden' || navigator.onLine === false) return;
      this.nextRestoreAt = 0;
      void this.pump();
    }, delay);
  }

  private cancelRemoteRestoreTimer(): void {
    if (this.remoteRestoreTimer == null) return;
    window.clearTimeout(this.remoteRestoreTimer);
    this.remoteRestoreTimer = null;
  }

  private cancelCaptureTimer(): void {
    if (this.captureTimer != null) window.clearTimeout(this.captureTimer);
    this.captureTimer = null;
  }

  // Continue bounded local batches without making another download due.
  // A photo queued during the last POST would otherwise wait for the 15 s tick.
  private scheduleCaptureContinuation(scope: string): void {
    if (this.destroyed || this.captureTimer != null || this.running || this.currentScope() !== scope
        || this.lock.isContentLocked() || document.visibilityState === 'hidden' || navigator.onLine === false) return;
    const live = this.queued.size > 0;
    const backlog = this.scanPrepared ? this.scans.some(scan => !scan.complete)
      : this.restoreComplete && !this.auth.isFirstUseOfNewAccount?.();
    if (!live && !backlog) return;
    const delay = Math.max(live ? 750 : 5000, this.retryAt - Date.now());
    this.captureTimer = window.setTimeout(() => {
      this.captureTimer = null;
      if (scope === this.currentScope()) void this.pump();
    }, delay);
  }

  private owner(): SyncOwner {
    const session=this.auth.session();if(this.destroyed||!session||this.lock.isContentLocked())throw Error('La cuenta está bloqueada.');
    const scope = this.currentScope(), userId = session.user.id, deviceId = session.device.id;
    const assert=()=>{if(this.destroyed||scope!==this.currentScope())throw Error('La cuenta cambió durante la sincronización.');};
    return{userId,deviceId,assert};
  }
  private normalized(message:ChatMessageVm):ChatMessageVm|null{
    const delivery=['ratchet-delivery','ratchet-archive-delivery'].includes(message.payload?.type);
    const candidate=delivery?{...message,conversationId:message.conversationId.replace(/^ratchet-receipt:/,''),payload:message.payload['content'] as ChatPayload}:message;
    if(!candidate||candidate.status==='sending'||/^local[-_]/.test(candidate.id)||candidate.payload?.['__nivraOutbox']!==undefined||candidate.decryptError||candidate.deleteAfterRead||!candidate.payload||typeof candidate.payload!=='object'||typeof candidate.payload.type!=='string'||candidate.payload.type==='view-once-opened'||candidate.payload.type==='system'||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(candidate.id)||!candidate.senderUserId||candidate.conversationId.includes(':')||candidate.expiresAt&&Date.parse(candidate.expiresAt)<=Date.now())return null;
    return candidate;
  }
  async pump():Promise<void>{
    if(this.destroyed||!this.auth.session()||this.lock.isContentLocked()||document.visibilityState==='hidden'||navigator.onLine===false)return;
    const scope = this.syncScope();
    const now = Date.now();
    if (this.running?.scope === scope || now < this.retryAt) return;
    // A locally confirmed registration starts with no older archive.
    // A sibling update can still wake recovery immediately.
    const freshlyRegistered = this.auth.isFirstUseOfNewAccount?.() === true;
    const noPriorHistory = freshlyRegistered && !this.remoteRestoreRequested && !this.lastRestoreAt;
    const restoreDue = !noPriorHistory && now >= this.nextRestoreAt;
    const captureDue = this.queued.size > 0 || !freshlyRegistered && (!this.scanPrepared
      || this.scans.some(scan => !scan.complete) || now > this.scanAt + 5 * MINUTE);
    if (!restoreDue && !captureDue) return;
    this.cancelCaptureTimer();
    const operation = { scope };
    this.running = operation;
    try{
      const owner=this.owner(),root=await this.identity.historyRoot(); owner.assert();
      if (!root) {
        this.waitingForIdentity = true;
        this.retryAt = Date.now() + 15_000;
        return;
      }
      this.waitingForIdentity = false;
      if(!navigator.locks)throw Error('El almacenamiento necesita exclusión entre pestañas.');
      await navigator.locks.request(`nivra-account-history:${owner.userId}:${owner.deviceId}`,{ifAvailable:true},async lease=>{
        owner.assert();
        if (!lease) {
          this.retryAt = Date.now() + REALTIME_RESTORE_INTERVAL;
          return;
        }
        this.state.set('syncing');
        if (restoreDue) {
          this.remoteRestoreRequested = false;
          this.cancelRemoteRestoreTimer();
          this.lastRestoreAt = Date.now();
          let restored: boolean;
          const includeLatest = this.restoreLatestOnWake;
          // Consume the wake before the GET. A new connection during that
          // request must retain its own look at the latest archive window.
          this.restoreLatestOnWake = false;
          try {
            restored = await this.restore(root, owner, includeLatest);
          } catch (error) {
            owner.assert();
            this.restoreLatestOnWake ||= includeLatest;
            // A damaged download must not strand readable local copies,
            // including messages saved while this device was offline.
            // Never bypass an HTTP failure or a changed owner.
            if (error instanceof UnreadableArchiveRows && (captureDue || this.queued.size)) {
              await this.capture(owner, !freshlyRegistered);
            }
            throw error;
          }
          owner.assert();
          this.restoreComplete = restored;
          this.nextRestoreAt = Date.now() + (restored ? MINUTE : REALTIME_RESTORE_INTERVAL);
          if (!restored || this.recentRemoteIds.size) this.remoteRestoreRequested = true;
        }
        // messagesStored$ can fire while restore is awaiting a page. Its pump
        // joined this run, so drain new work before releasing the account lock.
        if (captureDue || this.queued.size) await this.capture(owner, !freshlyRegistered);
        owner.assert();
        this.state.set((this.restoreComplete || noPriorHistory) && !this.remoteRestoreRequested
          && (freshlyRegistered || this.scanPrepared) && this.scans.every(scan => scan.complete) && !this.queued.size ? 'ready' : 'syncing');
      });
    }catch(error){
      // Older API versions and offline dependencies keep P2P/history recovery intact; never declare success.
      if(!this.destroyed&&scope===this.currentScope()&&this.auth.session()&&!this.lock.isContentLocked()){
        const status=(error as {status?:number})?.status;
        this.state.set('unavailable');this.retryAt=Date.now()+(status===404||status===429?MINUTE:15000);
        if (this.recentRemoteIds.size) this.remoteRestoreRequested = true;
      }
    }finally{
      if(this.running===operation){
        this.running=null;
        this.scheduleRemoteRestore();
        this.scheduleCaptureContinuation(scope);
      }
    }
  }
  private remember(id:string):void{
    this.uploaded.add(id);this.queued.delete(id);
    this.recentRemoteIds.delete(id);
    this.retriedRemoteIds.delete(id);
    while(this.uploaded.size>10000)this.uploaded.delete(this.uploaded.keys().next().value!);
  }
  private async restore(root:string, owner = this.owner(), includeLatest = false):Promise<boolean>{
    const key='account-history-sync:'+owner.deviceId;
    let saved=await this.history.readRatchetState(owner.userId,key);owner.assert();
    const checkpoint=saved?.state as {v?:number;root?:string;cursor?:string}|undefined;
    let cursor=checkpoint?.v===1&&checkpoint.root===root&&validCursor(checkpoint.cursor)?checkpoint.cursor:'0';
    let blockedAfter: string | undefined;
    let latestPending = includeLatest;
    const attempted = new Set<string>();
    for(let turn=0;turn<MAX_PAGES_PER_TURN;turn++){
      // Cover every pending chat before spending a second turn on misses.
      const pending = [...this.recentRemoteIds].filter(id => !attempted.has(id));
      // The endpoint accepts either specific IDs or the latest window. A
      // targeted miss must not suppress all recent messages after a reconnect
      // or when a new device starts at the beginning of a long archive.
      const latest = latestPending && (turn > 0 || !pending.length);
      if (latest) latestPending = false;
      const recentIds = latest ? [] : pending.filter(id => !this.retriedRemoteIds.has(id)).slice(-PAGE_SIZE);
      if (!latest && recentIds.length < PAGE_SIZE) {
        recentIds.push(...pending.filter(id => this.retriedRemoteIds.has(id)).slice(recentIds.length - PAGE_SIZE));
      }
      for (const id of recentIds) attempted.add(id);
      const parameters = new URLSearchParams({ after: cursor });
      if (recentIds.length) parameters.set('recent', recentIds.join(','));
      else if (latest) parameters.set('latest', 'true');
      const page = await firstValueFrom(this.api.get<HistoryPage>('/account/history-sync?' + parameters.toString())
        .pipe(timeout(this.network.readTimeoutMs())));
      owner.assert();
      if(!page||!Array.isArray(page.messages)||page.messages.length>PAGE_SIZE||!validCursor(page.next)||BigInt(page.next)<BigInt(cursor)
        ||typeof page.hasMore!=='boolean'||(page.hasMore||page.messages.length>0)&&page.next===cursor
        ||new Set(page.messages.map(row=>row?.messageId)).size!==page.messages.length)throw Error('Página de historial inválida.');
      const recent = page.recent === undefined ? [] : page.recent;
      if (!Array.isArray(recent) || recent.length > (latest ? PAGE_SIZE : recentIds.length)
          || new Set(recent.map(row => row?.messageId)).size !== recent.length
          || recent.some(row => !row?.messageId || !messageIdPattern.test(row.messageId) || !latest && !recentIds.includes(row.messageId))) {
        throw Error('Actualización de historial inválida.');
      }
      // Reveal current messages before opening older archive rows. The priority
      // batch never changes the durable cursor or replaces a live message.
      const recentOk = await this.importRows(recent, owner);
      const pageOk = await this.importRows(page.messages, owner);
      owner.assert();
      // A chat row can arrive before its encrypted copy. A sibling hint
      // received during the GET also renews the retry for that specific ID.
      // Verified rows were already removed by remember(). Retry other misses
      // once on a later turn, never on another page of the same snapshot.
      if (recentOk) for (const id of recentIds) {
        if (!this.recentRemoteIds.has(id) || page.messages.some(row => row.messageId === id)) continue;
        if (this.retriedRemoteIds.delete(id)) this.recentRemoteIds.delete(id);
        else this.retriedRemoteIds.add(id);
      }
      if (!pageOk || !recentOk || blockedAfter !== undefined) {
        blockedAfter ??= cursor;
        const prior = this.lookAhead;
        cursor = prior?.root === root && prior.blockedAfter === blockedAfter && BigInt(prior.after) > BigInt(page.next)
          ? prior.after : page.next;
        this.lookAhead = { root, blockedAfter, after: cursor };
        if (page.hasMore) continue;
        break;
      }
      this.lookAhead = undefined;
      if(page.next!==cursor){
        const revision=await this.history.commitRatchetState(owner.userId,key,saved?.revision??0,{v:1,root,cursor:page.next});owner.assert();
        saved={revision,state:{v:1,root,cursor:page.next}};cursor=page.next;
      }
      // A targeted lookup can be the only page after a saved checkpoint.
      // It cannot substitute for the latest window behind that checkpoint
      // on a reconnect. A new installation starting at zero has no such gap.
      if (!page.hasMore && !(latestPending && checkpoint?.root === root && checkpoint.cursor !== '0')) return true;
    }
    if (blockedAfter !== undefined) throw new UnreadableArchiveRows('Hay mensajes del historial pendientes de verificar.');
    return false;
  }
  private async importRows(rows: AccountHistoryEnvelope[], owner: SyncOwner): Promise<boolean> {
    if (!rows.length) return true;
    const messages: ChatMessageVm[] = [];
    for (const row of rows) {
      // Authentication is independent per envelope. Reject only the
      // unreadable copy, but hold the checkpoint for a future retry.
      try { messages.push(await this.identity.openHistory(row)); }
      catch { owner.assert(); continue; }
      owner.assert();
    }
    if (messages.length) {
      const unavailable = new Set(await this.archive.importMessages(messages) ?? []);
      owner.assert();
      for (const message of messages) {
        // mergeArchiveMessages emits messagesStored$ before the readback.
        // Do not echo a failed local merge as a successful new upload.
        if (unavailable.has(message.id)) this.queued.delete(message.id);
        else this.remember(message.id);
      }
      // Opening the remote envelope alone does not prove the local copy
      // can be read. Keep this page pending until the guarded merge succeeds.
      if (unavailable.size) return false;
    }
    return messages.length === rows.length;
  }

  // Older local records can lack the client ID or sender device. The server
  // rejects a signed envelope with a guessed ID. Resolve only these records,
  // without using the response as a source of plaintext or changing local data.
  private async completeArchiveMetadata(batch: ChatMessageVm[], owner: SyncOwner): Promise<ChatMessageVm[]> {
    const legacy = batch.filter(row => !row.senderDeviceId || !row.clientMessageId || row.clientMessageId === row.id);
    if (!legacy.length) return batch;
    const guards = new Map(legacy.map(row => [row.id,
      this.history.messageWriteGuard(owner.userId, row.conversationId, row.id)]));
    const response = await firstValueFrom(this.api.post<MessageHistoryRecoveryResponse>(
      '/messages/history-recovery', { messageIds: legacy.map(row => row.id) }
    ).pipe(timeout(this.network.readTimeoutMs())));
    owner.assert();
    const allowed = new Map(response.messages.map(row => [row.id, row]));
    const deleted = new Set((response.deletedMessages ?? []).map(row =>
      row && typeof row === 'object' && 'messageId' in row ? row.messageId : null));
    const result: ChatMessageVm[] = [];
    for (const row of batch) {
      const guard = guards.get(row.id);
      if (!guard) { result.push(row); continue; }
      const server = allowed.get(row.id);
      if (!guard() || deleted.has(row.id) || !server || !server.clientMessageId || !server.senderDeviceId
          || server.conversationId !== row.conversationId || server.senderUserId !== row.senderUserId
          || row.senderDeviceId && server.senderDeviceId !== row.senderDeviceId
          || row.clientMessageId && row.clientMessageId !== row.id && row.clientMessageId !== server.clientMessageId
          || Date.parse(server.serverReceivedAt) !== Date.parse(row.at) || server.deleteAfterRead
          || server.expiresAt && !(Date.parse(server.expiresAt) > Date.now())) {
        // No permission to archive this record. Never delete the stored row.
        this.queued.delete(row.id);
        continue;
      }
      result.push({ ...row, clientMessageId: server.clientMessageId, senderDeviceId: server.senderDeviceId });
    }
    return result;
  }

  private async capture(owner = this.owner(), includeScan = true):Promise<void>{
    if(this.scanPrepared&&Date.now()>this.scanAt+5*MINUTE&&this.scans.every(scan=>scan.complete))this.scanPrepared=false;
    // The first outgoing message should not wait for every local catalogue
    // (including older devices) to open. Prepare it on the next idle turn.
    if(includeScan && !this.scanPrepared && !this.queued.size){
      const accounts=[...new Set([owner.userId,...await this.history.accountKeysForUser(owner.userId)])].filter(key=>key===owner.userId||key.startsWith(owner.userId+':'));owner.assert();
      const scans:Scan[]=[];
      const previous=new Map(this.scans.map(scan=>[JSON.stringify([scan.account,scan.conversation]),scan]));
      for(const account of accounts){
        const conversations=await this.history.conversations(account);owner.assert();
        for(const conversation of conversations){
          if(!/^[a-zA-Z0-9_-]{1,128}$/.test(conversation.id))continue;
          scans.push(previous.get(JSON.stringify([account,conversation.id]))??{account,conversation:conversation.id,complete:false});
        }
      }
      this.scans=scans;this.scanPrepared=true;this.scanAt=Date.now();
    }
    for(let turn=0;turn<MAX_PAGES_PER_TURN;turn++){
      let messages=[...this.queued.values()].filter(message=>!this.uploaded.has(message.id)).slice(0,PAGE_SIZE);
      if(!messages.length){
        if (!includeScan || !this.scanPrepared) return;
        const scan=this.scans.find(value=>!value.complete);if(!scan)return;
        const options={limit:PAGE_SIZE,before:scan.before,beforeId:scan.beforeId};
        const [primary,deliveries]=await Promise.all([this.history.conversationMessagesPage(scan.account,scan.conversation,options),this.history.conversationMessagesPage(scan.account,'ratchet-receipt:'+scan.conversation,options)]);owner.assert();
        const byId=new Map<string,ChatMessageVm>();
        for(const message of [...deliveries,...primary])if(!message.decryptError||!byId.has(message.id))byId.set(message.id,message);
        const all=[...byId.values()].sort((a,b)=>(a.at<b.at?-1:a.at>b.at?1:0)||(a.id<b.id?-1:a.id>b.id?1:0)).slice(-PAGE_SIZE);
        if(!all.length){scan.complete=true;continue;}
        const first=all[0];scan.before=first.at;scan.beforeId=first.id;
        messages=all.map(message=>this.normalized(message)).filter((message):message is ChatMessageVm=>!!message&&!this.uploaded.has(message.id));
      }
      if(!messages.length)continue;
      for(const message of messages)this.queued.set(message.id,message);
      messages = await this.completeArchiveMetadata(messages, owner);
      owner.assert();
      const envelopes:AccountHistoryEnvelope[]=[];
      for(const message of messages){
        try{envelopes.push(await this.identity.sealHistory(message));owner.assert();}
        catch(error){
          owner.assert();
          if(!(error instanceof AccountHistoryUnsupportedMessage))throw error;
          this.queued.delete(message.id);
        }
      }
      if(!envelopes.length)continue;
      const response=await firstValueFrom(this.api.post<{accepted:string[]}>('/account/history-sync',{messages:envelopes}).pipe(timeout(this.network.readTimeoutMs())));owner.assert();
      if(!response||!Array.isArray(response.accepted)||response.accepted.some(id=>!envelopes.some(envelope=>envelope.messageId===id)))throw Error('Confirmación de historial inválida.');
      for(const envelope of envelopes)this.queued.delete(envelope.messageId);
      for(const id of response.accepted)this.remember(id);
    }
  }
}
