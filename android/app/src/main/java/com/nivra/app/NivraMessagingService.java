package com.nivra.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.service.notification.StatusBarNotification;

import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

import com.google.firebase.messaging.RemoteMessage;

import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

import io.capawesome.capacitorjs.plugins.firebase.messaging.MessagingService;

public class NivraMessagingService extends MessagingService {
    private static final String CHANNEL_MESSAGES = "nivra_messages";
    private static final String CHANNEL_CALLS = NivraNativePlugin.CHANNEL_CALLS;

    @Override
    public void onNewToken(@NonNull String token) {
        NivraNativePushRegistration.tokenChanged(this, token);
        super.onNewToken(token);
    }

    @Override
    public void onDeletedMessages() {
        // No WebView is guaranteed to exist after a long idle period. Reconcile
        // the routing token without showing an invented message or a stale call.
        try { NivraNativePushRegistration.queueTokenRepair(this); }
        catch (IllegalStateException unavailable) { /* The periodic worker remains the fallback. */ }
        NivraNativePlugin.publishPushMessagesDeleted(this);
    }

    @Override
    public void onMessageReceived(@NonNull RemoteMessage remoteMessage) {
        Map<String, String> data = remoteMessage.getData();
        if (data == null || data.isEmpty()) {
            return;
        }
        // Account switches clear notifications under this same monitor. Keep
        // acceptance and publication atomic so a previously accepted payload
        // cannot reappear after that cleanup.
        synchronized (NivraNativePushRegistration.class) {
            if (!NivraNativePushRegistration.accepts(this, data)) return;
            handleCurrentMessage(remoteMessage, data);
        }
    }

    private void handleCurrentMessage(RemoteMessage remoteMessage, Map<String, String> data) {
        if (isForceWipeEvent(data)) {
            try {
                NivraNativePushRegistration.retireForWipe(this, data);
                super.onMessageReceived(remoteMessage);
            } catch (Exception ignored) {
                // A failed durable retirement is silent and never touches shared vault secrets.
            }
            return;
        }

        String type = normalizeType(data.get("type"));
        long timeout = type.equals("message")
            ? NivraPushDisplayPolicy.messageTimeoutMillis(data.get("expiresAt"), System.currentTimeMillis()) : 0;
        if (timeout < 0) return;

        boolean incoming = type.equals("incoming-call") || type.equals("incomingcall");
        if (incoming) {
            if (NivraNotificationIntentPolicy.callerEcho(data.get("recipientUserId"),
                firstNonBlank(data.get("callerUserId"), data.get("initiatorUserId"), data.get("callerId"), ""))) return;
            long deadline = NivraCallPushPolicy.currentRingDeadline(this, data, remoteMessage.getSentTime(), System.currentTimeMillis());
            if (deadline == 0 || NivraCallPushPolicy.isSilenced(this, data.get("recipientUserId"), data.get("recipientDeviceId"),
                data.get("callId"), System.currentTimeMillis())) return;
            data = new HashMap<>(data);
            data.put("expiresAt", Long.toString(deadline));
        }

        boolean active = NivraNativePushRegistration.isActive(this, data);
        String callId = stringValue(data, "callId");
        if (type.equals("call-answered-elsewhere")) {
            String winner = stringValue(data, "answeredByDeviceId");
            if (!callId.isEmpty() && NivraCallPushPolicy.answeredElsewhere(data.get("recipientDeviceId"), winner)) {
                NivraNativePlugin.clearIncomingCallNotification(this, callId, stringValue(data, "recipientUserId"), stringValue(data, "recipientDeviceId"));
                if (active) NivraNativePlugin.deliverForegroundPush(this, data);
            }
            return;
        }
        if (NivraCallPushPolicy.endsCall(type)) {
            if (callId.isEmpty()) cancelNotification(data, notificationId(stringValue(data, "tag")));
            NivraNativePlugin.clearIncomingCallNotification(this, callId, stringValue(data, "recipientUserId"), stringValue(data, "recipientDeviceId"));
            if (!callId.isEmpty()) {
                NivraOngoingCallService.stopScopeCall(this, stringValue(data, "recipientUserId"), stringValue(data, "recipientDeviceId"), callId);
                if (active) NivraNativePlugin.releaseEndedCallAudio(callId);
            }
            if (!type.equals("missed-call")) {
                if (active) NivraNativePlugin.deliverForegroundPush(this, data);
                return;
            }
        }

        if (active && NivraNativePlugin.deliverForegroundPush(this, data)) return;

        if (incoming && active) NivraNativePlugin.showIncomingCallNotification(this, data);
        else showNotification(remoteMessage, data, type, timeout);
    }

