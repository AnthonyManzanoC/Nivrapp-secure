package com.nivra.app;

final class NivraPushDisplayPolicy {
    private NivraPushDisplayPolicy() { }

    static boolean focusedWindow(boolean foreground, boolean focused, boolean finishing, boolean destroyed) {
        return foreground && focused && !finishing && !destroyed;
    }

    static boolean canUseForeground(boolean resumed, boolean windowFocused, boolean interactive,
                                    boolean keyguardLocked, boolean listening) {
        return resumed && windowFocused && interactive && !keyguardLocked && listening;
    }

    // The tray has one row per conversation. Only a repeat of the same message
    // should inherit that row's suppression of sound, vibration and heads-up.
    static boolean alertOnlyOnce(String type, String messageId, String previousMessageId) {
        return !"message".equals(type) || (messageId != null && !messageId.isEmpty() && messageId.equals(previousMessageId));
    }

    // Missing deadline is supported for older API nodes. An explicit invalid deadline expires immediately.
    static long messageTimeoutMillis(String expiresAt, long now) {
        if (expiresAt == null || expiresAt.isEmpty()) return 0;
        try {
            long deadline = Long.parseLong(expiresAt);
            return deadline > now ? deadline - now : -1;
        } catch (NumberFormatException ignored) {
            return -1;
        }
    }
}
