package com.nivra.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;

/** Keeps an explicitly started, live WebRTC call eligible for Android background audio. */
public final class NivraOngoingCallService extends Service {
    private static final String CHANNEL_ID = "nivra_active_call";
    private static final int NOTIFICATION_ID = 48102;
    private static final Requests requests = new Requests();
    private static volatile String runningCallId = "";
    private static volatile boolean runningVideo;
    private PowerManager.WakeLock wakeLock;
    private Request owner;

    static final class Request {
        final String callId, userId, deviceId;
        Request(String callId, String userId, String deviceId) {
            this.callId = callId;
            this.userId = userId;
            this.deviceId = deviceId;
        }
    }

    /** Keep the call and its account together while the bridge and FCM race to start/stop it. */
    static final class Requests {
        private Request current;

        synchronized void start(Request next, Runnable launch) {
            // Android may deny a video upgrade as the app moves to the background.
            // In that case the original audio service must still be stoppable.
            launch.run();
            current = next;
        }

        synchronized Request current() { return current; }

        synchronized void stop(String callId, Runnable stopService) {
            if (!callId.isEmpty() && (current == null || !callId.equals(current.callId))) return;
            stopService.run();
            current = null;
        }

        synchronized void stopScope(String userId, String deviceId, String callId, Runnable stopService) {
            if (current != null && NivraPushScopePolicy.matches(current.userId, current.deviceId, userId, deviceId))
                stop(callId, stopService);
        }

        synchronized void destroyed(Request owner) {
            if (current == owner) current = null;
        }
    }

    public static boolean isActive(String callId, boolean video) {
        Request request = requests.current();
        return request != null && !callId.isEmpty() && callId.equals(request.callId) && callId.equals(runningCallId) && video == runningVideo;
    }

    public static boolean hasActiveCall() { return requests.current() != null || !runningCallId.isEmpty(); }

    public static void start(Context context, String callId, boolean video) {
        Intent intent = new Intent(context, NivraOngoingCallService.class)
            .putExtra("callId", callId)
            .putExtra("video", video);
        synchronized (NivraNativePushRegistration.class) {
            org.json.JSONObject account = NivraNativePushRegistration.read(context);
            Request next = new Request(callId, account == null ? "" : account.optString("userId"),
                account == null ? "" : account.optString("deviceId"));
            requests.start(next, () -> ContextCompat.startForegroundService(context, intent));
        }
    }

    public static void stop(Context context, String callId) {
        // A late cleanup from a previous call must not stop its replacement.
        requests.stop(callId, () -> context.stopService(new Intent(context, NivraOngoingCallService.class)));
    }

    static void stopScope(Context context, String userId, String deviceId) {
        stopScopeCall(context, userId, deviceId, "");
    }

    static void stopScopeCall(Context context, String userId, String deviceId, String callId) {
        requests.stopScope(userId, deviceId, callId, () -> context.stopService(new Intent(context, NivraOngoingCallService.class)));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String callId = intent == null ? "" : intent.getStringExtra("callId");
        Request request = requests.current();
        if (request == null || callId == null || callId.isEmpty() || !callId.equals(request.callId)) {
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        owner = request;
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        boolean video = intent.getBooleanExtra("video", false)
            && ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED;
        int types = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            types |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
            if (video) {
                types |= ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA;
            }
        }
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(owner.callId, owner.userId, owner.deviceId), types);
            runningCallId = callId;
            runningVideo = video;
            if (wakeLock == null) {
                PowerManager power = getSystemService(PowerManager.class);
                if (power != null) {
                    wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Nivra:active-call");
                    wakeLock.setReferenceCounted(false);
                    wakeLock.acquire();
                }
            }
        } catch (RuntimeException ignored) {
            // Permission or foreground eligibility can change between the bridge call and startup.
            stopSelf(startId);
        }
        // A killed call process must never be restarted with a stale microphone notification.
        return START_NOT_STICKY;
    }

    private Notification notification(String requestedCallId, String requestedUserId, String requestedDeviceId) {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && manager != null) {
            NotificationChannel channel = new NotificationChannel(CHANNEL_ID, getString(R.string.active_call_channel), NotificationManager.IMPORTANCE_LOW);
            channel.setSound(null, null);
            channel.enableVibration(false);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
            manager.createNotificationChannel(channel);
        }
        Intent open = openCallIntent(this, requestedCallId, requestedUserId, requestedDeviceId);
        PendingIntent content = open == null ? null : PendingIntent.getActivity(this, NOTIFICATION_ID, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.sym_action_call)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(getString(R.string.active_call_notification))
            .setContentIntent(content)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .build();
    }

    static Intent openCallIntent(Context context, String callId, String userId, String deviceId) {
        Intent open = new Intent(context, MainActivity.class)
            .setAction(NivraNativePlugin.ACTION_CALL_OPEN)
            .setData(android.net.Uri.parse("nivra://active-call/" + android.net.Uri.encode(NivraPushScopePolicy.notificationTag(userId, deviceId)) + "/" + android.net.Uri.encode(callId)))
            .putExtra("callId", callId)
            .putExtra("recipientUserId", userId)
            .putExtra("recipientDeviceId", deviceId)
            // A live call outlasts the incoming ring. Use a separate command
            // and capability so its tap cannot inherit the 75-second expiry.
            .putExtra("type", "ongoing-call")
            .putExtra("action", "open-ongoing-call")
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        // Keep the mandatory foreground notification even if the account's
        // secure registry is briefly unavailable, without exposing an unsigned action.
        return NivraNativePushRegistration.signCallIntent(context, open) ? open : null;
    }

    @Override
    public void onDestroy() {
        requests.destroyed(owner);
        runningCallId = "";
        runningVideo = false;
        if (wakeLock != null && wakeLock.isHeld()) {
            wakeLock.release();
        }
        wakeLock = null;
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
