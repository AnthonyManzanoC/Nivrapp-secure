package com.nivra.app;

import org.junit.Test;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.TimeUnit;
import static org.junit.Assert.*;

public class NativePushMaintenancePolicyTest {
    private static final long NOW = TimeUnit.DAYS.toMillis(20);

    @Test public void freshConfirmedTokenDoesNotRestartTheRegistrationQueue() {
        assertTrue(NivraNativePushRegistration.registrationFresh("routing-a", "routing-a", NOW - 1000, NOW, true));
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
            assertFalse(NivraPushRegistrationWorker.needsRetry(NivraApiFailover.PRIMARY, origin -> {
                attempts.add(origin);
                return attempts.size() == 1 ? failure : NivraPushRegistrationWorker.acknowledgement(true, true);
            }));
            assertEquals(Arrays.asList(NivraApiFailover.PRIMARY, NivraApiFailover.BACKUP), attempts);
        }
    }

    @Test public void bothOfflineNodesKeepTheRenewalPendingUntilTheProviderRecovers() {
        for (int run = 0; run < 10; run++) {
            assertTrue(NivraPushRegistrationWorker.needsRetry(NivraApiFailover.BACKUP,
                origin -> NivraPushRegistrationWorker.rejected(504)));
        }
        assertFalse(NivraPushRegistrationWorker.needsRetry(NivraApiFailover.BACKUP,
            origin -> NivraPushRegistrationWorker.acknowledgement(true, true)));
    }

    @Test public void deniedCredentialsAndThrottlingNeverTryAnotherNode() {
        for (int status : new int[] { 401, 403, 425, 429 }) {
            List<String> attempts = new ArrayList<>();
            boolean retry = NivraPushRegistrationWorker.needsRetry(NivraApiFailover.BACKUP, origin -> {
                attempts.add(origin);
                return NivraPushRegistrationWorker.rejected(status);
            });
            assertEquals(Arrays.asList(NivraApiFailover.BACKUP), attempts);
            assertEquals(status == 425 || status == 429, retry);
        }
        assertFalse(NivraPushRegistrationWorker.needsRetry("https://untrusted.test", origin -> {
            throw new AssertionError("Untrusted registry must not dispatch a request");
        }));
    }
}