    private void showNotification(RemoteMessage remoteMessage, Map<String, String> data, String type, long timeout) {
        if (!canPostNotifications()) {
            return;
        }

        ensureNotificationChannels();
        String callId = stringValue(data, "callId");
        String tag = firstNonBlank(stringValue(data, "tag"), callId, stringValue(data, "messageId"), "nivra-event");
        // The other saved account keeps a private generic call alert. Its
        // explicit actions adopt the account in JS; receipt never opens a UI.
        boolean incomingCall = type.equals("incoming-call") || type.equals("incomingcall");
        boolean missedCall = type.equals("missed-call");
        boolean isCall = incomingCall || missedCall || type.contains("call");
        int id = notificationId(isCall && !callId.isEmpty() ? callId : tag);

        PendingIntent openIntent = openIntent(remoteMessage, data, "tap", id);
        if (openIntent == null) return;
        android.os.Bundle privacyRoute = new android.os.Bundle();
        privacyRoute.putString("nivraConversationId", stringValue(data, "conversationId"));
        privacyRoute.putString("nivraNotificationType", type);
        String messageId = "message".equals(type) ? firstNonBlank(data.get("messageId"), remoteMessage.getMessageId(), "", "") : "";
        if (!messageId.isEmpty()) privacyRoute.putString("nivraMessageId", messageId);
        String previousId = messageId.isEmpty() ? null : previousMessageId(scopeTag(data), id, stringValue(data, "conversationId"));
        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, incomingCall ? CHANNEL_CALLS : CHANNEL_MESSAGES)
            .addExtras(privacyRoute)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(missedCall ? "Llamada perdida" : "Nivra")
            .setContentText(bodyForType(type))
            .setContentIntent(openIntent)
            .setAutoCancel(!incomingCall)
            .setOngoing(incomingCall)
            .setOnlyAlertOnce(NivraPushDisplayPolicy.alertOnlyOnce(type, messageId, previousId))
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPriority(incomingCall ? NotificationCompat.PRIORITY_MAX : NotificationCompat.PRIORITY_HIGH)
            .setCategory(incomingCall ? NotificationCompat.CATEGORY_CALL : missedCall ? NotificationCompat.CATEGORY_MISSED_CALL : NotificationCompat.CATEGORY_MESSAGE);

        if (timeout > 0) builder.setTimeoutAfter(timeout);

        if (missedCall) {
            builder.setSubText("Nivra")
                .setTimeoutAfter(120_000)
                .addAction(android.R.drawable.ic_menu_call, "Ver llamada", openIntent)
                .setStyle(new NotificationCompat.BigTextStyle().bigText("Tienes una llamada sin atender. Abre Nivra para responder por mensaje o devolverla."));
        }

