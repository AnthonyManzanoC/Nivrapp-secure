package com.nivra.app;

import org.junit.Test;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import static org.junit.Assert.*;

public class FcmRepairEnqueueTest {
    @Test public void callbackWaitsForLocalCommitOutsideRegistryLock() throws Exception {
        CountDownLatch waiting = new CountDownLatch(1);
        CompletableFuture<Void> commit = new CompletableFuture<Void>() {
            @Override public Void get(long timeout, TimeUnit unit)
                    throws InterruptedException, ExecutionException, TimeoutException {
                assertFalse(Thread.holdsLock(NivraNativePushRegistration.class));
                waiting.countDown();
                return super.get(timeout, unit);
            }
        };
        FutureTask<Void> callback = new FutureTask<>(() -> NivraNativePushRegistration.awaitRepairEnqueue(commit), null);
        new Thread(callback, "fcm-test").start();
        try {
            assertTrue(waiting.await(2, TimeUnit.SECONDS));
            assertFalse(callback.isDone());
        } finally {
            commit.complete(null);
        }
        callback.get(2, TimeUnit.SECONDS);
    }

    @Test public void timeoutIsBoundedAndLeavesSlowEnqueueAlive() {
        CompletableFuture<Void> commit = new CompletableFuture<Void>() {
            @Override public Void get(long timeout, TimeUnit unit) throws TimeoutException {
                assertEquals(2000, unit.toMillis(timeout));
                throw new TimeoutException();
            }
        };
        NivraNativePushRegistration.awaitRepairEnqueue(commit);
        assertTrue(commit.complete(null));
    }

    @Test public void failedOrCancelledCommitAllowsCallbackToContinue() {
        CompletableFuture<Void> failed = new CompletableFuture<>();
        failed.completeExceptionally(new IllegalStateException("Unavailable"));
        NivraNativePushRegistration.awaitRepairEnqueue(failed);
        CompletableFuture<Void> cancelled = new CompletableFuture<>();
        cancelled.cancel(false);
        NivraNativePushRegistration.awaitRepairEnqueue(cancelled);
    }

    @Test public void interruptedCallbackPreservesInterruptAndLeavesEnqueueAlive() {
        CompletableFuture<Void> commit = new CompletableFuture<>();
        Thread.currentThread().interrupt();
        try {
            NivraNativePushRegistration.awaitRepairEnqueue(commit);
            assertTrue(Thread.currentThread().isInterrupted());
            assertTrue(commit.complete(null));
        } finally {
            Thread.interrupted();
        }
    }
}
