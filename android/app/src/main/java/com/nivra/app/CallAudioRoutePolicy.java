package com.nivra.app;

import android.media.AudioManager;
import java.util.List;
import java.util.Set;

/** Pure route preference; a user's still-connected choice always wins. */
final class CallAudioRoutePolicy {
    /** A separate instance belongs to each focus request, including a rejoin of the same call. */
    static final class Interruption {
        private boolean paused;

        boolean paused() { return paused; }

        boolean shouldRestore(int change) {
            boolean restore = paused && change == AudioManager.AUDIOFOCUS_GAIN;
            if (change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) paused = true;
            else if (change == AudioManager.AUDIOFOCUS_GAIN || change == AudioManager.AUDIOFOCUS_LOSS) paused = false;
            return restore;
        }
    }

    static final class Route {
        final String id;
        final String kind;
        final String label;
        Route(String id, String kind, String label) { this.id = id; this.kind = kind; this.label = label; }
    }

    static boolean includes(List<Route> routes, String routeId) {
        for (Route route : routes) if (route.id.equals(routeId)) return true;
        return false;
    }

    static String choose(List<Route> routes, boolean video, String userChoice, Set<String> unavailable) {
        if (includes(routes, userChoice) && !unavailable.contains(userChoice)) return userChoice;
        String[] order = video ? new String[] { "wired", "usb", "bluetooth", "speaker", "earpiece" }
            : new String[] { "wired", "usb", "bluetooth", "earpiece", "speaker" };
        for (String kind : order) {
            for (Route route : routes) if (kind.equals(route.kind) && !unavailable.contains(route.id)) return route.id;
        }
        return "";
    }
}