        if (incomingCall) {
            PendingIntent answer = openIntent(remoteMessage, data, "accept", id);
            PendingIntent reject = openIntent(remoteMessage, data, "decline", id);
            long remaining = NivraCallPushPolicy.remainingRingTime(data.get("expiresAt"), System.currentTimeMillis());
            if (answer == null || reject == null || remaining == 0) return;
            boolean video = "Video".equalsIgnoreCase(data.get("callType"));
            Notification notice = builder
                .setContentText(NivraCallPushPolicy.incomingLabel(video, NivraCallPushPolicy.isGroup(data.get("isGroup"))))
                .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE))
                .setVibrate(new long[] { 320, 140, 320, 140, 480 })
                .setTimeoutAfter(remaining)
                .addAction(android.R.drawable.ic_menu_call, video ? "Aceptar video" : "Contestar", answer)
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Rechazar", reject).build();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) notice.flags |= Notification.FLAG_INSISTENT;
            NotificationManagerCompat.from(this).notify(scopeTag(data), id, notice);
            return;
        }

        NotificationManagerCompat.from(this).notify(scopeTag(data), id, builder.build());
    }

    private String previousMessageId(String accountTag, int id, String conversationId) {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return null;
        try {
            for (StatusBarNotification active : manager.getActiveNotifications()) {
                if (active.getId() != id || !accountTag.equals(active.getTag())) continue;
                android.os.Bundle extras = active.getNotification().extras;
                if (extras != null && conversationId.equals(extras.getString("nivraConversationId")))
                    return extras.getString("nivraMessageId");
            }
        } catch (RuntimeException ignored) { /* Notify normally if the tray is being restored. */ }
        return null;
    }

    private PendingIntent openIntent(RemoteMessage remoteMessage, Map<String, String> data, String action, int notificationId) {
        Intent intent = new Intent(this, MainActivity.class);
        intent.setAction("com.nivra.app.OPEN_PUSH");
        intent.setData(Uri.parse("nivra://push/" + Uri.encode(scopeTag(data)) + "/" + notificationId + "/" + action));
        intent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
        for (Map.Entry<String, String> entry : data.entrySet()) {
            intent.putExtra(entry.getKey(), entry.getValue());
        }
        intent.putExtra("action", action);
        intent.putExtra("nivraRouteIntent", "tap");
        intent.putExtra("google.message_id", firstNonBlank(remoteMessage.getMessageId(), stringValue(data, "tag"), String.valueOf(notificationId), "nivra-event"));
        if (!NivraNativePushRegistration.signCallIntent(this, intent)) return null;
        if (data.get("type") != null && NivraCallPushPolicy.isRingingType(data.get("type")) && intent.hasExtra("expiresAt")) {
            data.put("expiresAt", intent.getStringExtra("expiresAt"));
        }
        return PendingIntent.getActivity(
            this,
            notificationId + action.hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private PendingIntent declineIntent(Map<String, String> data, String callId, int notificationId) {
        Intent intent = new Intent(this, NivraNotificationActionReceiver.class);
        intent.setAction("com.nivra.app.DECLINE_CALL");
        intent.setData(Uri.parse("nivra://push/" + Uri.encode(scopeTag(data)) + "/" + notificationId + "/decline"));
        intent.putExtra("callId", callId);
        intent.putExtra("notificationId", notificationId);
        intent.putExtra("recipientUserId", data.get("recipientUserId"));
        intent.putExtra("recipientDeviceId", data.get("recipientDeviceId"));
        return PendingIntent.getBroadcast(
            this,
            notificationId,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private void cancelNotification(Map<String, String> data, int notificationId) {
        NotificationManagerCompat.from(this).cancel(scopeTag(data), notificationId);
    }

    private String scopeTag(Map<String, String> data) { return NivraPushScopePolicy.notificationTag(data.get("recipientUserId"), data.get("recipientDeviceId")); }

    private boolean canPostNotifications() {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
    }

    private void ensureNotificationChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }

        NotificationChannel messages = new NotificationChannel(
            CHANNEL_MESSAGES,
            "Nivra",
            NotificationManager.IMPORTANCE_HIGH
        );
        messages.setDescription("Mensajes privados de Nivra");
        messages.enableVibration(true);
        messages.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);

        NotificationChannel calls = new NotificationChannel(
            CHANNEL_CALLS,
            "Llamadas Nivra",
            NotificationManager.IMPORTANCE_HIGH
        );
        calls.setDescription("Llamadas entrantes de Nivra");
        calls.enableVibration(true);
        calls.setVibrationPattern(new long[] { 320, 140, 320, 140, 480 });
        calls.setSound(
            RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
            new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
        );
        calls.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);

        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) {
            manager.createNotificationChannel(messages);
            manager.createNotificationChannel(calls);
        }
    }

    private String bodyForType(String type) {
        if (type.equals("incoming-call") || type.equals("incomingcall")) {
            return "Llamada entrante";
        }
        if (type.equals("missed-call")) {
            return "Llamada perdida";
        }
        if (type.contains("call")) {
            return "Actualizacion de llamada";
        }
        if (type.equals("message")) {
            return "Nuevo mensaje privado";
        }
        if (type.equals("contact-joined")) {
            return "Un contacto de tu agenda se ha unido a Nivra.";
        }
        return "Nueva actividad privada";
    }

    private String normalizeType(String type) {
        return type == null ? "" : type.replace('_', '-').toLowerCase(Locale.ROOT);
    }

    private boolean isForceWipeEvent(Map<String, String> data) {
        return isForceWipeValue(data.get("code")) ||
            isForceWipeValue(data.get("type")) ||
            isForceWipeValue(data.get("action")) ||
            isForceWipeValue(data.get("event")) ||
            isForceWipeValue(data.get("command")) ||
            isForceWipeValue(data.get("pushIntent"));
    }

    private boolean isForceWipeValue(String value) {
        if (value == null) {
            return false;
        }
        String normalized = value.trim().replace('_', '-').toLowerCase(Locale.ROOT);
        return normalized.equals("force-wipe") ||
            normalized.equals("device-revoked") ||
            normalized.equals("device.revoked") ||
            normalized.equals("revoked") ||
            normalized.equals("wipe") ||
            normalized.equals("revoke-device");
    }

    private String stringValue(Map<String, String> data, String key) {
        String value = data.get(key);
        return value == null ? "" : value;
    }

    private String firstNonBlank(String first, String second, String third, String fallback) {
        if (first != null && !first.trim().isEmpty()) {
            return first;
        }
        if (second != null && !second.trim().isEmpty()) {
            return second;
        }
        if (third != null && !third.trim().isEmpty()) {
            return third;
        }
        return fallback;
    }

    static void clearConversationNotifications(Context context, String conversationId, String userId, String deviceId) {
        if (conversationId.isEmpty() || conversationId.length() > 128 || userId.isEmpty() || deviceId.isEmpty()) return;
        synchronized (NivraNativePushRegistration.class) {
            Map<String, String> scope = new HashMap<>();
            scope.put("recipientUserId", userId);
            scope.put("recipientDeviceId", deviceId);
            if (!NivraNativePushRegistration.isActive(context, scope)) return;
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager == null) return;
            String tag = NivraPushScopePolicy.notificationTag(userId, deviceId);
            int legacyMessageId = notificationId("nivra-message-" + conversationId);
            try {
                for (StatusBarNotification active : manager.getActiveNotifications()) {
                    Notification notice = active.getNotification();
                    if (!tag.equals(active.getTag()) || !Notification.CATEGORY_MESSAGE.equals(notice.category)
                        || !conversationId.equals(notice.extras.getString("nivraConversationId"))) continue;
                    String type = notice.extras.getString("nivraNotificationType");
                    if ("message".equals(type) || (type == null && active.getId() == legacyMessageId)) {
                        manager.cancel(tag, active.getId());
                    }
                }
            } catch (RuntimeException ignored) {
                // The system may tear down the notification service during app restore.
            }
        }
    }

    private static int notificationId(String value) {
        String source = value == null || value.isEmpty() ? "nivra" : value;
        int hash = 0;
        for (int index = 0; index < source.length(); index += 1) {
            hash = ((hash << 5) - hash + source.charAt(index));
        }
        return Math.abs(hash == 0 ? 1 : hash);
    }
}
