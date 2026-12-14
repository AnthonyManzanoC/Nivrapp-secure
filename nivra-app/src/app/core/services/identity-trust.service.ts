import { Injectable, signal } from '@angular/core';
import { PublicKeyDirectory } from '../models/nivra.models';
import { DirectoryFingerprint, deriveDirectoryFingerprint } from '../utils/identity-fingerprint';
import type { CheckedDeviceContinuity } from '../utils/device-continuity';

interface Pin {
  digest: string;
  verified: boolean;
  verifiedAt?: string;
  devices?: DirectoryFingerprint['deviceIdentities'];
  linkedFromDeviceId?: string;
  accountRoot?: string;
}

export interface IdentityTrustTransferEntry { userId: string; digest: string; verified: boolean; verifiedAt?: string; devices?: DirectoryFingerprint['deviceIdentities']; accountRoot?: string; }
/** Public pins only, transported inside an explicitly approved E2EE handoff. */
export interface IdentityTrustTransfer {
  v: 1;
  purpose: 'identity-continuity';
  userId: string;
  sourceDeviceId: string;
  entries: IdentityTrustTransferEntry[];
}
export interface IdentityContinuity {
  state: 'unknown' | 'unchanged' | 'verified' | 'pending-device' | 'changed';
  verifiedAt?: string;
  source?: 'this-device' | 'linked-device';
  authorizedDevice?: boolean;
}
const MAX_TRANSFER_ENTRIES = 512;
const MAX_TRANSFER_BYTES = 96 * 1024;
const DIGEST = /^[a-f0-9]{64}$/;
@Injectable({providedIn:'root'})
export class IdentityTrustService {
  private readonly changed = signal<ReadonlySet<string>>(new Set());
  private readonly pending = signal<ReadonlyMap<string,number>>(new Map());
  private readonly authorization = signal<{scope:string;userId:string;at:number}|null>(null);
  isChanged(scope:string,userId:string):boolean { return this.changed().has(JSON.stringify([scope,userId])); }
  pendingDeviceCount(scope:string,userId:string):number { return this.pending().get(JSON.stringify([scope,userId])) ?? 0; }
  recentAuthorization(scope:string,userId:string):number {
    const entry=this.authorization();
    return entry?.scope===scope&&entry.userId===userId&&Date.now()-entry.at<10_000?entry.at:0;
  }
  private database?: Promise<IDBDatabase>;
  private open():Promise<IDBDatabase>{
    return this.database ??= new Promise((resolve,reject)=>{
      const request=indexedDB.open('nivra-identity-trust',1);
      request.onupgradeneeded=()=>request.result.createObjectStore('pins');
      request.onsuccess=()=>resolve(request.result);request.onerror=()=>{this.database=undefined;reject(request.error);};
    });
  }
  async check(scope:string,directory:PublicKeyDirectory,isCurrent:()=>boolean=()=>true,proofs:CheckedDeviceContinuity[]=[]):Promise<void>{
    await this.reconcile(scope,directory,isCurrent,false,proofs);
  }
  /** An extra unverified browser must not stop delivery to already pinned devices. */
  async forDelivery(scope:string,directory:PublicKeyDirectory,isCurrent:()=>boolean=()=>true,proofs:CheckedDeviceContinuity[]=[]):Promise<PublicKeyDirectory>{
    return this.reconcile(scope,directory,isCurrent,true,proofs);
  }
  /** Recheck a previously observed contact without establishing first-use trust just by opening a chat. */
  async checkKnown(scope:string,directory:PublicKeyDirectory,isCurrent:()=>boolean,proofs:CheckedDeviceContinuity[]=[]):Promise<void>{
    await this.reconcile(scope,directory,isCurrent,true,proofs,true);
  }

