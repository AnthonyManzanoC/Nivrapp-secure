package com.nivra.app;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class NivraPushDisplayPolicyTest {
    @Test public void onlyAnInteractiveUnlockedActivityWithAListenerUsesWebView() {
        assertTrue(NivraPushDisplayPolicy.canUseForeground(true, true, true, false, true));
        assertFalse(NivraPushDisplayPolicy.canUseForeground(false, true, true, false, true));
        assertFalse(NivraPushDisplayPolicy.canUseForeground(true, false, true, false, true));
        assertFalse(NivraPushDisplayPolicy.canUseForeground(true, true, false, false, true));
        assertFalse(NivraPushDisplayPolicy.canUseForeground(true, true, true, true, true));
        assertFalse(NivraPushDisplayPolicy.canUseForeground(true, true, true, false, false));
    }

    @Test public void delayedPrivatePushUsesOnlyItsRemainingLifetime() {
        long now = 1_800_000_000_000L;
        assertEquals(3_000, NivraPushDisplayPolicy.messageTimeoutMillis("1800000003000", now));
        assertEquals(-1, NivraPushDisplayPolicy.messageTimeoutMillis("1800000000000", now));
        assertEquals(-1, NivraPushDisplayPolicy.messageTimeoutMillis("1799999999999", now));
        assertEquals(-1, NivraPushDisplayPolicy.messageTimeoutMillis("invalid deadline", now));
    }

    @Test public void previousApiWithoutAnExpiryCanStillDeliverPush() {
        assertEquals(0, NivraPushDisplayPolicy.messageTimeoutMillis(null, 1_800_000_000_000L));
        assertEquals(0, NivraPushDisplayPolicy.messageTimeoutMillis("", 1_800_000_000_000L));
    }
}
