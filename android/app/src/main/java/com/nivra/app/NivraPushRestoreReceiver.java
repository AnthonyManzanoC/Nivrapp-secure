package com.nivra.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Resume durable push work without opening the WebView or reading credentials on the main thread. */
public final class NivraPushRestoreReceiver extends BroadcastReceiver {
    static boolean shouldRestore(String action) {
        return Intent.ACTION_BOOT_COMPLETED.equals(action) || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action);
    }

    @Override public void onReceive(Context context, Intent intent) {
        if (intent == null || !shouldRestore(intent.getAction())) return;
        PendingResult pending = goAsync();
        try {
            NivraNativePushRegistration.queueTokenRepair(context.getApplicationContext())
                .getResult().addListener(pending::finish, Runnable::run);
        } catch (IllegalStateException unavailable) {
            // WorkManager also restores existing periodic jobs after restart.
            pending.finish();
        }
    }
}
