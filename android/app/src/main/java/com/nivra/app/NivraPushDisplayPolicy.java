package com.nivra.app;

final class NivraPushDisplayPolicy {
    private NivraPushDisplayPolicy() { }

    static boolean canUseForeground(boolean resumed, boolean windowFocused, boolean interactive,
                                    boolean keyguardLocked, boolean listening) {
        return resumed && windowFocused && interactive && !keyguardLocked && listening;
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
