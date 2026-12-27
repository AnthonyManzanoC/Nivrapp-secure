package com.nivra.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.graphics.Bitmap;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.TextView;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import com.google.firebase.messaging.RemoteMessage;
import io.capawesome.capacitorjs.plugins.firebase.messaging.FirebaseMessagingPlugin;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import java.io.File;
import java.io.FileOutputStream;
import java.lang.reflect.Method;
import java.util.HashMap;
import java.util.Map;
import static org.junit.Assert.*;

/** Synthetic native UI only. Refuses to write any installed Nivra account/profile. */
@RunWith(AndroidJUnit4.class)
public class IncomingCallExperienceInstrumentedTest {
    private Context context;
    private final String user = "synthetic-caller-recipient", device = "synthetic-device";

    @Before public void requireSeparateLaboratoryPackage() {
        context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assertEquals("com.nivra.app.experiencelab", context.getPackageName());
        assertTrue((context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0);
    }

    private Intent incoming(String type, boolean hidden) throws Exception {
        JSONObject account = new JSONObject().put("userId", user).put("deviceId", device)
            .put("epoch", "synthetic-epoch").put("notificationEpoch", "synthetic-epoch")
            .put("registeredAt", System.currentTimeMillis() - 4 * 86_400_000L)
            .put("hideNotificationContent", hidden).put("protectedConversationIds", new JSONArray());
        JSONObject root = new JSONObject().put("version", 2).put("accounts", new JSONArray().put(account))
            .put("activeUserId", user).put("activeDeviceId", device).put("pendingWipes", new JSONArray());
        // Seed only an isolated encrypted notification registry; never register a token or contact an API.
        Method write = NivraNativePushRegistration.class.getDeclaredMethod("write", Context.class, JSONObject.class);
        write.setAccessible(true); write.invoke(null, context, root);
        Intent intent = new Intent(context, NivraIncomingCallActivity.class)
            .setAction(NivraNativePlugin.ACTION_CALL_OPEN).putExtra("type", "incoming-call")
            .putExtra("callId", "synthetic-" + java.util.UUID.randomUUID())
            .putExtra("recipientUserId", user).putExtra("recipientDeviceId", device)
            .putExtra("callerName", "Sofía · Prueba de diseño").putExtra("callType", type)
            .putExtra("conversationId", "synthetic-chat")
            .putExtra("expiresAt", String.valueOf(System.currentTimeMillis() + 75000));
        assertTrue(NivraNativePushRegistration.signCallIntent(context, intent));
        return intent;
    }

    private boolean contains(View view, String text) {
        if (view instanceof TextView && ((TextView)view).getText().toString().contains(text)) return true;
        if (view instanceof ViewGroup) for (int i=0;i<((ViewGroup)view).getChildCount();i++)
            if (contains(((ViewGroup)view).getChildAt(i),text)) return true;
        return false;
    }

    private void screenshot(String name) throws Exception {
        InstrumentationRegistry.getInstrumentation().waitForIdleSync();
        // Idle callbacks can precede the compositor's Activity transition frame.
        // Wait for the real dark call surface instead of accepting a white launch frame.
        Bitmap image = null;
        for (int attempt=0;attempt<20;attempt++) {
            if (image != null) image.recycle();
            android.os.SystemClock.sleep(150);
            image = InstrumentationRegistry.getInstrumentation().getUiAutomation().takeScreenshot();
            if (image != null) {
                int color=image.getPixel(image.getWidth()/2,image.getHeight()/5);
                if (android.graphics.Color.red(color)<90 && android.graphics.Color.green(color)<110 && android.graphics.Color.blue(color)<120) break;
            }
        }
        assertNotNull(image);
        int color=image.getPixel(image.getWidth()/2,image.getHeight()/5);
        assertTrue("Call surface did not finish drawing", android.graphics.Color.red(color)<90 && android.graphics.Color.green(color)<110 && android.graphics.Color.blue(color)<120);
        File directory = new File(context.getExternalFilesDir(null), "call-design");
        assertTrue(directory.isDirectory() || directory.mkdirs());
        try (FileOutputStream output = new FileOutputStream(new File(directory, name + ".png"))) {
            assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, output));
        } finally { image.recycle(); }
    }

    @Test public void voiceScreenIsNativeAndEligibleAboveTheLockScreen() throws Exception {
        try (ActivityScenario<NivraIncomingCallActivity> scenario = ActivityScenario.launch(incoming("Voice", false))) {
            scenario.onActivity(activity -> {
                int flags=activity.getWindow().getAttributes().flags;
                assertTrue((flags & WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED) != 0);
                assertTrue((flags & WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON) != 0);
                View root=activity.getWindow().getDecorView();
                assertTrue(contains(root,"Sofía"));assertTrue(contains(root,"Contestar"));
                assertTrue(contains(root,"Rechazar"));assertFalse(contains(root,"Aceptar video"));
                assertTrue(contains(root,"Responder con mensaje"));
            });
            screenshot("native-incoming-voice");
        }
    }

    @Test public void postsFreshIncomingCallForAnOlderSavedAccountWithoutAVisibleMainActivity() throws Exception {
        Intent fixture = incoming("Voice", false);
        assertFalse(NivraNativePlugin.isActivityVisible());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            InstrumentationRegistry.getInstrumentation().getUiAutomation().grantRuntimePermission(
                context.getPackageName(), Manifest.permission.POST_NOTIFICATIONS);
        }
        String callId = fixture.getStringExtra("callId");
        Bundle data = new Bundle();
        data.putLong("google.sent_time", System.currentTimeMillis());
        data.putString("type", "incoming_call");
        data.putString("callId", callId);
        data.putString("callType", "Voice");
        data.putString("callerName", "Contacto de prueba");
        data.putString("recipientUserId", user);
        data.putString("recipientDeviceId", device);
        data.putString("expiresAt", fixture.getStringExtra("expiresAt"));

        class AttachedMessagingService extends NivraMessagingService {
            void attach(Context application) { attachBaseContext(application); }
        }
        AttachedMessagingService receiver = new AttachedMessagingService();
        receiver.attach(context);
        receiver.onMessageReceived(new RemoteMessage(data));
        try {
            NotificationManager notifications = context.getSystemService(NotificationManager.class);
            String tag = NivraPushScopePolicy.notificationTag(user, device);
            long deadline = SystemClock.elapsedRealtime() + 8000;
            do {
                if (java.util.Arrays.stream(notifications.getActiveNotifications()).anyMatch(item ->
                    tag.equals(item.getTag()) && "call".equals(item.getNotification().category))) return;
                SystemClock.sleep(100);
            } while (SystemClock.elapsedRealtime() < deadline);
            fail("The system did not post the incoming call notification for the saved account");
        } finally {
            NivraNativePlugin.clearIncomingCallNotification(context, callId, user, device);
        }
    }

    @Test public void closedAppPostsOnlyFreshScopedMessageAndDoesNotRetainItForWebView() throws Exception {
        incoming("Voice", false); // Seed an encrypted registration last confirmed four days ago.
        assertFalse(NivraNativePlugin.isActivityVisible());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            InstrumentationRegistry.getInstrumentation().getUiAutomation().grantRuntimePermission(
                context.getPackageName(), Manifest.permission.POST_NOTIFICATIONS);
        }

        class AttachedMessagingService extends NivraMessagingService {
            void attach(Context application) { attachBaseContext(application); }
        }
        AttachedMessagingService receiver = new AttachedMessagingService();
        receiver.attach(context);
        NotificationManager notifications = context.getSystemService(NotificationManager.class);
        String tag = NivraPushScopePolicy.notificationTag(user, device);
        String messageTag = "fixture-" + java.util.UUID.randomUUID();
        int id = Math.abs(messageTag.hashCode());
        long now = System.currentTimeMillis();
        RemoteMessage retained = FirebaseMessagingPlugin.lastRemoteMessage;
        FirebaseMessagingPlugin.lastRemoteMessage = null;
        try {
            receiver.onMessageReceived(message(messageTag, "another-device", now + 60_000));
            receiver.onMessageReceived(message(messageTag, device, now - 1));
            SystemClock.sleep(150);
            assertFalse(java.util.Arrays.stream(notifications.getActiveNotifications()).anyMatch(item -> item.getId() == id));

            receiver.onMessageReceived(message(messageTag, device, now + 60_000));
            long deadline = SystemClock.elapsedRealtime() + 8_000;
            do {
                for (android.service.notification.StatusBarNotification item : notifications.getActiveNotifications()) {
                    if (!tag.equals(item.getTag()) || item.getId() != id) continue;
                    assertEquals("Nuevo mensaje privado", item.getNotification().extras.getCharSequence(Notification.EXTRA_TEXT).toString());
                    assertNull(FirebaseMessagingPlugin.lastRemoteMessage);
                    return;
                }
                SystemClock.sleep(100);
            } while (SystemClock.elapsedRealtime() < deadline);
            fail("The system did not post the private message notification");
        } finally {
            notifications.cancel(tag, id);
            FirebaseMessagingPlugin.lastRemoteMessage = retained;
        }
    }

    private RemoteMessage message(String tag, String recipientDevice, long expiry) {
        return new RemoteMessage.Builder("synthetic-recipient")
            .addData("type", "message")
            .addData("tag", tag)
            .addData("recipientUserId", user)
            .addData("recipientDeviceId", recipientDevice)
            .addData("body", "Contenido que Android no debe mostrar")
            .addData("expiresAt", Long.toString(expiry))
            .build();
    }

    @Test public void videoScreenHasItsOwnAnswerActionAndPrivacyRedactsCaller() throws Exception {
        try (ActivityScenario<NivraIncomingCallActivity> scenario = ActivityScenario.launch(incoming("Video", true))) {
            scenario.onActivity(activity -> {
                View root=activity.getWindow().getDecorView();
                assertTrue(contains(root,"VIDEOLLAMADA ENTRANTE"));assertTrue(contains(root,"Aceptar video"));
                assertFalse(contains(root,"Sofía"));
            });
            screenshot("native-incoming-video-private");
        }
    }

    @Test public void openingTheSameInvitationTwiceDoesNotExtendTheFirstDeadline() throws Exception {
        Intent intent = incoming("Voice", false);
        String original = intent.getStringExtra("expiresAt");
        assertTrue(Long.parseLong(original) <= System.currentTimeMillis() + 45_000);
        Intent duplicate = new Intent(intent).putExtra("expiresAt", Long.toString(System.currentTimeMillis() + 120_000));
        assertTrue(NivraNativePushRegistration.signCallIntent(context, duplicate));
        assertEquals(original, duplicate.getStringExtra("expiresAt"));
        assertFalse(NivraNativePushRegistration.acceptsCallIntent(context,
            new Intent(intent).putExtra("expiresAt", Long.toString(System.currentTimeMillis() - 1))));
    }

    @Test public void silencedGroupVideoCanStillBeAnsweredUntilItEnds() throws Exception {
        Intent intent = incoming("Video", false).putExtra("isGroup", "true");
        String id = intent.getStringExtra("callId");
        try (ActivityScenario<NivraIncomingCallActivity> scenario = ActivityScenario.launch(intent)) {
            scenario.onActivity(activity -> {
                View root = activity.getWindow().getDecorView();
                assertTrue(contains(root, "VIDEOLLAMADA GRUPAL ENTRANTE"));
                int key = android.view.KeyEvent.KEYCODE_VOLUME_DOWN;
                assertTrue(activity.onKeyDown(key, new android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, key)));
                assertTrue(contains(root, "Timbre silenciado"));
                assertTrue(contains(root, "Aceptar video"));
                assertTrue(contains(root, "Rechazar"));
                assertFalse(activity.isFinishing());
            });
            long now = System.currentTimeMillis();
            assertTrue(NivraCallPushPolicy.isSilenced(context, user, device, id, now));
            assertFalse(NivraCallPushPolicy.isSilenced(context, user, "other", id, now));
            assertFalse(NivraCallPushPolicy.wasEnded(context, user, device, id, now));
            Intent answer = new Intent(intent).setAction(NivraNativePlugin.ACTION_CALL_ANSWER);
            assertTrue(NivraNativePushRegistration.signCallIntent(context, answer));
            assertTrue(NivraNativePlugin.handleCallIntent(context, answer));
            assertNotNull(NivraNativePushRegistration.pendingIntent(context));
            NivraNativePlugin.clearIncomingCallNotification(context, id, user, device);
            assertNull(NivraNativePushRegistration.pendingIntent(context));
            assertFalse(NivraNativePlugin.handleCallIntent(context, answer));
            assertFalse(NivraNativePushRegistration.acceptsCallIntent(context, intent));
        }
    }

    @Test public void answeringElsewhereBlocksLateIncomingPushAndTapButPreservesHistory() throws Exception {
        Intent request = incoming("Video", false);
        String id = request.getStringExtra("callId");
        class Receiver extends NivraMessagingService {
            void attach(Context application) { attachBaseContext(application); }
        }
        Receiver service = new Receiver();
        service.attach(context);
        for (String winner : new String[] { device, "other-device" }) {
            service.onMessageReceived(new RemoteMessage.Builder("synthetic-recipient")
                .addData("type", "call_answered_elsewhere").addData("callId", id)
                .addData("recipientUserId", user).addData("recipientDeviceId", device)
                .addData("answeredByDeviceId", winner).build());
            assertEquals(device.equals(winner), NivraNativePushRegistration.acceptsCallIntent(context, request));
        }
        long now = System.currentTimeMillis();
        Map<String, String> late = new HashMap<>();
        late.put("recipientUserId", user);
        late.put("recipientDeviceId", device);
        late.put("callId", id);
        late.put("expiresAt", Long.toString(now + 50_000));
        assertEquals(0, NivraCallPushPolicy.currentRingDeadline(context, late, now, now));
        Intent history = new Intent(request).setAction("com.nivra.app.OPEN_PUSH")
            .putExtra("type", "missed_call").putExtra("action", "tap");
        assertTrue(NivraNativePushRegistration.signCallIntent(context, history));
        assertTrue(NivraNativePlugin.handleCallIntent(context, history));
        assertEquals("missed_call", NivraNativePushRegistration.pendingIntent(context).optString("type"));
    }

    @Test public void persistedCancellationRemainsScopedAfterActivityStops() throws Exception {
        Intent intent=incoming("Voice",false);
        Map<String,String> scope=new HashMap<>();scope.put("recipientUserId",user);scope.put("recipientDeviceId",device);
        String callId=intent.getStringExtra("callId");
        assertFalse(NivraCallPushPolicy.wasEnded(context,user,device,callId,System.currentTimeMillis()));
        NivraCallPushPolicy.markEnded(context,scope,callId);
        assertTrue(NivraCallPushPolicy.wasEnded(context,user,device,callId,System.currentTimeMillis()));
        assertFalse(NivraCallPushPolicy.wasEnded(context,"another-account",device,callId,System.currentTimeMillis()));
    }

    @Test public void privacyChangeRedactsAnAlreadyVisibleCallerWithoutEndingReception() throws Exception {
        try (ActivityScenario<NivraIncomingCallActivity> scenario = ActivityScenario.launch(incoming("Voice", false))) {
            scenario.onActivity(activity -> assertTrue(contains(activity.getWindow().getDecorView(), "Sofía")));
            // Preserve the signed call marker while changing only privacy.
            Method readRegistry = NivraNativePushRegistration.class.getDeclaredMethod("registry", Context.class);
            readRegistry.setAccessible(true);
            JSONObject registry = (JSONObject)readRegistry.invoke(null, context);
            registry.getJSONArray("accounts").getJSONObject(0).put("hideNotificationContent", true);
            Method write = NivraNativePushRegistration.class.getDeclaredMethod("write", Context.class, JSONObject.class);
            write.setAccessible(true); write.invoke(null, context, registry);
            context.sendBroadcast(new Intent(NivraNativePushRegistration.ACTION_PRIVACY_CHANGED)
                .setPackage(context.getPackageName()).putExtra("recipientUserId", user).putExtra("recipientDeviceId", device));
            java.util.concurrent.atomic.AtomicBoolean redacted = new java.util.concurrent.atomic.AtomicBoolean();
            for (int attempt = 0; attempt < 30 && !redacted.get(); attempt++) {
                InstrumentationRegistry.getInstrumentation().waitForIdleSync();
                scenario.onActivity(activity -> {
                    View root = activity.getWindow().getDecorView();
                    redacted.set(!contains(root, "Sofía") && contains(root, "Nivra") && contains(root, "Contestar") && !activity.isFinishing());
                });
                if (!redacted.get()) android.os.SystemClock.sleep(100);
            }
            assertTrue("Privacy refresh must redact the caller while keeping reception available", redacted.get());
        }
    }
}
