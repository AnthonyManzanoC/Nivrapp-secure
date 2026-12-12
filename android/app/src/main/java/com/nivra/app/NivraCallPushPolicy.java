package com.nivra.app;

import android.content.Context;
import android.content.SharedPreferences;
import java.util.Map;

final class NivraCallPushPolicy {
    private static final long RING_WINDOW_MS = 75_000;
    private static final String PREFS = "nivra_ended_call_pushes";

    private NivraCallPushPolicy() { }

    static long ringDeadline(String expiryValue, long sentAt, long now) {
        if (sentAt <= 0 || sentAt > now + 30_000 || now - sentAt >= RING_WINDOW_MS) return 0;
        long sentDeadline = sentAt + RING_WINDOW_MS;
        long expiry;
        try { expiry = expiryValue == null || expiryValue.isEmpty() ? sentDeadline : Long.parseLong(expiryValue); }
        catch (NumberFormatException ignored) { return 0; }
        if (expiry <= now || expiry - now > RING_WINDOW_MS + 30_000) return 0;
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
        long now = System.currentTimeMillis();
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        SharedPreferences.Editor edit = prefs.edit();
        for (Map.Entry<String, ?> value : prefs.getAll().entrySet()) {
            if (!(value.getValue() instanceof Long) || (Long) value.getValue() < now - 300_000) edit.remove(value.getKey());
        }
        edit.putLong(NivraPushScopePolicy.callKey(data.get("recipientUserId"), data.get("recipientDeviceId"), callId), now).apply();
    }
}
