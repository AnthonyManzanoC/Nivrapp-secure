package com.nivra.app;

/** Used under the push registry monitor to order overlapping FCM observations. */
final class FcmTokenOrder {
    enum Decision { APPLY, IGNORE, RETRY }

    private long issued;
    private long applied;

    long begin() { return ++issued; }

    boolean accept(long observation) {
        if (observation <= applied) return false;
        applied = observation;
        return true;
    }

    Decision decide(long observation, boolean forceRenewal) {
        if (accept(observation)) return Decision.APPLY;
        // A more recent ordinary lookup may have skipped a fresh registration.
        // Never apply an older token, but preserve the explicit delivery-gap repair.
        return forceRenewal ? Decision.RETRY : Decision.IGNORE;
    }
}
