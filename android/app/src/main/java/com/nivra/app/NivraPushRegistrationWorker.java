package com.nivra.app;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import org.json.JSONObject;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.function.BiFunction;

public final class NivraPushRegistrationWorker extends Worker {
    enum Renewal { COMPLETE, ALTERNATE, PROVIDER_UNAVAILABLE, RETRY_LATER }

    public NivraPushRegistrationWorker(@NonNull Context context, @NonNull WorkerParameters parameters) { super(context, parameters); }

    @NonNull @Override public Result doWork() {
        Context context = getApplicationContext();
        boolean retry = false;
        try {
            for (JSONObject session : NivraNativePushRegistration.readAll(context)) {
                if (isStopped()) return Result.success();
                String token = session.optString("pendingToken");
                if (token.isEmpty() || !NivraNativePushRegistration.isCurrent(context, session, token)) continue;
                retry |= renewAccount(context, session, token);
            }
        } catch (IllegalStateException unavailable) { retry = true; }
        // WorkManager persists this network-constrained retry with exponential
        // backoff across process death. Never report a temporary outage as success.
        return retry && !isStopped() ? Result.retry() : Result.success();
    }

    private boolean renewAccount(Context context, JSONObject session, String token) {
        String fingerprint = session.optString("clusterFingerprint");
        return needsRetry(session.optString("apiBaseUrl"), getRunAttemptCount(), (origin, readTimeoutMs) -> {
            if (isStopped() || !NivraNativePushRegistration.isCurrent(context, session, token)) return Renewal.COMPLETE;
            if (!NivraApiFailover.probe(origin, fingerprint, readTimeoutMs)) return Renewal.ALTERNATE;
            return renew(context, session, token, origin);
        });
    }

    static boolean needsRetry(String savedOrigin, int runAttemptCount, BiFunction<String, Integer, Renewal> attempt) {
        String[] origins = NivraApiFailover.recoveryOrigins(savedOrigin);
        for (int i = 0; i < origins.length; i++) {
            // Give a healthy standby an early chance. If both nodes were cold,
            // the next WorkManager pass allows either one its full wake-up time.
            boolean firstChoice = i == 0 && origins.length > 1 && runAttemptCount == 0;
            Renewal result = attempt.apply(origins[i], firstChoice ? 8_000 : 45_000);
            if (result == Renewal.COMPLETE) return false;
            if (result == Renewal.RETRY_LATER) return true;
            // An accepted membership with FCM disabled may still be served by
            // another verified node. This endpoint never rotates credentials.
        }
        return origins.length > 0;
    }

    private Renewal renew(Context context, JSONObject session, String token, String origin) {
        if (!NivraApiFailover.PRIMARY.equals(origin) && !NivraApiFailover.BACKUP.equals(origin)) return Renewal.COMPLETE;
        HttpURLConnection connection = null;
        try {
            JSONObject body = new JSONObject();
            body.put("userId", session.getString("userId")).put("deviceId", session.getString("deviceId"))
                .put("refreshToken", session.getString("refreshToken")).put("token", token);
            connection = (HttpURLConnection) new URL(origin + "/push-tokens/native-renew").openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(10000);
            connection.setReadTimeout(25000);
            connection.setRequestMethod("POST");
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setRequestProperty("Cache-Control", "no-store");
            connection.setDoOutput(true);
            if (!NivraNativePushRegistration.isCurrent(context, session, token) || isStopped()) return Renewal.COMPLETE;
            try (OutputStream output = connection.getOutputStream()) { output.write(body.toString().getBytes(StandardCharsets.UTF_8)); }
            int status = connection.getResponseCode();
            if (status >= 200 && status < 300) {
                JSONObject response = new JSONObject(NivraApiFailover.readBounded(connection, 4096));
                Object registered = response.opt("registered"), readiness = response.opt("fcmReady");
                Renewal result = acknowledgement(registered, readiness);
                if (result == Renewal.COMPLETE || result == Renewal.PROVIDER_UNAVAILABLE)
                    NivraNativePushRegistration.registered(context, session, token, result == Renewal.COMPLETE);
                return result;
            }
            return rejected(status);
        } catch (Exception ignored) { return Renewal.ALTERNATE; }
        finally { if (connection != null) connection.disconnect(); }
    }

    static Renewal rejected(int status) {
        // This route answers 401 for a stale or revoked credential. A 404 can come
        // from an older node without the route. Throttles keep the current backoff.
        if (status == 404 || status == 408 || status == 500 || status == 502 || status == 503 || status == 504
            || (status >= 300 && status < 400)) return Renewal.ALTERNATE;
        return status == 425 || status == 429 || status >= 500 ? Renewal.RETRY_LATER : Renewal.COMPLETE;
    }

    static Renewal acknowledgement(Object registered, Object fcmReady) {
        if (!Boolean.TRUE.equals(registered) || !(fcmReady instanceof Boolean)) return Renewal.ALTERNATE;
        return Boolean.TRUE.equals(fcmReady) ? Renewal.COMPLETE : Renewal.PROVIDER_UNAVAILABLE;
    }
}
