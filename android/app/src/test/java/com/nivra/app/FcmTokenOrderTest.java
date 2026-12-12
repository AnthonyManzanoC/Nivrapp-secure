package com.nivra.app;

import org.junit.Test;
import static org.junit.Assert.*;

public class FcmTokenOrderTest {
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