  private async reconcile(scope:string,directory:PublicKeyDirectory,isCurrent:()=>boolean,allowSubset:boolean,proofs:CheckedDeviceContinuity[]=[],existingOnly=false):Promise<PublicKeyDirectory>{
    const fingerprint=await deriveDirectoryFingerprint(directory);
    if(!isCurrent())throw new Error('La comprobación ya no está activa.');
    let selected=directory,pending=0,authorized=false;
    await this.update(scope,directory.userId,current=>{
      if(!isCurrent())throw new Error('La comprobación ya no está activa.');
      if (existingOnly && !current) return undefined;
      const acceptedRoot=this.acceptedRoot(current,proofs);
      // An established root can never be replaced by a server-supplied directory.
      if(current?.accountRoot&&directory.accountIdentity?.rootKey&&current.accountRoot!==directory.accountIdentity.rootKey){
        this.setPending(scope,directory.userId,0);
        this.changed.update(previous=>new Set([...previous,JSON.stringify([scope,directory.userId])]));
        throw Object.assign(new Error('La identidad raíz de este contacto cambió. Revisa su identidad antes de continuar.'),{retryable:true,code:'identity_changed'});
      }
      const pinned=current?{...current,...(acceptedRoot?{accountRoot:acceptedRoot}:{})}:undefined;
      if(current?.digest===fingerprint.digest&&current.devices?.length)return pinned!;
      if(current && current.digest!==fingerprint.digest && !this.hasKnownEncryptionKeys(current,fingerprint)) {
        const match=this.knownDevices(pinned!,fingerprint,proofs);
        if(!match.replaced&&match.ids.size===fingerprint.deviceIdentities.length){
          authorized=true;
          return {...pinned!,digest:fingerprint.digest,devices:fingerprint.deviceIdentities};
        }
        if(allowSubset && !match.replaced && match.ids.size>0){
          selected={...directory,devices:directory.devices.filter(device=>match.ids.has(device.deviceId))};
          pending=fingerprint.deviceIdentities.length-match.ids.size;
          // Preserve the trusted pin. An unverified key cannot overwrite or enlarge it.
          return pinned!;
        }
        this.setPending(scope,directory.userId,0);
        this.changed.update(previous=>new Set([...previous,JSON.stringify([scope,directory.userId])]));
        // Re-evaluate queued messages after the user confirms; never encrypt while this fails.
        throw Object.assign(new Error('La identidad de este contacto ha cambiado. Abre Verificar identidad y compara el código antes de continuar.'),{retryable:true,code:'identity_changed'});
      }
      return {...current,...(acceptedRoot?{accountRoot:acceptedRoot}:{}),digest:fingerprint.digest,verified:current?.verified??false,devices:fingerprint.deviceIdentities};
    });
    if(!isCurrent())throw new Error('La comprobación ya no está activa.');
    this.clearChanged(scope,directory.userId);
    this.setPending(scope,directory.userId,pending);
    if(authorized)this.authorization.set({scope,userId:directory.userId,at:Date.now()});
    return selected;
  }
  /** Read-only continuity against a local pin; this never establishes new trust. */
  async continuity(scope:string,directory:PublicKeyDirectory,proofs:CheckedDeviceContinuity[]=[]):Promise<IdentityContinuity>{
    const fingerprint=await deriveDirectoryFingerprint(directory);
    const db=await this.open();
    const pin=await new Promise<Pin|undefined>((resolve,reject)=>{
      const tx=db.transaction('pins','readonly');const request=tx.objectStore('pins').get(JSON.stringify([scope,directory.userId]));
      request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
      tx.onabort=()=>reject(tx.error || new Error('No se pudo comprobar la identidad.'));
    });
    if(!pin)return {state:'unknown'};
    if(pin.accountRoot&&directory.accountIdentity?.rootKey&&pin.accountRoot!==directory.accountIdentity.rootKey)return {state:'changed'};
    let authorizedDevice = false;
    if(pin.digest!==fingerprint.digest && !this.hasKnownEncryptionKeys(pin,fingerprint)){
      const match=this.knownDevices({...pin,accountRoot:this.acceptedRoot(pin,proofs)},fingerprint,proofs);
      if(match.replaced||!match.ids.size)return {state:'changed'};
      if(match.ids.size<fingerprint.deviceIdentities.length)return {state:'pending-device'};
      authorizedDevice = true;
    }
    return {state:pin.verified?'verified':'unchanged',...(pin.verifiedAt?{verifiedAt:pin.verifiedAt}:{}),source:pin.linkedFromDeviceId?'linked-device':'this-device',
      ...(authorizedDevice?{authorizedDevice:true}:{})};
  }
  private acceptedRoot(pin:Pin|undefined,proofs:CheckedDeviceContinuity[]):string|undefined {
    return pin?.accountRoot ?? proofs.find(proof=>proof.accountRoot&&(!pin||
      proof.rootEndorsed&&pin.devices?.some(device=>device.deviceId===proof.sourceDeviceId&&device.identity===proof.sourceIdentity)))?.accountRoot;
  }
  async confirm(scope:string,directory:PublicKeyDirectory,isCurrent:()=>boolean=()=>true,proofs:CheckedDeviceContinuity[]=[]):Promise<void>{
    const fingerprint=await deriveDirectoryFingerprint(directory);
    if(!isCurrent())throw new Error('La comparación ya no está activa.');
    await this.update(scope,directory.userId,current=>{
      if(!isCurrent())throw new Error('La comparación ya no está activa.');
      const verified: Pin = { digest: fingerprint.digest, devices: fingerprint.deviceIdentities, verified: true, verifiedAt: new Date().toISOString() };
      const suppliedRoot = directory.accountIdentity?.rootKey;
      const endorsedRoot = this.acceptedRoot(verified, proofs);
      if (suppliedRoot && endorsedRoot === suppliedRoot) return { ...verified, accountRoot: endorsedRoot };
      if (!current?.accountRoot) return verified;
      if (!suppliedRoot || current.accountRoot === suppliedRoot) return { ...verified, accountRoot: current.accountRoot };
      // A QR compares device keys. An unendorsed root change with exactly those
      // same device keys cannot be confirmed through the unchanged QR alone.
      if (current.digest === fingerprint.digest) throw new Error('La nueva identidad de la cuenta todavía no está autorizada.');
      // The independently compared replacement is a new device pin. Leave its
      // account root unset until it is endorsed by a known identity.
      return verified;
    });
    this.clearChanged(scope,directory.userId);
    this.setPending(scope,directory.userId,0);
  }

