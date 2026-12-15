import { signal } from '@angular/core';
import { fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { of, Subject, throwError } from 'rxjs';
import { ChatService } from './chat.service';

describe('chat profile continuity during recovery', () => {
  const cachedAt = '2026-10-04T12:00:00Z';
  const rich = { userId: 'peer', alias: 'alias', displayName: 'Nombre completo', profilePhotoDataUrl: 'data:image/png;base64,PHOTO', cachedAt };

  function harness() {
    const service: any = Object.create(ChatService.prototype);
    service.profilesByUserId = signal({ peer: { ...rich } });
    service.contacts = signal([{ ...rich }]);
    service.directoryResults = signal([]);
    service.profileFetchInFlight = new Map();
    service.profileRetryAfter = new Map();
    service.profileRequestsActive = 0;
    service.profileRequestWaiters = [];
    service.profileSources = new Map();
    service.launchCacheEpoch = 0;
    service.auth = { session: signal({ user: { id: 'self', alias: 'self' }, device: { id: 'browser' } }) };
    service.auth.ensureDeviceIdentity = async () => ({});
    service.syncError = signal('');
    service.lastSyncedAt = signal(null);
    service.messagesByConversation = signal({});
    service.messageLoadGeneration = 0;
    service.history = { putProfiles: jasmine.createSpy('putProfiles').and.resolveTo() };
    service.api = { get: jasmine.createSpy('get').and.returnValue(of({ id: 'peer', alias: 'alias', displayName: 'Nombre completo', profilePhotoDataUrl: null })) };
    return service;
  }

  it('keeps names and photos when a bootstrap participant only supplies an alias and empty fields', () => {
    const service = harness();
    service.rememberConversationParticipants([{ participants: [{ userId: 'peer', alias: 'alias', displayName: null, profilePhotoDataUrl: null }] }]);

    expect(service.profilesByUserId().peer.displayName).toBe(rich.displayName);
    expect(service.profilesByUserId().peer.profilePhotoDataUrl).toBe(rich.profilePhotoDataUrl);
    expect(service.profilesByUserId().peer.cachedAt).toBe(cachedAt);
    expect(service.contacts()[0].profilePhotoDataUrl).toBe(rich.profilePhotoDataUrl);
    expect(service.history.putProfiles.calls.mostRecent().args[0]).toBe('self');
    expect(service.history.putProfiles.calls.mostRecent().args[1][0].profilePhotoDataUrl).toBe(rich.profilePhotoDataUrl);
  });

  it('does not overwrite a hydrated profile when a delayed cache read supplies older fields', () => {
    const service = harness();
    service.rememberProfiles([{ userId: 'peer', displayName: 'Nombre antiguo', profilePhotoDataUrl: 'old-photo' }], false, 'cache');
    expect(service.profilesByUserId().peer.displayName).toBe(rich.displayName);
    expect(service.profilesByUserId().peer.profilePhotoDataUrl).toBe(rich.profilePhotoDataUrl);
    service.rememberProfiles([{ userId: 'peer', displayName: null, profilePhotoDataUrl: null, cachedAt: '2026-10-05T12:00:00Z' }], false, 'cache');
    expect(service.profilesByUserId().peer.displayName).toBe(rich.displayName);
    expect(service.profilesByUserId().peer.profilePhotoDataUrl).toBe(rich.profilePhotoDataUrl);
  });

  it('treats bootstrap contacts as authoritative while preserving fields a payload actually omits', async () => {
    const service = harness();
    service.loading = signal(false);
    service.conversations = signal([]);
    service.remoteIndexRevision = 0;
    service.auth.isAuthenticated = () => true;
    service.auth.ensureFreshSession = async () => true;
    service.applyLocalConversationState = (items: unknown[]) => items;
    service.history.clearStorageError = () => undefined;
    for (const method of ['restoreSelectedConversationId', 'ensureSelectedConversation']) service[method] = () => undefined;
    for (const method of ['loadLaunchCache', 'loadCachedChatIndex', 'loadCachedSelectedMessages', 'purgeExpiredLocalMessages',
      'persistChatIndex', 'hydrateConversationProfiles', 'ackDelivered', 'rememberSyncWatermark', 'refreshPresenceForConversations']) {
      service[method] = async () => undefined;
    }
    service.ingestMessageBatch = async () => true;
    service.api.get.and.returnValue(of({ contacts: [{ userId: 'peer', alias: 'alias' }], conversations: [], messages: [] }));
    await service.bootstrapCore();
    expect(service.profilesByUserId().peer.displayName).toBe(rich.displayName);
    expect(service.profilesByUserId().peer.profilePhotoDataUrl).toBe(rich.profilePhotoDataUrl);

    service.api.get.and.returnValue(of({
      contacts: [{ userId: 'peer', alias: 'alias', displayName: 'Nombre completo', profilePhotoDataUrl: null }],
      conversations: [], messages: [],
    }));
    await service.bootstrapCore();
    expect(service.profilesByUserId().peer.profilePhotoDataUrl).toBeNull();
    expect(service.participantPhoto('peer', rich)).toBe('');
  });

  it('honors an authoritative photo removal and prevents stale cache/fallback photos from returning', async () => {
    const service = harness();
    await service.refreshProfile('peer');
    service.rememberProfiles([rich], false, 'cache');
    expect(service.profilesByUserId().peer.profilePhotoDataUrl).toBeNull();
    expect(service.participantPhoto('peer', rich)).toBe('');
    expect(service.contacts()[0].profilePhotoDataUrl).toBeNull();
  });

  it('revokes photo and phone immediately and rejects an older in-flight profile response', async () => {
    const service = harness();
    const oldResponse = new Subject();
    service.api.get.and.returnValues(oldResponse, of({ id: 'peer', alias: 'alias', profilePhotoDataUrl: null, phone: null }));
    const pending = service.refreshProfile('peer');
    service.applyProfileUpdate({ userId: 'peer', profilePhotoDataUrl: null, phone: null });
    expect(service.participantPhoto('peer', rich)).toBe('');
    expect(service.profilesByUserId().peer.phone).toBeNull();
    oldResponse.next({ id: 'peer', alias: 'alias', profilePhotoDataUrl: 'old-photo', phone: '+573001234567' });
    await pending;
    expect(service.participantPhoto('peer', rich)).toBe('');
    expect(service.profilesByUserId().peer.phone).toBeNull();
    expect(service.api.get).toHaveBeenCalledTimes(2);
  });

  it('does not restore revoked fields from a search started before the privacy change', async () => {
    const service = harness();
    const response = new Subject();
    service.api.get.and.returnValue(response);
    const pending = service.searchPeople('alias');
    service.profileUpdateRevisions = new Map([['peer', 1]]);
    service.rememberProfiles([{ userId: 'peer', profilePhotoDataUrl: null, phone: null }]);
    response.next({ people: [{ id: 'peer', alias: 'alias', profilePhotoDataUrl: 'old-photo', phone: '+573001234567' }] });
    const people = await pending;
    expect(people[0].profilePhotoDataUrl).toBeNull();
    expect(people[0].phone).toBeNull();
  });

  it('does not label a group or an ordinary ghost account as Nivra ID', () => {
    const service = harness();
    service.profilesByUserId.set({ peer: { userId: 'peer', alias: 'luna.secreta1234', isPrivateAccount: true, nivraNumber: '619622786' } });
    const conversation = { type: 'Direct', participants: [{ userId: 'self' }, { userId: 'peer' }] };
    expect(service.conversationIsNivraId(conversation)).toBeTrue();
    expect(service.conversationIsNivraId({ ...conversation, type: 'Group' })).toBeFalse();
    service.profilesByUserId.set({ peer: { userId: 'peer', alias: 'maria', isPrivateAccount: false, isDiscoverable: false } });
    expect(service.conversationIsNivraId(conversation)).toBeFalse();
  });

  it('does not revive an authoritative removal from a stale nonempty participant summary', () => {
    const service = harness();
    service.rememberProfiles([{ userId: 'peer', profilePhotoDataUrl: null }]);
    service.rememberConversationParticipants([{ participants: [{ ...rich }] }]);
    expect(service.participantPhoto('peer', rich)).toBe('');
    expect(service.history.putProfiles.calls.mostRecent().args[1][0].profilePhotoDataUrl).toBeNull();
  });

  it('allows a newer SQL profile to enrich a sparse launch snapshot but rejects a later stale cache read', () => {
    const service = harness();
    service.profilesByUserId.set({});
    service.rememberConversationParticipants([{ participants: [{ userId: 'peer', alias: 'alias', displayName: null, profilePhotoDataUrl: null }] }], 'cache');
    service.rememberProfiles([{ ...rich, cachedAt: '2026-10-05T12:00:00Z' }], false, 'cache');
    expect(service.profilesByUserId().peer.displayName).toBe(rich.displayName);
    expect(service.profilesByUserId().peer.profilePhotoDataUrl).toBe(rich.profilePhotoDataUrl);
    service.rememberProfiles([{ userId: 'peer', displayName: null, profilePhotoDataUrl: null, cachedAt }], false, 'cache');
    expect(service.profilesByUserId().peer.profilePhotoDataUrl).toBe(rich.profilePhotoDataUrl);
    expect(service.profilesByUserId().peer.cachedAt).toBe('2026-10-05T12:00:00Z');
  });

  it('restores the display name and viewer-scoped photo before publishing the first launch rows', async () => {
    const service = harness();
    const conversation = { id: 'room', type: 'Direct', participants: [{ userId: 'self' }, rich] };
    service.profilesByUserId.set({});
    service.contacts.set([]);
    service.conversations = signal([]);
    service.launchPreviews = signal({});
    service.launchPreviewAt = signal({});
    service.applyLocalConversationState = (items: unknown[]) => items;
    service.ensureSelectedConversation = () => undefined;
    service.launchCache = { load: jasmine.createSpy().and.resolveTo({
      conversations: [conversation], contacts: [], previews: {}, participantProfilesScoped: true,
    }) };
    const publish = spyOn(service.conversations, 'set').and.callFake(() => {
      expect(service.conversationTitle(conversation)).toBe(rich.displayName);
      expect(service.conversationPhoto(conversation)).toBe(rich.profilePhotoDataUrl);
    });
    await service.loadLaunchCache();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(service.launchCache.load).toHaveBeenCalledWith('self');
  });

  it('does not revive a raw legacy photo or treat an omitted photo as an explicit removal', async () => {
    const service = harness();
    const conversation = { id: 'room', type: 'Direct', participants: [{ userId: 'self' }, rich] };
    service.profilesByUserId.set({});
    service.contacts.set([]);
    service.conversations = signal([]);
    service.launchPreviews = signal({});
    service.launchPreviewAt = signal({});
    service.applyLocalConversationState = (items: unknown[]) => items;
    service.ensureSelectedConversation = () => undefined;
    service.launchCache = { load: jasmine.createSpy().and.resolveTo({ conversations: [conversation], contacts: [], previews: {} }) };
    await service.loadLaunchCache();
    expect(service.conversationTitle(conversation)).toBe(rich.displayName);
    expect(service.conversationPhoto(conversation)).toBe('');
    service.rememberProfiles([rich], false, 'cache');
    expect(service.conversationPhoto(conversation)).toBe(rich.profilePhotoDataUrl);
  });

  it('merges a delayed scoped profile after the network updates the chat index', async () => {
    const service = harness();
    service.profilesByUserId.set({});
    service.contacts.set([]);
    service.conversations = signal([]);
    service.remoteIndexRevision = 1;
    let resolveProfiles!: (profiles: unknown[]) => void;
    service.history.profiles = () => new Promise<unknown[]>(resolve => { resolveProfiles = resolve; });
    service.history.conversations = async () => [];
    service.history.contacts = async () => [];
    service.localAccountKeys = async () => ['self'];
    await service.loadCachedChatIndex();
    service.remoteIndexRevision += 1;
    service.rememberProfiles([{ userId: 'revoked', profilePhotoDataUrl: null }]);
    resolveProfiles([rich, { ...rich, userId: 'revoked' }]);
    await Promise.resolve();
    expect(service.participantDisplayName('peer')).toBe(rich.displayName);
    expect(service.participantPhoto('peer')).toBe(rich.profilePhotoDataUrl);
    expect(service.participantPhoto('revoked')).toBe('');
  });

  it('refreshes a sparse recent profile that lacks verified display data', () => {
    const service = harness();
    service.auth.isAuthenticated = () => true;
    service.profilesByUserId.set({ peer: { userId: 'peer', alias: 'alias', cachedAt: new Date().toISOString() } });
    const refresh = spyOn(service, 'refreshProfile');
    void service.hydrateConversationProfiles([{ participants: [{ userId: 'peer' }] }]);
    expect(refresh).toHaveBeenCalledOnceWith('peer');
  });

  it('stores profile removals in launch participants so the next cold start cannot revive an old photo', fakeAsync(() => {
    const service = harness();
    service.rememberProfiles([{ userId: 'peer', profilePhotoDataUrl: null }]);
    service.conversations = signal([{ id: 'room', participants: [{ ...rich }] }]);
    service.messagesByConversation = signal({});
    service.launchCacheSaveTask = Promise.resolve();
    service.launchCache = { save: jasmine.createSpy('save').and.resolveTo() };
    service.conversationSubtitle = () => 'Preview';
    service.scheduleLaunchCacheSave('self');
    tick(350);
    flushMicrotasks();
    const snapshot = service.launchCache.save.calls.mostRecent().args[1];
    expect(snapshot.conversations[0].participants[0].profilePhotoDataUrl).toBeNull();
    expect(snapshot.conversations[0].participants[0].displayName).toBe(rich.displayName);
  }));

  it('keeps the current photo after a transient directory failure, but clears it when the user is no longer accessible', async () => {
    let now = Date.now();
    spyOn(Date, 'now').and.callFake(() => now);
    const service = harness();
    service.api.get.and.returnValue(throwError(() => ({ status: 0 })));
    await service.refreshProfile('peer');
    expect(service.profilesByUserId().peer.profilePhotoDataUrl).toBe(rich.profilePhotoDataUrl);
    await service.refreshProfile('peer');
    expect(service.api.get).toHaveBeenCalledTimes(1);
    now += 30_001;
    service.api.get.and.returnValue(throwError(() => ({ status: 404 })));
    await service.refreshProfile('peer');
    expect(service.participantPhoto('peer', rich)).toBe('');
  });

  it('limits profile recovery to three simultaneous requests and cancels queued readers after logout', async () => {
    const service = harness();
    const responses = [new Subject(), new Subject(), new Subject()];
    service.api.get.and.returnValues(...responses);
    const pending = ['first', 'second', 'third', 'queued'].map((id) => service.refreshProfile(id));
    expect(service.api.get).toHaveBeenCalledTimes(3);
    service.auth.session.set(null);
    service.launchCacheEpoch += 1;
    responses.forEach((response) => response.next({ id: 'fixture', alias: 'fixture' }));
    await Promise.all(pending);
    expect(service.api.get).toHaveBeenCalledTimes(3);
    expect(service.history.putProfiles).not.toHaveBeenCalled();
    expect(service.profileRequestsActive).toBe(0);
  });

  it('ignores a directory response from a previous account', async () => {
    const service = harness();
    const response = new Subject();
    service.api.get.and.returnValue(response);
    const pending = service.refreshProfile('peer');
    service.auth.session.set({ user: { id: 'second-user', alias: 'second-user' }, device: { id: 'second-browser' } });
    service.profilesByUserId.set({});
    response.next({ id: 'peer', alias: 'alias', profilePhotoDataUrl: 'old-account-photo' });
    await pending;
    expect(service.profilesByUserId()).toEqual({});
    expect(service.history.putProfiles).not.toHaveBeenCalled();
  });
});
