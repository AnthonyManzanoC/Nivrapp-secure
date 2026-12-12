package com.nivra.app;

/** Used under the push registry monitor to order overlapping FCM observations. */
final class FcmTokenOrder {
    private long issued;
    private long applied;

    long begin() { return ++issued; }

    boolean accept(long observation) {
        if (observation <= applied) return false;
        applied = observation;
        return true;
    }
}
