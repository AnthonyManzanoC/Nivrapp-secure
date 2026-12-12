package com.nivra.app;

import org.junit.Test;
import static org.junit.Assert.*;

public class NivraCallPushPolicyTest {
    @Test public void recentIncomingCallIsTimelyWithoutNewServerExpiry() {
        assertEquals(175_000, NivraCallPushPolicy.ringDeadline(null, 100_000, 101_000));
    }
    @Test public void lateIncomingCallCannotRingAfterExpiration() {
        assertEquals(0, NivraCallPushPolicy.ringDeadline("170000", 100_000, 170_000));
        assertEquals(0, NivraCallPushPolicy.ringDeadline(null, 100_000, 176_000));
    }
    @Test public void malformedAndUnboundedExpiryCannotHoldIncomingScreen() {
        assertEquals(0, NivraCallPushPolicy.ringDeadline("oops", 100_000, 101_000));
        assertEquals(0, NivraCallPushPolicy.ringDeadline("9000000", 100_000, 101_000));
    }
    @Test public void missingFcmSentTimeDoesNotInventFreshCall() {
        assertEquals(0, NivraCallPushPolicy.ringDeadline("170000", 0, 100_000));
    }
    @Test public void delayedLegacyPushUsesOnlyTheRemainingSecondsOfTheOriginalRing() {
        assertEquals(1_000, NivraCallPushPolicy.ringDeadline(null, 100_000, 174_000) - 174_000);
        assertEquals(1_000, NivraCallPushPolicy.ringDeadline("200000", 100_000, 174_000) - 174_000);
        assertEquals(1_000, NivraCallPushPolicy.ringDeadline("150000", 100_000, 149_000) - 149_000);
    }
    @Test public void timeoutAndFailureAreTerminalEvenWithoutRealtime() {
        assertTrue(NivraCallPushPolicy.endsCall("call-timeout"));
        assertTrue(NivraCallPushPolicy.endsCall("call-failed"));
        assertFalse(NivraCallPushPolicy.endsCall("incoming-call"));
    }
}
