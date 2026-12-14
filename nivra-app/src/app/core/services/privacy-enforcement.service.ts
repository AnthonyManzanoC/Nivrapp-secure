import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { Conversation } from '../models/nivra.models';
import { AccountService } from './account.service';
import { AuthService } from './auth.service';
import { NativeDeviceService } from './native-device.service';
import { AppLockService } from './app-lock.service';

@Injectable({ providedIn: 'root' })
export class PrivacyEnforcementService {
  private readonly account = inject(AccountService);
  private readonly auth = inject(AuthService);
  private readonly nativeDevice = inject(NativeDeviceService);
  private readonly appLock = inject(AppLockService);
  private readonly activeConversation = signal<{ owner: object; userId: string; conversation: Conversation } | null>(null);
  private readonly singleViewOwners = signal<ReadonlySet<object>>(new Set());

  readonly restriction = computed(() => {
    if (this.appLock.isEnabled() || this.appLock.isContentLocked()) return 'safe-mode';
    if (this.singleViewOwners().size) return 'single-view';
    const active = this.activeConversation();
    const currentUserId = this.auth.session()?.user.id;
    if (!active || !currentUserId || active.userId !== currentUserId) return null;
    if (this.account.effectivePrivacy()?.allowScreenshots === false) return 'account';
    const peerBlocks = active.conversation.participants.some(participant =>
      !participant.removedAt && participant.userId !== currentUserId && participant.privacyPolicy?.allowScreenshots === false,
    );
    return peerBlocks ? 'participant' : null;
  });

  readonly screenshotsAllowed = computed(() => this.restriction() === null);

  constructor() {
    effect(() => {
      const allowed = this.screenshotsAllowed();
      untracked(() => void this.nativeDevice.setScreenshotsAllowed(allowed));
    });
  }

  setActiveConversation(owner: object, conversation: Conversation | null): void {
    const userId = this.auth.session()?.user.id;
    if (!userId || !conversation) {
      this.clearActiveConversation(owner);
      return;
    }
    this.activeConversation.set({ owner, userId, conversation });
  }

  clearActiveConversation(owner: object): void {
    if (this.activeConversation()?.owner === owner) this.activeConversation.set(null);
  }

  async protectSingleView(owner: object): Promise<void> {
    if (this.singleViewOwners().has(owner)) return;
    this.singleViewOwners.update(owners => new Set(owners).add(owner));
    await this.nativeDevice.setScreenshotsAllowed(false);
  }

  releaseSingleView(owner: object): void {
    if (!this.singleViewOwners().has(owner)) return;
    this.singleViewOwners.update(owners => {
      const remaining = new Set(owners);
      remaining.delete(owner);
      return remaining;
    });
    // A viewer can open and close before Angular flushes the intervening effect.
    void this.nativeDevice.setScreenshotsAllowed(this.screenshotsAllowed());
  }
}
