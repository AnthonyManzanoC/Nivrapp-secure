package com.nivra.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.SystemClock;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.work.BackoffPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.ListenableWorker;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkInfo;
import androidx.work.WorkManager;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import static org.junit.Assert.*;

@RunWith(AndroidJUnit4.class)
public class NativePushRecoveryInstrumentedTest {
    private Context context;
    private SharedPreferences preferences;
    private String previousCiphertext, previousIv;
    private final List<UUID> workIds = new ArrayList<>();

    @Before public void openLabRegistry() {
        context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assertEquals("com.nivra.app.experiencelab", context.getPackageName());
        preferences = context.getSharedPreferences("nivra_native_push", Context.MODE_PRIVATE);
        previousCiphertext = preferences.getString("ciphertext", null);
        previousIv = preferences.getString("iv", null);
    }

    @After public void restoreLabRegistry() throws Exception {
        if (preferences == null) return;
        for (UUID id : workIds) WorkManager.getInstance(context).cancelWorkById(id).getResult().get(10, TimeUnit.SECONDS);
        assertTrue(preferences.edit().putString("ciphertext", previousCiphertext).putString("iv", previousIv).commit());
    }

    @Test public void bothWorkersBackOffUntilTheEncryptedStoreIsReadable() throws Exception {
        // An incomplete encrypted record exercises the same storage-unavailable path
        // as a transient Android Keystore exception, without exporting any keys.
        assertTrue(preferences.edit().putString("ciphertext", "temporarily-unreadable").remove("iv").commit());
        UUID maintenance = enqueue(NivraPushMaintenanceWorker.class);
        UUID renewal = enqueue(NivraPushRegistrationWorker.class);
        await(maintenance, WorkInfo.State.ENQUEUED, 1);
        await(renewal, WorkInfo.State.ENQUEUED, 1);
        assertEquals("temporarily-unreadable", preferences.getString("ciphertext", null));
        assertTrue(preferences.edit().remove("ciphertext").remove("iv").commit());
        // Both jobs recover using their own backoff. A signed-out device never contacts FCM.
        await(maintenance, WorkInfo.State.SUCCEEDED, 0);
        await(renewal, WorkInfo.State.SUCCEEDED, 0);
        assertTrue(NivraNativePushRegistration.readAll(context).isEmpty());
    }

    @Test public void unchangedHealthyTokenDoesNotRewriteEncryptedPreferences() throws Exception {
        String token = "synthetic-confirmed-routing-token";
        JSONObject account = new JSONObject().put("userId", "test-user").put("deviceId", "test-device")
            .put("registeredToken", token).put("registeredAt", System.currentTimeMillis()).put("fcmReady", true);
        JSONObject root = new JSONObject().put("version", 2).put("routingToken", token)
            .put("accounts", new JSONArray().put(account)).put("pendingWipes", new JSONArray());
        writeRegistry(root);
        String ciphertext = preferences.getString("ciphertext", null);
        assertNotNull(ciphertext);
        NivraNativePushRegistration.reconcileToken(context, token);
        assertEquals(ciphertext, preferences.getString("ciphertext", null));
        assertEquals("test-user", NivraNativePushRegistration.readAll(context).get(0).getString("userId"));
    }

    @Test public void newlyDueSecondAccountRecoversBothWithoutWaitingForFirstBackoff() throws Exception {
        WorkManager manager = WorkManager.getInstance(context);
        String name = NivraNativePushRegistration.WORK_NAME;
        for (WorkInfo prior : manager.getWorkInfosForUniqueWork(name).get(10, TimeUnit.SECONDS))
            org.junit.Assume.assumeTrue("Lab registration already in progress", prior.getState().isFinished());
        // Hold the original job in the queue. No Firebase lookup or HTTP request is needed.
        OneTimeWorkRequest first = new OneTimeWorkRequest.Builder(NivraPushRegistrationWorker.class)
            .setInitialDelay(1, TimeUnit.DAYS).build();
        workIds.add(first.getId());
        manager.enqueueUniqueWork(name, ExistingWorkPolicy.KEEP, first).getResult().get(10, TimeUnit.SECONDS);
        String token = "synthetic-routing-token";
        JSONObject a = new JSONObject().put("userId", "one").put("deviceId", "phone").put("pendingToken", token);
        JSONObject b = new JSONObject().put("userId", "two").put("deviceId", "phone").put("registeredToken", token)
            .put("registeredAt", System.currentTimeMillis() - TimeUnit.DAYS.toMillis(7)).put("fcmReady", true);
        writeRegistry(new JSONObject().put("version", 2).put("routingToken", token)
            .put("accounts", new JSONArray().put(a).put(b)).put("pendingWipes", new JSONArray()));
        var result = NivraNativePushRegistration.reconcileObservedToken(context, token,
            NivraNativePushRegistration.beginTokenLookup(), false);
        assertNotNull(result.enqueue());
        result.awaitEnqueue();
        assertEquals(token, NivraNativePushRegistration.readAll(context).get(0).getString("pendingToken"));
        assertEquals(token, NivraNativePushRegistration.readAll(context).get(1).getString("pendingToken"));
        // The synthetic scopes have no API origin. Work can finish immediately
        // on a connected emulator, but must never depend on the delayed job.
        int replacements = 0;
        for (WorkInfo info : manager.getWorkInfosForUniqueWork(name).get(10, TimeUnit.SECONDS)) {
            if (info.getId().equals(first.getId()) || info.getState() == WorkInfo.State.CANCELLED) continue;
            workIds.add(info.getId());
            assertNotEquals(WorkInfo.State.BLOCKED, info.getState());
            assertNotEquals(WorkInfo.State.FAILED, info.getState());
            replacements++;
        }
        WorkInfo delayed = manager.getWorkInfoById(first.getId()).get(10, TimeUnit.SECONDS);
        assertTrue(delayed == null || delayed.getState() == WorkInfo.State.CANCELLED);
        assertEquals(1, replacements);
    }

    private void writeRegistry(JSONObject root) throws Exception {
        Method write = NivraNativePushRegistration.class.getDeclaredMethod("write", Context.class, JSONObject.class);
        write.setAccessible(true);
        write.invoke(null, context, root);
    }

    private UUID enqueue(Class<? extends ListenableWorker> type) throws Exception {
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(type)
            .setBackoffCriteria(BackoffPolicy.LINEAR, 10, TimeUnit.SECONDS).build();
        workIds.add(request.getId());
        WorkManager.getInstance(context).enqueue(request).getResult().get(10, TimeUnit.SECONDS);
        return request.getId();
    }

    private void await(UUID id, WorkInfo.State state, int minimumAttempts) throws Exception {
        WorkManager manager = WorkManager.getInstance(context);
        long deadline = SystemClock.elapsedRealtime() + 45_000;
        WorkInfo info;
        do {
            info = manager.getWorkInfoById(id).get(5, TimeUnit.SECONDS);
            if (info != null && info.getState() == state && info.getRunAttemptCount() >= minimumAttempts) return;
            if (info != null && info.getState().isFinished()) break;
            SystemClock.sleep(100);
        } while (SystemClock.elapsedRealtime() < deadline);
        fail("Expected " + state + " after at least " + minimumAttempts + " attempts, observed " + info);
    }
}
