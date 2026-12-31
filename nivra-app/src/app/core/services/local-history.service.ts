import { Injectable, NgZone, computed, inject, signal } from '@angular/core';
import { Capacitor } from '@capacitor/core';
import type { SQLiteConnection, SQLiteDBConnection } from '@capacitor-community/sqlite';
import { openDB } from 'idb';
import type { IDBPDatabase } from 'idb';
import { Subject } from 'rxjs';
import type { CallSession, ChatMessageVm, ChatPayload, Contact, Conversation, LocalProfile, Story } from '../models/nivra.models';
import { NativeSecureVaultService } from './native-secure-vault.service';

const LOCAL_DB_NAME = 'NivraDB';
const LOCAL_DB_VERSION = 13;
const NATIVE_SQLITE_DB_NAME = 'nivra_local_vault';
const LOCAL_MESSAGE_STORE = 'messages';
const LOCAL_KEY_STORE = 'deviceKeys';
const LOCAL_PROFILE_STORE = 'profilesStore';
const LOCAL_SCOPED_PROFILE_STORE = 'profilesByAccount';
const LOCAL_VAULT_KEY_STORE = 'localVaultKeys';
const LOCAL_CONVERSATION_STORE = 'conversations';
const LOCAL_CONTACT_STORE = 'contacts';
const LOCAL_SYNC_STORE = 'syncWatermarks';
const LOCAL_CALL_STORE = 'calls';
const LOCAL_STORY_STORE = 'stories';
const RATCHET_DB_NAME = 'NivraRatchetState';
const RATCHET_STORE = 'snapshots';
const RATCHET_STATE_LIMIT = 32 * 1024 * 1024;
const VIEW_ONCE_DELETE_DELAY_MS = 0;
const LOCAL_PURGE_LIMIT = 500;
const LOCAL_PAYLOAD_VERSION = 2;
const NATIVE_STORAGE_ERROR = 'No se pudo abrir el historial cifrado. Desbloquea el dispositivo y vuelve a intentar. Tus datos locales se han conservado.';

export type LocalHistoryStorageState = 'idle' | 'opening' | 'retrying' | 'ready' | 'error';
export type LocalHistoryStorageStage = 'bridge' | 'database-check' | 'secure-secret' | 'secret-status' | 'secret-check'
  | 'secret-install' | 'retained-key' | 'reconcile' | 'connection' | 'database-open' | 'schema' | 'legacy-migration';
export interface LocalHistoryStorageDiagnostic {
  backend: 'sqlite';
  stage: LocalHistoryStorageStage;
  code: string;
  attempt: number;
  retryable: boolean;
}

class NativeHistoryStorageError extends Error {
  constructor(readonly stage: LocalHistoryStorageStage, readonly code: string,
    readonly retryable = true, readonly initializationFailure = false) {
    // Only allowlisted codes reach this error, never native messages, SQL,
    // account identifiers, envelopes or encryption secrets.
    super(`No se pudo abrir el historial cifrado (${stage}/${code}).`);
  }
}

class LocalHistoryKeyMismatchError extends NativeHistoryStorageError {
  constructor(stage: LocalHistoryStorageStage = 'secret-check', code = 'KEY_MISMATCH') {
    super(stage, code, false);
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

interface LocalVaultKeyRecord {
  accountKey: string;
  key?: CryptoKey;
  keyEnvelope?: EncryptedLocalVaultKeyEnvelope | null;
  createdAt: string;
}

interface EncryptedLocalVaultKeyEnvelope {
  v: 1;
  alg: 'NIVRA-SECURE-VAULT-A256GCM';
  iv: string;
  ciphertext: string;
}

interface NativeVaultKeyRecord {
  account_key: string;
  raw_key: string;
  created_at: string;
}

interface StoredRatchetSnapshot {
  scope: string;
  accountKey: string;
  deviceId: string;
  revision: number;
  iv: string;
  ciphertext: string;
}

interface SyncWatermarkRecord {
  accountKey: string;
  syncedAt: string;
  updatedAt: string;
}

interface EncryptedLocalPayload {
  v: typeof LOCAL_PAYLOAD_VERSION;
  alg: 'A256GCM';
  iv: string;
  ciphertext: string;
}

interface StoredChatMessage extends Omit<ChatMessageVm, 'payload'> {
  key: string;
  accountKey: string;
  payload?: ChatPayload;
  payloadEnvelope?: EncryptedLocalPayload | null;
  expiresAtMs?: number | null;
  openedAtMs?: number | null;
}

interface StoredConversation extends Conversation {
  key: string;
  accountKey: string;
}

interface StoredContact extends Contact {
  key: string;
  accountKey: string;
}

interface StoredProfile extends LocalProfile {
  accountKey: string;
  userId: string;
}

interface StoredCall extends CallSession {
  key: string;
  accountKey: string;
}

interface StoredStory extends Story {
  key: string;
  accountKey: string;
}

interface ConversationMessagesPageOptions {
  before?: string | null;
  beforeId?: string | null;
  limit?: number;
}

@Injectable({ providedIn: 'root' })
export class LocalHistoryService {
  /** Emitted only after the encrypted local write commits; no additional plaintext is persisted. */
  readonly messagesStored$ = new Subject<{ accountKey: string; messages: ChatMessageVm[] }>();
  readonly storageError = signal('');
  readonly storageState = signal<LocalHistoryStorageState>('idle');
  readonly storageDiagnostic = signal<LocalHistoryStorageDiagnostic | null>(null);
  readonly storageBusy = computed(() => this.storageState() === 'opening' || this.storageState() === 'retrying');
  private readonly ngZone = inject(NgZone);
  private readonly secureVault = inject(NativeSecureVaultService);
  private dbPromise?: Promise<IDBPDatabase | null>;
  private ratchetDbPromise?: Promise<IDBPDatabase>;
  private readonly ratchetAccountGenerations = new Map<string, number>();
  private readonly ratchetWipingAccounts = new Set<string>();
  private sqlitePromise?: Promise<SQLiteDBConnection>;
  private sqliteConnection?: SQLiteConnection;
  private sqliteOpenFailed = false;
  private nativeRecoveryPromise?: Promise<boolean>;
  private secureSecretInFlight?: Promise<string | null>;
  private readonly vaultKeyInFlight = new Map<string, Promise<CryptoKey>>();
  private storageGeneration = 0;
  private wiping = false;
  private readonly messageWriteVersions = new Map<string, number>();

  /** A delayed import may not restore content removed while it was in flight. */
  messageWriteGuard(accountKey: string, conversationId: string, messageId = ''): () => boolean {
    const chat = JSON.stringify([accountKey, conversationId]), message = JSON.stringify([accountKey, conversationId, messageId]);
    const chatVersion = this.messageWriteVersions.get(chat) ?? 0, messageVersion = this.messageWriteVersions.get(message) ?? 0;
    const generation = this.storageGeneration, accountGeneration = this.ratchetAccountGenerations.get(accountKey) ?? 0;
    return () => !this.wiping && !this.ratchetWipingAccounts.has(accountKey) && generation === this.storageGeneration && accountGeneration === (this.ratchetAccountGenerations.get(accountKey) ?? 0)
      && chatVersion === (this.messageWriteVersions.get(chat) ?? 0) && messageVersion === (this.messageWriteVersions.get(message) ?? 0);
  }

  /** One encrypted account/device snapshot: ratchet state, retry bytes and incoming deliveries. */
  async readRatchetState(userId: string, deviceId: string): Promise<{ revision: number; state: unknown } | null> {
    const scope = this.ratchetScope(userId, deviceId), generation = this.storageGeneration;
    const accountGeneration = this.ratchetAccountGenerations.get(userId) ?? 0;
    const check = () => this.assertRatchetGeneration(userId, generation, accountGeneration);
    const sqlite = await this.openNativeSqlite();
    let row: StoredRatchetSnapshot | undefined;
    if (sqlite) {
      const found = await sqlite.query('SELECT revision, envelope_json FROM local_ratchet_states WHERE scope = ? AND account_key = ? AND device_id = ? LIMIT 1', [scope, userId, deviceId]);
      if (found.values?.[0]) row = { ...JSON.parse(found.values[0]['envelope_json']), revision: found.values[0]['revision'] };
    } else row = await (await this.openRatchetDb()).get(RATCHET_STORE, scope);
    check();
    if (!row) return null;
    if (row.scope !== scope || row.accountKey !== userId || row.deviceId !== deviceId || !Number.isSafeInteger(row.revision) || row.revision < 1
        || typeof row.iv !== 'string' || typeof row.ciphertext !== 'string' || row.ciphertext.length > Math.ceil((RATCHET_STATE_LIMIT + 16) / 3) * 4
        || this.ub64Buffer(row.iv).byteLength !== 12) throw new Error('El estado cifrado de esta sesión no es válido. Se ha conservado.');
    // Reading retained state must never create a replacement storage key.
    const key = await this.loadLocalVaultKey(userId, generation, false, check);
    let plain: ArrayBuffer | undefined;
    try {
      plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: this.ub64Buffer(row.iv), additionalData: this.ratchetAad(scope, row.revision) }, key, this.ub64Buffer(row.ciphertext));
      check();
      return { revision: row.revision, state: JSON.parse(textDecoder.decode(plain)) };
    } finally { if (plain) new Uint8Array(plain).fill(0); }
  }

