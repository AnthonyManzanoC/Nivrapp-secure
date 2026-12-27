package com.nivra.app;

import org.junit.Test;
import static org.junit.Assert.*;

public class NivraCallPushPolicyTest {
    @Test public void recentIncomingCallIsTimelyWithoutNewServerExpiry() {
        assertEquals(145_000, NivraCallPushPolicy.ringDeadline(null, 100_000, 101_000));
        assertEquals(145_000, NivraCallPushPolicy.ringDeadline("175000", 100_000, 101_000));
    }
    @Test public void lateIncomingCallCannotRingAfterExpiration() {
        assertEquals(0, NivraCallPushPolicy.ringDeadline("170000", 100_000, 170_000));
        assertEquals(0, NivraCallPushPolicy.ringDeadline(null, 100_000, 176_000));
        assertEquals(0, NivraCallPushPolicy.ringDeadline("175000", 100_000, 145_000));
        assertEquals(0, NivraCallPushPolicy.ringDeadline(null, 100_000, 145_000));
    }
    @Test public void malformedAndUnboundedExpiryCannotHoldIncomingScreen() {
        assertEquals(0, NivraCallPushPolicy.ringDeadline("oops", 100_000, 101_000));
        assertEquals(0, NivraCallPushPolicy.ringDeadline("9000000", 100_000, 101_000));
    }
    @Test public void missingFcmSentTimeDoesNotInventFreshCall() {
        assertEquals(0, NivraCallPushPolicy.ringDeadline("170000", 0, 100_000));
    }
    @Test public void delayedLegacyPushUsesOnlyTheRemainingSecondsOfTheOriginalRing() {
        assertEquals(1_000, NivraCallPushPolicy.ringDeadline(null, 100_000, 144_000) - 144_000);
        assertEquals(1_000, NivraCallPushPolicy.ringDeadline("175000", 100_000, 144_000) - 144_000);
        assertEquals(1_000, NivraCallPushPolicy.ringDeadline("140000", 100_000, 139_000) - 139_000);
    }
    @Test public void expiredOrMalformedSignedActionHasNoRemainingRingTime() {
        assertEquals(0, NivraCallPushPolicy.remainingRingTime(null, 100_000));
        assertEquals(0, NivraCallPushPolicy.remainingRingTime("", 100_000));
        assertEquals(0, NivraCallPushPolicy.remainingRingTime("wrong", 100_000));
        assertEquals(0, NivraCallPushPolicy.remainingRingTime("100000", 100_000));
        assertEquals(0, NivraCallPushPolicy.remainingRingTime(Long.toString(Long.MIN_VALUE), 100_000));
        assertEquals(32, NivraCallPushPolicy.remainingRingTime("100032", 100_000));
        assertEquals(45_000, NivraCallPushPolicy.remainingRingTime("999999", 100_000));
    }

    @Test public void answeredElsewhereCannotCancelTheWinningOrUnidentifiedDevice() {
        assertTrue(NivraCallPushPolicy.answeredElsewhere("phone", "desktop"));
        assertFalse(NivraCallPushPolicy.answeredElsewhere("phone", "phone"));
        assertFalse(NivraCallPushPolicy.answeredElsewhere("phone", " "));
        assertFalse(NivraCallPushPolicy.answeredElsewhere(null, "desktop"));
        assertFalse(NivraCallPushPolicy.answeredElsewhere("phone", null));
    }

    @Test public void incomingExpiryRulesDoNotBlockHistoryOrAnOngoingCall() {
        for (String type : new String[] { null, "incoming-call", "incoming_call", "IncomingCall" })
            assertTrue(NivraCallPushPolicy.isRingingType(type));
        for (String type : new String[] { "ongoing-call", "missed_call", "message" })
            assertFalse(NivraCallPushPolicy.isRingingType(type));
    }

    @Test public void voiceAndVideoGroupCallsHaveDistinctLabels() {
        assertTrue(NivraCallPushPolicy.isGroup("1"));
        assertTrue(NivraCallPushPolicy.isGroup("true"));
        assertFalse(NivraCallPushPolicy.isGroup(null));
        assertFalse(NivraCallPushPolicy.isGroup("false"));
        assertEquals("Videollamada grupal entrante", NivraCallPushPolicy.incomingLabel(true, true));
        assertEquals("Llamada grupal entrante", NivraCallPushPolicy.incomingLabel(false, true));
        assertEquals("Videollamada entrante", NivraCallPushPolicy.incomingLabel(true, false));
        assertEquals("Llamada entrante", NivraCallPushPolicy.incomingLabel(false, false));
    }

    @Test public void timeoutAndFailureAreTerminalEvenWithoutRealtime() {
        assertTrue(NivraCallPushPolicy.endsCall("call-timeout"));
        assertTrue(NivraCallPushPolicy.endsCall("call-failed"));
        assertFalse(NivraCallPushPolicy.endsCall("incoming-call"));
    }
}
