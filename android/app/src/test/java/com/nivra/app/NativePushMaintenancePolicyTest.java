package com.nivra.app;

import androidx.work.ExistingWorkPolicy;
import org.junit.Test;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.TimeUnit;
import static org.junit.Assert.*;

public class NativePushMaintenancePolicyTest {
    private static final long NOW = TimeUnit.DAYS.toMillis(20);

    @Test public void aFirstLoginNeedsDurableLookupBeforeFirebaseCanCallBack() {
        assertTrue(NivraNativePushRegistration.needsTokenLookup("", "", "", 0, NOW, false));
        assertTrue(NivraNativePushRegistration.needsTokenLookup("", "routing-b", "routing-a", NOW, NOW, true));
        assertTrue(NivraNativePushRegistration.needsTokenLookup("", "routing-a", "routing-a",
            NOW - TimeUnit.DAYS.toMillis(6), NOW, true));
        assertTrue(NivraNativePushRegistration.needsTokenLookup("", "routing-a", "routing-a", NOW, NOW, false));
    }

    @Test public void aPendingRenewalOrFreshAccountDoesNotNeedAnotherBootstrap() {
        assertFalse(NivraNativePushRegistration.needsTokenLookup("routing-a", "routing-a", "", 0, NOW, false));
        assertFalse(NivraNativePushRegistration.needsTokenLookup("", "routing-a", "routing-a", NOW - 1, NOW, true));
    }

    @Test public void freshConfirmedTokenDoesNotRestartTheRegistrationQueue() {
        assertTrue(NivraNativePushRegistration.registrationFresh("routing-a", "routing-a", NOW - 1000, NOW, true));
    }

    @Test public void newlyDueAccountDoesNotWaitForAnotherAccountsExponentialBackoff() {
        assertEquals(ExistingWorkPolicy.REPLACE, NivraNativePushRegistration.renewalPolicy(false, true));
    }

    @Test public void forcedRepairAfterSleepCannotBeStrandedOrRepeatedByDuplicateCallbacks() {
        assertTrue(NivraNativePushRegistration.repairDue(0, NOW));
        assertTrue(NivraNativePushRegistration.repairDue(NOW - TimeUnit.DAYS.toMillis(6), NOW));
        assertFalse(NivraNativePushRegistration.repairDue(NOW - 5000, NOW));
        assertTrue(NivraNativePushRegistration.repairDue(NOW + 5000, NOW));
        assertTrue(NivraNativePushRegistration.repairDue(NOW - TimeUnit.MINUTES.toMillis(5), NOW));
    }

    @Test public void duplicateLookupsKeepRetryBackoffAndRotationSupersedesOldWork() {
        assertEquals(ExistingWorkPolicy.KEEP, NivraNativePushRegistration.renewalPolicy(false, false));
        assertEquals(ExistingWorkPolicy.REPLACE, NivraNativePushRegistration.renewalPolicy(true, true));
    }

    @Test public void anExplicitDeliveryGapRepairsEvenARecentlyConfirmedToken() {
        assertFalse(NivraNativePushRegistration.needsRegistration(false, "", "routing-a", "routing-a", NOW - 1000, NOW, true));
        assertTrue(NivraNativePushRegistration.needsRegistration(true, "", "routing-a", "routing-a", NOW - 1000, NOW, true));
        assertTrue(NivraNativePushRegistration.needsRegistration(false, "routing-a", "routing-a", "routing-a", NOW - 1000, NOW, true));
        assertTrue(NivraNativePushRegistration.needsRegistration(false, "", "routing-b", "routing-a", NOW - 1000, NOW, true));
    }

    @Test public void replacementTokenAndUnconfirmedProviderStillNeedRegistration() {
        assertFalse(NivraNativePushRegistration.registrationFresh("routing-b", "routing-a", NOW - 1000, NOW, true));
        assertFalse(NivraNativePushRegistration.registrationFresh("routing-a", "routing-a", NOW - 1000, NOW, false));
        assertFalse(NivraNativePushRegistration.registrationFresh("routing-a", "", NOW - 1000, NOW, true));
    }

    @Test public void dailyRepairRechecksTheSameTokenAfterDaysWithoutOpening() {
        assertFalse(NivraNativePushRegistration.registrationFresh("routing-a", "routing-a", NOW - TimeUnit.DAYS.toMillis(7), NOW, true));
        assertFalse(NivraNativePushRegistration.registrationFresh("routing-a", "routing-a", NOW - TimeUnit.HOURS.toMillis(24), NOW, true));
        assertFalse(NivraNativePushRegistration.registrationFresh("routing-a", "routing-a", 0, NOW, true));
    }

    @Test public void clockRollbackAndMissingTokenCannotClaimHealthyRegistration() {
        assertFalse(NivraNativePushRegistration.registrationFresh("routing-a", "routing-a", NOW + 1000, NOW, true));
        assertFalse(NivraNativePushRegistration.registrationFresh("", "", NOW - 1000, NOW, true));
        assertFalse(NivraNativePushRegistration.registrationFresh(null, "routing-a", NOW - 1000, NOW, true));
    }

