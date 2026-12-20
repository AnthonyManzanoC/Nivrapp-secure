package com.nivra.app;

import com.nivra.app.NivraOngoingCallService.Request;
import com.nivra.app.NivraOngoingCallService.Requests;
import org.junit.Test;
import static org.junit.Assert.*;

public class NivraOngoingCallServiceTest {
    private final Requests requests = new Requests();
    private final Request voice = new Request("call-a", "alice", "phone");
    private int stops;

    @Test public void deniedUpgradePreservesOwnerAndLetsTheOriginalHangupStopAudio() {
        requests.start(voice, () -> {});
        try {
            requests.start(new Request("call-a", "", ""), () -> { throw new SecurityException(); });
            fail("Expected the foreground service launch to be denied");
        } catch (SecurityException expected) { }
        assertSame(voice, requests.current());
        requests.stopScope("alice", "phone", "call-a", () -> stops++);
        assertNull(requests.current());
        assertEquals(1, stops);
    }

    @Test public void failedFirstLaunchDoesNotLeaveAPhantomCall() {
        try {
            requests.start(voice, () -> { throw new IllegalStateException(); });
            fail("Expected a denied launch");
        } catch (IllegalStateException expected) { }
        assertNull(requests.current());
    }

    @Test public void staleHangupOrAnotherAccountCannotStopAReplacement() {
        requests.start(voice, () -> {});
        Request next = new Request("call-b", "bob", "phone");
        requests.start(next, () -> {});
        requests.stop("call-a", () -> stops++);
        requests.stopScope("alice", "phone", "", () -> stops++);
        requests.stopScope("bob", "other", "call-b", () -> stops++);
        requests.destroyed(voice);
        assertSame(next, requests.current());
        assertEquals(0, stops);
        requests.stop("call-b", () -> stops++);
        assertEquals(1, stops);
        assertNull(requests.current());
    }

    @Test public void oldInstanceDestructionCannotCancelARejoinWithTheSameId() {
        requests.start(voice, () -> {});
        requests.stop("call-a", () -> stops++);
        Request rejoined = new Request("call-a", "alice", "phone");
        requests.start(rejoined, () -> {});
        requests.destroyed(voice);
        assertSame(rejoined, requests.current());
        requests.destroyed(rejoined);
        assertNull(requests.current());
    }
}
