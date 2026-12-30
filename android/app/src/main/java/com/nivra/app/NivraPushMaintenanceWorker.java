package com.nivra.app;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import com.google.android.gms.tasks.Tasks;
import com.google.firebase.messaging.FirebaseMessaging;
import java.util.concurrent.TimeUnit;

/** Reconciles the FCM routing token using the existing authenticated device. */
public final class NivraPushMaintenanceWorker extends Worker {
    static final String FORCE_RENEWAL = "forceRenewal";
    public NivraPushMaintenanceWorker(@NonNull Context context, @NonNull WorkerParameters parameters) {
        super(context, parameters);
    }

    @NonNull @Override public Result doWork() {
        Context context = getApplicationContext();
        try {
            synchronized (NivraNativePushRegistration.class) {
                if (isStopped() || NivraNativePushRegistration.readAll(context).isEmpty()) return Result.success();
                // Recreate lost periodic work only for a retained session. Logout
                // uses the same monitor when cancelling maintenance.
                if (getInputData().getBoolean(FORCE_RENEWAL, false))
                    NivraNativePushRegistration.ensurePeriodicMaintenance(context);
            }
            long observation = NivraNativePushRegistration.beginTokenLookup();
            String token = Tasks.await(FirebaseMessaging.getInstance().getToken(), 20, TimeUnit.SECONDS);
            NivraNativePushRegistration.Reconciliation result;
            synchronized (NivraNativePushRegistration.class) {
                // Never revive an account that logged out or changed while
                // Google Play services was returning the routing token.
                if (isStopped() || NivraNativePushRegistration.readAll(context).isEmpty()) {
                    return Result.success();
                }
                result = NivraNativePushRegistration.reconcileObservedToken(context, token, observation,
                    getInputData().getBoolean(FORCE_RENEWAL, false));
            }
            if (result.decision() == FcmTokenOrder.Decision.RETRY) return Result.retry();
            result.awaitEnqueue();
            return Result.success();
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return Result.retry();
        } catch (Exception unavailable) {
            // A short Play Services / Keystore outage must not silence a
            // closed app until the next periodic maintenance window.
            if (!isStopped()) {
                try { NivraNativePushRegistration.resumePending(context); }
                catch (IllegalStateException ignored) { /* Retry the encrypted registry below. */ }
            }
            return isStopped() ? Result.success() : Result.retry();
        }
    }
}