  /** Export this owner's exact source-device namespace; never another account's pins. */
  async exportForLinkedDevice(userId:string,sourceDeviceId:string):Promise<IdentityTrustTransfer>{
    if(!this.validId(userId)||!this.validId(sourceDeviceId))throw new Error('La cuenta de origen no es válida.');
    const scope=JSON.stringify([userId,sourceDeviceId]);
    const db=await this.open();
    const entries=await new Promise<IdentityTrustTransferEntry[]>((resolve,reject)=>{
      const prefix=`[${JSON.stringify(scope)},`;
      const tx=db.transaction('pins','readonly');const request=tx.objectStore('pins').openCursor(IDBKeyRange.bound(prefix,`${prefix}\uffff`));
      const found:IdentityTrustTransferEntry[]=[];
      request.onsuccess=()=>{
        const cursor=request.result;if(!cursor)return;
        try{
          const [ownerScope,contactId]=JSON.parse(String(cursor.key));const pin=cursor.value as Pin;
          if(ownerScope===scope && contactId!==userId && this.validEntry({...pin,userId:contactId}) && !this.isChanged(scope,contactId)){
            found.push({userId:contactId,digest:pin.digest,verified:pin.verified,...(pin.verifiedAt?{verifiedAt:pin.verifiedAt}:{}),...(pin.devices?{devices:pin.devices}: {}),...(pin.accountRoot?{accountRoot:pin.accountRoot}:{})});
          }
        }catch{/* Unrelated legacy keys cannot establish continuity for this account. */}
        cursor.continue();
      };
      tx.oncomplete=()=>resolve(found);tx.onabort=()=>reject(tx.error||new Error('No se pudo preparar la continuidad de los contactos.'));tx.onerror=()=>reject(tx.error);
    });
    entries.sort((a,b)=>Number(b.verified)-Number(a.verified)||(b.verifiedAt??'').localeCompare(a.verifiedAt??'')||a.userId.localeCompare(b.userId));
    const transfer:IdentityTrustTransfer={v:1,purpose:'identity-continuity',userId,sourceDeviceId,entries:[]};
    const encoder=new TextEncoder();let bytes=encoder.encode(JSON.stringify(transfer)).byteLength;
    for(const entry of entries.slice(0,MAX_TRANSFER_ENTRIES)){
      const added=encoder.encode(JSON.stringify(entry)).byteLength+(transfer.entries.length?1:0);
      if(bytes+added>MAX_TRANSFER_BYTES)break;
      transfer.entries.push(entry);bytes+=added;
    }
    return transfer;
  }

