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
    public NivraPushMaintenanceWorker(@NonNull Context context, @NonNull WorkerParameters parameters) {
        super(context, parameters);
    }

    @NonNull @Override public Result doWork() {
        Context context = getApplicationContext();
        try {
            if (isStopped() || NivraNativePushRegistration.readAll(context).isEmpty()) return Result.success();
            long observation = NivraNativePushRegistration.beginTokenLookup();
            String token = Tasks.await(FirebaseMessaging.getInstance().getToken(), 20, TimeUnit.SECONDS);
            synchronized (NivraNativePushRegistration.class) {
                // Never revive an account that logged out or changed while
                // Google Play services was returning the routing token.
                if (isStopped() || NivraNativePushRegistration.readAll(context).isEmpty()) {
                    return Result.success();
                }
                NivraNativePushRegistration.reconcileObservedToken(context, token, observation);
            }
            return Result.success();
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return Result.retry();
        } catch (Exception unavailable) {
            return getRunAttemptCount() < 3 && !isStopped() ? Result.retry() : Result.success();
        }
    }
}