  async commitRatchetState(userId: string, deviceId: string, expectedRevision: number, state: unknown): Promise<number> {
    const scope = this.ratchetScope(userId, deviceId), generation = this.storageGeneration;
    const accountGeneration = this.ratchetAccountGenerations.get(userId) ?? 0;
    const check = () => this.assertRatchetGeneration(userId, generation, accountGeneration);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER) throw new Error('Revisión de sesión inválida.');
    const serialized = JSON.stringify(state);
    if (typeof serialized !== 'string') throw new Error('El estado de la sesión no es válido.');
    const plain = textEncoder.encode(serialized);
    if (plain.byteLength > RATCHET_STATE_LIMIT) { plain.fill(0); throw new Error('El almacenamiento de la sesión alcanzó su límite.'); }
    const revision = expectedRevision + 1;
    const key = await this.loadLocalVaultKey(userId, generation, expectedRevision === 0, check);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    let ciphertext: ArrayBuffer;
    try { ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: this.ratchetAad(scope, revision) }, key, plain); }
    finally { plain.fill(0); }
    const row: StoredRatchetSnapshot = { scope, accountKey: userId, deviceId, revision, iv: this.b64(iv), ciphertext: this.b64(new Uint8Array(ciphertext)) };
    check();
    const sqlite = await this.openNativeSqlite();
    check();
    if (sqlite) {
      // A single transactional statement is the CAS. Never hold a native
      // transaction open across WebCrypto or unrelated history operations.
      const result = expectedRevision === 0
        ? await sqlite.run('INSERT OR IGNORE INTO local_ratchet_states (scope, account_key, device_id, revision, envelope_json) VALUES (?, ?, ?, ?, ?)', [scope, userId, deviceId, revision, JSON.stringify(row)])
        : await sqlite.run('UPDATE local_ratchet_states SET revision = ?, envelope_json = ? WHERE scope = ? AND account_key = ? AND device_id = ? AND revision = ?', [revision, JSON.stringify(row), scope, userId, deviceId, expectedRevision]);
      if (result.changes?.changes !== 1) throw Object.assign(new Error('La sesión cifrada cambió en otra ventana. Vuelve a abrirla antes de reintentar.'), { retryable: true });
    } else {
      const db = await this.openRatchetDb();
      const tx = db.transaction(RATCHET_STORE, 'readwrite', { durability: 'strict' });
      const previous = await tx.store.get(scope) as StoredRatchetSnapshot | undefined;
      check();
      if ((previous?.revision ?? 0) !== expectedRevision) { tx.abort(); await tx.done.catch(() => undefined); throw Object.assign(new Error('La sesión cifrada cambió en otra ventana. Vuelve a abrirla antes de reintentar.'), { retryable: true }); }
      await tx.store.put(row); await tx.done;
    }
    check();
    return revision;
  }

  private ratchetScope(userId: string, deviceId: string): string {
    if (!userId || !deviceId || userId.length > 128 || deviceId.length > 128 || this.wiping || this.ratchetWipingAccounts.has(userId)) throw new Error('La sesión local no está disponible.');
    return JSON.stringify([userId, deviceId]);
  }
  private ratchetAad(scope: string, revision: number): Uint8Array<ArrayBuffer> {
    return textEncoder.encode(JSON.stringify(['NIVRA-RATCHET-STATE-1', scope, revision]));
  }
  private assertRatchetGeneration(userId: string, generation: number, accountGeneration: number): void {
    this.assertStorageGeneration(generation);
    if ((this.ratchetAccountGenerations.get(userId) ?? 0) !== accountGeneration || this.ratchetWipingAccounts.has(userId)) throw new Error('La sesión local se ha cerrado.');
  }
  private openRatchetDb(): Promise<IDBPDatabase> {
    if (this.wiping) return Promise.reject(new Error('El almacenamiento local se está cerrando.'));
    return this.ratchetDbPromise ??= openDB(RATCHET_DB_NAME, 1, {
      upgrade: db => db.createObjectStore(RATCHET_STORE, { keyPath: 'scope' }),
      blocking: () => { void this.ratchetDbPromise?.then(db => db.close()); this.ratchetDbPromise = undefined; },
      terminated: () => { this.ratchetDbPromise = undefined; },
    });
  }

  retryNativeStorage(): Promise<boolean> {
    if (!this.shouldUseNativeSqlite()) return Promise.resolve(true);
    if (this.wiping) return Promise.resolve(false);
    if (this.nativeRecoveryPromise) return this.nativeRecoveryPromise;
    if (this.sqliteOpenFailed) {
      this.sqlitePromise = undefined;
      this.sqliteOpenFailed = false;
    }
    const recovery = this.openNativeSqlite().then(db => Boolean(db), () => false);
    this.nativeRecoveryPromise = recovery;
    void recovery.finally(() => {
      if (this.nativeRecoveryPromise === recovery) this.nativeRecoveryPromise = undefined;
    });
    return recovery;
  }

  /**
   * Native Capacitor callbacks can resolve outside Angular's zone.  Keep the
   * banner signal mutation in the zone so a successful unlock redraws Chats
   * immediately on Android.
   */
  clearStorageError(): void {
    // Remote sync is not proof that the encrypted local database opened.
    if (this.sqliteOpenFailed || this.storageBusy()) return;
    this.ngZone.run(() => {
      this.storageError.set('');
      this.storageDiagnostic.set(null);
      if (this.storageState() === 'error') this.storageState.set('ready');
    });
  }

  private setStorageError(message: string): void {
    this.ngZone.run(() => {
      this.storageError.set(message);
      this.storageState.set('error');
    });
  }

  async conversationMessagesPage(
    accountKey: string,
    conversationId: string,
    options: number | ConversationMessagesPageOptions = 80,
  ): Promise<ChatMessageVm[]> {
    // The outbox owns pending and scheduled texts. Never copy them into a
    // normal conversation when enumerating older devices or loading previews.
    if (!accountKey || !conversationId || accountKey.includes(':text-outbox:v1:')) {
      return [];
    }
    const page = this.normalizeConversationMessagesPageOptions(options);
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      return this.sqliteConversationMessagesPage(sqlite, accountKey, conversationId, page.limit, page.before, page.beforeId);
    }
    const db = await this.open();
    if (!db) {
      return [];
    }
    const safeLimit = page.limit;
    const store = db.transaction(LOCAL_MESSAGE_STORE, 'readonly').objectStore(LOCAL_MESSAGE_STORE);
    const lower = [accountKey, conversationId, ''];
    const upper = [accountKey, conversationId, page.before || '\uffff'];
    const range = page.before
      ? IDBKeyRange.bound(lower, upper, false, !page.beforeId)
      : IDBKeyRange.bound(lower, upper);
    const records: StoredChatMessage[] = [];
    const now = Date.now();
    let cursor = await store.index('byConversationAt').openCursor(range, 'prev');
    while (cursor && records.length < safeLimit) {
      const record = cursor.value as StoredChatMessage;
      if (page.before && page.beforeId && record.at === page.before && record.id >= page.beforeId) {
        cursor = await cursor.continue();
        continue;
      }
      // Older versions could have copied an optimistic row into the main
      // account history. It must not consume a page slot, even for limit 1.
      if (!record.id.startsWith('local-web-') && !this.isExpired(record, now)) {
        records.push(record);
      }
      cursor = await cursor.continue();
    }
    const active = await this.activeMessages(accountKey, records);
    return active
      .sort((left, right) => Date.parse(left.at) - Date.parse(right.at) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
      .slice(-safeLimit);
  }

  async messageById(accountKey: string, conversationId: string, messageId: string): Promise<ChatMessageVm | null> {
    const record = await this.readMessageRecord(accountKey, conversationId, messageId);
    return record && !this.isExpired(record, Date.now()) ? this.toChatMessage(accountKey, record) : null;
  }

  async outboxMessageById(accountKey: string, conversationId: string, messageId: string): Promise<ChatMessageVm | null> {
    if (!accountKey.includes(':text-outbox:v1:')) throw new Error('Invalid outbox scope');
    // The queue must verify its cancellation marker even after the message expires.
    const record = await this.readMessageRecord(accountKey, conversationId, messageId, true);
    return record ? this.toChatMessage(accountKey, record) : null;
  }

  private async readMessageRecord(accountKey: string, conversationId: string, messageId: string, requireStorage = false): Promise<StoredChatMessage | null> {
    if (!accountKey || !conversationId || !messageId) return null;
    const key = this.messageStorageKey(accountKey, conversationId, messageId);
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      const rows = await sqlite.query('SELECT record_json FROM local_messages WHERE key = ? LIMIT 1', [key]);
      const record = this.parseSqliteRecord<StoredChatMessage>(rows.values?.[0]);
      if (requireStorage && rows.values?.length && !record) throw new Error('No se pudo leer la cola local cifrada.');
      return record;
    }
    const db = await this.open();
    if (!db) {
      if (requireStorage) throw new Error('No se pudo abrir la cola local cifrada.');
      return null;
    }
    const record = await db.transaction(LOCAL_MESSAGE_STORE, 'readonly').objectStore(LOCAL_MESSAGE_STORE).get(key) as StoredChatMessage | undefined;
    return record ?? null;
  }

  async accountKeysForUser(userId: string): Promise<string[]> {
    if (!userId) {
      return [];
    }
    const keys = new Set<string>([userId]);
    const isHistoryKey = (key: unknown): key is string => typeof key === 'string'
      && (key === userId || key.startsWith(userId + ':')) && !key.includes(':text-outbox:v1:');
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      const rows = await sqlite.query(
        `SELECT account_key FROM local_conversations WHERE account_key = ? OR account_key LIKE ?
         UNION SELECT account_key FROM local_messages WHERE account_key = ? OR account_key LIKE ?
         UNION SELECT account_key FROM local_contacts WHERE account_key = ? OR account_key LIKE ?
         UNION SELECT account_key FROM local_calls WHERE account_key = ? OR account_key LIKE ?`,
        [userId, `${userId}:%`, userId, `${userId}:%`, userId, `${userId}:%`, userId, `${userId}:%`],
      ).catch(() => ({ values: [] as Record<string, unknown>[] }));
      for (const row of rows.values ?? []) {
        const key = row['account_key'];
        if (isHistoryKey(key)) {
          keys.add(key);
        }
      }
      return [...keys];
    }
    const db = await this.open();
    if (!db) {
      return [...keys];
    }
    for (const storeName of [LOCAL_CONVERSATION_STORE, LOCAL_MESSAGE_STORE, LOCAL_CONTACT_STORE, LOCAL_CALL_STORE]) {
      if (!db.objectStoreNames.contains(storeName)) {
        continue;
      }
      const records = await db.transaction(storeName, 'readonly').objectStore(storeName).getAll() as Array<{ accountKey?: string }>;
      for (const record of records) {
        const key = record.accountKey;
        if (isHistoryKey(key)) {
          keys.add(key);
        }
      }
    }
    return [...keys];
  }

  async putMessage(accountKey: string, message: ChatMessageVm): Promise<void> {
    if (!accountKey || !message?.conversationId || !message.id) {
      return;
    }
    // ChatService persists live and recovered rows individually. Notify the
    // same archive subscriber as batch writes, only after the store commits.
    await this.writeMessages(accountKey, [message], () => true, false, !message.decryptError);
  }

  async outboxMessages(accountKey: string): Promise<ChatMessageVm[]> {
    if (!accountKey.includes(':text-outbox:v1:')) throw new Error('Invalid outbox scope');
    const sqlite = await this.openNativeSqlite();
    let records: StoredChatMessage[];
    if (sqlite) {
      const rows = await sqlite.query('SELECT record_json FROM local_messages WHERE account_key = ? LIMIT 201', [accountKey]);
      records = (rows.values ?? []).map(row => this.parseSqliteRecord<StoredChatMessage>(row))
        .filter((record): record is StoredChatMessage => Boolean(record));
    } else {
      const db = await this.open();
      if (!db) throw new Error('No se pudo abrir la cola local cifrada.');
      records = await db.getAllFromIndex(LOCAL_MESSAGE_STORE, 'byAccount', accountKey, 201) as StoredChatMessage[];
    }
    // Do not silently discard expired or unreadable queued messages. The queue
    // owns their lifecycle and must never send an unreadable local payload.
    return (await Promise.all(records.map(record => this.toChatMessage(accountKey, record))))
      .filter((record): record is ChatMessageVm => Boolean(record));
  }

  async putMessages(accountKey: string, messages: ChatMessageVm[], isCurrent: () => boolean = () => true): Promise<void> {
    await this.writeMessages(accountKey, messages, isCurrent, false);
  }

  async mergeArchiveMessages(accountKey: string, messages: ChatMessageVm[], isCurrent: () => boolean): Promise<void> {
    await this.writeMessages(accountKey, messages, isCurrent, true);
  }

  private async writeMessages(accountKey: string, messages: ChatMessageVm[], isCurrent: () => boolean, preserveLive: boolean, notify = true): Promise<void> {
    if (!accountKey || !messages.length) {
      return;
    }
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      for (const message of messages) {
        if (!isCurrent()) throw new Error('El historial cambió durante la escritura.');
        await this.sqlitePutMessage(sqlite, accountKey, message, isCurrent, preserveLive);
      }
      if (notify && isCurrent()) this.messagesStored$.next({ accountKey, messages });
      return;
    }
    const db = await this.open();
    if (!db) {
      return;
    }
    const records = await Promise.all(messages.filter(message => message?.conversationId && message.id).map(async (message) => {
      const { payload, ...rest } = message;
      const record: StoredChatMessage = {
        ...rest,
        key: this.messageStorageKey(accountKey, message.conversationId, message.id),
        accountKey,
        payloadEnvelope: await this.encryptPayload(accountKey, payload),
        expiresAtMs: message.expiresAt ? Date.parse(message.expiresAt) || null : null,
        openedAtMs: null,
      };
      return record;
    }));
    if (!isCurrent()) throw new Error('El historial cambió durante la escritura.');
    // A placeholder may finish encrypting after a linked session supplied the
    // readable row. Keep the comparison and write in the same transaction.
    const readable = records.some(record => record.decryptError)
      ? new Set(records.filter(record => !record.decryptError).map(record => record.key)) : undefined;
    const transaction = db.transaction(LOCAL_MESSAGE_STORE, 'readwrite');
    const store = transaction.objectStore(LOCAL_MESSAGE_STORE);
    await Promise.all(records.map(async record => {
      if (record.decryptError && readable?.has(record.key)) return;
      const existing = preserveLive || record.decryptError ? await store.get(record.key) as StoredChatMessage | undefined : undefined;
      if (!existing || existing.decryptError === true) await store.put(record);
    }));
    await transaction.done;
    if (notify && isCurrent()) this.messagesStored$.next({ accountKey, messages });
  }

  async conversations(accountKey: string): Promise<Conversation[]> {
    if (!accountKey) {
      return [];
    }
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      return this.sqliteConversations(sqlite, accountKey);
    }
    const db = await this.open();
    if (!db) {
      return [];
    }
    const records = await db.transaction(LOCAL_CONVERSATION_STORE, 'readonly')
      .objectStore(LOCAL_CONVERSATION_STORE)
      .index('byAccount')
      .getAll(accountKey) as StoredConversation[];
    return records
      .map(({ key: _key, accountKey: _accountKey, ...conversation }) => conversation)
      .sort((left, right) => this.compareConversations(left, right));
  }

  async putConversations(accountKey: string, conversations: Conversation[]): Promise<void> {
    if (!accountKey || !conversations.length) {
      return;
    }
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      for (const conversation of conversations) {
        await sqlite.run(
          `INSERT OR REPLACE INTO local_conversations (key, account_key, id, updated_at, record_json)
           VALUES (?, ?, ?, ?, ?)`,
          [
            this.conversationStorageKey(accountKey, conversation.id),
            accountKey,
            conversation.id,
            conversation.updatedAt || conversation.lastMessageAt || conversation.createdAt || '',
            JSON.stringify({
              ...conversation,
              key: this.conversationStorageKey(accountKey, conversation.id),
              accountKey,
            } satisfies StoredConversation),
          ],
        );
      }
      return;
    }
    const db = await this.open();
    if (!db) {
      return;
    }
    const store = db.transaction(LOCAL_CONVERSATION_STORE, 'readwrite').objectStore(LOCAL_CONVERSATION_STORE);
    await Promise.all(conversations.map((conversation) => store.put({
      ...conversation,
      key: this.conversationStorageKey(accountKey, conversation.id),
      accountKey,
    } satisfies StoredConversation)));
  }

  async removeConversation(accountKey: string, conversationId: string): Promise<void> {
    if (!accountKey || !conversationId) {
      return;
    }
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      await sqlite.run('DELETE FROM local_conversations WHERE account_key = ? AND id = ?', [accountKey, conversationId]);
      return;
    }
    const db = await this.open();
    if (!db) {
      return;
    }
    await db.transaction(LOCAL_CONVERSATION_STORE, 'readwrite')
      .objectStore(LOCAL_CONVERSATION_STORE)
      .delete(this.conversationStorageKey(accountKey, conversationId));
  }

  async contacts(accountKey: string): Promise<Contact[]> {
    if (!accountKey) {
      return [];
    }
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      return this.sqliteContacts(sqlite, accountKey);
    }
    const db = await this.open();
    if (!db) {
      return [];
    }
    const records = await db.transaction(LOCAL_CONTACT_STORE, 'readonly')
      .objectStore(LOCAL_CONTACT_STORE)
      .index('byAccount')
      .getAll(accountKey) as StoredContact[];
    return records
      .map(({ key: _key, accountKey: _accountKey, ...contact }) => contact)
      .sort((left, right) => (left.displayName || left.alias).localeCompare(right.displayName || right.alias));
  }

  async putContacts(accountKey: string, contacts: Contact[]): Promise<void> {
    if (!accountKey || !contacts.length) {
      return;
    }
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      for (const contact of contacts) {
        await sqlite.run(
          `INSERT OR REPLACE INTO local_contacts (key, account_key, user_id, alias, record_json)
           VALUES (?, ?, ?, ?, ?)`,
          [
            this.contactStorageKey(accountKey, contact.userId),
            accountKey,
            contact.userId,
            contact.alias || '',
            JSON.stringify({
              ...contact,
              key: this.contactStorageKey(accountKey, contact.userId),
              accountKey,
            } satisfies StoredContact),
          ],
        );
      }
      return;
    }
    const db = await this.open();
    if (!db) {
      return;
    }
    const store = db.transaction(LOCAL_CONTACT_STORE, 'readwrite').objectStore(LOCAL_CONTACT_STORE);
    await Promise.all(contacts.map((contact) => store.put({
      ...contact,
      key: this.contactStorageKey(accountKey, contact.userId),
      accountKey,
    } satisfies StoredContact)));
  }

  async profiles(accountKey: string, userIds: string[] = []): Promise<LocalProfile[]> {
    if (!accountKey) return [];
    const db = await this.open();
    if (!db) {
      return [];
    }
    const ids = [...new Set(userIds.filter(Boolean))];
    const store = db.transaction(LOCAL_SCOPED_PROFILE_STORE, 'readonly').objectStore(LOCAL_SCOPED_PROFILE_STORE);
    let records: StoredProfile[];
    if (!ids.length) {
      records = await store.index('byAccount').getAll(accountKey) as StoredProfile[];
    } else {
      const selected = await Promise.all(ids.map((userId) => store.get([accountKey, userId]) as Promise<StoredProfile | undefined>));
      records = selected.filter((record): record is StoredProfile => Boolean(record));
    }
    return records.filter(record => record.accountKey === accountKey).map(({ accountKey: _owner, ...profile }) => profile);
  }

  async putProfiles(accountKey: string, profiles: LocalProfile[]): Promise<void> {
    if (!accountKey) return;
    const records = profiles
      .filter((profile): profile is LocalProfile & { userId: string } => Boolean(profile?.userId))
      .map((profile) => ({
        ...profile,
        accountKey,
        id: profile.id || profile.userId,
        aliasLower: (profile.alias || '').trim().toLowerCase(),
      } satisfies StoredProfile));
    if (!records.length) {
      return;
    }
    const db = await this.open();
    if (!db) {
      return;
    }
    const store = db.transaction(LOCAL_SCOPED_PROFILE_STORE, 'readwrite').objectStore(LOCAL_SCOPED_PROFILE_STORE);
    await Promise.all(records.map((profile) => store.put(profile)));
  }

  async calls(accountKey: string): Promise<CallSession[]> {
    if (!accountKey) {
      return [];
    }
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      const rows = await sqlite.query(
        `SELECT record_json FROM local_calls
         WHERE account_key = ?
         ORDER BY started_at DESC
         LIMIT 80`,
        [accountKey],
      ).catch(() => ({ values: [] as Record<string, unknown>[] }));
      return (rows.values ?? [])
        .map((row) => this.parseSqliteRecord<StoredCall>(row))
        .filter((record): record is StoredCall => Boolean(record))
        .map(({ key: _key, accountKey: _accountKey, ...call }) => call);
    }
    const db = await this.open();
    if (!db) {
      return [];
    }
    const records = await db.transaction(LOCAL_CALL_STORE, 'readonly')
      .objectStore(LOCAL_CALL_STORE)
      .index('byAccountStarted')
      .getAll(IDBKeyRange.bound([accountKey, ''], [accountKey, '\uffff'])) as StoredCall[];
    return records
      .map(({ key: _key, accountKey: _accountKey, ...call }) => call)
      .sort((left, right) => Date.parse(right.startedAt || '') - Date.parse(left.startedAt || ''))
      .slice(0, 80);
  }

  async putCalls(accountKey: string, calls: CallSession[]): Promise<void> {
    if (!accountKey || !calls.length) {
      return;
    }
    const records = calls
      .filter((call): call is CallSession & { id: string } => Boolean(call?.id))
      .slice(0, 80);
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      for (const call of records) {
        const record: StoredCall = {
          ...call,
          key: this.callStorageKey(accountKey, call.id),
          accountKey,
        };
        await sqlite.run(
          `INSERT OR REPLACE INTO local_calls (key, account_key, id, started_at, record_json)
           VALUES (?, ?, ?, ?, ?)`,
          [record.key, accountKey, call.id, call.startedAt || '', JSON.stringify(record)],
        );
      }
      return;
    }
    const db = await this.open();
    if (!db) {
      return;
    }
    const store = db.transaction(LOCAL_CALL_STORE, 'readwrite').objectStore(LOCAL_CALL_STORE);
    await Promise.all(records.map((call) => store.put({
      ...call,
      key: this.callStorageKey(accountKey, call.id),
      accountKey,
    } satisfies StoredCall)));
  }

  async stories(accountKey: string): Promise<Story[]> {
    if (!accountKey) {
      return [];
    }
    const db = await this.open();
    if (!db || !db.objectStoreNames.contains(LOCAL_STORY_STORE)) {
      return [];
    }
    const records = await db.transaction(LOCAL_STORY_STORE, 'readonly')
      .objectStore(LOCAL_STORY_STORE)
      .index('byAccount')
      .getAll(accountKey) as StoredStory[];
    return records
      .map(({ key: _key, accountKey: _accountKey, ...story }) => story)
      .sort((left, right) => Date.parse(right.createdAt || '') - Date.parse(left.createdAt || ''));
  }

  async putStories(accountKey: string, stories: Story[]): Promise<void> {
    if (!accountKey || !stories.length) {
      return;
    }
    const db = await this.open();
    if (!db || !db.objectStoreNames.contains(LOCAL_STORY_STORE)) {
      return;
    }
    const store = db.transaction(LOCAL_STORY_STORE, 'readwrite').objectStore(LOCAL_STORY_STORE);
    await Promise.all(stories
      .filter((story): story is Story & { id: string } => Boolean(story?.id))
      .map((story) => store.put({
        ...story,
        targetType: story.targetType ?? (story.targetId ? 'group' : 'contacts'),
        key: this.storyStorageKey(accountKey, story.id),
        accountKey,
      } satisfies StoredStory)));
  }

  async removeStory(accountKey: string, storyId: string): Promise<void> {
    if (!accountKey || !storyId) {
      return;
    }
    const db = await this.open();
    if (!db || !db.objectStoreNames.contains(LOCAL_STORY_STORE)) {
      return;
    }
    await db.transaction(LOCAL_STORY_STORE, 'readwrite')
      .objectStore(LOCAL_STORY_STORE)
      .delete(this.storyStorageKey(accountKey, storyId));
  }

  /** Resolving a reaction or edit removes its error marker, never its authenticated receipt. */
  async removeProtectedPlaceholder(accountKey: string, conversationId: string, messageId: string): Promise<void> {
    if (!accountKey || !conversationId || !messageId || conversationId.startsWith('ratchet-receipt:')) return;
    const key = this.messageStorageKey(accountKey, conversationId, messageId);
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      await sqlite.run("DELETE FROM local_messages WHERE key = ? AND account_key = ? AND conversation_id = ? AND id = ? AND json_extract(record_json, '$.decryptError') = 1",
        [key, accountKey, conversationId, messageId]);
      return;
    }
    const db = await this.open();
    if (!db) return;
    const tx = db.transaction(LOCAL_MESSAGE_STORE, 'readwrite');
    const store = tx.objectStore(LOCAL_MESSAGE_STORE);
    const row = await store.get(key) as StoredChatMessage | undefined;
    if (row?.decryptError === true && row.id === messageId && row.conversationId === conversationId && row.accountKey === accountKey) {
      await store.delete(key);
    }
    await tx.done;
  }

  async removeMessage(accountKey: string, conversationId: string, messageId: string): Promise<void> {
    if (!accountKey || !conversationId || !messageId) {
      return;
    }
    const versionKey = JSON.stringify([accountKey, conversationId, messageId]);
    this.messageWriteVersions.set(versionKey, (this.messageWriteVersions.get(versionKey) ?? 0) + 1);
    if (!conversationId.startsWith('ratchet-receipt:')) await this.removeMessage(accountKey, `ratchet-receipt:${conversationId}`, messageId);
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      await sqlite.run('DELETE FROM local_messages WHERE key = ?', [
        this.messageStorageKey(accountKey, conversationId, messageId),
      ]);
      return;
    }
    const db = await this.open();
    if (!db) {
      return;
    }
    await db.transaction(LOCAL_MESSAGE_STORE, 'readwrite')
      .objectStore(LOCAL_MESSAGE_STORE)
      .delete(this.messageStorageKey(accountKey, conversationId, messageId));
  }

  async removeConversationMessages(accountKey: string, conversationId: string): Promise<void> {
    if (!accountKey || !conversationId) {
      return;
    }
    const versionKey = JSON.stringify([accountKey, conversationId]);
    this.messageWriteVersions.set(versionKey, (this.messageWriteVersions.get(versionKey) ?? 0) + 1);
    if (!conversationId.startsWith('ratchet-receipt:')) await this.removeConversationMessages(accountKey, `ratchet-receipt:${conversationId}`);
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      await sqlite.run('DELETE FROM local_messages WHERE account_key = ? AND conversation_id = ?', [accountKey, conversationId]);
      return;
    }
    const db = await this.open();
    if (!db) {
      return;
    }
    const readStore = db.transaction(LOCAL_MESSAGE_STORE, 'readonly').objectStore(LOCAL_MESSAGE_STORE);
    const keys = await readStore.index('byConversation').getAllKeys(IDBKeyRange.only([accountKey, conversationId]));
    if (!keys.length) {
      return;
    }
    const writeStore = db.transaction(LOCAL_MESSAGE_STORE, 'readwrite').objectStore(LOCAL_MESSAGE_STORE);
    await Promise.all(keys.map((key) => writeStore.delete(key)));
  }

  async markMessagesOpened(accountKey: string, conversationId: string, messageIds: string[]): Promise<void> {
    const ids = [...new Set(messageIds.filter(Boolean))];
    if (!accountKey || !conversationId || !ids.length) {
      return;
    }
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      const now = Date.now();
      for (const messageId of ids) {
        const key = this.messageStorageKey(accountKey, conversationId, messageId);
        const rows = await sqlite.query('SELECT record_json FROM local_messages WHERE key = ? LIMIT 1', [key]);
        const record = this.parseSqliteRecord<StoredChatMessage>(rows.values?.[0]);
        if (record?.deleteAfterRead && !record.openedAtMs) {
          const next = { ...record, openedAtMs: now };
          await sqlite.run(
            'UPDATE local_messages SET opened_at_ms = ?, record_json = ? WHERE key = ?',
            [now, JSON.stringify(next), key],
          );
        }
      }
      return;
    }
    const db = await this.open();
    if (!db) {
      return;
    }
    const now = Date.now();
    const store = db.transaction(LOCAL_MESSAGE_STORE, 'readwrite').objectStore(LOCAL_MESSAGE_STORE);
    await Promise.all(ids.map(async (messageId) => {
      const key = this.messageStorageKey(accountKey, conversationId, messageId);
      const record = await store.get(key) as StoredChatMessage | undefined;
      if (record?.deleteAfterRead && !record.openedAtMs) {
        await store.put({ ...record, openedAtMs: now });
      }
    }));
  }

  async purgeExpired(accountKey: string): Promise<ChatMessageVm[]> {
    if (!accountKey) {
      return [];
    }
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      return this.sqlitePurgeExpired(sqlite, accountKey);
    }
    const db = await this.open();
    if (!db) {
      return [];
    }
    const now = Date.now();
    const store = db.transaction(LOCAL_MESSAGE_STORE, 'readonly').objectStore(LOCAL_MESSAGE_STORE);
    const records = await store.index('byAccount').getAll(accountKey) as StoredChatMessage[];
    const expired = records
      .filter((record) => this.isExpired(record, now))
      .slice(0, LOCAL_PURGE_LIMIT);
    if (!expired.length) {
      return [];
    }
    const writeStore = db.transaction(LOCAL_MESSAGE_STORE, 'readwrite').objectStore(LOCAL_MESSAGE_STORE);
    await Promise.all(expired.map((record) => writeStore.delete(record.key)));
    return (await Promise.all(expired.map((record) => this.toChatMessage(accountKey, record))))
      .filter((message): message is ChatMessageVm => Boolean(message));
  }

  async getSyncWatermark(accountKey: string): Promise<string | null> {
    if (!accountKey) {
      return null;
    }
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      const rows = await sqlite.query('SELECT synced_at FROM local_sync_watermarks WHERE account_key = ? LIMIT 1', [accountKey]);
      const value = rows.values?.[0]?.['synced_at'];
      return typeof value === 'string' && value ? value : null;
    }
    const db = await this.open();
    if (!db) {
      return null;
    }
    const record = await db.transaction(LOCAL_SYNC_STORE, 'readonly')
      .objectStore(LOCAL_SYNC_STORE)
      .get(accountKey) as SyncWatermarkRecord | undefined;
    return record?.syncedAt ?? null;
  }

  async setSyncWatermark(accountKey: string, syncedAt: string): Promise<void> {
    if (!accountKey || !syncedAt) {
      return;
    }
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      await sqlite.run(
        `INSERT OR REPLACE INTO local_sync_watermarks (account_key, synced_at, updated_at)
         VALUES (?, ?, ?)`,
        [accountKey, syncedAt, new Date().toISOString()],
      );
      return;
    }
    const db = await this.open();
    if (!db) {
      return;
    }
    await db.transaction(LOCAL_SYNC_STORE, 'readwrite')
      .objectStore(LOCAL_SYNC_STORE)
      .put({
        accountKey,
        syncedAt,
        updatedAt: new Date().toISOString(),
      } satisfies SyncWatermarkRecord);
  }

  /** Remove records with this account's owner key; never remove shared stores or secrets. */
  async wipeAccountData(userId: string): Promise<void> {
    if (!userId) throw new Error('Falta la cuenta que se debe limpiar.');
    this.ratchetAccountGenerations.set(userId, (this.ratchetAccountGenerations.get(userId) ?? 0) + 1);
    this.ratchetWipingAccounts.add(userId);
    try {
    this.vaultKeyInFlight.delete(userId);
    const belongs = (key: unknown): boolean => {
      if (typeof key !== 'string') return false;
      if (key === userId || key.startsWith(`${userId}:`)) return true;
      // Sync cursors use a structured key with an explicit owning account.
      try { const value = JSON.parse(key); return Array.isArray(value) && value[0] === 'message-sync-v2' && value[1] === userId; }
      catch { return false; }
    };
    const sqlite = await this.openNativeSqlite();
    if (sqlite) {
      // Read candidate owner keys and compare in JS so SQL LIKE wildcards in an
      // identifier cannot delete another account's history.
      const tables = ['local_messages', 'local_conversations', 'local_contacts', 'local_calls', 'local_sync_watermarks', 'local_vault_keys', 'local_ratchet_states'];
      for (const table of tables) {
        const rows = await sqlite.query(`SELECT DISTINCT account_key FROM ${table}`);
        for (const row of rows.values ?? []) {
          const key = row['account_key'];
          if (belongs(key)) await sqlite.run(`DELETE FROM ${table} WHERE account_key = ?`, [key]);
        }
      }
    }
    if (!sqlite) {
      const ratchets = await this.openRatchetDb();
      const tx = ratchets.transaction(RATCHET_STORE, 'readwrite');
      let cursor = await tx.store.openCursor();
      while (cursor) { if ((cursor.value as StoredRatchetSnapshot).accountKey === userId) await cursor.delete(); cursor = await cursor.continue(); }
      await tx.done;
    }
    // Profiles, stories and device keys remain in IDB even on Android.
    const db = await this.open();
    if (!db) return;
    const stores = [LOCAL_MESSAGE_STORE, LOCAL_CONVERSATION_STORE, LOCAL_CONTACT_STORE, LOCAL_CALL_STORE,
      LOCAL_STORY_STORE, LOCAL_SYNC_STORE, LOCAL_VAULT_KEY_STORE, LOCAL_SCOPED_PROFILE_STORE]
      .filter(name => db.objectStoreNames.contains(name));
    const transaction = db.transaction(stores, 'readwrite');
    for (const name of stores) {
      let cursor = await transaction.objectStore(name).openCursor();
      while (cursor) {
        if (belongs((cursor.value as { accountKey?: string }).accountKey)) await cursor.delete();
        cursor = await cursor.continue();
      }
    }
    await transaction.done;
    } finally { this.ratchetWipingAccounts.delete(userId); }
  }

  async wipeAllLocalData(): Promise<void> {
    this.wiping = true;
    this.storageGeneration += 1;
    this.vaultKeyInFlight.clear();
    this.secureSecretInFlight = undefined;
    try {
      const db = await this.dbPromise?.catch(() => null);
      db?.close();
      this.dbPromise = undefined;
      const ratchets = await this.ratchetDbPromise?.catch(() => null);
      ratchets?.close(); this.ratchetDbPromise = undefined;

      const sqlite = await this.sqlitePromise?.catch(() => null);
      if (sqlite) {
        await sqlite.close().catch(() => undefined);
      }
      this.sqlitePromise = undefined;
      this.sqliteConnection = undefined;
      this.sqliteOpenFailed = false;
      this.nativeRecoveryPromise = undefined;

      await Promise.all([
        this.deleteIndexedDatabases(),
        this.deleteNativeSqliteDatabase(),
      ]);
      await this.secureVault.clearSecret('local-db').catch(() => undefined);
      this.ngZone.run(() => {
        this.storageError.set('');
        this.storageDiagnostic.set(null);
        this.storageState.set('idle');
      });
    } finally {
      this.wiping = false;
    }
  }

  private async open(): Promise<IDBPDatabase | null> {
    if (this.wiping) throw new Error('El almacenamiento local se esta cerrando.');
    if (typeof window === 'undefined' || !('indexedDB' in window)) {
      return null;
    }
    this.dbPromise ??= openDB(LOCAL_DB_NAME, LOCAL_DB_VERSION, {
      upgrade(db, _oldVersion, _newVersion, transaction) {
        const messageStore = db.objectStoreNames.contains(LOCAL_MESSAGE_STORE)
          ? transaction.objectStore(LOCAL_MESSAGE_STORE)
          : db.createObjectStore(LOCAL_MESSAGE_STORE, { keyPath: 'key' });
        if (!messageStore.indexNames.contains('byAccount')) {
          messageStore.createIndex('byAccount', 'accountKey');
        }
        if (!messageStore.indexNames.contains('byConversation')) {
          messageStore.createIndex('byConversation', ['accountKey', 'conversationId']);
        }
        if (!messageStore.indexNames.contains('byConversationAt')) {
          messageStore.createIndex('byConversationAt', ['accountKey', 'conversationId', 'at']);
        }
        if (!messageStore.indexNames.contains('byExpiry')) {
          messageStore.createIndex('byExpiry', 'expiresAtMs');
        }
        if (!messageStore.indexNames.contains('byAccountExpiry')) {
          messageStore.createIndex('byAccountExpiry', ['accountKey', 'expiresAtMs']);
        }
        if (!messageStore.indexNames.contains('byAccountOpenedAt')) {
          messageStore.createIndex('byAccountOpenedAt', ['accountKey', 'openedAtMs']);
        }

        const localVaultKeyStore = db.objectStoreNames.contains(LOCAL_VAULT_KEY_STORE)
          ? transaction.objectStore(LOCAL_VAULT_KEY_STORE)
          : db.createObjectStore(LOCAL_VAULT_KEY_STORE, { keyPath: 'accountKey' });
        if (!localVaultKeyStore.indexNames.contains('byCreated')) {
          localVaultKeyStore.createIndex('byCreated', 'createdAt');
        }

        const conversationStore = db.objectStoreNames.contains(LOCAL_CONVERSATION_STORE)
          ? transaction.objectStore(LOCAL_CONVERSATION_STORE)
          : db.createObjectStore(LOCAL_CONVERSATION_STORE, { keyPath: 'key' });
        if (!conversationStore.indexNames.contains('byAccount')) {
          conversationStore.createIndex('byAccount', 'accountKey');
        }
        if (!conversationStore.indexNames.contains('byAccountUpdated')) {
          conversationStore.createIndex('byAccountUpdated', ['accountKey', 'updatedAt']);
        }
        if (!conversationStore.indexNames.contains('byAccountType')) {
          conversationStore.createIndex('byAccountType', ['accountKey', 'type']);
        }

        const contactStore = db.objectStoreNames.contains(LOCAL_CONTACT_STORE)
          ? transaction.objectStore(LOCAL_CONTACT_STORE)
          : db.createObjectStore(LOCAL_CONTACT_STORE, { keyPath: 'key' });
        if (!contactStore.indexNames.contains('byAccount')) {
          contactStore.createIndex('byAccount', 'accountKey');
        }
        if (!contactStore.indexNames.contains('byAccountAlias')) {
          contactStore.createIndex('byAccountAlias', ['accountKey', 'alias']);
        }

        const syncStore = db.objectStoreNames.contains(LOCAL_SYNC_STORE)
          ? transaction.objectStore(LOCAL_SYNC_STORE)
          : db.createObjectStore(LOCAL_SYNC_STORE, { keyPath: 'accountKey' });
        if (!syncStore.indexNames.contains('byUpdated')) {
          syncStore.createIndex('byUpdated', 'updatedAt');
        }

        const callStore = db.objectStoreNames.contains(LOCAL_CALL_STORE)
          ? transaction.objectStore(LOCAL_CALL_STORE)
          : db.createObjectStore(LOCAL_CALL_STORE, { keyPath: 'key' });
        if (!callStore.indexNames.contains('byAccount')) {
          callStore.createIndex('byAccount', 'accountKey');
        }
        if (!callStore.indexNames.contains('byAccountStarted')) {
          callStore.createIndex('byAccountStarted', ['accountKey', 'startedAt']);
        }

        const storyStore = db.objectStoreNames.contains(LOCAL_STORY_STORE)
          ? transaction.objectStore(LOCAL_STORY_STORE)
          : db.createObjectStore(LOCAL_STORY_STORE, { keyPath: 'key' });
        if (!storyStore.indexNames.contains('byAccount')) {
          storyStore.createIndex('byAccount', 'accountKey');
        }
        if (!storyStore.indexNames.contains('byAccountTarget')) {
          storyStore.createIndex('byAccountTarget', ['accountKey', 'targetType', 'targetId']);
        }
        if (!storyStore.indexNames.contains('byAccountExpires')) {
          storyStore.createIndex('byAccountExpires', ['accountKey', 'expiresAt']);
        }

        const keyStore = db.objectStoreNames.contains(LOCAL_KEY_STORE)
          ? transaction.objectStore(LOCAL_KEY_STORE)
          : db.createObjectStore(LOCAL_KEY_STORE, { keyPath: 'id' });
        if (!keyStore.indexNames.contains('byAlias')) {
          keyStore.createIndex('byAlias', 'aliasLower');
        }
        if (!keyStore.indexNames.contains('byUser')) {
          keyStore.createIndex('byUser', 'userId');
        }
        if (!keyStore.indexNames.contains('byUpdated')) {
          keyStore.createIndex('byUpdated', 'updatedAt');
        }

        const profileStore = db.objectStoreNames.contains(LOCAL_PROFILE_STORE)
          ? transaction.objectStore(LOCAL_PROFILE_STORE)
          : db.createObjectStore(LOCAL_PROFILE_STORE, { keyPath: 'userId' });
        if (!profileStore.indexNames.contains('byAlias')) {
          profileStore.createIndex('byAlias', 'aliasLower');
        }
        if (!profileStore.indexNames.contains('byUpdated')) {
          profileStore.createIndex('byUpdated', 'updatedAt');
        }

        // Legacy profiles have no viewer/owner proof. Keep them physically intact,
        // but never import photos or contact fields into an arbitrary account.
        const scopedProfileStore = db.objectStoreNames.contains(LOCAL_SCOPED_PROFILE_STORE)
          ? transaction.objectStore(LOCAL_SCOPED_PROFILE_STORE)
          : db.createObjectStore(LOCAL_SCOPED_PROFILE_STORE, { keyPath: ['accountKey', 'userId'] });
        if (!scopedProfileStore.indexNames.contains('byAccount')) {
          scopedProfileStore.createIndex('byAccount', 'accountKey');
        }
      },
    }).catch(() => null);
    return this.dbPromise;
  }

  private async openNativeSqlite(): Promise<SQLiteDBConnection | null> {
    if (!this.shouldUseNativeSqlite()) {
      return null;
    }
    if (this.wiping) throw new Error('El almacenamiento local se esta cerrando.');
    const generation = this.storageGeneration;
    if (!this.sqlitePromise) {
      this.ngZone.run(() => {
        this.storageDiagnostic.set(null);
        this.storageState.set(this.storageState() === 'error' ? 'retrying' : 'opening');
      });
      this.sqlitePromise = this.openNativeSqliteWithRetry(generation);
    }
    const opening = this.sqlitePromise;
    try {
      return await opening;
    } catch (error) {
      // Reusing the failed attempt prevents every background read/navigation
      // from recreating an already-dismissed warning. Explicit Retry reopens it.
      if (this.sqlitePromise === opening && this.storageGeneration === generation && !this.wiping) this.sqliteOpenFailed = true;
      // A locked/unavailable native vault must not silently create a second history in IndexedDB.
      throw error;
    }
  }

  private async deleteIndexedDatabases(): Promise<void> {
    if (typeof window === 'undefined' || !('indexedDB' in window)) {
      return;
    }

    const indexedDb = window.indexedDB as IDBFactory & {
      databases?: () => Promise<Array<{ name?: string | null }>>;
    };
    const names = typeof indexedDb.databases === 'function'
      ? (await indexedDb.databases()).map((database) => database.name).filter((name): name is string => Boolean(name))
      : [LOCAL_DB_NAME, RATCHET_DB_NAME];

    await Promise.all([...new Set(names)].map((name) => this.deleteIndexedDatabase(name)));
  }

  private deleteIndexedDatabase(name: string): Promise<void> {
    return new Promise((resolve) => {
      const request = window.indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    });
  }

  private async deleteNativeSqliteDatabase(): Promise<void> {
    if (!this.shouldUseNativeSqlite()) {
      return;
    }

    try {
      const { CapacitorSQLite, SQLiteConnection } = await import('@capacitor-community/sqlite');
      const connection = new SQLiteConnection(CapacitorSQLite);
      await connection.clearEncryptionSecret().catch(() => undefined);
      const api = connection as unknown as {
        deleteDatabase?: (database: string, readOnly: boolean) => Promise<void>;
      };
      if (api.deleteDatabase) {
        await api.deleteDatabase(NATIVE_SQLITE_DB_NAME, false).catch(() => undefined);
        return;
      }

      const bridge = CapacitorSQLite as unknown as {
        deleteDatabase?: (options: { database: string; readonly?: boolean }) => Promise<void>;
      };
      await bridge.deleteDatabase?.({ database: NATIVE_SQLITE_DB_NAME, readonly: false }).catch(() => undefined);
    } catch {
      // Best-effort: web builds and unsupported native bridges have no SQLite database to remove.
    }
  }

  private shouldUseNativeSqlite(): boolean {
    return typeof window !== 'undefined' && Capacitor.isNativePlatform();
  }

  private async openNativeSqliteWithRetry(generation: number): Promise<SQLiteDBConnection> {
    // Share a bounded retry while the native bridge/Keystore resumes.
    // Never replace the existing encrypted database after an opening failure.
    let attempt = 0;
    for (const delay of [0, 300, 900]) {
      attempt++;
      if (delay) await new Promise<void>((resolve) => setTimeout(resolve, delay));
      this.assertStorageGeneration(generation);
      try {
        const db = await this.createNativeSqliteConnection(generation);
        if (this.storageGeneration !== generation || this.wiping) {
          await db.close().catch(() => undefined);
          throw new Error('El almacenamiento local cambio durante la apertura.');
        }
        this.sqliteOpenFailed = false;
        this.ngZone.run(() => {
          this.storageError.set('');
          this.storageDiagnostic.set(null);
          this.storageState.set('ready');
        });
        return db;
      } catch (error) {
        this.assertStorageGeneration(generation);
        const failure = this.nativeStorageFailure('bridge', error);
        if (delay === 900 || !failure.retryable) {
          this.sqliteOpenFailed = true;
          this.ngZone.run(() => this.storageDiagnostic.set({
            backend: 'sqlite', stage: failure.stage, code: failure.code, attempt, retryable: failure.retryable,
          }));
          this.setStorageError(this.nativeStorageErrorMessage(failure));
          throw failure;
        }
        // The Android plugin caches a failed Keystore initialization for the
        // lifetime of the activity. Repeating a JS connection alone cannot
        // recover it after unlock. Only that initialization error may reload
        // the native plugin; ordinary DB/key failures must preserve its state.
        if (failure.initializationFailure && await this.secureVault.retryLocalHistoryInitialization()) {
          this.assertStorageGeneration(generation);
          this.sqliteConnection = undefined;
        }
      }
    }
    throw new Error('No se pudo abrir el historial local.');
  }

  private async createNativeSqliteConnection(generation: number, migrationAttempted = false): Promise<SQLiteDBConnection> {
    let sqlite: SQLiteConnection | undefined;
    try {
      const { CapacitorSQLite, SQLiteConnection } = await import('@capacitor-community/sqlite');
      if (!this.sqliteConnection) {
        this.sqliteConnection = new SQLiteConnection(CapacitorSQLite);
      }
      sqlite = this.sqliteConnection;
      await this.prepareNativeSqliteSecret(sqlite);
      this.assertStorageGeneration(generation);
      // Finish cleanup after an interrupted atomic migration BEFORE admitting
      // any new writes. The native verifier never restores an older snapshot.
      const inspection = await this.secureVault.inspectLocalHistoryStorage?.();
      this.assertStorageGeneration(generation);
      if (inspection?.migrationPending) {
        await this.migrateLegacyNativeSqlite(sqlite, generation);
        migrationAttempted = true;
      }
      // Android checkEncryptionSecret/setEncryptionSecret close every native
      // connection, while the JS wrapper still retains its previous handles.
      // Reconcile AFTER preparing the secret so retrieval cannot reuse a stale
      // handle and turn a successful unlock into another opening failure.
      // The wrapper resets its handle map when this check rejects, so repeat
      // it after a transient bridge failure as well.
      await this.nativeStorageStep('reconcile', () => sqlite!.checkConnectionsConsistency());
      this.assertStorageGeneration(generation);
      const db = await this.nativeStorageStep('connection', async () => {
        const existing = await sqlite!.isConnection(NATIVE_SQLITE_DB_NAME, false);
        return existing.result ? sqlite!.retrieveConnection(NATIVE_SQLITE_DB_NAME, false)
          : sqlite!.createConnection(NATIVE_SQLITE_DB_NAME, true, 'secret', 1, false);
      });
      this.assertStorageGeneration(generation);
      await this.nativeStorageStep('database-open', async () => {
        if (!(await db.isDBOpen()).result) await db.open();
      });
      this.assertStorageGeneration(generation);
      await this.nativeStorageStep('schema', () => db.execute(`
        CREATE TABLE IF NOT EXISTS local_messages (
          key TEXT PRIMARY KEY NOT NULL,
          account_key TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          id TEXT NOT NULL,
          at TEXT NOT NULL,
          expires_at_ms INTEGER,
          opened_at_ms INTEGER,
          delete_after_read INTEGER NOT NULL DEFAULT 0,
          record_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_local_messages_account ON local_messages(account_key);
        CREATE INDEX IF NOT EXISTS idx_local_messages_conversation ON local_messages(account_key, conversation_id, at);
        CREATE INDEX IF NOT EXISTS idx_local_messages_expiry ON local_messages(account_key, expires_at_ms);

        CREATE TABLE IF NOT EXISTS local_conversations (
          key TEXT PRIMARY KEY NOT NULL,
          account_key TEXT NOT NULL,
          id TEXT NOT NULL,
          updated_at TEXT,
          record_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_local_conversations_account ON local_conversations(account_key, updated_at);

        CREATE TABLE IF NOT EXISTS local_contacts (
          key TEXT PRIMARY KEY NOT NULL,
          account_key TEXT NOT NULL,
          user_id TEXT NOT NULL,
          alias TEXT,
          record_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_local_contacts_account ON local_contacts(account_key, alias);

        CREATE TABLE IF NOT EXISTS local_sync_watermarks (
          account_key TEXT PRIMARY KEY NOT NULL,
          synced_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS local_calls (
          key TEXT PRIMARY KEY NOT NULL,
          account_key TEXT NOT NULL,
          id TEXT NOT NULL,
          started_at TEXT,
          record_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_local_calls_account ON local_calls(account_key, started_at);

        CREATE TABLE IF NOT EXISTS local_vault_keys (
          account_key TEXT PRIMARY KEY NOT NULL,
          raw_key TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS local_ratchet_states (
          scope TEXT PRIMARY KEY NOT NULL,
          account_key TEXT NOT NULL,
          device_id TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK(revision > 0),
          envelope_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_local_ratchet_account ON local_ratchet_states(account_key, device_id);
      `));
      return db;
    } catch (error) {
      await sqlite?.closeConnection(NATIVE_SQLITE_DB_NAME, false).catch(() => undefined);
      const failure = this.nativeStorageFailure('bridge', error);
      if (!migrationAttempted && sqlite && failure.code === 'DATABASE_KEY_UNREADABLE') {
        const inspection = await this.secureVault.inspectLocalHistoryStorage?.();
        this.assertStorageGeneration(generation);
        if (inspection?.databaseFormat === 'sqlite') {
          await this.migrateLegacyNativeSqlite(sqlite, generation);
          // Rebuild JS handles after the native atomic replacement. The same
          // retained key must open and validate the new encrypted database.
          this.sqliteConnection = undefined;
          return this.createNativeSqliteConnection(generation, true);
        }
      }
      throw failure;
    }
  }

  private async migrateLegacyNativeSqlite(sqlite: SQLiteConnection, generation: number): Promise<void> {
    await this.nativeStorageStep('legacy-migration', () => sqlite.closeAllConnections());
    this.assertStorageGeneration(generation);
    await this.nativeStorageStep('legacy-migration', () => this.secureVault.migrateLegacyHistoryStorage());
    this.assertStorageGeneration(generation);
  }

  private async prepareNativeSqliteSecret(sqlite: SQLiteConnection): Promise<void> {
    const exists = (await this.nativeStorageStep('database-check', () => sqlite.isDatabase(NATIVE_SQLITE_DB_NAME))).result === true;
    const stored = (await this.nativeStorageStep('secret-status', () => sqlite.isSecretStored())).result === true;
    let secret: string | null = null;
    let protectorFailure: unknown;
    try {
      // Reading an installed vault must not create another protector merely
      // because the old envelope/key is missing, partial or unavailable.
      secret = await this.nativeStorageStep('secure-secret', () => this.localDatabaseSecret(!exists && !stored));
    } catch (error) { protectorFailure = error; }
    // The plugin stores this in the OS protected vault. Repeated clear/set scans
    // databases unnecessarily and complicates reconnection after navigation.
    if (stored) {
      if (secret && (await this.nativeStorageStep('secret-check', () => sqlite.checkEncryptionSecret(secret!))).result) return;
      // Old installations may retain a valid SQLCipher secret while the
      // independent Nivra protector differs or cannot unlock. Validate ONLY
      // the existing DB in read-only mode with the retained SQLCipher key.
      // Never replace either secret or create an empty DB to accept a mismatch.
      if (!exists) throw new LocalHistoryKeyMismatchError('database-check', 'DATABASE_MISSING_WITH_RETAINED_KEY');
      await this.validateRetainedNativeSqliteSecret(sqlite);
    } else {
      if (protectorFailure) throw protectorFailure;
      if (!secret) throw new NativeHistoryStorageError('secure-secret', 'NIVRA_SECURE_SECRET_MISSING', false);
      await this.nativeStorageStep('secret-install', () => sqlite.setEncryptionSecret(secret!));
    }
  }

  private async validateRetainedNativeSqliteSecret(sqlite: SQLiteConnection): Promise<void> {
    await this.nativeStorageStep('reconcile', () => sqlite.checkConnectionsConsistency());
    let probe: SQLiteDBConnection | undefined;
    try {
      probe = await this.nativeStorageStep('retained-key', () => sqlite.createConnection(NATIVE_SQLITE_DB_NAME, true, 'secret', 1, true));
      await this.nativeStorageStep('retained-key', () => probe!.open());
      const tables = await this.nativeStorageStep('retained-key', () => probe!.query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('local_messages', 'local_conversations', 'local_vault_keys')",
      ));
      const names = new Set((tables.values ?? []).map(row => row['name']));
      if (!['local_messages', 'local_conversations', 'local_vault_keys'].every(name => names.has(name))) {
        throw new LocalHistoryKeyMismatchError('retained-key', 'RETAINED_KEY_SCHEMA_INVALID');
      }
      // Validate required columns without retrieving conversation contents.
      // Merely finding a table with the right name is not a valid history DB.
      for (const sql of [
        'SELECT key, account_key, conversation_id, id, at, expires_at_ms, opened_at_ms, delete_after_read, record_json FROM local_messages LIMIT 0',
        'SELECT key, account_key, id, updated_at, record_json FROM local_conversations LIMIT 0',
        'SELECT account_key, raw_key, created_at FROM local_vault_keys LIMIT 0',
      ]) await this.nativeStorageStep('retained-key', () => probe!.query(sql));
    } finally {
      if (probe) await sqlite.closeConnection(NATIVE_SQLITE_DB_NAME, true).catch(() => undefined);
    }
  }

  private async nativeStorageStep<T>(stage: LocalHistoryStorageStage, operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) { throw this.nativeStorageFailure(stage, error); }
  }

  private nativeStorageFailure(stage: LocalHistoryStorageStage, error: unknown): NativeHistoryStorageError {
    if (error instanceof NativeHistoryStorageError) return error;
    const native = error as { message?: unknown; code?: unknown } | null;
    const code = String(native?.code || '');
    const secureCodes = ['NIVRA_SECURE_SECRET_MISSING', 'NIVRA_SECURE_ENVELOPE_INCOMPLETE', 'NIVRA_KEYSTORE_KEY_MISSING',
      'NIVRA_KEYSTORE_KEY_INVALIDATED', 'NIVRA_KEYSTORE_LOCKED', 'NIVRA_SECURE_DECRYPT_FAILED',
      'NIVRA_SECURE_ENVELOPE_INVALID', 'NIVRA_SECURE_WRITE_FAILED', 'NIVRA_SECURE_UNAVAILABLE'];
    if (secureCodes.includes(code)) {
      return new NativeHistoryStorageError(stage, code, ['NIVRA_KEYSTORE_LOCKED', 'NIVRA_SECURE_UNAVAILABLE'].includes(code));
    }
    const migrationCodes = ['NIVRA_HISTORY_MIGRATION_SECRET_UNAVAILABLE', 'NIVRA_HISTORY_MIGRATION_DATABASE_MISSING',
      'NIVRA_HISTORY_MIGRATION_PREPARE_FAILED', 'NIVRA_HISTORY_MIGRATION_SNAPSHOT_FAILED',
      'NIVRA_HISTORY_MIGRATION_DATABASE_BUSY', 'NIVRA_HISTORY_MIGRATION_EXPORT_FAILED',
      'NIVRA_HISTORY_MIGRATION_VERIFY_FAILED', 'NIVRA_HISTORY_MIGRATION_INTEGRITY_FAILED',
      'NIVRA_HISTORY_MIGRATION_CONTENT_MISMATCH', 'NIVRA_HISTORY_MIGRATION_PUBLISH_FAILED',
      'NIVRA_HISTORY_MIGRATION_CLEANUP_FAILED', 'NIVRA_HISTORY_MIGRATION_PERMISSION_FAILED',
      'NIVRA_HISTORY_MIGRATION_UNSUPPORTED'];
    if (migrationCodes.includes(code)) return new NativeHistoryStorageError('legacy-migration', code, code === 'NIVRA_HISTORY_MIGRATION_DATABASE_BUSY');
    const message = typeof error === 'string' ? error : String(native?.message || '');
    if (message.startsWith('CapacitorSQLitePlugin:')) return new NativeHistoryStorageError('bridge', 'NATIVE_INITIALIZATION_FAILED', true, true);
    if (/no encryption|cannot be encrypted/i.test(message)) return new NativeHistoryStorageError(stage, 'ENCRYPTION_DISABLED', false);
    if (/not a database|file is encrypted|wrong secret|hmac check|bad decrypt/i.test(message)) return new NativeHistoryStorageError(stage, 'DATABASE_KEY_UNREADABLE', false);
    if (/no such column|no such table|syntax error|malformed.*schema/i.test(message)) return new NativeHistoryStorageError(stage, 'SCHEMA_MISMATCH', false);
    if (/database is locked|sqlite_busy|sqlite_locked/i.test(message)) return new NativeHistoryStorageError(stage, 'DATABASE_BUSY');
    if (/disk.*full|enospc/i.test(message)) return new NativeHistoryStorageError(stage, 'STORAGE_FULL', false);
    if (/permission denied|eacces|read.?only database/i.test(message)) return new NativeHistoryStorageError(stage, 'STORAGE_PERMISSION', false);
    if (/no available connection|connection.*(?:does not exist|already exists)/i.test(message)) return new NativeHistoryStorageError(stage, 'CONNECTION_UNAVAILABLE');
    if (/keystore|authenticated|device.*locked/i.test(message)) return new NativeHistoryStorageError(stage, 'NIVRA_KEYSTORE_LOCKED');
    return new NativeHistoryStorageError(stage, stage === 'schema' ? 'SCHEMA_PREPARATION_FAILED' : 'NATIVE_OPERATION_FAILED');
  }

  private nativeStorageErrorMessage(failure: NativeHistoryStorageError): string {
    const message = failure.stage === 'legacy-migration'
      ? 'No se pudo completar la recuperación segura del historial anterior. La base y sus claves se han conservado.'
      : failure.stage === 'schema' ? 'El historial cifrado se abrió, pero no se pudo preparar su estructura. Tus datos locales se han conservado.'
      : failure.code === 'DATABASE_KEY_UNREADABLE' || failure.code === 'RETAINED_KEY_SCHEMA_INVALID'
        ? 'La clave conservada no permite validar el historial cifrado de esta instalación. La base y sus claves se han conservado.'
        : failure.code === 'STORAGE_FULL' ? 'No hay espacio suficiente para abrir el historial cifrado. Tus datos locales se han conservado.'
          : NATIVE_STORAGE_ERROR;
    return `${message} Código: ${failure.stage}/${failure.code}.`;
  }

  private assertStorageGeneration(generation: number): void {
    if (generation !== this.storageGeneration || this.wiping) {
      throw new Error('El almacenamiento local cambio. Vuelve a abrir tus chats.');
    }
  }

  private localDatabaseSecret(create = true): Promise<string | null> {
    if (this.secureSecretInFlight) return this.secureSecretInFlight;
    const pending = this.secureVault.getOrCreateSecret('local-db', create ? undefined : { create: false });
    this.secureSecretInFlight = pending;
    void pending.finally(() => {
      if (this.secureSecretInFlight === pending) this.secureSecretInFlight = undefined;
    }).catch(() => undefined);
    return pending;
  }

  private async sqliteConversationMessagesPage(
    sqlite: SQLiteDBConnection,
    accountKey: string,
    conversationId: string,
    limit: number,
    before: string | null = null,
    beforeId: string | null = null,
  ): Promise<ChatMessageVm[]> {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 80, 160));
    const params: Array<string | number> = [accountKey, conversationId];
    const beforeClause = before
      ? beforeId ? 'AND (at < ? OR (at = ? AND id < ?))' : 'AND at < ?'
      : '';
    if (before && beforeId) {
      params.push(before, before, beforeId);
    } else if (before) {
      params.push(before);
    }
    // Filter before LIMIT so expired rows cannot hide older copies. Keep
    // the payload-level expiry check in activeMessages as a second guard.
    const now = Date.now();
    params.push(now, now - VIEW_ONCE_DELETE_DELAY_MS, safeLimit);
    const rows = await sqlite.query(
      `SELECT record_json FROM local_messages
       WHERE account_key = ? AND conversation_id = ?
       ${beforeClause}
       AND id NOT GLOB 'local-web-*'
       AND (expires_at_ms IS NULL OR expires_at_ms = 0 OR expires_at_ms > ?)
       AND (delete_after_read = 0 OR opened_at_ms IS NULL OR opened_at_ms = 0 OR opened_at_ms >= ?)
       ORDER BY at DESC, id DESC
       LIMIT ?`,
      params,
    );
    const records = (rows.values ?? [])
      .map((row) => this.parseSqliteRecord<StoredChatMessage>(row))
      .filter((record): record is StoredChatMessage => Boolean(record));
    const active = await this.activeMessages(accountKey, records);
    return active
      .sort((left, right) => Date.parse(left.at) - Date.parse(right.at) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
      .slice(-safeLimit);
  }

  private normalizeConversationMessagesPageOptions(
    options: number | ConversationMessagesPageOptions,
  ): { before: string | null; beforeId: string | null; limit: number } {
    const rawLimit = typeof options === 'number' ? options : options.limit;
    const before = typeof options === 'number' ? null : options.before;
    const beforeId = typeof options === 'number' ? null : options.beforeId;
    return {
      before: typeof before === 'string' && before ? before : null,
      beforeId: typeof beforeId === 'string' && beforeId ? beforeId : null,
      limit: Math.max(1, Math.min(Number(rawLimit) || 80, 160)),
    };
  }

  private async sqlitePutMessage(sqlite: SQLiteDBConnection, accountKey: string, message: ChatMessageVm, isCurrent: () => boolean = () => true, preserveLive = false): Promise<void> {
    if (!message?.conversationId || !message.id) {
      return;
    }
    preserveLive ||= message.decryptError === true;
    const { payload, ...rest } = message;
    const record: StoredChatMessage = {
      ...rest,
      key: this.messageStorageKey(accountKey, message.conversationId, message.id),
      accountKey,
      payloadEnvelope: await this.encryptPayload(accountKey, payload),
      expiresAtMs: message.expiresAt ? Date.parse(message.expiresAt) || null : null,
      openedAtMs: null,
    };
    if (!isCurrent()) throw new Error('El historial cambió durante la escritura.');
    await sqlite.run(
      `${preserveLive ? 'INSERT' : 'INSERT OR REPLACE'} INTO local_messages
       (key, account_key, conversation_id, id, at, expires_at_ms, opened_at_ms, delete_after_read, record_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ${preserveLive ? "ON CONFLICT(key) DO UPDATE SET at=excluded.at, expires_at_ms=excluded.expires_at_ms, opened_at_ms=excluded.opened_at_ms, delete_after_read=excluded.delete_after_read, record_json=excluded.record_json WHERE json_extract(local_messages.record_json, '$.decryptError') = 1" : ''}`,
      [
        record.key,
        accountKey,
        message.conversationId,
        message.id,
        message.at,
        record.expiresAtMs ?? null,
        record.openedAtMs ?? null,
        record.deleteAfterRead ? 1 : 0,
        JSON.stringify(record),
      ],
    );
  }

  private async sqliteConversations(sqlite: SQLiteDBConnection, accountKey: string): Promise<Conversation[]> {
    const rows = await sqlite.query(
      `SELECT record_json FROM local_conversations
       WHERE account_key = ?
       ORDER BY updated_at DESC`,
      [accountKey],
    );
    return (rows.values ?? [])
      .map((row) => this.parseSqliteRecord<StoredConversation>(row))
      .filter((record): record is StoredConversation => Boolean(record))
      .map(({ key: _key, accountKey: _accountKey, ...conversation }) => conversation)
      .sort((left, right) => this.compareConversations(left, right));
  }

  private async sqliteContacts(sqlite: SQLiteDBConnection, accountKey: string): Promise<Contact[]> {
    const rows = await sqlite.query(
      `SELECT record_json FROM local_contacts
       WHERE account_key = ?
       ORDER BY alias ASC`,
      [accountKey],
    );
    return (rows.values ?? [])
      .map((row) => this.parseSqliteRecord<StoredContact>(row))
      .filter((record): record is StoredContact => Boolean(record))
      .map(({ key: _key, accountKey: _accountKey, ...contact }) => contact)
      .sort((left, right) => (left.displayName || left.alias).localeCompare(right.displayName || right.alias));
  }

  private async sqlitePurgeExpired(sqlite: SQLiteDBConnection, accountKey: string): Promise<ChatMessageVm[]> {
    const rows = await sqlite.query('SELECT key, record_json FROM local_messages WHERE account_key = ?', [accountKey]);
    const now = Date.now();
    const expired = (rows.values ?? [])
      .map((row) => this.parseSqliteRecord<StoredChatMessage>(row))
      .filter((record): record is StoredChatMessage => Boolean(record))
      .filter((record) => this.isExpired(record, now))
      .slice(0, LOCAL_PURGE_LIMIT);
    for (const record of expired) {
      await sqlite.run('DELETE FROM local_messages WHERE key = ?', [record.key]);
    }
    return (await Promise.all(expired.map((record) => this.toChatMessage(accountKey, record))))
      .filter((message): message is ChatMessageVm => Boolean(message));
  }

  private parseSqliteRecord<T>(row: unknown): T | null {
    const recordJson = row && typeof row === 'object' ? (row as Record<string, unknown>)['record_json'] : null;
    if (typeof recordJson !== 'string') {
      return null;
    }
    try {
      return JSON.parse(recordJson) as T;
    } catch {
      return null;
    }
  }

  private async activeMessages(accountKey: string, records: StoredChatMessage[]): Promise<ChatMessageVm[]> {
    const now = Date.now();
    const active = (records ?? [])
      .filter((record) => !record.id.startsWith('local-web-') && !this.isExpired(record, now))
      .map((record) => this.toChatMessage(accountKey, record));
    return (await Promise.all(active))
      .filter((message): message is ChatMessageVm => Boolean(message?.id && message.conversationId && message.payload));
  }

  private async toChatMessage(accountKey: string, record: StoredChatMessage): Promise<ChatMessageVm | null> {
    const {
      key: _key,
      accountKey: _accountKey,
      expiresAtMs: _expiresAtMs,
      openedAtMs: _openedAtMs,
      payload: legacyPayload,
      payloadEnvelope,
      ...message
    } = record;
    if (legacyPayload) {
      return { ...message, payload: legacyPayload };
    }
    if (!payloadEnvelope) {
      return null;
    }
    try {
      return { ...message, payload: await this.decryptPayload(accountKey, payloadEnvelope) };
    } catch {
      return {
        ...message,
        payload: {
          type: 'system',
          title: 'Mensaje protegido',
          text: 'No se pudo abrir la copia local cifrada.',
        },
        decryptError: true,
      };
    }
  }

  private isExpired(record: StoredChatMessage, now: number): boolean {
    const expiresAtMs = Number(record.expiresAtMs || 0);
    if (expiresAtMs && expiresAtMs <= now) {
      return true;
    }
    const openedAtMs = Number(record.openedAtMs || 0);
    return Boolean(record.deleteAfterRead && openedAtMs && now - openedAtMs > VIEW_ONCE_DELETE_DELAY_MS);
  }

  private messageStorageKey(accountKey: string, conversationId: string, messageId: string): string {
    return `${accountKey}:${conversationId}:${messageId}`;
  }

  private conversationStorageKey(accountKey: string, conversationId: string): string {
    return `${accountKey}:${conversationId}`;
  }

  private contactStorageKey(accountKey: string, userId: string): string {
    return `${accountKey}:${userId}`;
  }

  private callStorageKey(accountKey: string, callId: string): string {
    return `${accountKey}:${callId}`;
  }

  private storyStorageKey(accountKey: string, storyId: string): string {
    return `${accountKey}:${storyId}`;
  }

  private async encryptPayload(accountKey: string, payload: ChatPayload): Promise<EncryptedLocalPayload> {
    const key = await this.localVaultKey(accountKey);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      textEncoder.encode(JSON.stringify(payload)),
    );
    return {
      v: LOCAL_PAYLOAD_VERSION,
      alg: 'A256GCM',
      iv: this.b64(iv),
      ciphertext: this.b64(new Uint8Array(ciphertext)),
    };
  }

  private async decryptPayload(accountKey: string, payload: EncryptedLocalPayload): Promise<ChatPayload> {
    const key = await this.localVaultKey(accountKey);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: this.ub64Buffer(payload.iv) },
      key,
      this.ub64Buffer(payload.ciphertext),
    );
    return JSON.parse(textDecoder.decode(plain)) as ChatPayload;
  }

  private localVaultKey(accountKey: string): Promise<CryptoKey> {
    if (this.wiping) return Promise.reject(new Error('El almacenamiento local se esta cerrando.'));
    const existing = this.vaultKeyInFlight.get(accountKey);
    if (existing) return existing;
    const generation = this.storageGeneration;
    const pending = this.loadLocalVaultKey(accountKey, generation).then(key => {
      this.assertStorageGeneration(generation);
      return key;
    });
    this.vaultKeyInFlight.set(accountKey, pending);
    void pending.finally(() => {
      if (this.vaultKeyInFlight.get(accountKey) === pending) this.vaultKeyInFlight.delete(accountKey);
    }).catch(() => undefined);
    return pending;
  }

  private async loadLocalVaultKey(accountKey: string, generation: number, create = true, validateOwner: () => void = () => undefined): Promise<CryptoKey> {
    const nativeKey = await this.nativeLocalVaultKey(accountKey, generation, create, validateOwner);
    if (nativeKey) {
      return nativeKey;
    }
    const db = await this.open();
    if (!db) {
      throw new Error('IndexedDB no esta disponible.');
    }
    this.assertStorageGeneration(generation);
    validateOwner();
    const store = db.transaction(LOCAL_VAULT_KEY_STORE, 'readonly').objectStore(LOCAL_VAULT_KEY_STORE);
    const existing = await store.get(accountKey) as LocalVaultKeyRecord | undefined;
    const protectedKey = await this.unprotectLocalVaultKey(existing);
    if (protectedKey) {
      this.assertStorageGeneration(generation);
      this.clearStorageError();
      return protectedKey;
    }
    if (existing?.keyEnvelope) {
      // Never replace an existing encrypted key just because its protector is temporarily unavailable.
      const message = 'No se pudo desbloquear la clave del historial local. Desbloquea el dispositivo y vuelve a intentar. La clave guardada se ha conservado.';
      this.setStorageError(message);
      throw new Error(message);
    }
    if (existing?.key) {
      return existing.key;
    }
    if (!create) throw new Error('No está disponible la clave guardada de esta sesión. Tus datos se han conservado.');
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const keyEnvelope = await this.protectLocalVaultRawKey(raw);
    const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    this.assertStorageGeneration(generation);
    // Crypto/native awaits close IndexedDB transactions. Start the write only
    // after protection, and honour a key another tab may have committed first.
    const writeStore = db.transaction(LOCAL_VAULT_KEY_STORE, 'readwrite').objectStore(LOCAL_VAULT_KEY_STORE);
    const committed = await writeStore.get(accountKey) as LocalVaultKeyRecord | undefined;
    this.assertStorageGeneration(generation); validateOwner();
    if (committed) {
      const winner = await this.unprotectLocalVaultKey(committed);
      if (winner) return winner;
      if (committed.key) return committed.key;
      const message = 'No se pudo desbloquear la clave del historial local. La clave guardada se ha conservado.';
      this.setStorageError(message);
      throw new Error(message);
    }
    await writeStore.put({
      accountKey,
      key: keyEnvelope ? undefined : key,
      keyEnvelope,
      createdAt: new Date().toISOString(),
    } satisfies LocalVaultKeyRecord);
    return key;
  }

  private async nativeLocalVaultKey(accountKey: string, generation = this.storageGeneration, create = true, validateOwner: () => void = () => undefined): Promise<CryptoKey | null> {
    const sqlite = await this.openNativeSqlite();
    if (!sqlite) {
      return null;
    }
    const rows = await sqlite.query(
      'SELECT raw_key, created_at FROM local_vault_keys WHERE account_key = ? LIMIT 1',
      [accountKey],
    );
    const existing = rows.values?.[0] as NativeVaultKeyRecord | undefined;
    if (typeof existing?.raw_key === 'string' && existing.raw_key) {
      return crypto.subtle.importKey('raw', this.ub64Buffer(existing.raw_key), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    }
    if (!create) throw new Error('No está disponible la clave guardada de esta sesión. Tus datos se han conservado.');
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key));
    this.assertStorageGeneration(generation);
    validateOwner();
    await sqlite.run(
      'INSERT OR IGNORE INTO local_vault_keys (account_key, raw_key, created_at) VALUES (?, ?, ?)',
      [accountKey, this.b64(raw), new Date().toISOString()],
    );
    const committed = await sqlite.query('SELECT raw_key, created_at FROM local_vault_keys WHERE account_key = ? LIMIT 1', [accountKey]);
    this.assertStorageGeneration(generation);
    const winner = committed.values?.[0] as NativeVaultKeyRecord | undefined;
    if (!winner?.raw_key) throw new Error('No se pudo guardar la clave del historial local.');
    return crypto.subtle.importKey('raw', this.ub64Buffer(winner.raw_key), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }

  private async protectLocalVaultRawKey(raw: Uint8Array): Promise<EncryptedLocalVaultKeyEnvelope | null> {
    const secret = await this.localDatabaseSecret().catch(() => null);
    if (!secret) {
      if (this.secureVault.requiresProtection()) {
        throw new Error('No se pudo abrir el protector seguro del historial local.');
      }
      return null;
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await crypto.subtle.importKey('raw', this.ub64Buffer(secret), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, this.bytesBuffer(raw));
    return {
      v: 1,
      alg: 'NIVRA-SECURE-VAULT-A256GCM',
      iv: this.b64(iv),
      ciphertext: this.b64(new Uint8Array(ciphertext)),
    };
  }

  private async unprotectLocalVaultKey(record?: LocalVaultKeyRecord | null): Promise<CryptoKey | null> {
    if (!record?.keyEnvelope) {
      return null;
    }
    const secret = await this.localDatabaseSecret(false).catch(() => null);
    if (!secret) {
      return null;
    }
    try {
      const key = await crypto.subtle.importKey('raw', this.ub64Buffer(secret), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
      const raw = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: this.ub64Buffer(record.keyEnvelope.iv) },
        key,
        this.ub64Buffer(record.keyEnvelope.ciphertext),
      );
      return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    } catch {
      return null;
    }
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

  private b64(bytes: Uint8Array): string {
    let binary = '';
    bytes.forEach((byte) => {
      binary += String.fromCharCode(byte);
    });
    return btoa(binary);
  }

  private ub64(value: string): Uint8Array {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }

  private ub64Buffer(value: string): ArrayBuffer {
    const bytes = this.ub64(value);
    return this.bytesBuffer(bytes);
  }

  private bytesBuffer(bytes: Uint8Array): ArrayBuffer {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }
}