  /** Use only after validating/decrypting the owner's approved QR/history handoff. */
  async importFromLinkedDevice(targetScope:string,sourceDeviceId:string,transfer:IdentityTrustTransfer,isCurrent:()=>boolean=()=>true):Promise<number>{
    let scope:unknown;
    try{scope=JSON.parse(targetScope);}catch{throw new Error('La cuenta de destino no es válida.');}
    if(!Array.isArray(scope)||scope.length!==2||!this.validId(scope[0])||!this.validId(scope[1])||!this.validId(sourceDeviceId)
      ||!transfer||transfer.v!==1||transfer.purpose!=='identity-continuity'||transfer.userId!==scope[0]||transfer.sourceDeviceId!==sourceDeviceId
      ||!Array.isArray(transfer.entries)||transfer.entries.length>MAX_TRANSFER_ENTRIES||new TextEncoder().encode(JSON.stringify(transfer)).byteLength>MAX_TRANSFER_BYTES)
      throw new Error('La continuidad de los contactos no corresponde a esta cuenta.');
    const entries=transfer.entries;const ids=new Set<string>();
    for(const entry of entries){
      if(!this.validEntry(entry)||entry.userId===transfer.userId||ids.has(entry.userId))throw new Error('El paquete de continuidad de los contactos no es válido.');
      if(entry.devices){
        const fingerprint=await deriveDirectoryFingerprint({userId:entry.userId,alias:'',devices:entry.devices.map(device=>{
          const [x,y]=device.identity.split(':');
          return {deviceId:device.deviceId,deviceName:'',lastRotatedAt:'',keyBundle:{identityKey:JSON.stringify({kty:'EC',crv:'P-256',x,y}),signedPreKey:null,preKeySignature:null,oneTimePreKeys:[]}};
        })});
        if(fingerprint.digest!==entry.digest)throw new Error('Las llaves de continuidad no coinciden con su comprobación.');
      }
      ids.add(entry.userId);
    }
    if(!isCurrent())throw new Error('La vinculación ya no está activa.');
    const db=await this.open();
    return new Promise<number>((resolve,reject)=>{
      const tx=db.transaction('pins','readwrite');const store=tx.objectStore('pins');let imported=0;let error:unknown;
      for(const entry of entries){
        const key=JSON.stringify([targetScope,entry.userId]);const request=store.get(key);
        request.onsuccess=()=>{
          try{
            if(!isCurrent())throw new Error('La vinculación ya no está activa.');
            const current=request.result as Pin|undefined;
            // A delayed handoff must not erase a different identity already observed here.
            if(current&&(current.verified||!entry.verified))return;
            const reconcile=Boolean(current&&current.digest!==entry.digest);
            if(reconcile&&(!current?.devices?.length||!this.hasKnownEncryptionKeys(entry,{deviceIdentities:current.devices})))return;
            // A linked browser can already have seen a safe subset (for example,
            // after an old device was removed). Keep that directory and restore verification.
            const observed=reconcile?current!:entry;
            if(current?.accountRoot&&entry.accountRoot&&current.accountRoot!==entry.accountRoot)return;
            store.put({...current,digest:observed.digest,verified:entry.verified,...(entry.verifiedAt?{verifiedAt:entry.verifiedAt}:{}),...(observed.devices?{devices:observed.devices}:{}),...(current?.accountRoot||entry.accountRoot?{accountRoot:current?.accountRoot??entry.accountRoot}:{}),linkedFromDeviceId:sourceDeviceId} satisfies Pin,key);imported++;
          }catch(reason){error=reason;tx.abort();}
        };
      }
      tx.oncomplete=()=>resolve(imported);tx.onabort=()=>reject(error||tx.error||new Error('No se pudo guardar la continuidad de los contactos.'));tx.onerror=()=>reject(tx.error);
    });
  }

