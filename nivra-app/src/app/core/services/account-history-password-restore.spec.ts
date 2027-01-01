import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Capacitor } from '@capacitor/core';
import { deleteDB, IDBPDatabase, openDB } from 'idb';
import { EMPTY, of } from 'rxjs';
import { ChatMessageVm, ChatPayload, FileChatPayload, MessageResponse } from '../models/nivra.models';
import { AccountHistoryEnvelope } from '../utils/account-history-sync';
import { AccountIdentityBackup } from '../utils/account-identity';
import { AccountHistorySyncService } from './account-history-sync.service';
import { AccountIdentityService } from './account-identity.service';
import { AppLockService } from './app-lock.service';
import { AuthService } from './auth.service';
import { ChatService } from './chat.service';
import { CryptoService } from './crypto.service';
import { HistoryArchiveService } from './history-archive.service';
import { LocalHistoryService } from './local-history.service';
import { NativeSecureVaultService } from './native-secure-vault.service';
import { NetworkPolicyService } from './network-policy.service';
import { NivraApiService } from './nivra-api.service';
import { RatchetMessagingService } from './ratchet-messaging.service';
import { SignalrService } from './signalr.service';

describe('password-only account history on a clean device', () => {
  let db: IDBPDatabase | undefined;
  async function removeDevice() {
    TestBed.resetTestingModule();
    if (!db) return;
    db.close();
    await deleteDB(db.name);
    db = undefined;
  }
  afterEach(removeDevice, 15_000);

  async function newDevice(id: string, api: object) {
    db = await openDB('nivra-restore-' + crypto.randomUUID(), 1, { upgrade(database) {
      database.createObjectStore('snapshots', { keyPath: 'scope' });
      database.createObjectStore('localVaultKeys', { keyPath: 'accountKey' });
      database.createObjectStore('conversations', { keyPath: 'key' }).createIndex('byAccount', 'accountKey');
      const messages = database.createObjectStore('messages', { keyPath: 'key' });
      messages.createIndex('byConversationAt', ['accountKey', 'conversationId', 'at']);
      messages.createIndex('byAccount', 'accountKey');
    } });
    const auth = { session: signal({ user: { id: 'alice', alias: 'alice' }, device: { id } }), sessionGeneration: signal(1) };
    const lock = { isContentLocked: signal(false) };
    TestBed.configureTestingModule({ providers: [
      { provide: NativeSecureVaultService, useValue: { requiresProtection: () => false, getOrCreateSecret: async () => null } },
      { provide: NivraApiService, useValue: api }, { provide: SignalrService, useValue: { events$: EMPTY } },
      { provide: NetworkPolicyService, useValue: { readTimeoutMs: () => 15_000 } },
      { provide: AuthService, useValue: auth }, { provide: AppLockService, useValue: lock },
      { provide: RatchetMessagingService, useValue: {} },
    ] });
    const history = TestBed.inject(LocalHistoryService);
    spyOn<any>(history, 'open').and.resolveTo(db);
    spyOn<any>(history, 'openRatchetDb').and.resolveTo(db);
    const sync = TestBed.inject(AccountHistorySyncService);
    TestBed.flushEffects();
    return { auth, lock, history, sync, crypto: TestBed.inject(CryptoService), identity: TestBed.inject(AccountIdentityService),
      context: { hybridIdentity: btoa(id[0].repeat(64)), legacyIdentity: id[0].repeat(43) + ':' + 'B'.repeat(43),
        endorse: async () => btoa('s'.repeat(64)) } };
  }

  it('restores paged text, replies, photo bytes and controls without the original database or a sibling connection', async () => {
    spyOn(Capacitor, 'isNativePlatform').and.returnValue(false);
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    const online = spyOnProperty(navigator, 'onLine', 'get').and.returnValue(false);
    const password = 'test account password';
    const archive: AccountHistoryEnvelope[] = [];
    let backup: AccountIdentityBackup | null = null;
    const certified: string[] = [];
    // Only the account backup, sealed rows, encrypted blob and server metadata cross devices.
    // The server has no packet addressed to the new device and never returns a plaintext payload.
    const metadata = (row: AccountHistoryEnvelope): MessageResponse => ({
      id: row.messageId, conversationId: row.conversationId, clientMessageId: row.clientMessageId,
      senderUserId: row.senderUserId, senderDeviceId: row.senderDeviceId, serverReceivedAt: row.at,
      kind: row.messageId === 'photo' ? 'File' : 'Text', deleteAfterRead: row.messageId === 'now_once',
      expiresAt: row.messageId === 'now_expired' ? row.at : null, receipts: [],
      recipients: [{ userId: 'alice', deviceId: 'phone', ciphertext: 'old-device-only' }],
    });
    const api = {
      get(path: string) {
        if (path === '/account/identity') return of(structuredClone(backup));
        const url = new URL(path, 'https://fixture.invalid');
        if (url.pathname !== '/account/history-sync') throw Error(path);
        const start = Number(url.searchParams.get('after'));
        const messages = archive.slice(start, start + 8);
        const recent = url.searchParams.has('latest') ? archive.slice(-8).reverse().filter(row => !messages.includes(row)) : [];
        const next = start + messages.length;
        return of(structuredClone({ messages, recent, next: String(next), hasMore: next < archive.length }));
      },
      post(path: string, body: any) {
        if (path === '/account/identity') {
          expect(backup).toBeNull();
          backup = structuredClone({ identity: body.identity, passwordBackup: body.passwordBackup,
            recoveryBackup: body.recoveryBackup, revision: 1 });
          return of(structuredClone(backup));
        }
        if (path === '/account/identity/device') {
          certified.push(body.deviceId);
          expect(body.rootKey).toBe(backup!.identity.rootKey);
          return of(null);
        }
        if (path === '/account/history-sync') {
          archive.push(...structuredClone(body.messages));
          return of({ accepted: body.messages.map((row: AccountHistoryEnvelope) => row.messageId) });
        }
        if (path !== '/messages/history-recovery') throw Error(path);
        const rows = archive.filter(row => body.messageIds.includes(row.messageId));
        return of({ messages: rows.filter(row => row.messageId !== 'deleted').map(metadata),
          deletedMessages: rows.filter(row => row.messageId === 'deleted').map(row => ({ messageId: row.messageId })) });
      },
    };
    const phone = await newDevice('phone', api);
    await phone.identity.activate(password, phone.context);
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), c => c.charCodeAt(0));
    const encrypted = await phone.crypto.encryptAttachment(png.buffer);
    const blobs = new Map([['file_photo', encrypted.bytes]]);
    const row = (id: string, payload: ChatPayload, mine = false): ChatMessageVm => ({
      id, payload, clientMessageId: 'client_' + id, conversationId: 'chat', at: '2025-01-20T12:00:00.000Z',
      senderUserId: mine ? 'alice' : 'bob', senderDeviceId: mine ? 'phone' : 'bob_phone', mine,
    });
    const delivery = (message: ChatMessageVm) => ({ ...message, conversationId: 'ratchet-receipt:chat',
      payload: { type: 'ratchet-delivery', content: message.payload } });
    const text = row('original', { type: 'text', text: 'Historical private text' });
    const photo = row('photo', { type: 'file', fileId: 'file_photo', fileKey: encrypted.key, fileIv: encrypted.iv,
      mime: 'image/png', replyTo: { messageId: text.id, text: text.payload.text } }, true);
    await phone.history.putMessages('alice', [
      text, delivery(text), ...['deleted', 'now_once', 'now_expired', 'a', 'b', 'c', 'd'].map(id => row(id, text.payload)),
      photo, delivery(row('edit', { type: 'edit', targetMessageId: text.id, newText: 'Corrected private text' })),
      delivery(row('reaction', { type: 'reaction', targetMessageId: text.id, emoji: '🌿' }, true)),
      { ...row('once', photo.payload), deleteAfterRead: true }, row('opened', { type: 'view-once-opened' }),
      { ...row('expired', text.payload), expiresAt: text.at }, { ...row('bad_expiry', text.payload), expiresAt: 'invalid' },
    ]);
    online.and.returnValue(true);
    await phone.sync.pump();
    const ids = archive.map(item => item.messageId);
    expect(ids).toEqual(['original', 'deleted', 'now_once', 'now_expired', 'a', 'b', 'c', 'd', 'photo', 'edit', 'reaction']);
    for (const secret of [password, 'recoveryEntropy', 'privateJwk', text.payload.text!, encrypted.key, 'file_photo']) {
      expect(JSON.stringify({ backup, archive })).not.toContain(secret);
    }
    online.and.returnValue(false);
    await removeDevice();

    const fresh = await newDevice('new_browser', api);
    await expectAsync(fresh.identity.activate('wrong password', fresh.context)).toBeRejected();
    expect(await fresh.identity.historyRoot()).toBeNull();
    expect(await db!.count('snapshots')).toBe(0);
    expect(await db!.count('messages')).toBe(0);
    await fresh.identity.activate(password, fresh.context);
    expect(certified).toEqual(['phone', 'new_browser']);
    const controls = jasmine.createSpy('controls');
    TestBed.inject(HistoryArchiveService).imported$.subscribe(controls);
    online.and.returnValue(true);
    await fresh.sync.pump();
    expect(fresh.sync.state()).toBe('ready');
    expect(controls).toHaveBeenCalled();
    expect(archive.map(item => item.messageId)).toEqual(ids);
    expect((await fresh.history.readRatchetState('alice', 'account-history-sync:new_browser'))?.state)
      .toEqual({ v: 1, root: await fresh.identity.historyRoot(), cursor: String(ids.length) });
    const messages = await fresh.history.conversationMessagesPage('alice', 'chat');
    expect(messages.map(item => item.id).sort()).toEqual(['a', 'b', 'c', 'd', 'original', 'photo']);
    expect((await fresh.history.conversationMessagesPage('alice', 'ratchet-receipt:chat')).map(item => item.id).sort())
      .toEqual(['a', 'b', 'c', 'd', 'edit', 'original', 'photo', 'reaction']);
    expect(messages.find(item => item.id === text.id)?.payload).toEqual(text.payload);
    const restored = messages.find(item => item.id === photo.id)!.payload as FileChatPayload;
    expect(restored.replyTo).toEqual(photo.payload.replyTo);
    const bytes = await fresh.crypto.decryptAttachment(blobs.get(restored.fileId!)!, restored.fileKey!, restored.fileIv!);
    expect(new Uint8Array(bytes)).toEqual(png);
    const stored = JSON.stringify(await db!.getAll('messages'));
    expect(stored).not.toContain(text.payload.text!);
    expect(stored).not.toContain(encrypted.key);

    // Replay twice through the app's normal receipt lookup and timeline handlers.
    const ratchet = Object.assign(Object.create(RatchetMessagingService.prototype),
      { history: fresh.history, auth: fresh.auth, appLock: fresh.lock });
    const chat = Object.assign(Object.create(ChatService.prototype), {
      auth: fresh.auth, ratchet, messagesByConversation: signal({ chat: messages }), pendingHistoryEnvelopes: new Map(),
      readReceiptSentIds: new Set(), participantAlias: () => 'alice', participantDisplayName: () => 'Alice',
      participantPhoto: () => '', persistExistingMessage: jasmine.createSpy('persist'),
    });
    for (let pass = 0; pass < 2; pass++) {
      for (const control of archive.filter(item => ['edit', 'reaction'].includes(item.messageId))) {
        expect(await chat.ingestMessage(metadata(control), false)).toBeTrue();
      }
    }
    const timeline: ChatMessageVm[] = chat.messagesByConversation().chat;
    expect(timeline.length).toBe(messages.length);
    const edited = timeline.find(item => item.id === text.id)!;
    expect(edited.payload.text).toBe('Corrected private text');
    expect(edited.payload.reactions?.map(reaction => reaction.emoji)).toEqual(['🌿']);
  }, 30_000);
});
