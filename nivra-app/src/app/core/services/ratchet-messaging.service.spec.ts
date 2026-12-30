import { of, throwError, Subject } from 'rxjs';
import { HistoryArchiveService } from './history-archive.service';
import { CryptoService } from './crypto.service';
import { RatchetMessagingService, RatchetTarget } from './ratchet-messaging.service';
import { RatchetBundle, openRatchetRuntime, ratchetTransport } from './ratchet-runtime';
import { MessageResponse } from '../models/nivra.models';
import { IdentityTrustService } from './identity-trust.service';
import { continuityIdentity } from '../utils/device-continuity';
import { AccountDeviceCertificate, accountDeviceStatement, accountRootStatement, createAccountIdentity, identityB64, signAccountIdentity } from '../utils/account-identity';

describe('actual application Double Ratchet delivery', () => {
  it('does not activate another session with the password from a queued login', async () => {
    let login = 'alice';
    const service: any = Object.assign(Object.create(RatchetMessagingService.prototype), {
      serial: Promise.resolve(), auth: {session: () => ({user:{id:login},device:{id:'web'}})},
      appLock: {isContentLocked: () => false}, open: jasmine.createSpy('open'),
    });
    const pending = service.activateAccountIdentity('fixture password');
    login = 'bob';
    await expectAsync(pending).toBeRejectedWithError(/cuenta o el dispositivo/);
    expect(service.open).not.toHaveBeenCalled();
  });
  let clients: any[], directory: Map<string, any>, bundles: Map<string, RatchetBundle[]>, proofs: Map<string, any>, requests: Map<string, Set<string>>;
  beforeEach(() => { clients = []; directory = new Map(); bundles = new Map(); proofs = new Map(); requests = new Map(); });
  afterEach(async () => { for (const client of clients) await client.runtime?.close().catch(() => undefined); });
  async function client(name: string, accountName = name) {
    const service: any = Object.create(RatchetMessagingService.prototype);
    const keypair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
    const keys = { publicJwk: await crypto.subtle.exportKey('jwk', keypair.publicKey), privateJwk: await crypto.subtle.exportKey('jwk', keypair.privateKey) };
    const owner = { user: { id: `usr-${accountName}`, alias: accountName }, device: { id: `dev-${name}` } };
    service.auth = { session: () => owner, ensureDeviceIdentity: async () => keys };
    service.crypto = Object.create(CryptoService.prototype); service.crypto.currentKeyMaterial = async () => keys;
    service.trust = { forDelivery: jasmine.createSpy('identityCheck').and.callFake(async (_scope:any,directory:any)=>directory) };
    service.injector = {get:()=>({certify:async()=>undefined})};
    service.appLock = { isContentLocked: () => false };
    service.factory = openRatchetRuntime; service.runtime = null; service.runtimeScope = ''; service.opening = null; service.generation = 0; service.serial = Promise.resolve(); service.enabledCache = null;
    const saved = new Map<string, any>(), messages = new Map<string, any>();
    service.history = { messageWriteGuard: () => () => true, readRatchetState: async (_user: string, device: string) => structuredClone(saved.get(device) ?? null),
      commitRatchetState: async (_user: string, device: string, revision: number, state: unknown) => {
        if ((saved.get(device)?.revision ?? 0) !== revision) throw Error('CAS conflict');
        saved.set(device, { revision: revision + 1, state: structuredClone(state) }); return revision + 1;
      },
      putMessages: async (_user: string, values: any[]) => { for (const value of values) messages.set(`${value.conversationId}:${value.id}`, structuredClone(value)); },
      mergeArchiveMessages: async (_user: string, values: any[], current:()=>boolean) => {
        if (!current()) throw Error('History scope changed');
        for (const value of values) {
          const key = `${value.conversationId}:${value.id}`, previous = messages.get(key);
          if (!previous || previous.decryptError) messages.set(key, structuredClone(value));
        }
      },
      messageById: async (_user: string, chat: string, id: string) => structuredClone(messages.get(`${chat}:${id}`) ?? null) };
    const target: RatchetTarget = { userId: owner.user.id, deviceId: owner.device.id, publicJwk: keys.publicJwk };
    const record = { target, service, owner, saved, messages, keys }; directory.set(target.deviceId, record);
    service.api = { get: (path: string) => {
      if (path === '/ratchet/olm/config') return of({ enabled: true, protocol: 5 });
      if (path === '/ratchet/olm/prekeys/status') return of({ available: bundles.get(target.deviceId)?.length ?? 0 });
      if (path === '/ratchet/olm/bindings/pending') return of([...(requests.get(target.deviceId) ?? [])].map(id => ({ userId: directory.get(id).target.userId, deviceId: id, identityKey: JSON.stringify(directory.get(id).keys.publicJwk) })));
      return throwError(() => Error('Unexpected GET ' + path));
    }, post: (path: string, body: any) => {
      if (path === '/ratchet/olm/prekeys') { bundles.set(target.deviceId, [...(bundles.get(target.deviceId) ?? []), ...body.bundles]); record['registration' as keyof typeof record] = body.bundles[0] as never; return of({ added: body.bundles.length }); }
      if (path === '/ratchet/olm/prekeys/consumed') return of(null);
      if (path === '/ratchet/olm/directory') return of(body.deviceIds.flatMap((id: string) => {
        const remote = directory.get(id), first = remote?.registration; if (!first) return [];
        const binding = proofs.get(`${id}:${target.deviceId}`);
        return [{ userId: remote.target.userId, deviceId: id, signalDeviceNumber: 1, registrationId: first.registrationId, identityKey: first.identityKey, bindingHeader: binding?.header, bindingCiphertext: binding?.ciphertext }];
      }));
      if (path === '/ratchet/olm/bindings/request') { for (const id of body.deviceIds) { const pending = requests.get(id) ?? new Set<string>(); pending.add(target.deviceId); requests.set(id, pending); } return of(null); }
      if (path === '/ratchet/olm/bindings') { for (const binding of body.bindings) { proofs.set(`${target.deviceId}:${binding.targetDeviceId}`, binding); requests.get(target.deviceId)?.delete(binding.targetDeviceId); } return of(null); }
      if (path.startsWith('/ratchet/olm/devices/')) { const id = path.split('/')[4], bundle = bundles.get(id)?.shift(); return bundle ? of({ deviceId: id, requestId: body.requestId, bundle }) : throwError(() => Error('No prekeys')); }
      if (path === '/keys/batch') return of(body.userIds.map((id: string) => ({ userId: id, accountIdentity:[...directory.values()].find(remote=>remote.target.userId===id&&remote.accountIdentity)?.accountIdentity,devices: [...directory.values()].filter(remote => remote.target.userId === id).map(remote => ({ deviceId: remote.target.deviceId, continuity:remote.continuity,accountCertificate:remote.accountCertificate,keyBundle: { identityKey: JSON.stringify(remote.keys.publicJwk) } })) })));
      return throwError(() => Error('Unexpected POST ' + path));
    } };
    clients.push(service); return record;
  }
  const response = (sender: any, recipients: any[], clientMessageId = 'msg-one'): MessageResponse => ({ id: 'server-' + clientMessageId, conversationId: 'chat-test', clientMessageId,
    senderUserId: sender.target.userId, senderDeviceId: sender.target.deviceId, kind: 'Text', recipients, serverReceivedAt: new Date().toISOString(), deleteAfterRead: false, receipts: [] });

  it('recovers a full 200-message encrypted outbox after cancellation without resetting identity or another chat',async()=>{
    const alice=await client('alice');await alice.service.pump();
    const payload={type:'text',text:'Pendiente'};
    for(let index=0;index<200;index++)await alice.service.encrypt('cancelled-chat','cancel-'+index,payload,[alice.target],null);
    const identity=JSON.stringify(alice.service.runtime.publicIdentity);
    await expectAsync(alice.service.encrypt('next-chat','after-cancel',payload,[alice.target],null)).toBeRejectedWith(jasmine.objectContaining({code:'ratchet_queue_full'}));
    const before=await alice.service.history.readRatchetState(alice.owner.user.id,alice.owner.device.id);
    await expectAsync(alice.service.discardPending('wrong-chat','cancel-0')).toBeRejected();
    const untouched=await alice.service.history.readRatchetState(alice.owner.user.id,alice.owner.device.id);
    expect(untouched.state).toEqual(before.state);
    for(let index=0;index<200;index++)await alice.service.discardPending('cancelled-chat','cancel-'+index);
    const packets=await alice.service.encrypt('next-chat','after-cancel',payload,[alice.target],null);
    expect(JSON.stringify(alice.service.runtime.publicIdentity)).toBe(identity);
    expect(await alice.service.decrypt({...response(alice,packets,'after-cancel'),conversationId:'next-chat'},packets[0])).toEqual(payload);
    const engine=alice.service.runtime,state=await engine.applicationState();
    expect(Object.keys(state.outgoing)).toEqual(['after-cancel']);
    await alice.service.discardPending('cancelled-chat','cancel-0');
    expect(Object.keys((await engine.applicationState()).outgoing)).toEqual(['after-cancel']);
  },60000);

  it('delivers to a ready phone while another browser of that person has never prepared its hybrid keys', async () => {
    const alice=await client('alice'),bob=await client('bob'),oldBrowser=await client('bob-old','bob');
    await alice.service.pump();await bob.service.pump();
    const targets=[alice.target,bob.target,oldBrowser.target],payload={type:'text',text:'A ready phone can receive this'},id='phone-ready';
    await expectAsync(alice.service.encrypt('chat-test',id,payload,targets,null)).toBeRejectedWith(jasmine.objectContaining({code:'ratchet_preparing'}));
    await bob.service.pump();
    const packets=await alice.service.encrypt('chat-test',id,payload,targets,null);
    expect(packets.map((packet:any)=>packet.deviceId)).toEqual([alice.target.deviceId,bob.target.deviceId]);
    expect(await bob.service.decrypt(response(alice,packets,id),packets[1])).toEqual(payload);
    await alice.service.runtime.close();alice.service.runtime=null;
    expect(await alice.service.encrypt('chat-test',id,payload,targets,null)).toEqual(packets);
  },30000);

  it('requests preparation for an additional browser without blocking its already authenticated phone', async () => {
    const alice=await client('alice'),bob=await client('bob');await alice.service.pump();await bob.service.pump();
    await alice.service.encrypt('chat-test','prime-phone',{type:'text',text:'prime'},[alice.target,bob.target],null).catch(()=>undefined);
    await bob.service.pump();
    const prime=await alice.service.encrypt('chat-test','prime-phone',{type:'text',text:'prime'},[alice.target,bob.target],null);
    await bob.service.decrypt(response(alice,prime,'prime-phone'),prime[1]);
    const browser=await client('bob-browser','bob');await browser.service.pump();
    const payload={type:'text',text:'Send while the browser wakes'},id='extra-browser';
    const packets=await alice.service.encrypt('chat-test',id,payload,[alice.target,bob.target,browser.target],null);
    expect(packets.map((packet:any)=>packet.deviceId)).toEqual([alice.target.deviceId,bob.target.deviceId]);
    expect(requests.get(browser.target.deviceId)?.has(alice.target.deviceId)).toBeTrue();
    expect(await bob.service.decrypt(response(alice,packets,id),packets[1])).toEqual(payload);
  },30000);

  it('includes the waking PC in the very first encrypted message even if the phone answered first and went away', async () => {
    const sender = await client('valle'), phone = await client('ana-mobile', 'ana'), pc = await client('ana-pc', 'ana');
    await sender.service.pump();
    await phone.service.pump();
    const targets = [sender.target, phone.target, pc.target];
    const id = 'first-message', payload = { type: 'text', text: 'Primer contacto' };
    sender.service.signalr = { events$: new Subject<any>() };
    sender.service.bindingGrace = new Map();
    sender.service.bindingRequestAttempts = new Map();
    await expectAsync(sender.service.encrypt('chat-test', id, payload, targets, null))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ratchet_preparing' }));
    await phone.service.pump();
    await phone.service.runtime.close();
    phone.service.runtime = null;
    const sealing = sender.service.encrypt('chat-test', id, payload, targets, null);
    for (let i = 0; i < 100 && !sender.service.bindingGrace.size; i++) await new Promise(done => setTimeout(done, 10));
    expect(requests.get(pc.target.deviceId)?.has(sender.target.deviceId)).toBeTrue();
    await pc.service.pump();
    sender.service.signalr.events$.next({ type: 'ratchet.binding.ready', payload: { userId: pc.target.userId, deviceId: pc.target.deviceId } });
    const packets = await sealing;
    expect(packets.map((p:any) => p.deviceId)).toEqual(targets.map(t => t.deviceId));
    const wire = ratchetTransport(packets);
    const own = wire.recipients.filter(packet => packet.deviceId === pc.target.deviceId);
    expect(await pc.service.decrypt({ ...response(sender, own, id), ...wire, recipients: own }, own[0])).toEqual(payload);
    expect(await sender.service.encrypt('chat-test', id, payload, targets, null)).toEqual(packets);
    expect(phone.service.runtime).toBeNull();
  }, 30000);

  it('never treats a ready event as proof and stops waiting for a retired device', async () => {
    const sender = await client('ana'), retired = await client('old-pc','ana');
    await sender.service.pump();
    sender.service.bindingGrace = new Map();
    sender.service.signalr = { events$: new Subject<any>() };
    const send = sender.service.encrypt('notes','separate',{type:'text',text:'private'},[sender.target,retired.target],null);
    for (let i = 0; i < 100 && !sender.service.bindingGrace.size; i++) await new Promise(done => setTimeout(done, 10));
    sender.service.signalr.events$.next({type:'ratchet.binding.ready',payload:retired.target});
    expect((await send).map((p:any) => p.deviceId)).toEqual([sender.target.deviceId]);
    expect(sender.service.signalr.events$.observed).toBeFalse();
  }, 30000);

  it('pauses pending encryption across a lock and never opens it under another account', async () => {
    const alice = await client('alice'), bob = await client('bob');
    const payload = { type: 'text', text: 'Conservar en la cuenta original' };
    const enabled = spyOn(alice.service, 'enabled').and.callThrough();
    const interrupted = alice.service.encrypt('chat-test', 'first', payload, [alice.target], null);
    alice.service.appLock.isContentLocked = () => true;
    await expectAsync(interrupted).toBeRejectedWith(jasmine.objectContaining({ code: 'ratchet_locked', retryable: true }));
    alice.service.appLock.isContentLocked = () => false;
    const switched = alice.service.encrypt('chat-test', 'first', payload, [alice.target], null);
    alice.service.auth.session = () => bob.owner;
    await expectAsync(switched).toBeRejectedWithError('La cuenta o el dispositivo cambió.');
    expect(enabled).not.toHaveBeenCalled();
    expect(alice.saved.size).toBe(0);
    expect(bob.saved.size).toBe(0);
  });

  it('delivers the same queued text after an online first-contact device registers and supplies its proof', async () => {
    const alice = await client('alice-new'), bob = await client('bob-new');
    await alice.service.pump();
    const id = 'new-contact-message', targets = [alice.target, bob.target];
    const payload = { type: 'text', text: 'Primer mensaje entre dos cuentas' };
    await expectAsync(alice.service.encrypt('chat-test', id, payload, targets, null))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'recipient_keys_unavailable', retryable: true }));
    expect(requests.get(bob.target.deviceId)?.has(alice.target.deviceId)).toBeTrue();
    await bob.service.pump();
    const packets = await alice.service.encrypt('chat-test', id, payload, targets, null);
    expect(await alice.service.encrypt('chat-test', id, payload, targets, null)).toEqual(packets);
    expect(await bob.service.decrypt(response(alice, packets, id), packets[1])).toEqual(payload);
  }, 30000);

  it('never omits a whole participant when the group has another person whose device is not prepared', async () => {
    const alice=await client('alice'),bob=await client('bob'),carol=await client('carol');
    await alice.service.pump();await bob.service.pump();
    await expectAsync(alice.service.encrypt('chat-test','every-person',{type:'text',text:'Everyone must be covered'},[alice.target,bob.target,carol.target],null))
      .toBeRejectedWith(jasmine.objectContaining({code:'recipient_keys_unavailable',retryable:true}));
    expect(proofs.size).toBe(0);
  },30000);

  it('refreshes an old proof encrypted to a repaired local key before accepting the peer', async () => {
    const alice=await client('alice'),bob=await client('bob');await alice.service.pump();await bob.service.pump();
    const payload={type:'text',text:'Recover a stale handshake'},id='stale-proof';
    await alice.service.encrypt('chat-test',id,payload,[alice.target,bob.target],null).catch(()=>undefined);await bob.service.pump();
    const oldProof=proofs.get(`${bob.target.deviceId}:${alice.target.deviceId}`);
    const replacement=await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},true,['deriveKey']);
    alice.keys.publicJwk=await crypto.subtle.exportKey('jwk',replacement.publicKey);
    alice.keys.privateJwk=await crypto.subtle.exportKey('jwk',replacement.privateKey);
    alice.target.publicJwk=alice.keys.publicJwk;
    await expectAsync(alice.service.encrypt('chat-test',id,payload,[alice.target,bob.target],null))
      .toBeRejectedWith(jasmine.objectContaining({code:'ratchet_preparing',retryable:true}));
    expect(requests.get(bob.target.deviceId)?.has(alice.target.deviceId)).toBeTrue();
    expect(proofs.get(`${bob.target.deviceId}:${alice.target.deviceId}`)).toBe(oldProof);
    await bob.service.pump();
    const packets=await alice.service.encrypt('chat-test',id,payload,[alice.target,bob.target],null);
    expect(await bob.service.decrypt(response(alice,packets,id),packets[1])).toEqual(payload);
  },30000);

  it('exchanges real hybrid-ratchet messages with a recovered signed subdevice without importing history or contacting a retired device',async()=>{
    const alice=await client('alice'),bob=await client('bob'),root=await createAccountIdentity('usr-bob');
    await alice.service.pump();await bob.service.pump();
    // Establish the original authenticated peer and contact pin.
    await alice.service.encrypt('chat-test','prime',{type:'text',text:'prime'},[bob.target],null).catch(()=>undefined);await bob.service.pump();
    const initial=await alice.service.encrypt('chat-test','prime',{type:'text',text:'prime'},[bob.target],null);
    await bob.service.decrypt(response(alice,initial,'prime'),initial[0]);
    const trust=new IdentityTrustService(),scope=JSON.stringify(['usr-alice','dev-alice']);alice.service.trust=trust;
    const known={userId:'usr-bob',alias:'bob',devices:[{deviceId:bob.target.deviceId,deviceName:'',lastRotatedAt:'',keyBundle:{identityKey:JSON.stringify(bob.keys.publicJwk),signedPreKey:null,preKeySignature:null,oneTimePreKeys:[]}}]};
    await trust.confirm(scope,known);
    const statement={v:1 as const,rootKey:root.rootKey,sourceDeviceId:bob.target.deviceId,sourceHybrid:identityB64(bob.service.runtime.publicIdentity),sourceLegacy:continuityIdentity(bob.keys.publicJwk)};
    const identity={...statement,endorsement:identityB64(await bob.service.runtime.signDeviceContinuity(accountRootStatement('usr-bob',statement)))};
    async function certify(record:any){const certificate:AccountDeviceCertificate={v:1,rootKey:root.rootKey,deviceId:record.target.deviceId,legacyKey:continuityIdentity(record.keys.publicJwk),hybridKey:identityB64(record.service.runtime.publicIdentity),signature:''};certificate.signature=await signAccountIdentity(root,accountDeviceStatement('usr-bob',certificate));record.accountCertificate=certificate;record.accountIdentity=identity;}
    await certify(bob);
    const current=(await new Promise<any>(resolve=>alice.service.api.post('/keys/batch',{userIds:['usr-bob']}).subscribe(resolve)))[0];
    await trust.forDelivery(scope,current,()=>true,await alice.service.deviceContinuities(current));
    const newBob=await client('bob-reinstalled','bob');await newBob.service.pump();await certify(newBob);directory.delete(bob.target.deviceId);
    const refreshed = (await new Promise<any>(resolve => alice.service.api.post('/keys/batch', { userIds: ['usr-bob'] }).subscribe(resolve)))[0];
    const openLocal = spyOn(alice.service, 'open').and.rejectWith(new Error('Local key store temporarily unavailable'));
    const certificateProofs = await alice.service.deviceContinuities(refreshed);
    expect(certificateProofs).toEqual([jasmine.objectContaining({ targetDeviceId: newBob.target.deviceId, rootEndorsed: false })]);
    await trust.checkKnown(scope, refreshed, () => true, certificateProofs);
    expect((await trust.continuity(scope, refreshed)).state).toBe('verified');
    openLocal.and.callThrough();
    const payload={type:'text',text:'new device, no history'};
    const delivered=await alice.service.encrypt('chat-test','after-reinstall',payload,[newBob.target],null);
    expect((await newBob.service.decrypt(response(alice,delivered,'after-reinstall'),delivered[0])).text).toBe('new device, no history');
    expect(trust.isChanged(scope,'usr-bob')).toBeFalse();
    const answer=await newBob.service.encrypt('chat-test','new-answer',{type:'text',text:'reply'},[alice.target],null);
    expect((await alice.service.decrypt(response(newBob,answer,'new-answer'),answer[0])).text).toBe('reply');
  });

  it('accepts a newly signed device in a previously verified chat without importing history',async()=>{
    const unique=crypto.randomUUID();
    const source=await client(`source-${unique}`),peer=await client(`peer-${unique}`);
    peer.service.trust=new IdentityTrustService();
    const send=async(from:any,to:any,id:string)=>{
      const payload={type:'text',text:id},targets=[from.target,to.target];
      await from.service.encrypt('chat-test',id,payload,targets,null).catch(()=>undefined);
      await to.service.pump();
      const packets=await from.service.encrypt('chat-test',id,payload,targets,null);
      expect(await to.service.decrypt(response(from,packets,id),packets[1])).toEqual(payload);
    };
    await source.service.pump();await peer.service.pump();
    await send(source,peer,'existing-message');
    const scope=JSON.stringify([peer.target.userId,peer.target.deviceId]);
    const known={userId:source.target.userId,alias:source.owner.user.alias,devices:[{
      deviceId:source.target.deviceId,deviceName:'Known source',lastRotatedAt:'',
      keyBundle:{identityKey:JSON.stringify(source.keys.publicJwk),signedPreKey:null,preKeySignature:null,oneTimePreKeys:[]},
    }]};
    await peer.service.trust.confirm(scope,known);
    const linked=await client(`linked-${unique}`,source.owner.user.alias);
    const proof=await source.service.signDeviceContinuity(continuityIdentity(linked.keys.publicJwk));
    Object.assign(linked,{continuity:{sourceDeviceId:source.target.deviceId,signature:proof}});
    await linked.service.pump();
    expect(linked.messages.size).toBe(0);
    await send(linked,peer,'live-without-history');
    await send(peer,linked,'reply-without-history');
    await send(source,peer,'old-device-still-connected');
    expect(peer.service.trust.isChanged(scope,source.target.userId)).toBeFalse();
  },30000);

  it('keeps notes to self encrypted, retryable and readable after restarting the client', async () => {
    const alice=await client('alice');await alice.service.pump();
    const payload={type:'text',text:'Private note to myself'},id='self-note';
    const recipients=await alice.service.encrypt('chat-test',id,payload,[alice.target],null);
    expect(recipients.length).toBe(1);expect(recipients[0].ciphertext).toBe('local-history-v1');
    expect(JSON.stringify(recipients)).not.toContain(payload.text);
    await alice.service.runtime.close();alice.service.runtime=null;
    expect(await alice.service.encrypt('chat-test',id,payload,[alice.target],null)).toEqual(recipients);
    const message=response(alice,recipients,id);await alice.service.confirmSent(message,payload);
    await alice.service.runtime.close();alice.service.runtime=null;
    expect(await alice.service.decrypt(message,recipients[0])).toEqual(payload);
  },30000);

  it('delivers notes to another authorized device of the same account through a real ratchet session', async () => {
    const alice=await client('alice'),linked=await client('alice-linked','alice');
    await alice.service.pump();await linked.service.pump();
    const targets=[alice.target,linked.target],payload={type:'text',text:'Synced private note'},id='self-linked';
    // Finish the linked-device proof before preparing this message. Once a
    // packet is durable, retries keep its exact recipient/ciphertext bytes.
    await new Promise(resolve=>alice.service.api.post('/ratchet/olm/bindings/request',{deviceIds:[linked.target.deviceId]}).subscribe(resolve));
    await linked.service.pump();
    const recipients=await alice.service.encrypt('chat-test',id,payload,targets,null);
    expect(recipients[1].ciphertext).not.toBe('local-history-v1');
    const message=response(alice,recipients,id);expect(await linked.service.decrypt(message,recipients[1])).toEqual(payload);
    await linked.service.runtime.close();linked.service.runtime=null;
    expect(await linked.service.decrypt(message,recipients[1])).toEqual(payload);
  },30000);

  it('lets a second chat proceed while the first waits for a receipt and rejects a different source device', async () => {
    const alice = await client('alice');
    await alice.service.pump();
    const payload = {type:'text', text:'first'}, id = 'slow-confirmation';
    const packets = await alice.service.encrypt('chat-test', id, payload, [alice.target], null);
    const message = response(alice, packets, id);
    await alice.service.confirmSent(message, payload);
    const pending = new Subject<any>();
    let start!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    alice.service.api.post = () => { start(); return pending; };
    const engine = alice.service.runtime;
    const confirmation = alice.service.confirmed('chat-test', id);
    await started;
    const independent = alice.service.confirmed('chat-two', 'unrelated');
    expect(await independent).toBeNull();
    pending.next({ messages: [{...message, senderDeviceId:'other-device'}] });
    await expectAsync(confirmation).toBeRejectedWithError(/retiró/);
    expect(alice.service.runtime).toBe(engine);
    alice.service.api.post = () => of({ messages: [message] });
    expect(await alice.service.confirmed('chat-test', id)).toEqual(message);
  }, 10000);

  it('keeps a private note available locally when an old browser of the same account has no hybrid registration', async () => {
    const alice=await client('alice'),retired=await client('alice-retired','alice');await alice.service.pump();
    const payload={type:'text',text:'Do not block my own note'},id='own-note-ready';
    const packets=await alice.service.encrypt('chat-test',id,payload,[alice.target,retired.target],null);
    expect(packets.map((packet:any)=>packet.deviceId)).toEqual([alice.target.deviceId]);
    const message=response(alice,packets,id);await alice.service.confirmSent(message,payload);
    expect(await alice.service.decrypt(message,packets[0])).toEqual(payload);
  },30000);

  it('authenticates migration, sends, retries identical bytes, restarts and reads both sides without a static-key self copy', async () => {
    const alice = await client('alice'), bob = await client('bob');
    await alice.service.pump(); await bob.service.pump();
    const targets = [alice.target, bob.target], payload = { type: 'text', text: 'real application message', _padding: 'first' };
    await expectAsync(alice.service.encrypt('chat-test', 'msg-one', payload, targets, null)).toBeRejectedWithError(/preparando/);
    await bob.service.pump();
    const encrypted = await alice.service.encrypt('chat-test', 'msg-one', payload, targets, null);
    expect(encrypted[0].ciphertext).toBe('local-history-v1'); expect(JSON.stringify(encrypted)).not.toContain('real application message');
    await alice.service.runtime.close(); alice.service.runtime = null;
    expect(await alice.service.encrypt('chat-test', 'msg-one', { ...payload, _padding: 'new random padding' }, targets, null)).toEqual(encrypted);
    const message = response(alice, encrypted);
    expect(await bob.service.decrypt(message, encrypted[1])).toEqual(payload);
    await bob.service.runtime.close(); bob.service.runtime = null;
    expect(await bob.service.decrypt(message, encrypted[1])).toEqual(payload);
    await alice.service.confirmSent(message, payload);
    await alice.service.runtime.close(); alice.service.runtime = null;
    expect(await alice.service.decrypt(message, encrypted[0])).toEqual(payload);
  }, 30000);

  it('recovers after a failed history write, rejects changed routing and keeps the next valid message readable', async () => {
    const alice = await client('alice'), bob = await client('bob'); await alice.service.pump(); await bob.service.pump();
    const targets = [alice.target, bob.target], payload = { type: 'file', name: 'photo.jpg', key: 'protected-file-key' };
    await alice.service.encrypt('chat-test', 'file-one', payload, targets, null).catch(() => undefined); await bob.service.pump();
    const recipients = await alice.service.encrypt('chat-test', 'file-one', payload, targets, null), message = response(alice, recipients, 'file-one');
    const altered = JSON.parse(recipients[1].header); altered.payloadIv = btoa('tampered-iv!');
    await expectAsync(bob.service.decrypt(message, { ...recipients[1], header: JSON.stringify(altered) })).toBeRejected();
    const save = bob.service.history.putMessages; bob.service.history.putMessages = async () => { throw Error('disk full'); };
    await expectAsync(bob.service.decrypt(message, recipients[1])).toBeRejectedWithError('disk full');
    bob.service.history.putMessages = save;
    await expectAsync(bob.service.decrypt({ ...message, conversationId: 'wrong-chat' }, recipients[1])).toBeRejected();
    expect(await bob.service.decrypt(message, recipients[1])).toEqual(payload);
    const next = await alice.service.encrypt('chat-test', 'msg-next', { type: 'text', text: 'next' }, targets, null);
    expect(await bob.service.decrypt(response(alice, next, 'msg-next'), next[1])).toEqual({ type: 'text', text: 'next' });
  }, 30000);

  it('encrypts one shared body for a group, queues an unupdated recipient and still reads old ciphertext', async () => {
    const alice = await client('alice'), peers = await Promise.all(Array.from({ length: 8 }, (_, index) => client('peer' + index))), legacy = await client('legacy');
    await alice.service.pump(); for (const peer of peers) await peer.service.pump();
    const targets = [alice.target, ...peers.map(peer => peer.target)], payload = { type: 'text', text: 'group message '.repeat(4500) };
    await expectAsync(alice.service.encrypt('chat-test', 'group-message', payload, [...targets, legacy.target], null)).toBeRejectedWith(jasmine.objectContaining({code:'recipient_keys_unavailable'}));
    await expectAsync(alice.service.encrypt('chat-test', 'group-message', payload, targets, null)).toBeRejected();
    for (const peer of peers) await peer.service.pump();
    const packets = await alice.service.encrypt('chat-test', 'group-message', payload, targets, null);
    const transport = ratchetTransport(packets);
    expect(JSON.stringify(transport).length).toBeLessThan(payload.text.length * 4);
    const sharedMessage = { ...response(alice, transport.recipients, 'group-message'), ...transport };
    for (let index = 0; index < peers.length; index++) {
      expect(packets[index + 1].ciphertext.length).toBeLessThan(8192);
      if (index === 0) await expectAsync(peers[index].service.decrypt({ ...sharedMessage, sharedPayloadCiphertext: sharedMessage.sharedPayloadCiphertext!.slice(4) }, transport.recipients[index + 1])).toBeRejected();
      expect(await peers[index].service.decrypt(sharedMessage, transport.recipients[index + 1])).toEqual(payload);
    }
    const older = await alice.service.crypto.encryptForPublicKey(alice.keys, legacy.keys.publicJwk, payload);
    expect(await legacy.service.crypto.decryptEnvelope(legacy.keys, older.header, older.ciphertext)).toEqual(payload);
    expect(JSON.stringify(alice.saved.get(alice.target.deviceId)).length).toBeLessThan(1000000);
  }, 60000);

  it('transfers approved history to a linked device using actual ratchet pages and resumes after an interrupted import', async () => {
    const source = await client('source'), linked = await client('linked');
    linked.owner.user.id = source.owner.user.id; linked.target.userId = source.target.userId;
    await source.service.pump(); await linked.service.pump();
    const at = new Date().toISOString(), text = 'history survives linking '.repeat(4200);
    const historical = { id: 'msg_history_one', clientMessageId: 'original-message', conversationId: 'chat-test', mine: true,
      senderUserId: source.target.userId, senderDeviceId: source.target.deviceId, at: at.replace('Z', '4567Z'), payload: { type: 'text', text } };
    source.messages.set('chat-test:msg_history_one', historical);
    // A crash may leave the durable ratchet receipt before the visible history row.
    const recovered = { ...historical, id: 'msg_hidden_only', clientMessageId: 'hidden-original', payload: { type: 'text', text: 'saved before crash' } };
    const edited = { ...historical, id: 'msg_history_edit', clientMessageId: 'edit-original', payload: { type: 'edit', messageId: historical.id, text: 'updated text' } };
    for (const message of [recovered, edited]) source.messages.set(`ratchet-receipt:chat-test:${message.id}`, { ...message, conversationId: 'ratchet-receipt:chat-test', payload: { type: 'ratchet-delivery', content: message.payload } });
    const pages = new Map<number, any>(); let nextSequence = 0, acknowledgedSequence = -1, finished = false;
    for (const record of [source, linked]) {
      const originalGet = record.service.api.get, originalPost = record.service.api.post;
      record.service.history.conversations = async () => [{ id: 'chat-test' }];
      record.service.history.accountKeysForUser = async () => [source.target.userId];
      record.service.history.conversationMessagesPage = async (_user: string, chat: string, options: any) => [...record.messages.values()]
        .filter(message => message.conversationId === chat && (!options.before || message.at < options.before || message.at === options.before && message.id < options.beforeId))
        .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)).slice(-options.limit).map(value => structuredClone(value));
      record.service.api.get = (path: string) => path.includes('/archive/') ? of({ nextSequence, acknowledgedSequence, finished, pages: [...pages.values()] }) : originalGet(path);
      record.service.api.post = (path: string, body: any) => {
        if (path.endsWith('/ack')) { acknowledgedSequence = Math.max(acknowledgedSequence, body.sequence); for (const sequence of pages.keys()) if (sequence <= acknowledgedSequence) pages.delete(sequence); return of(null); }
        if (path.includes('/archive/')) { if (!pages.has(body.sequence)) { pages.set(body.sequence, structuredClone(body)); nextSequence++; finished = body.final; } return of(null); }
        if (path === '/messages/history-recovery') return of({ messages: [historical, recovered, edited].map(message => ({ ...response(source, [], message.clientMessageId), id: message.id, serverReceivedAt: at })), deletedMessages: [] });
        return originalPost(path, body);
      };
    }
    const transfer = { id: 'transfer_real_archive', userId: source.target.userId, targetDeviceId: linked.target.deviceId, targetIdentityKey: JSON.stringify(linked.keys.publicJwk), expiresAt: new Date(Date.now() + 600000).toISOString() };
    const createArchive = (record: any): any => {
      const archive: any = Object.create(HistoryArchiveService.prototype);
      Object.assign(archive, { auth: record.service.auth, lock: record.service.appLock, crypto: record.service.crypto, history: record.service.history, api: record.service.api, ratchet: record.service, imported$: new Subject(), importedMessages$: new Subject(), running: false, receiving: new Map() });
      return archive;
    };
    const sending = createArchive(source), receiving = createArchive(linked);
    expect(await sending.beginSend(transfer)).toBeTrue();
    await receiving.beginReceive(transfer, source.target.deviceId, JSON.stringify(source.keys.publicJwk));
    await sending.pump(); await linked.service.pump(); await sending.pump();
    expect(pages.size).toBeGreaterThan(2);
    const save = linked.service.history.mergeArchiveMessages; let fail = true;
    linked.service.history.mergeArchiveMessages = async (user: string, messages: any[], current:()=>boolean) => {
      if (fail && messages.some(message => message.conversationId === 'chat-test')) { fail = false; throw Error('interrupted history import'); }
      return save(user, messages, current);
    };
    await receiving.pump(); await receiving.pump(); await sending.pump();
    expect(linked.messages.get('chat-test:msg_history_one')?.payload.text).toBe(text);
    expect(linked.messages.get('chat-test:msg_hidden_only')?.payload.text).toBe('saved before crash');
    expect(linked.messages.has('chat-test:msg_history_edit')).toBeFalse();
    const editResponse = { ...response(source, [], edited.clientMessageId), id: edited.id, serverReceivedAt: at };
    expect(await linked.service.transferredPayload(editResponse)).toEqual(edited.payload);
    expect(await linked.service.transferredPayload({ ...editResponse, senderDeviceId: 'another-device' })).toBeNull();
    expect(await linked.service.transferredPayload({ ...editResponse, conversationId: 'another-chat' })).toBeNull();
    expect(await linked.service.transferredPayload({ ...editResponse, deleteAfterRead: true })).toBeNull();
    expect(finished).toBeTrue(); expect(pages.size).toBe(0); expect(acknowledgedSequence).toBe(nextSequence - 1);
    expect(linked.service.runtime.publicIdentity).not.toEqual(source.service.runtime.publicIdentity);
  }, 30000);

  it('ratchets ephemeral vault messages without retaining plaintext in snapshots or permanent history', async () => {
    const alice = await client('vault-alice'), bob = await client('vault-bob'); await alice.service.pump(); await bob.service.pump();
    const targets = [alice.target, bob.target], payload = { type: 'text', text: 'EPHEMERAL VAULT SECRET' };
    await alice.service.encrypt('vault-room', 'vault-one', payload, targets, null, true).catch(() => undefined); await bob.service.pump();
    const packets = await alice.service.encrypt('vault-room', 'vault-one', payload, targets, null, true);
    expect(JSON.stringify(alice.saved.get(alice.target.deviceId))).not.toContain(payload.text);
    const transport = ratchetTransport(packets), message = { ...response(alice, transport.recipients, 'vault-one'), ...transport, conversationId: 'vault-room' };
    expect(await bob.service.decrypt(message, transport.recipients[1], () => true, true)).toEqual(payload);
    expect(JSON.stringify([...bob.messages.values()])).not.toContain(payload.text);
    expect(await bob.service.runtime.pendingReceived()).toEqual([]);
    await alice.service.discardEphemeral('vault-room', 'vault-one');
    expect(alice.saved.get(alice.target.deviceId).state.outbox).toEqual([]);
  }, 30000);

  it('archives every record once when more than one page shares a millisecond with different database precision', async () => {
    const records = Array.from({ length: 12 }, (_, index) => ({ id: `msg_${String(12 - index).padStart(2, '0')}`, conversationId: 'chat-test',
      at: `2026-11-01T12:00:00.123${String(index).padStart(3, '0')}Z`, payload: { type: 'text', text: 'precision boundary' } }));
    const archive: any = Object.create(HistoryArchiveService.prototype);
    archive.owner = () => ({ userId: 'archive-owner', assert: () => undefined }); archive.save = async () => undefined;
    archive.history = { conversationMessagesPage: async (_account: string, chat: string, page: any) => chat !== 'chat-test' ? [] : records
      .filter(record => !page.before || record.at < page.before || record.at === page.before && record.id < page.beforeId)
      .sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : 1).slice(-page.limit) };
    const progress: any = { conversations: ['chat-test'], cursor: { chat: 0 } }, received: string[] = [];
    for (let page = 0; page < 4; page++) {
      await archive.nextBatch(progress); received.push(...JSON.parse(progress.batch.text).map((record: any) => record.id));
      if (progress.batch.final) break;
      progress.cursor = progress.batch.after; progress.batch = undefined;
    }
    expect(received.length).toBe(12); expect(new Set(received)).toEqual(new Set(records.map(record => record.id)));
  });
});