  private hasKnownEncryptionKeys(pin:Pin,fingerprint:Pick<DirectoryFingerprint,'deviceIdentities'>):boolean{
    if(!pin.devices?.length||!fingerprint.deviceIdentities.length)return false;
    // Delivery encrypts to identityKey itself. An extra device using an exact
    // known public key exposes no new private-key holder. A replaced known
    // device, or any previously unseen encryption key, still fails closed.
    const result=this.knownDevices(pin,fingerprint);
    return !result.replaced&&result.ids.size===fingerprint.deviceIdentities.length;
  }
  private knownDevices(pin:Pin,fingerprint:Pick<DirectoryFingerprint,'deviceIdentities'>,proofs:CheckedDeviceContinuity[]=[]):{ids:Set<string>;replaced:boolean}{
    const pinnedIds=new Map(pin.devices?.map(device=>[device.deviceId,device.identity]));
    const pinnedKeys=new Set(pinnedIds.values());
    const ids=new Set<string>(),replacements=new Set<string>();
    for(const device of fingerprint.deviceIdentities){
      const known=pinnedIds.get(device.deviceId);
      if(known&&known!==device.identity){replacements.add(device.deviceId);continue;}
      if(known===device.identity||(!known&&pinnedKeys.has(device.identity)))ids.add(device.deviceId);
    }
    const anchors=new Set(ids);
    for(const proof of proofs){
      if(proof.accountRoot&&pin.accountRoot===proof.accountRoot&&!replacements.has(proof.targetDeviceId)&&fingerprint.deviceIdentities.some(device=>device.deviceId===proof.targetDeviceId&&device.identity===proof.targetIdentity)){
        ids.add(proof.targetDeviceId);continue;
      }
      // A root certificate is not a legacy device endorsement. Its account root
      // must have been pinned or authenticated before it can authorize anything.
      if(proof.accountRoot)continue;
      // A signed sub-device gets a fresh ratchet address. Never replace a live
      // address's previously authenticated key with another device's signature.
      if(!replacements.has(proof.targetDeviceId)&&anchors.has(proof.sourceDeviceId)&&pinnedIds.get(proof.sourceDeviceId)===proof.sourceIdentity&&
        fingerprint.deviceIdentities.some(device=>device.deviceId===proof.targetDeviceId&&device.identity===proof.targetIdentity)){
        ids.add(proof.targetDeviceId);
      }
    }
    return {ids,replaced:replacements.size>0};
  }
  private validId(value:unknown):value is string{return typeof value==='string'&&value.length>0&&value.length<=128&&value.trim()===value;}
  private validEntry(value:IdentityTrustTransferEntry):boolean{
    return this.validId(value?.userId)&&typeof value.digest==='string'&&DIGEST.test(value.digest)&&typeof value.verified==='boolean'
      &&(value.accountRoot===undefined||typeof value.accountRoot==='string'&&/^[A-Za-z0-9_-]{43}:[A-Za-z0-9_-]{43}$/.test(value.accountRoot))
      &&(!value.verified||typeof value.verifiedAt==='string')
      &&(value.devices===undefined||Array.isArray(value.devices)&&value.devices.length>0&&value.devices.length<=128
        &&new Set(value.devices.map(device=>device?.deviceId)).size===value.devices.length
        &&value.devices.every(device=>this.validId(device?.deviceId)&&typeof device.identity==='string'&&/^[A-Za-z0-9_-]{43}:[A-Za-z0-9_-]{43}$/.test(device.identity)))
      &&(value.verifiedAt===undefined||typeof value.verifiedAt==='string'&&/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(value.verifiedAt)&&value.verifiedAt.length<=32&&Number.isFinite(Date.parse(value.verifiedAt))&&Date.parse(value.verifiedAt)<=Date.now()+60_000);
  }
  private clearChanged(scope:string,userId:string):void{
    const key=JSON.stringify([scope,userId]);
    this.changed.update(previous=>{if(!previous.has(key))return previous;const next=new Set(previous);next.delete(key);return next;});
  }
  private setPending(scope:string,userId:string,count:number):void{
    const key=JSON.stringify([scope,userId]);
    this.pending.update(previous=>{
      if((previous.get(key)??0)===count)return previous;
      const next=new Map(previous);if(count)next.set(key,count);else next.delete(key);
      while(next.size>512)next.delete(next.keys().next().value!);
      return next;
    });
  }
  private async update(scope:string,userId:string,change:(pin:Pin|undefined)=>Pin|undefined):Promise<void>{
    const db=await this.open();
    await new Promise<void>((resolve,reject)=>{
      const tx=db.transaction('pins','readwrite');const store=tx.objectStore('pins');
      const key=JSON.stringify([scope,userId]);const request=store.get(key);let error:unknown;
      request.onsuccess=()=>{try{const next=change(request.result);if(next!==request.result)store.put(next,key);}catch(reason){error=reason;tx.abort();}};
      tx.oncomplete=()=>resolve();tx.onabort=()=>reject(error || tx.error || new Error('No se pudo guardar la verificación.'));tx.onerror=()=>reject(tx.error);
    });
  }
}
