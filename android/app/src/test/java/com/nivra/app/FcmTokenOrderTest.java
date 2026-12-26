package com.nivra.app;

import org.junit.Test;
import static org.junit.Assert.*;

public class FcmTokenOrderTest {
    @Test public void overlappingLookupCannotSilentlyConsumeAForcedDeliveryGapRepair() {
        FcmTokenOrder order = new FcmTokenOrder();
        long repair = order.begin();
        long foreground = order.begin();
        assertEquals(FcmTokenOrder.Decision.APPLY, order.decide(foreground, false));
        assertEquals(FcmTokenOrder.Decision.RETRY, order.decide(repair, true));
        assertEquals(FcmTokenOrder.Decision.IGNORE, order.decide(repair, false));
        assertEquals(FcmTokenOrder.Decision.APPLY, order.decide(order.begin(), true));
    }

    @Test public void delayedLookupCannotReplaceTheTokenFromANewerCallback() {
        FcmTokenOrder order = new FcmTokenOrder();
        long maintenanceLookup = order.begin();
        long foregroundLookup = order.begin();
        long tokenChanged = order.begin();
        assertTrue(order.accept(tokenChanged));
        assertFalse(order.accept(maintenanceLookup));
        assertFalse(order.accept(foregroundLookup));
        assertTrue(order.accept(order.begin()));
    }

    @Test public void pendingLookupDoesNotPreventAnEarlierCompletedLookup() {
        FcmTokenOrder order = new FcmTokenOrder();
        long earlier = order.begin();
        long pending = order.begin();
        assertTrue(order.accept(earlier));
        assertTrue(order.accept(pending));
        assertFalse(order.accept(pending));
    }
}
