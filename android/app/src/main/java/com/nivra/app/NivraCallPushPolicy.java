package com.nivra.app;

import android.content.Context;
import android.content.SharedPreferences;
import java.util.Map;

final class NivraCallPushPolicy {
    static final long RING_WINDOW_MS = 45_000;
    // Old servers declared up to 75 seconds. Accept that metadata but clamp the actual ring to 45.
    private static final long LEGACY_WINDOW_MS = 75_000;
    private static final long CLOCK_SKEW_MS = 30_000;
    private static final String PREFS = "nivra_ended_call_pushes";

    private NivraCallPushPolicy() { }

    static boolean isRingingType(String type) {
        return type == null || "incoming-call".equalsIgnoreCase(type.replace('_', '-')) || "incomingcall".equalsIgnoreCase(type);
    }

    static boolean isGroup(String flag) {
        return "1".equals(flag) || "true".equalsIgnoreCase(flag);
    }

    static String incomingLabel(boolean video, boolean group) {
        return (video ? "Videollamada" : "Llamada") + (group ? " grupal entrante" : " entrante");
    }

    static long remainingRingTime(String expiry, long now) {
        if (expiry == null || expiry.isEmpty()) return 0;
        try {
            long deadline = Long.parseLong(expiry);
            return deadline > now ? Math.min(deadline - now, RING_WINDOW_MS) : 0;
        } catch (NumberFormatException ignored) { return 0; }
    }

    static boolean answeredElsewhere(String recipient, String winner) {
        return recipient != null && !recipient.trim().isEmpty() && winner != null
            && !winner.trim().isEmpty() && !winner.equals(recipient);
    }

    static long ringDeadline(String expiryValue, long sentAt, long now) {
        if (sentAt <= 0 || sentAt > now + CLOCK_SKEW_MS || now - sentAt >= RING_WINDOW_MS) return 0;
        long sentDeadline = sentAt + RING_WINDOW_MS;
        long expiry;
        try { expiry = expiryValue == null || expiryValue.isEmpty() ? sentDeadline : Long.parseLong(expiryValue); }
        catch (NumberFormatException ignored) { return 0; }
        if (expiry <= now || expiry - now > LEGACY_WINDOW_MS + CLOCK_SKEW_MS) return 0;
        return Math.min(expiry, Math.min(sentDeadline, now + RING_WINDOW_MS));
    }

    static long currentRingDeadline(Context context, Map<String, String> data, long sentAt, long now) {
        String callId = data.get("callId");
        long deadline = ringDeadline(data.get("expiresAt"), sentAt, now);
        if (callId == null || callId.trim().isEmpty() || deadline == 0 ||
            wasEnded(context, data.get("recipientUserId"), data.get("recipientDeviceId"), callId, now)) return 0;
        return deadline;
    }

    static boolean endsCall(String type) {
        return "end-call".equals(type) || "call-ended".equals(type) || "call-rejected".equals(type)
            || "missed-call".equals(type) || "call-timeout".equals(type) || "call-failed".equals(type);
    }

    static boolean wasEnded(Context context, String userId, String deviceId, String callId, long now) {
        long endedAt = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getLong(NivraPushScopePolicy.callKey(userId, deviceId, callId), 0);
        return endedAt > 0 && endedAt > now - 300_000;
    }

    static void markEnded(Context context, Map<String, String> data, String callId) {
        if (callId == null || callId.isEmpty()) return;
        remember(context, NivraPushScopePolicy.callKey(data.get("recipientUserId"), data.get("recipientDeviceId"), callId));
    }

    static boolean isSilenced(Context context, String userId, String deviceId, String callId, long now) {
        long mutedAt = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getLong("mute:" + NivraPushScopePolicy.callKey(userId, deviceId, callId), 0);
        return mutedAt > 0 && mutedAt > now - 300_000;
    }

    static void silence(Context context, String userId, String deviceId, String callId) {
        remember(context, "mute:" + NivraPushScopePolicy.callKey(userId, deviceId, callId));
    }

    private static void remember(Context context, String key) {
        long now = System.currentTimeMillis();
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        SharedPreferences.Editor edit = prefs.edit();
        for (Map.Entry<String, ?> value : prefs.getAll().entrySet()) {
            if (!(value.getValue() instanceof Long) || (Long) value.getValue() < now - 300_000) edit.remove(value.getKey());
        }
        edit.putLong(key, now).apply();
    }
}