    @Test public void repairsAfterBootAndPackageUpgradeOnlyAfterUserStorageIsAvailable() {
        assertTrue(NivraPushRestoreReceiver.shouldRestore("android.intent.action.BOOT_COMPLETED"));
        assertTrue(NivraPushRestoreReceiver.shouldRestore("android.intent.action.MY_PACKAGE_REPLACED"));
        assertFalse(NivraPushRestoreReceiver.shouldRestore("android.intent.action.LOCKED_BOOT_COMPLETED"));
        assertFalse(NivraPushRestoreReceiver.shouldRestore("android.intent.action.PACKAGE_REPLACED"));
        assertFalse(NivraPushRestoreReceiver.shouldRestore(null));
    }

    @Test public void missingRenewalRouteCanUseAnotherVerifiedNodeButRevokedCredentialsCannot() {
        assertEquals(NivraPushRegistrationWorker.Renewal.ALTERNATE, NivraPushRegistrationWorker.rejected(404));
        assertEquals(NivraPushRegistrationWorker.Renewal.ALTERNATE, NivraPushRegistrationWorker.rejected(503));
        assertEquals(NivraPushRegistrationWorker.Renewal.COMPLETE, NivraPushRegistrationWorker.rejected(401));
        assertEquals(NivraPushRegistrationWorker.Renewal.COMPLETE, NivraPushRegistrationWorker.rejected(403));
        assertEquals(NivraPushRegistrationWorker.Renewal.RETRY_LATER, NivraPushRegistrationWorker.rejected(429));
    }

    @Test public void onlyAcknowledgedRegistrationWithAnAvailableProviderFinishesRenewal() {
        assertEquals(NivraPushRegistrationWorker.Renewal.COMPLETE, NivraPushRegistrationWorker.acknowledgement(true, true));
        assertEquals(NivraPushRegistrationWorker.Renewal.PROVIDER_UNAVAILABLE, NivraPushRegistrationWorker.acknowledgement(true, false));
        assertEquals(NivraPushRegistrationWorker.Renewal.ALTERNATE, NivraPushRegistrationWorker.acknowledgement(null, true));
        assertEquals(NivraPushRegistrationWorker.Renewal.ALTERNATE, NivraPushRegistrationWorker.acknowledgement(true, "true"));
    }

    @Test public void sleepingOrFcmDisabledNodeCanRecoverInTheSamePass() {
        for (NivraPushRegistrationWorker.Renewal failure : Arrays.asList(
                NivraPushRegistrationWorker.rejected(408), NivraPushRegistrationWorker.rejected(503),
                NivraPushRegistrationWorker.rejected(302), NivraPushRegistrationWorker.acknowledgement(true, false))) {
            List<String> attempts = new ArrayList<>();
            assertFalse(NivraPushRegistrationWorker.needsRetry(NivraApiFailover.PRIMARY, 0, (origin, timeout) -> {
                attempts.add(origin);
                return attempts.size() == 1 ? failure : NivraPushRegistrationWorker.acknowledgement(true, true);
            }));
            assertEquals(Arrays.asList(NivraApiFailover.PRIMARY, NivraApiFailover.BACKUP), attempts);
        }
    }

    @Test public void bothOfflineNodesKeepTheRenewalPendingUntilTheProviderRecovers() {
        for (int run = 0; run < 10; run++) {
            assertTrue(NivraPushRegistrationWorker.needsRetry(NivraApiFailover.BACKUP, run,
                (origin, timeout) -> NivraPushRegistrationWorker.rejected(504)));
        }
        assertFalse(NivraPushRegistrationWorker.needsRetry(NivraApiFailover.BACKUP, 10,
            (origin, timeout) -> NivraPushRegistrationWorker.acknowledgement(true, true)));
    }

    @Test public void deniedCredentialsAndThrottlingNeverTryAnotherNode() {
        for (int status : new int[] { 401, 403, 425, 429 }) {
            List<String> attempts = new ArrayList<>();
            boolean retry = NivraPushRegistrationWorker.needsRetry(NivraApiFailover.BACKUP, 0, (origin, timeout) -> {
                attempts.add(origin);
                return NivraPushRegistrationWorker.rejected(status);
            });
            assertEquals(Arrays.asList(NivraApiFailover.BACKUP), attempts);
            assertEquals(status == 425 || status == 429, retry);
        }
        assertFalse(NivraPushRegistrationWorker.needsRetry("https://untrusted.test", 0, (origin, timeout) -> {
            throw new AssertionError("Untrusted registry must not dispatch a request");
        }));
    }

    @Test public void aColdFirstServerDoesNotStarveTheStandbyOrSlowNetworkRetries() {
        for (String saved : Arrays.asList(NivraApiFailover.PRIMARY, NivraApiFailover.BACKUP)) {
            for (int run : Arrays.asList(0, 1, 5)) {
                List<Integer> timeouts = new ArrayList<>();
                assertFalse(NivraPushRegistrationWorker.needsRetry(saved, run, (origin, timeout) -> {
                    timeouts.add(timeout);
                    return saved.equals(origin) ? NivraPushRegistrationWorker.Renewal.ALTERNATE :
                        NivraPushRegistrationWorker.Renewal.COMPLETE;
                }));
                assertEquals(Arrays.asList(run == 0 ? 8_000 : 45_000, 45_000), timeouts);
            }
        }
    }
}
