import type { Injector } from '@angular/core';
import { AccountHistorySyncService } from './account-history-sync.service';
import { CallsService } from './calls.service';
import { ChatService } from './chat.service';
import { PushService } from './push.service';
import { UnreadTabService } from './unread-tab.service';

// Register the account listeners before opening SignalR. Routed views share
// these root instances, including when opening a call from a notification.
export function messagingRuntime(injector: Injector) {
  const chat = injector.get(ChatService);
  const calls = injector.get(CallsService);
  const push = injector.get(PushService);
  const accountHistorySync = injector.get(AccountHistorySyncService);
  injector.get(UnreadTabService);
  return { chat, calls, push, accountHistorySync };
}
