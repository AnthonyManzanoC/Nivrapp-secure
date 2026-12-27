package com.nivra.app;

import android.app.Activity;
import android.app.ActivityManager;
import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.Manifest;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.database.Cursor;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.RingtoneManager;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Parcelable;
import android.os.PowerManager;
import android.os.SystemClock;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.provider.ContactsContract;
import android.provider.Settings;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.util.Base64;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.graphics.Color;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import android.webkit.MimeTypeMap;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginHandle;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.getcapacitor.community.database.sqlite.CapacitorSQLitePlugin;
import com.getcapacitor.community.database.sqlite.NotificationCenter;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.BooleanSupplier;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.SecureRandom;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import org.json.JSONArray;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

@CapacitorPlugin(
    name = "NivraNative",
    permissions = {
        @Permission(strings = { Manifest.permission.READ_CONTACTS }, alias = NivraNativePlugin.CONTACTS),
        @Permission(strings = { Manifest.permission.BLUETOOTH_CONNECT }, alias = "callBluetooth")
    }
)
public class NivraNativePlugin extends Plugin {
    static final String CONTACTS = "contacts";
    static final String CHANNEL_CALLS = "nivra_calls_urgent";
    static final String ACTION_CALL_OPEN = "com.nivra.app.CALL_OPEN";
    static final String ACTION_CALL_ANSWER = "com.nivra.app.CALL_ANSWER";
    static final String ACTION_CALL_REJECT = "com.nivra.app.CALL_REJECT";
    static final String ACTION_CALL_DISMISS = "com.nivra.app.CALL_DISMISS";
    private static final String KEYSTORE_PROVIDER = "AndroidKeyStore";
    private static final String SECURE_VAULT_PREFS = "nivra_secure_vault";
    private static final int GCM_TAG_LENGTH_BITS = 128;
    private static final Object SECURE_SECRET_LOCK = new Object();
    private static final int MAX_DEVICE_CONTACTS = 5000;
    private static final String EVENT_FOREGROUND_PUSH = "nativeForegroundPush";
    private static final String EVENT_PUSH_MESSAGES_DELETED = "nativePushMessagesDeleted";
    private static volatile WeakReference<NivraNativePlugin> activePlugin = new WeakReference<>(null);
    private static final List<JSObject> pendingCallActions = new ArrayList<>();
    private static final List<JSObject> pendingShareIntents = new ArrayList<>();
    private static final Set<String> knownSharedUris = new HashSet<>();
    private final Map<String, SaveSession> saveSessions = new HashMap<>();
    private final ExecutorService contactsExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService historyExecutor = Executors.newSingleThreadExecutor();
    private AudioManager audioManager;
    private NivraCallAudio callAudio;
    private AudioFocusRequest audioFocusRequest;
    private SensorManager sensorManager;
    private Sensor proximitySensor;
    private Sensor accelerometerSensor;
    private boolean raiseListenEnabled;
    private volatile boolean activityResumed;
    private NativeAppUpdateManager appUpdateManager;

    public static boolean isActivityVisible() {
        NivraNativePlugin plugin = activePlugin.get();
        return plugin != null && plugin.activityResumed;
    }

    static boolean deliverForegroundPush(Context context, Map<String, String> data) {
        JSObject payload = new JSObject();
        for (Map.Entry<String, String> entry : data.entrySet()) payload.put(entry.getKey(), entry.getValue());
        return publishForegroundPush(context, EVENT_FOREGROUND_PUSH, new JSObject().put("data", payload));
    }

    static void publishPushMessagesDeleted(Context context) {
        publishForegroundPush(context, EVENT_PUSH_MESSAGES_DELETED, new JSObject());
    }

    private static boolean publishForegroundPush(Context context, String event, JSObject payload) {
        NivraNativePlugin plugin = activePlugin.get();
        if (plugin == null || !plugin.activityResumed) return false;
        Activity activity = plugin.getActivity();
        if (!(activity instanceof MainActivity)) return false;
        PowerManager power = context.getSystemService(PowerManager.class);
        KeyguardManager keyguard = context.getSystemService(KeyguardManager.class);
        try {
            synchronized (plugin) {
                if (activePlugin.get() != plugin || !NivraPushDisplayPolicy.canUseForeground(
                    plugin.activityResumed, ((MainActivity) activity).isNivraWindowFocused(),
                    power != null && power.isInteractive(), keyguard == null || keyguard.isKeyguardLocked(),
                    plugin.hasListeners(event))) return false;
                // Background deliveries belong to Android. Never replay them when the WebView binds later.
                plugin.notifyListeners(event, payload);
                return true;
            }
        } catch (RuntimeException unavailable) {
            // A WebView being replaced during delivery cannot own this alert.
            return false;
        }
    }
    private boolean raiseTalkEnabled;
    private boolean phoneNear;
    private boolean liftedRecently = true;
    private long lastLiftAt;
    private long lastRaiseEventAt;
    private final SensorEventListener raiseSensorListener = new SensorEventListener() {
        @Override
        public void onSensorChanged(SensorEvent event) {
            if (event.sensor.getType() == Sensor.TYPE_ACCELEROMETER) {
                float z = event.values.length > 2 ? event.values[2] : 0;
                float y = event.values.length > 1 ? event.values[1] : 0;
                liftedRecently = Math.abs(z) > 6.5f || Math.abs(y) > 5.5f;
                if (liftedRecently) {
                    lastLiftAt = SystemClock.elapsedRealtime();
                }
                return;
            }
            if (event.sensor.getType() != Sensor.TYPE_PROXIMITY) {
                return;
            }
            float max = proximitySensor == null ? 5f : proximitySensor.getMaximumRange();
            boolean near = event.values.length > 0 && event.values[0] < Math.max(1f, max * 0.25f);
            if (near == phoneNear) {
                return;
            }
            phoneNear = near;
            if (near) {
                emitRaiseGesture();
            }
        }

        @Override
        public void onAccuracyChanged(Sensor sensor, int accuracy) {
        }
    };

    @Override
    public void load() {
        activePlugin = new WeakReference<>(this);
        callAudio = new NivraCallAudio(getContext(), state -> notifyListeners("nativeCallAudioRoutes", state));
        appUpdateManager = new NativeAppUpdateManager(getActivity(), getContext(), state -> {
            JSObject event = new JSObject();
            java.util.Iterator<String> keys = state.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                event.put(key, state.opt(key));
            }
            notifyListeners("nativeAppUpdateState", event, true);
        });
        flushPendingCallActions();
        flushPendingShareIntents();
    }

    @Override
    @PluginMethod(returnType = PluginMethod.RETURN_NONE)
    public void addListener(PluginCall call) {
        synchronized (this) {
            super.addListener(call);
        }
        if ("nativeCallAction".equals(call.getString("eventName"))) flushPendingCallActions();
        if ("nativePushIntent".equals(call.getString("eventName"))) {
            // Revalidate a cold-start action at listener registration, after any late terminal FCM.
            org.json.JSONObject pending;
            try { pending = NivraNativePushRegistration.pendingIntent(getContext()); }
            catch (IllegalStateException unavailable) { return; } // Keep the encrypted route for recovery.
            if (pending != null && !pending.optString("callId").isEmpty() && NivraCallPushPolicy.isRingingType(pending.optString("type", null))) {
                notifyListeners("nativePushIntent", new JSObject().put("data", pending), false);
            }
        }
    }

    @Override
    @PluginMethod(returnType = PluginMethod.RETURN_NONE)
    public synchronized void removeListener(PluginCall call) {
        super.removeListener(call);
    }

    @Override
    @PluginMethod(returnType = PluginMethod.RETURN_PROMISE)
    public synchronized void removeAllListeners(PluginCall call) {
        super.removeAllListeners(call);
    }

    @Override
    public synchronized void removeAllListeners() {
        super.removeAllListeners();
    }

    @Override
    protected void handleOnResume() {
        activityResumed = true;
        super.handleOnResume();
    }

    @Override
    protected void handleOnPause() {
        activityResumed = false;
        super.handleOnPause();
    }

    @Override
    protected void handleOnStop() {
        activityResumed = false;
        super.handleOnStop();
    }

    @Override
    protected void handleOnDestroy() {
        activityResumed = false;
        if (appUpdateManager != null) appUpdateManager.destroy();
        if (callAudio != null) callAudio.release();
        historyExecutor.shutdown();
        super.handleOnDestroy();
    }

    @PluginMethod
    public void syncPushRegistration(PluginCall call) {
        try {
            NivraNativePushRegistration.sync(getContext(), call.getData());
            JSObject result = new JSObject();
            result.put("registered", true);
            call.resolve(result);
        } catch (Exception error) { call.reject("No se pudo mantener el registro de avisos.", error); }
    }

    @PluginMethod
    public void clearPushRegistration(PluginCall call) {
        try {
            String user = call.getString("userId", ""), device = call.getString("deviceId", "");
            if (user.isEmpty() && device.isEmpty()) NivraNativePushRegistration.clear(getContext());
            else NivraNativePushRegistration.clear(getContext(), user, device);
            call.resolve();
        } catch (Exception error) { call.reject("No se pudo retirar el registro de avisos.", error); }
    }

    @PluginMethod
    public void syncPushRegistrations(PluginCall call) {
        try {
            NivraNativePushRegistration.syncAll(getContext(), call.getData());
            JSObject result = new JSObject(); result.put("registered", true); call.resolve(result);
        } catch (Exception error) { call.reject("No se pudieron mantener los registros de avisos.", error); }
    }

    @PluginMethod
    public void getPendingPushAccountWipes(PluginCall call) {
        try { JSObject result = new JSObject(); result.put("scopes", NivraNativePushRegistration.pendingWipes(getContext())); call.resolve(result); }
        catch (Exception error) { call.reject("No se pudieron consultar las cuentas pendientes de limpieza.", error); }
    }

    @PluginMethod
    public void acknowledgePushAccountWipe(PluginCall call) {
        try { NivraNativePushRegistration.acknowledgeWipe(getContext(), call.getString("userId", ""), call.getString("deviceId", "")); call.resolve(); }
        catch (Exception error) { call.reject("No se pudo confirmar la limpieza de la cuenta.", error); }
    }

    @PluginMethod
    public void getPendingPushIntent(PluginCall call) {
        try { JSObject result = new JSObject(); result.put("data", NivraNativePushRegistration.pendingIntent(getContext())); call.resolve(result); }
        catch (Exception error) { call.reject("No se pudo consultar el aviso abierto.", error); }
    }

    @PluginMethod
    public void clearPendingPushIntent(PluginCall call) {
        try { NivraNativePushRegistration.clearPendingIntent(getContext(), call.getString("intentId", "")); call.resolve(); }
        catch (Exception error) { call.reject("No se pudo confirmar el aviso abierto.", error); }
    }

    @PluginMethod
    public void getAppUpdateState(PluginCall call) {
        JSObject result = new JSObject();
        org.json.JSONObject state = appUpdateManager.readState();
        java.util.Iterator<String> keys = state.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            result.put(key, state.opt(key));
        }
        call.resolve(result);
    }

    @PluginMethod public void fetchAppUpdateFeed(PluginCall call) { appUpdateManager.fetchFeed(call); }
    @PluginMethod public void downloadAppUpdate(PluginCall call) { appUpdateManager.startDownload(call.getData(), call); }
    @PluginMethod public void installAppUpdate(PluginCall call) { appUpdateManager.install(call); }
    @PluginMethod public void cancelAppUpdate(PluginCall call) { appUpdateManager.cancel(call); }
    @PluginMethod
    public void setAppUpdateAllowed(PluginCall call) {
        appUpdateManager.setAllowed(call.getBoolean("allowed", false));
        call.resolve();
    }

    @PluginMethod
    public void openNotificationSettings(PluginCall call) {
        String section = call.getString("section", "app");
        Intent intent;
        if ("full-screen".equals(section) && Build.VERSION.SDK_INT >= 34) {
            intent = new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT)
                .setData(Uri.parse("package:" + getContext().getPackageName()));
        } else if ("calls".equals(section) && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            intent = new Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName())
                .putExtra(Settings.EXTRA_CHANNEL_ID, CHANNEL_CALLS);
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
        } else {
            intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                .setData(Uri.parse("package:" + getContext().getPackageName()));
        }
        try {
            Activity activity = getActivity();
            if (activity != null) activity.startActivity(intent);
            else getContext().startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            call.resolve();
        } catch (Exception error) { call.reject("No se pudieron abrir los ajustes de avisos.", error); }
    }

    @PluginMethod
    public void setActiveCall(PluginCall call) {
        boolean active = call.getBoolean("active", false);
        boolean video = call.getBoolean("video", false);
        String callId = call.getString("callId", "").trim();
        JSObject result = new JSObject();
        result.put("active", false);
        if (!active) {
            NivraOngoingCallService.stop(getContext(), callId);
            call.resolve(result);
            return;
        }
        if (callId.isEmpty()) {
            call.resolve(result);
            return;
        }
        if (NivraOngoingCallService.isActive(callId, video)) {
            result.put("active", true);
            call.resolve(result);
            return;
        }
        // Android's while-in-use permissions require starting microphone/camera
        // service types after media permission is granted and while the app is visible.
        if (!activityResumed || getContext().checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            call.resolve(result);
            return;
        }
        try {
            NivraOngoingCallService.start(getContext(), callId, video);
            result.put("active", true);
        } catch (RuntimeException ignored) {
            // Calls in the foreground remain usable when Android denies a background service.
        }
        call.resolve(result);
    }

    @PluginMethod
    public void setNavigationBar(PluginCall call) {
        String color = call.getString("color", "#070b0d");
        if (!color.matches("^#[0-9a-fA-F]{6}$")) { call.reject("Invalid navigation bar color"); return; }
        Activity activity = getActivity();
        if (activity == null) { call.resolve(); return; }
        boolean darkIcons = call.getBoolean("darkIcons", false);
        activity.runOnUiThread(() -> {
            Window window = activity.getWindow();
            int surface = Color.parseColor(color);
            window.setNavigationBarColor(surface);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM
                && getBridge().getWebView().getParent() instanceof View container) {
                // Older WebViews are inset by Capacitor. Paint the exposed parent
                // behind transparent bars and side cutouts with the same surface.
                container.setBackgroundColor(surface);
            }
            if (Build.VERSION.SDK_INT >= 29) window.setNavigationBarContrastEnforced(true);
            var controller = WindowCompat.getInsetsController(window, window.getDecorView());
            controller.setAppearanceLightNavigationBars(darkIcons);
            controller.show(WindowInsetsCompat.Type.navigationBars());
            call.resolve();
        });
    }

    @PluginMethod
    public void setSecureScreen(PluginCall call) {
        boolean enabled = call.getBoolean("enabled", false);
        Activity activity = getActivity();
        if (activity == null) {
            JSObject result = new JSObject();
            result.put("enabled", false);
            call.resolve(result);
            return;
        }
        activity.runOnUiThread(() -> {
            Window window = activity.getWindow();
            if (activity instanceof MainActivity) {
                ((MainActivity) activity).setScreenCaptureAllowed(!enabled);
            } else if (enabled) {
                window.addFlags(WindowManager.LayoutParams.FLAG_SECURE);
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
            }
            JSObject result = new JSObject();
            result.put("enabled", enabled);
            call.resolve(result);
        });
    }

    @PluginMethod
    public void setAudioFocus(PluginCall call) {
        boolean active = call.getBoolean("active", false);
        String mode = call.getString("mode", "playback");
        audioManager = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
        if (audioManager == null) {
            JSObject result = new JSObject();
            result.put("active", false);
            call.resolve(result);
            return;
        }
        if (active) {
            requestAudioFocus(mode);
        } else {
            abandonAudioFocus();
        }
        JSObject result = new JSObject();
        result.put("active", active);
        call.resolve(result);
    }

    static void releaseEndedCallAudio(String callId) {
        NivraNativePlugin owner = activePlugin.get();
        if (owner == null) return;
        new android.os.Handler(android.os.Looper.getMainLooper()).post(() -> {
            if (activePlugin.get() == owner && owner.callAudio != null) owner.callAudio.releaseIfCurrent(callId);
        });
    }

    @PluginMethod
    public void configureCallAudio(PluginCall call) {
        new android.os.Handler(android.os.Looper.getMainLooper()).post(() -> {
            try {
                call.resolve(callAudio.configure(call.getString("callId", ""), call.getBoolean("active", false), call.getBoolean("video", false)));
            } catch (RuntimeException failure) {
                call.reject("No se pudo preparar la salida de audio de la llamada.", "CALL_AUDIO_UNAVAILABLE");
            }
        });
    }

    @PluginMethod
    public void getCallAudioRoutes(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && call.getBoolean("requestPermission", false)
            && getPermissionState("callBluetooth") != PermissionState.GRANTED) {
            requestPermissionForAlias("callBluetooth", call, "callBluetoothPermissionResult");
            return;
        }
        resolveCallAudioRoutes(call);
    }

    @PermissionCallback
    private void callBluetoothPermissionResult(PluginCall call) { resolveCallAudioRoutes(call); }

    private void resolveCallAudioRoutes(PluginCall call) {
        new android.os.Handler(android.os.Looper.getMainLooper()).post(() -> {
            try { call.resolve(callAudio.refresh()); }
            catch (RuntimeException failure) { call.reject("No se pudieron consultar las salidas de audio.", "CALL_AUDIO_UNAVAILABLE"); }
        });
    }

    @PluginMethod
    public void selectCallAudioRoute(PluginCall call) {
        new android.os.Handler(android.os.Looper.getMainLooper()).post(() -> {
            try { call.resolve(callAudio.select(call.getString("callId", ""), call.getString("routeId", ""))); }
            catch (RuntimeException failure) { call.reject("No se pudo usar la salida de audio elegida.", "CALL_AUDIO_ROUTE_REJECTED"); }
        });
    }

    @PluginMethod
    public void configureRaiseGestures(PluginCall call) {
        raiseListenEnabled = call.getBoolean("listen", false);
        raiseTalkEnabled = call.getBoolean("talk", false);
        boolean enabled = raiseListenEnabled || raiseTalkEnabled;
        configureRaiseSensors(enabled);
        JSObject result = new JSObject();
        result.put("enabled", enabled);
        result.put("hasProximitySensor", proximitySensor != null);
        result.put("hasAccelerometer", accelerometerSensor != null);
        call.resolve(result);
    }

    @PluginMethod
    public void isIgnoringBatteryOptimizations(PluginCall call) {
        JSObject result = new JSObject();
        result.put("ignoring", isIgnoringBatteryOptimizations(getContext()));
        result.put("supported", Build.VERSION.SDK_INT >= Build.VERSION_CODES.M);
        call.resolve(result);
    }

    @PluginMethod
    public void requestIgnoreBatteryOptimizations(PluginCall call) {
        JSObject result = new JSObject();
        boolean supported = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M;
        boolean ignoring = isIgnoringBatteryOptimizations(getContext());
        result.put("supported", supported);
        result.put("ignoring", ignoring);
        result.put("requested", false);
        if (!supported || ignoring) {
            call.resolve(result);
            return;
        }

        try {
            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            intent.setData(Uri.parse("package:" + getContext().getPackageName()));
            startBatterySettingsIntent(intent);
            result.put("requested", true);
            call.resolve(result);
        } catch (Exception firstError) {
            try {
                Intent fallback = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                startBatterySettingsIntent(fallback);
                result.put("requested", true);
                call.resolve(result);
            } catch (Exception secondError) {
                call.resolve(result);
            }
        }
    }

    @PluginMethod
    public void diagnostics(PluginCall call) {
        JSObject result = new JSObject();
        result.put("platform", "android");
        result.put("packageName", getContext().getPackageName());
        result.put("osVersion", Build.VERSION.RELEASE);
        result.put("sdkInt", Build.VERSION.SDK_INT);
        result.put("manufacturer", Build.MANUFACTURER);
        result.put("model", Build.MODEL);
        NivraNativePushRegistration.diagnostics(getContext(), result);
        NotificationManager notificationManager = getContext().getSystemService(NotificationManager.class);
        result.put("notificationsEnabled", readNotificationCapability(
            () -> NotificationManagerCompat.from(getContext()).areNotificationsEnabled()));
        result.put("fullScreenIntentAllowed", Build.VERSION.SDK_INT < 34 ||
            (notificationManager != null && readNotificationCapability(notificationManager::canUseFullScreenIntent)));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && notificationManager != null) {
            try {
                NotificationChannel messages = notificationManager.getNotificationChannel("nivra_messages");
                result.put("messageChannelEnabled", messages == null || messages.getImportance() != NotificationManager.IMPORTANCE_NONE);
                NotificationChannel channel = notificationManager.getNotificationChannel(CHANNEL_CALLS);
                result.put("incomingCallChannelEnabled", channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE);
                result.put("incomingCallChannelAudible", channel == null || channel.getSound() != null);
            } catch (RuntimeException ignored) {
                // Channel information can be unavailable while Android updates the package.
            }
        }
        try {
            PackageInfo info = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            result.put("appVersion", info.versionName);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                result.put("appBuild", String.valueOf(info.getLongVersionCode()));
            } else {
                result.put("appBuild", String.valueOf(info.versionCode));
            }
        } catch (Exception ignored) {
            result.put("appVersion", "");
            result.put("appBuild", "");
        }
        putSigningDiagnostics(result);
        ActivityManager manager = (ActivityManager) getContext().getSystemService(Context.ACTIVITY_SERVICE);
        if (manager != null) {
            ActivityManager.MemoryInfo memoryInfo = new ActivityManager.MemoryInfo();
            manager.getMemoryInfo(memoryInfo);
            result.put("memoryClassMb", manager.getMemoryClass());
            result.put("availableMemoryMb", memoryInfo.availMem / 1024 / 1024);
            result.put("lowMemory", memoryInfo.lowMemory);
        }
        PowerManager powerManager = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
        if (powerManager != null) {
            result.put("powerSaveMode", Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP && powerManager.isPowerSaveMode());
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                result.put("thermalStatus", powerManager.getCurrentThermalStatus());
            } else {
                result.put("thermalStatus", 0);
            }
        }
        call.resolve(result);
    }

    static boolean readNotificationCapability(BooleanSupplier query) {
        try {
            return query.getAsBoolean();
        } catch (RuntimeException ignored) {
            // A denied or temporarily unavailable diagnostic must not stop the Capacitor process.
            return false;
        }
    }

    @PluginMethod
    public void inspectLocalHistoryStorage(PluginCall call) {
        File database = getContext().getDatabasePath("nivra_local_vaultSQLite.db");
        boolean exists = database.isFile();
        String format = "missing";
        if (exists) {
            try (InputStream input = new FileInputStream(database)) {
                byte[] header = new byte[16];
                int count = 0;
                while (count < header.length) {
                    int read = input.read(header, count, header.length - count);
                    if (read < 0) break;
                    count += read;
                }
                format = localHistoryHeaderFormat(header, count);
            } catch (Exception ignored) { format = "unavailable"; }
        }
        JSObject result = new JSObject();
        result.put("databaseExists", exists);
        result.put("databaseFormat", format);
        result.put("migrationPending", LegacyHistoryMigration.pending(database));
        call.resolve(result);
    }

    @PluginMethod
    public void migrateLegacyHistoryStorage(PluginCall call) {
        // Paths and passphrases are deliberately not JS options. The caller
        // closes its SQLite connections before this serialized operation.
        historyExecutor.execute(() -> {
            try {
                synchronized (SECURE_SECRET_LOCK) {
                    LegacyHistoryMigration.migrate(getContext());
                }
                call.resolve();
            } catch (LegacyHistoryMigration.Failure failure) {
                call.reject("No se pudo completar la recuperación segura del historial anterior.", failure.code);
            }
        });
    }

    static String localHistoryHeaderFormat(byte[] header, int count) {
        byte[] sqliteHeader = "SQLite format 3\u0000".getBytes(java.nio.charset.StandardCharsets.US_ASCII);
        if (header == null || count != sqliteHeader.length || header.length < count) return "encrypted-or-unknown";
        for (int index = 0; index < count; index++) {
            if (header[index] != sqliteHeader[index]) return "encrypted-or-unknown";
        }
        return "sqlite";
    }

    @PluginMethod
    public void retryLocalHistoryInitialization(PluginCall call) {
        // CapacitorSQLite keeps implementation=null when Keystore was
        // temporarily unavailable during load(). Retrying JS cannot replace
        // that failed native initialization. The caller only uses this after
        // its specific startup error; load reads the existing encrypted prefs
        // and keys and never clears/replaces the database or its secrets.
        try {
            PluginHandle handle = getBridge().getPlugin("CapacitorSQLite");
            Plugin plugin = handle == null ? null : handle.getInstance();
            if (!(plugin instanceof CapacitorSQLitePlugin)) {
                call.reject("El almacenamiento local todavia no esta disponible.");
                return;
            }
            // Probe native state too: a delayed retry must never reset a
            // healthy plugin or discard its active database connections.
            ((CapacitorSQLitePlugin) plugin).echo(new PluginCall(null, "CapacitorSQLite", "-1", "echo", new JSObject()) {
                @Override public void resolve(JSObject result) {
                    call.resolve();
                }

                @Override public void reject(String message, String code, Exception error, JSObject data) {
                    if (message == null || !message.startsWith("CapacitorSQLitePlugin:")) {
                        call.reject("No se pudo comprobar el almacenamiento local.");
                        return;
                    }
                    try {
                        // The failed load registered SQLite observers before
                        // initializing Keystore. Remove those before retrying.
                        NotificationCenter.defaultCenter().removeAllNotifications();
                        plugin.load();
                        call.resolve();
                    } catch (Exception retryError) {
                        call.reject("No se pudo reiniciar la apertura del historial local.", "NIVRA_SQLITE_REINITIALIZATION_FAILED");
                    }
                }
            });
        } catch (Exception error) {
            call.reject("No se pudo reiniciar la apertura del historial local.", "NIVRA_SQLITE_REINITIALIZATION_FAILED");
        }
    }

    @PluginMethod
    public void getOrCreateSecureSecret(PluginCall call) {
        String name = secureSecretName(call.getString("name", ""));
        if (!isAllowedSecureSecretName(name)) {
            call.reject("Nombre de secreto no permitido.");
            return;
        }

        try {
            synchronized (SECURE_SECRET_LOCK) {
                String secret = readSecureSecret(name);
                boolean created = false;
                if (secret == null || secret.isEmpty()) {
                    if (Boolean.FALSE.equals(call.getBoolean("create", true))) {
                        JSObject result = new JSObject();
                        result.put("name", name);
                        result.put("available", true);
                        result.put("created", false);
                        call.resolve(result);
                        return;
                    }
                    // A missing protector is not a fresh installation when
                    // SQLCipher history still exists. Keep that history and
                    // let its retained SQLCipher secret be validated read-only.
                    if ("local-db".equals(name) && getContext().getDatabasePath("nivra_local_vaultSQLite.db").exists()) {
                        throw new SecureSecretException("NIVRA_SECURE_SECRET_MISSING");
                    }
                    secret = createSecureSecret(name);
                    created = true;
                }
                JSObject result = new JSObject();
                result.put("name", name);
                result.put("secret", secret);
                result.put("created", created);
                call.resolve(result);
            }
        } catch (Exception error) {
            // Native exception messages can contain file paths or provider
            // details. Only stable, allowlisted cause codes cross the bridge.
            call.reject("No se pudo abrir el secreto local seguro.", secureSecretErrorCode(error));
        }
    }

    @PluginMethod
    public void clearSecureSecret(PluginCall call) {
        String name = secureSecretName(call.getString("name", ""));
        try {
            if (name.isEmpty() || "all".equals(name)) {
                clearAllSecureSecrets(getContext());
            } else if (isAllowedSecureSecretName(name)) {
                clearSecureSecretName(name);
            } else {
                call.reject("Nombre de secreto no permitido.");
                return;
            }
            call.resolve();
        } catch (Exception error) {
            call.reject("No se pudo destruir el secreto local seguro.", error);
        }
    }

    @PluginMethod
    public void shareText(PluginCall call) {
        String text = call.getString("text", "");
        if (text.isBlank() || text.length() > 12000) { call.reject("Invalid shared text"); return; }
        getActivity().runOnUiThread(() -> {
            try {
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType("text/plain");
                send.putExtra(Intent.EXTRA_TEXT, text);
                getActivity().startActivity(Intent.createChooser(send, call.getString("title", "Nivra")));
                call.resolve();
            } catch (Exception error) { call.reject("No se pudo abrir el menú para compartir"); }
        });
    }

    @PluginMethod
    public void writeClipboard(PluginCall call) {
        String value = call.getString("value", "");
        String label = call.getString("label", "Nivra");
        ClipboardManager clipboard = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
        if (clipboard != null) {
            clipboard.setPrimaryClip(ClipData.newPlainText(label, value));
        }
        call.resolve();
    }

    @PluginMethod
    public void getDeviceContacts(PluginCall call) {
        boolean requestPermission = call.getBoolean("requestPermission", true);
        if (getPermissionState(CONTACTS) != PermissionState.GRANTED) {
            if (!requestPermission) {
                call.reject("Permiso de contactos no concedido.");
                return;
            }
            requestPermissionForAlias(CONTACTS, call, "deviceContactsPermissionCallback");
            return;
        }
        readDeviceContacts(call);
    }

    @PermissionCallback
    private void deviceContactsPermissionCallback(PluginCall call) {
        if (getPermissionState(CONTACTS) != PermissionState.GRANTED) {
            call.reject("Permiso de contactos no concedido.");
            return;
        }
        readDeviceContacts(call);
    }

    @PluginMethod
    public void saveFileChunkedStart(PluginCall call) {
        try {
            String fileName = sanitizeFileName(call.getString("fileName", "nivra-file.bin"));
            String mimeType = call.getString("mimeType", "application/octet-stream");
            boolean publicSave = call.getBoolean("public", false);
            String mediaKind = call.getString("mediaKind", "document");
            SaveSession session = openSaveSession(fileName, mimeType, publicSave, mediaKind);
            saveSessions.put(session.id, session);
            JSObject result = new JSObject();
            result.put("sessionId", session.id);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("No se pudo preparar el guardado del archivo.", error);
        }
    }

    @PluginMethod
    public void saveFileChunk(PluginCall call) {
        String sessionId = call.getString("sessionId", "");
        SaveSession session = saveSessions.get(sessionId);
        if (session == null) {
            call.reject("Sesion de guardado no encontrada.");
            return;
        }
        try {
            byte[] data = Base64.decode(call.getString("base64", ""), Base64.DEFAULT);
            session.output.write(data);
            call.resolve();
        } catch (Exception error) {
            call.reject("No se pudo escribir el fragmento del archivo.", error);
        }
    }

    @PluginMethod
    public void saveFileChunkedFinish(PluginCall call) {
        String sessionId = call.getString("sessionId", "");
        SaveSession session = saveSessions.remove(sessionId);
        if (session == null) {
            call.reject("Sesion de guardado no encontrada.");
            return;
        }
        try {
            session.output.flush();
            session.output.close();
            finishPublicMedia(session);
            JSObject result = new JSObject();
            result.put("uri", session.uri == null ? "" : session.uri.toString());
            result.put("path", session.path == null ? "" : session.path);
            result.put("public", session.publicSave);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("No se pudo finalizar el archivo.", error);
        }
    }

    @PluginMethod
    public void saveFileChunkedAbort(PluginCall call) {
        String sessionId = call.getString("sessionId", "");
        SaveSession session = saveSessions.remove(sessionId);
        if (session != null) {
            try {
                session.output.close();
            } catch (Exception ignored) {
            }
            deleteSessionTarget(session);
        }
        call.resolve();
    }

    @PluginMethod
    public void showIncomingCall(PluginCall call) {
        synchronized (NivraNativePushRegistration.class) {
            org.json.JSONObject session = NivraNativePushRegistration.read(getContext());
            if (session != null) {
                Map<String, String> data = new HashMap<>();
                data.put("callId", call.getString("callId", ""));
                data.put("callerName", call.getString("callerName", "Nivra"));
                data.put("callerUserId", call.getString("callerUserId", ""));
                data.put("callType", call.getString("callType", "Voice"));
                data.put("conversationId", call.getString("conversationId", ""));
                data.put("expiresAt", call.getString("expiresAt", ""));
                data.put("isGroup", Boolean.toString(call.getBoolean("isGroup", false)));
                data.put("recipientUserId", call.getString("recipientUserId", session.optString("userId")));
                data.put("recipientDeviceId", call.getString("recipientDeviceId", session.optString("deviceId")));
                showIncomingCallNotification(getContext(), data);
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void silenceIncomingCall(PluginCall call) {
        synchronized (NivraNativePushRegistration.class) {
            org.json.JSONObject session = NivraNativePushRegistration.read(getContext());
            if (session != null) {
                String user = call.getString("recipientUserId", session.optString("userId"));
                String device = call.getString("recipientDeviceId", session.optString("deviceId"));
                if (NivraPushScopePolicy.matches(session.optString("userId"), session.optString("deviceId"), user, device)) {
                    silenceIncomingCallNotification(getContext(), call.getString("callId", ""), user, device);
                }
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void clearIncomingCall(PluginCall call) {
        String callId = call.getString("callId", "");
        String userId = call.getString("recipientUserId", ""), deviceId = call.getString("recipientDeviceId", "");
        if (!userId.isEmpty() && !deviceId.isEmpty()) clearIncomingCallNotification(getContext(), callId, userId, deviceId);
        else if (userId.isEmpty() && deviceId.isEmpty()) clearIncomingCallNotification(getContext(), callId);
        call.resolve();
    }

    @PluginMethod
    public void clearConversationNotifications(PluginCall call) {
        NivraMessagingService.clearConversationNotifications(getContext(), call.getString("conversationId", ""),
            call.getString("userId", ""), call.getString("deviceId", ""));
        call.resolve();
    }

    @PluginMethod
    public void getPendingShareIntent(PluginCall call) {
        JSObject result = new JSObject();
        synchronized (pendingShareIntents) {
            result.put(
                "share",
                pendingShareIntents.isEmpty() ? null : pendingShareIntents.get(pendingShareIntents.size() - 1)
            );
        }
        call.resolve(result);
    }

    @PluginMethod
    public void clearPendingShareIntent(PluginCall call) {
        String id = call.getString("id", "");
        synchronized (pendingShareIntents) {
            if (id.trim().isEmpty()) {
                pendingShareIntents.clear();
            } else {
                for (int index = pendingShareIntents.size() - 1; index >= 0; index -= 1) {
                    if (id.equals(pendingShareIntents.get(index).optString("id", ""))) {
                        pendingShareIntents.remove(index);
                    }
                }
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void readSharedFileChunk(PluginCall call) {
        String uriValue = call.getString("uri", "");
        if (uriValue.trim().isEmpty() || !isKnownSharedUri(uriValue)) {
            call.reject("Archivo compartido no disponible.");
            return;
        }

        int offset = Math.max(0, call.getInt("offset", 0));
        int length = Math.max(1, Math.min(call.getInt("length", 384 * 1024), 512 * 1024));
        Uri uri = Uri.parse(uriValue);
        try (InputStream input = getContext().getContentResolver().openInputStream(uri)) {
            if (input == null) {
                call.reject("No se pudo abrir el archivo compartido.");
                return;
            }
            skipFully(input, offset);
            byte[] buffer = new byte[length];
            int total = 0;
            while (total < length) {
                int read = input.read(buffer, total, length - total);
                if (read < 0) {
                    break;
                }
                total += read;
            }

            byte[] out = total == buffer.length ? buffer : java.util.Arrays.copyOf(buffer, total);
            JSObject result = new JSObject();
            result.put("base64", Base64.encodeToString(out, Base64.NO_WRAP));
            result.put("bytesRead", total);
            result.put("eof", total < length);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("No se pudo leer el archivo compartido.", error);
        }
    }

    public static void showIncomingCallNotification(Context context, Map<String, String> data) {
        if (context == null || data == null) {
            return;
        }
        if (!NivraNativePushRegistration.isActive(context, data) || !canPostNotifications(context)) return;
        String callId = data.get("callId");
        long now = System.currentTimeMillis();
        long deadline = NivraCallPushPolicy.currentRingDeadline(context, data, now, now);
        if (deadline == 0 || NivraCallPushPolicy.isSilenced(context, data.get("recipientUserId"), data.get("recipientDeviceId"), callId, now)) return;
        data = new HashMap<>(data);
        data.put("expiresAt", Long.toString(deadline));
        if (NivraNotificationIntentPolicy.callerEcho(data.get("recipientUserId"), data.get("callerUserId"))) return;
        if (NivraNativePushRegistration.hideNotificationContent(context, data)) {
            // Keep scoped routing and answer capabilities while omitting the caller's identity.
            data.put("callerName", "Nivra");
            data.remove("title");
        }
        int notificationId = notificationId(callId);
        ensureCallChannel(context);

        PendingIntent openIntent = activityIntent(context, ACTION_CALL_OPEN, data, notificationId);
        PendingIntent answerIntent = activityIntent(context, ACTION_CALL_ANSWER, data, notificationId);
        PendingIntent rejectIntent = activityIntent(context, ACTION_CALL_REJECT, data, notificationId);
        if (openIntent == null || answerIntent == null || rejectIntent == null) return;
        String callerName = firstNonBlank(data.get("callerName"), data.get("title"), "Nivra");
        String callType = firstNonBlank(data.get("callType"), "Voice", "Voice");
        boolean video = "Video".equalsIgnoreCase(callType);
        boolean group = NivraCallPushPolicy.isGroup(data.get("isGroup"));
        long remaining = remainingIncomingRingTime(data);
        if (remaining == 0) return;
        android.os.Bundle privacyRoute = new android.os.Bundle();
        privacyRoute.putString("nivraConversationId", firstNonBlank(data.get("conversationId"), "", ""));
        privacyRoute.putString("nivraCallId", callId);
        privacyRoute.putString("nivraExpiresAt", data.get("expiresAt"));

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_CALLS)
            .addExtras(privacyRoute)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(callerName)
            .setContentText(NivraCallPushPolicy.incomingLabel(video, group))
            .setContentIntent(openIntent)
            .setFullScreenIntent(openIntent, true)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(false)
            .setOnlyAlertOnce(true)
            .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE))
            .setVibrate(new long[] { 320, 140, 320, 140, 480 })
            .setTimeoutAfter(remaining);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            androidx.core.app.Person caller = new androidx.core.app.Person.Builder().setName(callerName).setImportant(true).build();
            builder.setStyle(NotificationCompat.CallStyle.forIncomingCall(caller, rejectIntent, answerIntent).setIsVideo(video));
        } else {
            builder.addAction(android.R.drawable.ic_menu_call, video ? "Aceptar video" : "Contestar", answerIntent)
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Rechazar", rejectIntent);
        }
        Notification notification = builder.build();
        // Keep ringing until the user answers/rejects or the bounded notification
        // expires, rather than playing only the first sample of the ringtone.
        // Android 7 lacks a system-enforced timeout, so never start an unbounded loop there.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) notification.flags |= Notification.FLAG_INSISTENT;
        wakeForIncomingCall(context);
        NotificationManagerCompat.from(context).notify(NivraPushScopePolicy.notificationTag(data.get("recipientUserId"), data.get("recipientDeviceId")), notificationId, notification);
    }

    private static long remainingIncomingRingTime(Map<String, String> data) {
        return NivraCallPushPolicy.remainingRingTime(data.get("expiresAt"), System.currentTimeMillis());
    }

    static void silenceIncomingCallNotification(Context context, String callId, String userId, String deviceId) {
        if (callId == null || callId.trim().isEmpty()) return;
        synchronized (NivraNativePushRegistration.class) {
            long now = System.currentTimeMillis();
            if (NivraCallPushPolicy.wasEnded(context, userId, deviceId, callId, now)) return;
            NivraCallPushPolicy.silence(context, userId, deviceId, callId);
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager == null) return;
            String tag = NivraPushScopePolicy.notificationTag(userId, deviceId);
            int id = notificationId(callId);
            try {
                for (android.service.notification.StatusBarNotification item : manager.getActiveNotifications()) {
                    Notification original = item.getNotification();
                    if (item.getId() != id || !tag.equals(item.getTag()) || !Notification.CATEGORY_CALL.equals(original.category)
                        || !callId.equals(original.extras.getString("nivraCallId"))) continue;
                    // Stop the system-owned loop before restoring the original signed buttons silently.
                    manager.cancel(tag, id);
                    long remaining = NivraCallPushPolicy.remainingRingTime(original.extras.getString("nivraExpiresAt"), System.currentTimeMillis());
                    if (remaining == 0 || !canPostNotifications(context)) return;
                    Notification silent = new NotificationCompat.Builder(context, original)
                        .setFullScreenIntent(null, false).setSilent(true).setOnlyAlertOnce(true)
                        .setTimeoutAfter(remaining).build();
                    silent.flags &= ~Notification.FLAG_INSISTENT;
                    manager.notify(tag, id, silent);
                    return;
                }
            } catch (RuntimeException unavailable) {
                // Android can revoke posting permission while the user is viewing the call.
                manager.cancel(tag, id);
            }
        }
    }

    public static void clearIncomingCallNotification(Context context, String callId) {
        org.json.JSONObject active = context == null ? null : NivraNativePushRegistration.read(context);
        if (active != null) clearIncomingCallNotification(context, callId, active.optString("userId"), active.optString("deviceId"));
    }

    public static void clearIncomingCallNotification(Context context, String callId, String userId, String deviceId) {
        if (context == null || callId == null || callId.trim().isEmpty()) {
            return;
        }
        synchronized (NivraNativePushRegistration.class) {
            Map<String, String> scope = new HashMap<>();
            scope.put("recipientUserId", userId);
            scope.put("recipientDeviceId", deviceId);
            NivraCallPushPolicy.markEnded(context, scope, callId);
            NotificationManagerCompat.from(context).cancel(NivraPushScopePolicy.notificationTag(userId, deviceId), notificationId(callId));
        }
        Intent dismiss = new Intent(ACTION_CALL_DISMISS);
        dismiss.setPackage(context.getPackageName());
        dismiss.putExtra("callId", callId);
        dismiss.putExtra("recipientUserId", userId);
        dismiss.putExtra("recipientDeviceId", deviceId);
        context.sendBroadcast(dismiss);
    }

    public static boolean handleCallIntent(Intent intent) {
        NivraNativePlugin plugin = activePlugin.get();
        return plugin != null && handleCallIntent(plugin.getContext(), intent);
    }

    public static boolean handleCallIntent(Context context, Intent intent) {
        if (context == null || intent == null) {
            return false;
        }
        String action = intent.getAction();
        if (!ACTION_CALL_OPEN.equals(action) && !ACTION_CALL_ANSWER.equals(action) && !ACTION_CALL_REJECT.equals(action) && !"com.nivra.app.OPEN_PUSH".equals(action)) return false;
        Map<String, String> scope = new HashMap<>();
        scope.put("recipientUserId", intent.getStringExtra("recipientUserId"));
        scope.put("recipientDeviceId", intent.getStringExtra("recipientDeviceId"));
        if (!NivraNativePushRegistration.accepts(context, scope)) return false;
        if (!NivraNativePushRegistration.acceptsCallIntent(context, intent)) return false;
        if (hasCallId(intent) && NivraNotificationIntentPolicy.callerEcho(scope.get("recipientUserId"), intent.getStringExtra("callerUserId"))) return false;
        String mappedAction = "";
        if (ACTION_CALL_ANSWER.equals(action)) {
            mappedAction = "answer";
        } else if (ACTION_CALL_REJECT.equals(action)) {
            mappedAction = "reject";
        } else if (ACTION_CALL_OPEN.equals(action) || "com.nivra.app.OPEN_PUSH".equals(action)) {
            String pushAction = intent.getStringExtra("action");
            if ("accept".equals(pushAction)) {
                mappedAction = "answer";
            } else if ("decline".equals(pushAction) || "reject".equals(pushAction)) {
                mappedAction = "reject";
            } else if (hasCallId(intent)) {
                mappedAction = "open";
            }
        }
        JSObject route = new JSObject();
        // Only routing metadata is durable; caller/message text is never copied
        // into another account's pending navigation record.
        for (String key : new String[] { "type", "callId", "callerUserId", "callType", "conversationId", "messageId", "tag", "recipientUserId", "recipientDeviceId", "google.message_id", "expiresAt", "callQuickReplies" }) {
            String value = intent.getStringExtra(key); if (value != null) route.put(key, value);
        }
        route.put("nivraRouteIntent", "tap");
        route.put("action", "answer".equals(mappedAction) ? "accept" : "reject".equals(mappedAction) ? "decline" : "tap");
        String intentId = intent.getStringExtra("nivraIntentId");
        if (intentId == null || intentId.isEmpty()) { intentId = java.util.UUID.randomUUID().toString(); intent.putExtra("nivraIntentId", intentId); }
        route.put("nivraIntentId", intentId);
        synchronized (NivraNativePushRegistration.class) {
            // A terminal push may arrive while the activity is starting or switching accounts.
            if (hasCallId(intent) && NivraCallPushPolicy.isRingingType(intent.getStringExtra("type"))) {
                if (!NivraNativePushRegistration.acceptsCallIntent(context, intent)) return false;
                String callId = intent.getStringExtra("callId");
                String user = scope.get("recipientUserId"), device = scope.get("recipientDeviceId");
                NivraCallPushPolicy.silence(context, user, device, callId);
                NotificationManagerCompat.from(context).cancel(NivraPushScopePolicy.notificationTag(user, device), notificationId(callId));
            }
            try { NivraNativePushRegistration.savePendingIntent(context, route); }
            catch (Exception error) { return false; }
        }
        NivraNativePlugin plugin = activePlugin.get();
        if (plugin != null) {
            JSObject event = new JSObject();
            event.put("data", route);
            if (hasCallId(intent) && NivraCallPushPolicy.isRingingType(intent.getStringExtra("type"))) {
                // The durable record is rechecked on cold start. A retained copy could outlive the call.
                plugin.notifyListeners("nativePushIntent", event, false);
            } else plugin.notifyListeners("nativePushIntent", event, true);
        }
        // A single durable path adopts the exact account before JS executes
        // answer/reject. Do not also emit nativeCallAction for the same tap.
        return true;
    }

    public static boolean handleShareIntent(Context context, Intent intent) {
        if (context == null || intent == null || !isShareAction(intent.getAction())) {
            return false;
        }

        JSObject payload = sharePayload(context, intent);
        if (payload == null || sharePayloadIsEmpty(payload)) {
            return false;
        }

        synchronized (pendingShareIntents) {
            pendingShareIntents.add(payload);
        }

        NivraNativePlugin plugin = activePlugin.get();
        if (plugin != null) {
            plugin.notifyListeners("nativeShareIntent", payload, true);
            return true;
        }
        return false;
    }

    public static boolean hasActivePlugin() {
        return activePlugin.get() != null;
    }

    private void flushPendingCallActions() {
        if (!hasListeners("nativeCallAction")) return;
        List<JSObject> actions;
        synchronized (pendingCallActions) {
            actions = new ArrayList<>(pendingCallActions);
            pendingCallActions.clear();
        }
        for (JSObject payload : actions) {
            Map<String, String> scope = new HashMap<>(); scope.put("recipientUserId", payload.optString("recipientUserId")); scope.put("recipientDeviceId", payload.optString("recipientDeviceId"));
            if (NivraNativePushRegistration.isActive(getContext(), scope)) notifyListeners("nativeCallAction", payload, false);
        }
    }

    static void discardPendingCallActions() {
        synchronized (pendingCallActions) { pendingCallActions.clear(); }
    }

    static void discardPendingCallActions(String userId, String deviceId) {
        synchronized (pendingCallActions) {
            for (int i = pendingCallActions.size() - 1; i >= 0; i--) {
                JSObject value = pendingCallActions.get(i);
                if (NivraPushScopePolicy.matches(userId, deviceId, value.optString("recipientUserId"), value.optString("recipientDeviceId"))) pendingCallActions.remove(i);
            }
        }
    }

    private void flushPendingShareIntents() {
        synchronized (pendingShareIntents) {
            for (JSObject payload : pendingShareIntents) {
                notifyListeners("nativeShareIntent", payload, true);
            }
        }
    }

    private void putSigningDiagnostics(JSObject result) {
        try {
            PackageInfo info;
            Signature[] signatures;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                info = getContext().getPackageManager().getPackageInfo(
                    getContext().getPackageName(),
                    PackageManager.GET_SIGNING_CERTIFICATES
                );
                signatures = info.signingInfo == null
                    ? new Signature[0]
                    : info.signingInfo.hasMultipleSigners()
                        ? info.signingInfo.getApkContentsSigners()
                        : info.signingInfo.getSigningCertificateHistory();
            } else {
                info = getContext().getPackageManager().getPackageInfo(
                    getContext().getPackageName(),
                    PackageManager.GET_SIGNATURES
                );
                signatures = info.signatures;
            }
            if (signatures != null && signatures.length > 0) {
                byte[] cert = signatures[0].toByteArray();
                result.put("signingSha1", digestHex("SHA-1", cert));
                result.put("signingSha256", digestHex("SHA-256", cert));
            }
        } catch (Exception ignored) {
            result.put("signingSha1", "");
            result.put("signingSha256", "");
        }
    }

    private static String digestHex(String algorithm, byte[] value) throws Exception {
        byte[] digest = MessageDigest.getInstance(algorithm).digest(value);
        StringBuilder builder = new StringBuilder();
        for (byte item : digest) {
            if (builder.length() > 0) {
                builder.append(':');
            }
            builder.append(String.format("%02X", item));
        }
        return builder.toString();
    }

    private void readDeviceContacts(PluginCall call) {
        int limit = Math.max(1, Math.min(call.getInt("limit", MAX_DEVICE_CONTACTS), MAX_DEVICE_CONTACTS));
        contactsExecutor.execute(() -> {
            try {
                JSObject result = new JSObject();
                result.put("permission", "granted");
                result.put("contacts", queryDeviceContacts(limit));
                call.resolve(result);
            } catch (SecurityException error) {
                call.reject("Nivra no tiene permiso para leer contactos.", error);
            } catch (Exception error) {
                call.reject("No se pudieron leer los contactos del dispositivo.", error);
            }
        });
    }

    private JSONArray queryDeviceContacts(int limit) {
        ContentResolver resolver = getContext().getContentResolver();
        String[] projection = {
            ContactsContract.CommonDataKinds.Phone.CONTACT_ID,
            ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME_PRIMARY,
            ContactsContract.CommonDataKinds.Phone.NUMBER
        };
        Map<String, DeviceContact> contacts = new LinkedHashMap<>();

        try (Cursor cursor = resolver.query(
            ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
            projection,
            null,
            null,
            ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME_PRIMARY + " COLLATE LOCALIZED ASC"
        )) {
            if (cursor == null) {
                return new JSONArray();
            }

            while (cursor.moveToNext() && contacts.size() < limit) {
                String contactId = cursor.getString(0);
                String displayName = cursor.getString(1);
                String number = cursor.getString(2);
                if (number == null || number.trim().isEmpty()) {
                    continue;
                }
                String key = firstNonBlank(contactId, displayName, number);
                DeviceContact contact = contacts.get(key);
                if (contact == null) {
                    contact = new DeviceContact(contactId, displayName);
                    contacts.put(key, contact);
                }
                contact.addNumber(number);
            }
        }

        JSONArray items = new JSONArray();
        for (DeviceContact contact : contacts.values()) {
            items.put(contact.toJson());
        }
        return items;
    }

    private static boolean isShareAction(String action) {
        return Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action);
    }

    private static JSObject sharePayload(Context context, Intent intent) {
        JSObject payload = new JSObject();
        payload.put("id", UUID.randomUUID().toString());
        payload.put("action", intent.getAction());
        payload.put("mimeType", firstNonBlank(intent.getType(), "", ""));
        payload.put("subject", charSequenceExtra(intent, Intent.EXTRA_SUBJECT));
        payload.put("text", charSequenceExtra(intent, Intent.EXTRA_TEXT));
        payload.put("at", System.currentTimeMillis());

        JSONArray files = new JSONArray();
        List<Uri> uris = sharedUris(intent);
        for (int index = 0; index < uris.size(); index += 1) {
            files.put(sharedFilePayload(context, uris.get(index), intent.getType(), index));
        }
        payload.put("files", files);
        return payload;
    }

    private static boolean sharePayloadIsEmpty(JSObject payload) {
        JSONArray files = payload.optJSONArray("files");
        return (files == null || files.length() == 0)
            && payload.optString("text", "").trim().isEmpty()
            && payload.optString("subject", "").trim().isEmpty();
    }

    private static List<Uri> sharedUris(Intent intent) {
        List<Uri> result = new ArrayList<>();
        Set<String> seen = new HashSet<>();

        ClipData clipData = intent.getClipData();
        if (clipData != null) {
            for (int index = 0; index < clipData.getItemCount(); index += 1) {
                addSharedUri(result, seen, clipData.getItemAt(index).getUri());
            }
        }

        ArrayList<Parcelable> streams = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
        if (streams != null) {
            for (Parcelable stream : streams) {
                if (stream instanceof Uri) {
                    addSharedUri(result, seen, (Uri) stream);
                }
            }
        }

        Parcelable stream = intent.getParcelableExtra(Intent.EXTRA_STREAM);
        if (stream instanceof Uri) {
            addSharedUri(result, seen, (Uri) stream);
        }

        return result;
    }

    private static void addSharedUri(List<Uri> result, Set<String> seen, Uri uri) {
        if (uri == null) {
            return;
        }
        String value = uri.toString();
        if (seen.add(value)) {
            result.add(uri);
            synchronized (knownSharedUris) {
                knownSharedUris.add(value);
            }
        }
    }

    private static JSObject sharedFilePayload(Context context, Uri uri, String fallbackMime, int index) {
        ContentResolver resolver = context.getContentResolver();
        String mimeType = firstNonBlank(safeMimeType(resolver, uri), fallbackMime, "application/octet-stream");
        String name = "";
        long size = -1;

        try (Cursor cursor = resolver.query(uri, null, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (nameIndex >= 0) {
                    name = firstNonBlank(cursor.getString(nameIndex), "", "");
                }
                int sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) {
                    size = cursor.getLong(sizeIndex);
                }
            }
        } catch (Exception ignored) {
        }

        if (name.trim().isEmpty()) {
            name = fileNameFromUri(uri, mimeType, index);
        }

        JSObject item = new JSObject();
        item.put("uri", uri.toString());
        item.put("name", sanitizeSharedFileName(name));
        item.put("mimeType", mimeType);
        item.put("size", size);
        return item;
    }

    private static String safeMimeType(ContentResolver resolver, Uri uri) {
        try {
            return resolver.getType(uri);
        } catch (Exception ignored) {
            return "";
        }
    }

    private static String fileNameFromUri(Uri uri, String mimeType, int index) {
        String last = uri.getLastPathSegment();
        String clean = last == null ? "" : last.replaceAll(".*/", "").trim();
        if (!clean.isEmpty() && clean.length() <= 96) {
            return clean;
        }
        String extension = MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType);
        return "nivra-share-" + (index + 1) + (extension == null || extension.isEmpty() ? ".bin" : "." + extension);
    }

    private static String sanitizeSharedFileName(String value) {
        String cleaned = value == null ? "" : value.replaceAll("[\\\\/:*?\"<>|\\n\\r\\t]", "_").trim();
        return cleaned.isEmpty() ? "nivra-share.bin" : cleaned;
    }

    private static String charSequenceExtra(Intent intent, String key) {
        CharSequence value = intent.getCharSequenceExtra(key);
        return value == null ? "" : value.toString();
    }

    private static boolean isKnownSharedUri(String uriValue) {
        synchronized (knownSharedUris) {
            return knownSharedUris.contains(uriValue);
        }
    }

    private String createSecureSecret(String name) throws Exception {
        byte[] secretBytes = new byte[32];
        new SecureRandom().nextBytes(secretBytes);
        String secret = Base64.encodeToString(secretBytes, Base64.NO_WRAP);
        SecretKey key = getOrCreateKeystoreKey(name);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key);
        byte[] ciphertext = cipher.doFinal(secret.getBytes(java.nio.charset.StandardCharsets.UTF_8));
        boolean saved = securePrefs().edit()
            .putString(secretPrefKey(name, "iv"), Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
            .putString(secretPrefKey(name, "ciphertext"), Base64.encodeToString(ciphertext, Base64.NO_WRAP))
            .commit();
        if (!saved) throw new SecureSecretException("NIVRA_SECURE_WRITE_FAILED");
        return secret;
    }

    private String readSecureSecret(String name) throws Exception {
        SharedPreferences prefs = securePrefs();
        String iv = prefs.getString(secretPrefKey(name, "iv"), "");
        String ciphertext = prefs.getString(secretPrefKey(name, "ciphertext"), "");
        boolean hasIv = iv != null && !iv.isEmpty();
        boolean hasCiphertext = ciphertext != null && !ciphertext.isEmpty();
        if (!hasIv && !hasCiphertext) return "";
        if (!hasIv || !hasCiphertext) throw new SecureSecretException("NIVRA_SECURE_ENVELOPE_INCOMPLETE");
        // Reading an existing envelope must never generate a replacement
        // AndroidKeyStore key if its original alias has become unavailable.
        SecretKey key = existingKeystoreKey(name);
        byte[] ivBytes;
        byte[] ciphertextBytes;
        try {
            ivBytes = Base64.decode(iv, Base64.NO_WRAP);
            ciphertextBytes = Base64.decode(ciphertext, Base64.NO_WRAP);
        } catch (IllegalArgumentException error) {
            throw new SecureSecretException("NIVRA_SECURE_ENVELOPE_INVALID");
        }
        if (ivBytes.length != 12 || ciphertextBytes.length < 16) throw new SecureSecretException("NIVRA_SECURE_ENVELOPE_INVALID");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(GCM_TAG_LENGTH_BITS, ivBytes));
        byte[] plain = cipher.doFinal(ciphertextBytes);
        return new String(plain, java.nio.charset.StandardCharsets.UTF_8);
    }

    private SecretKey existingKeystoreKey(String name) throws Exception {
        KeyStore keyStore = KeyStore.getInstance(KEYSTORE_PROVIDER);
        keyStore.load(null);
        String alias = secureKeystoreAlias(name);
        if (!keyStore.containsAlias(alias)) throw new SecureSecretException("NIVRA_KEYSTORE_KEY_MISSING");
        java.security.Key key = keyStore.getKey(alias, null);
        if (!(key instanceof SecretKey)) throw new SecureSecretException("NIVRA_KEYSTORE_KEY_MISSING");
        return (SecretKey) key;
    }

    private static class SecureSecretException extends Exception {
        final String code;
        SecureSecretException(String code) { super(code); this.code = code; }
    }

    static String secureSecretErrorCode(Throwable error) {
        for (int depth = 0; error != null && depth < 8; depth++, error = error.getCause()) {
            if (error instanceof SecureSecretException) return ((SecureSecretException) error).code;
            String type = error.getClass().getSimpleName();
            if ("UserNotAuthenticatedException".equals(type) || "LockedException".equals(type)) return "NIVRA_KEYSTORE_LOCKED";
            if ("KeyPermanentlyInvalidatedException".equals(type)) return "NIVRA_KEYSTORE_KEY_INVALIDATED";
            if ("AEADBadTagException".equals(type) || "BadPaddingException".equals(type)) return "NIVRA_SECURE_DECRYPT_FAILED";
        }
        return "NIVRA_SECURE_UNAVAILABLE";
    }

    private void clearSecureSecretName(String name) throws Exception {
        clearSecureSecretName(getContext(), name);
    }

    static void clearAllSecureSecrets(Context context) throws Exception {
        NivraNativePushRegistration.clear(context);
        clearSecureSecretName(context, "local-db");
        clearSecureSecretName(context, "device-keys");
        clearSecureSecretName(context, "auth-session");
    }

    static void clearSecureSecretName(Context context, String name) throws Exception {
        synchronized (SECURE_SECRET_LOCK) {
            // Explicitly forgetting the local vault also removes any rollback
            // copy left by an interrupted migration, never the main database.
            if ("local-db".equals(name)) LegacyHistoryMigration.clearTemporaryFiles(context);
            context.getSharedPreferences(SECURE_VAULT_PREFS, Context.MODE_PRIVATE)
                .edit()
                .remove(staticSecretPrefKey(name, "iv"))
                .remove(staticSecretPrefKey(name, "ciphertext"))
                .commit();
            KeyStore keyStore = KeyStore.getInstance(KEYSTORE_PROVIDER);
            keyStore.load(null);
            String alias = staticSecureKeystoreAlias(name);
            if (keyStore.containsAlias(alias)) {
                keyStore.deleteEntry(alias);
            }
        }
    }

    private SecretKey getOrCreateKeystoreKey(String name) throws Exception {
        KeyStore keyStore = KeyStore.getInstance(KEYSTORE_PROVIDER);
        keyStore.load(null);
        String alias = secureKeystoreAlias(name);
        if (keyStore.containsAlias(alias)) {
            return (SecretKey) keyStore.getKey(alias, null);
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER);
        generator.init(new KeyGenParameterSpec.Builder(
            alias,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setRandomizedEncryptionRequired(true)
            .build());
        return generator.generateKey();
    }

    private SharedPreferences securePrefs() {
        return getContext().getSharedPreferences(SECURE_VAULT_PREFS, Context.MODE_PRIVATE);
    }

    private String secureSecretName(String value) {
        return value == null ? "" : value.trim().toLowerCase(java.util.Locale.ROOT);
    }

    private boolean isAllowedSecureSecretName(String name) {
        return "local-db".equals(name) || "device-keys".equals(name) || "auth-session".equals(name);
    }

    private String secureKeystoreAlias(String name) {
        return "nivra.secure." + name + ".v1";
    }

    private String secretPrefKey(String name, String field) {
        return "secret." + name + "." + field;
    }

    private static String staticSecureKeystoreAlias(String name) {
        return "nivra.secure." + name + ".v1";
    }

    private static String staticSecretPrefKey(String name, String field) {
        return "secret." + name + "." + field;
    }

    private static void skipFully(InputStream input, int offset) throws Exception {
        long remaining = offset;
        while (remaining > 0) {
            long skipped = input.skip(remaining);
            if (skipped > 0) {
                remaining -= skipped;
                continue;
            }
            if (input.read() < 0) {
                break;
            }
            remaining -= 1;
        }
    }

    private static void ensureCallChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationChannel calls = new NotificationChannel(
            CHANNEL_CALLS,
            "Llamadas Nivra",
            NotificationManager.IMPORTANCE_HIGH
        );
        calls.setDescription("Llamadas y videollamadas entrantes");
        calls.enableVibration(true);
        calls.setVibrationPattern(new long[] { 320, 140, 320, 140, 480 });
        calls.setSound(
            RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
            new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
        );
        calls.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager != null) {
            manager.createNotificationChannel(calls);
        }
    }

    private static void wakeForIncomingCall(Context context) {
        PowerManager manager = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        if (manager == null) {
            return;
        }
        int flags = PowerManager.PARTIAL_WAKE_LOCK;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O_MR1) {
            flags |= PowerManager.ACQUIRE_CAUSES_WAKEUP;
        }
        PowerManager.WakeLock wakeLock = manager.newWakeLock(flags, "Nivra:IncomingCall");
        wakeLock.setReferenceCounted(false);
        wakeLock.acquire(8000);
    }

    private static boolean isIgnoringBatteryOptimizations(Context context) {
        if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            return true;
        }
        PowerManager manager = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        return manager != null && manager.isIgnoringBatteryOptimizations(context.getPackageName());
    }

    private void startBatterySettingsIntent(Intent intent) {
        Activity activity = getActivity();
        if (activity != null) {
            activity.startActivity(intent);
            return;
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
    }

    private static PendingIntent activityIntent(Context context, String action, Map<String, String> data, int notificationId) {
        Intent intent = new Intent(context, NivraIncomingCallActivity.class);
        intent.setAction(action);
        intent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
        putCallExtras(intent, data, notificationId);
        if (!NivraNativePushRegistration.signCallIntent(context, intent)) return null;
        // Keep the notification, the screen and all actions on the earliest signed deadline.
        data.put("expiresAt", intent.getStringExtra("expiresAt"));
        return PendingIntent.getActivity(
            context,
            notificationId + action.hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private static PendingIntent receiverIntent(Context context, String action, Map<String, String> data, int notificationId) {
        Intent intent = new Intent(context, NivraCallActionReceiver.class);
        intent.setAction(action);
        putCallExtras(intent, data, notificationId);
        return PendingIntent.getBroadcast(
            context,
            notificationId + action.hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private static void putCallExtras(Intent intent, Map<String, String> data, int notificationId) {
        intent.setData(Uri.parse("nivra://call/" + Uri.encode(NivraPushScopePolicy.notificationTag(data.get("recipientUserId"), data.get("recipientDeviceId"))) + "/" + notificationId + "/" + intent.getAction()));
        for (Map.Entry<String, String> entry : data.entrySet()) {
            intent.putExtra(entry.getKey(), entry.getValue());
        }
        intent.putExtra("notificationId", notificationId);
        intent.putExtra("nivraRouteIntent", "tap");
        intent.putExtra("type", firstNonBlank(data.get("type"), "incoming_call", "incoming_call"));
    }

    private static boolean canPostNotifications(Context context) {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
    }

    private static boolean hasCallId(Intent intent) {
        String value = intent.getStringExtra("callId");
        return value != null && !value.trim().isEmpty();
    }

    private static JSObject callPayload(Intent intent, String action) {
        JSObject payload = new JSObject();
        payload.put("action", action);
        payload.put("callId", intent.getStringExtra("callId"));
        payload.put("callerName", intent.getStringExtra("callerName"));
        payload.put("callerUserId", firstNonBlank(intent.getStringExtra("callerUserId"), intent.getStringExtra("callerId"), ""));
        payload.put("callType", intent.getStringExtra("callType"));
        payload.put("conversationId", intent.getStringExtra("conversationId"));
        payload.put("recipientUserId", intent.getStringExtra("recipientUserId"));
        payload.put("recipientDeviceId", intent.getStringExtra("recipientDeviceId"));
        payload.put("at", System.currentTimeMillis());
        return payload;
    }

    private static String firstNonBlank(String first, String second, String fallback) {
        if (first != null && !first.trim().isEmpty()) {
            return first;
        }
        if (second != null && !second.trim().isEmpty()) {
            return second;
        }
        return fallback;
    }

    private static int notificationId(String value) {
        String source = value == null || value.isEmpty() ? "nivra" : value;
        int hash = 0;
        for (int index = 0; index < source.length(); index += 1) {
            hash = ((hash << 5) - hash + source.charAt(index));
        }
        return Math.abs(hash == 0 ? 1 : hash);
    }

    private void requestAudioFocus(String mode) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            AudioAttributes attributes = new AudioAttributes.Builder()
                .setUsage("record".equals(mode) ? AudioAttributes.USAGE_VOICE_COMMUNICATION : AudioAttributes.USAGE_MEDIA)
                .setContentType("record".equals(mode) ? AudioAttributes.CONTENT_TYPE_SPEECH : AudioAttributes.CONTENT_TYPE_MUSIC)
                .build();
            audioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(attributes)
                .setOnAudioFocusChangeListener(focusChange -> { })
                .setWillPauseWhenDucked(true)
                .build();
            audioManager.requestAudioFocus(audioFocusRequest);
            return;
        }
        audioManager.requestAudioFocus(null, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT);
    }

    private void abandonAudioFocus() {
        if (audioManager == null) {
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && audioFocusRequest != null) {
            audioManager.abandonAudioFocusRequest(audioFocusRequest);
            audioFocusRequest = null;
            return;
        }
        audioManager.abandonAudioFocus(null);
    }

    private void configureRaiseSensors(boolean enabled) {
        if (sensorManager == null) {
            sensorManager = (SensorManager) getContext().getSystemService(Context.SENSOR_SERVICE);
        }
        if (sensorManager == null) {
            return;
        }
        sensorManager.unregisterListener(raiseSensorListener);
        phoneNear = false;
        if (!enabled) {
            return;
        }
        proximitySensor = sensorManager.getDefaultSensor(Sensor.TYPE_PROXIMITY);
        accelerometerSensor = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
        if (accelerometerSensor != null) {
            sensorManager.registerListener(raiseSensorListener, accelerometerSensor, SensorManager.SENSOR_DELAY_NORMAL);
        }
        if (proximitySensor != null) {
            sensorManager.registerListener(raiseSensorListener, proximitySensor, SensorManager.SENSOR_DELAY_NORMAL);
        }
    }

    private void emitRaiseGesture() {
        long now = SystemClock.elapsedRealtime();
        if (now - lastRaiseEventAt < 1200) {
            return;
        }
        boolean hasRecentLift = accelerometerSensor == null || liftedRecently || now - lastLiftAt < 1800;
        if (!hasRecentLift) {
            return;
        }
        lastRaiseEventAt = now;
        JSObject payload = new JSObject();
        payload.put("kind", raiseTalkEnabled ? "talk" : "listen");
        payload.put("near", true);
        payload.put("at", System.currentTimeMillis());
        notifyListeners("raiseGesture", payload);
    }

    private SaveSession openSaveSession(String fileName, String mimeType, boolean publicSave, String mediaKind) throws Exception {
        if (publicSave) {
            SaveSession session = openPublicMediaSession(fileName, mimeType, mediaKind);
            if (session != null) {
                return session;
            }
        }
        File dir = new File(getContext().getFilesDir(), "Nivra/Media");
        if (!dir.exists() && !dir.mkdirs()) {
            throw new IllegalStateException("No se pudo crear el directorio privado.");
        }
        File target = new File(dir, fileName);
        return new SaveSession(UUID.randomUUID().toString(), new FileOutputStream(target), false, null, target.getAbsolutePath(), mimeType);
    }

    private SaveSession openPublicMediaSession(String fileName, String mimeType, String mediaKind) throws Exception {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentResolver resolver = getContext().getContentResolver();
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, fileName);
            values.put(MediaStore.MediaColumns.MIME_TYPE, mimeType);
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, relativePublicPath(mediaKind, mimeType));
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);
            Uri collection = publicCollection(mediaKind, mimeType);
            Uri uri = resolver.insert(collection, values);
            if (uri == null) {
                return null;
            }
            OutputStream output = resolver.openOutputStream(uri);
            if (output == null) {
                resolver.delete(uri, null, null);
                return null;
            }
            return new SaveSession(UUID.randomUUID().toString(), output, true, uri, "", mimeType);
        }

        File dir = new File(Environment.getExternalStoragePublicDirectory(publicDirectory(mediaKind, mimeType)), "Nivra");
        if (!dir.exists() && !dir.mkdirs()) {
            return null;
        }
        File target = new File(dir, fileName);
        return new SaveSession(UUID.randomUUID().toString(), new FileOutputStream(target), true, null, target.getAbsolutePath(), mimeType);
    }

    private void finishPublicMedia(SaveSession session) {
        if (!session.publicSave) {
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && session.uri != null) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.IS_PENDING, 0);
            getContext().getContentResolver().update(session.uri, values, null, null);
            return;
        }
        if (session.path != null && !session.path.isEmpty()) {
            MediaScannerConnection.scanFile(getContext(), new String[] { session.path }, new String[] { session.mimeType }, null);
        }
    }

    private void deleteSessionTarget(SaveSession session) {
        if (session.uri != null) {
            getContext().getContentResolver().delete(session.uri, null, null);
        }
        if (session.path != null && !session.path.isEmpty()) {
            new File(session.path).delete();
        }
    }

    private Uri publicCollection(String mediaKind, String mimeType) {
        if ("image".equals(mediaKind) || mimeType.startsWith("image/")) {
            return MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
        }
        if ("video".equals(mediaKind) || mimeType.startsWith("video/")) {
            return MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
        }
        if ("audio".equals(mediaKind) || mimeType.startsWith("audio/")) {
            return MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
        }
        return MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
    }

    private String relativePublicPath(String mediaKind, String mimeType) {
        return publicDirectory(mediaKind, mimeType) + "/Nivra";
    }

    private String publicDirectory(String mediaKind, String mimeType) {
        if ("image".equals(mediaKind) || mimeType.startsWith("image/")) {
            return Environment.DIRECTORY_PICTURES;
        }
        if ("video".equals(mediaKind) || mimeType.startsWith("video/")) {
            return Environment.DIRECTORY_MOVIES;
        }
        if ("audio".equals(mediaKind) || mimeType.startsWith("audio/")) {
            return Environment.DIRECTORY_MUSIC;
        }
        return Environment.DIRECTORY_DOWNLOADS;
    }

    private String sanitizeFileName(String value) {
        String cleaned = value == null ? "" : value.replaceAll("[\\\\/:*?\"<>|\\n\\r\\t]", "_").trim();
        return cleaned.isEmpty() ? "nivra-file.bin" : cleaned;
    }

    private static class DeviceContact {
        final String id;
        final String displayName;
        final Set<String> numbers = new LinkedHashSet<>();

        DeviceContact(String id, String displayName) {
            this.id = id == null ? "" : id;
            this.displayName = displayName == null ? "" : displayName;
        }

        void addNumber(String number) {
            String cleaned = number == null ? "" : number.trim();
            if (!cleaned.isEmpty()) {
                numbers.add(cleaned);
            }
        }

        JSObject toJson() {
            JSObject item = new JSObject();
            item.put("id", id);
            item.put("displayName", displayName);
            JSONArray tel = new JSONArray();
            for (String number : numbers) {
                tel.put(number);
            }
            item.put("tel", tel);
            return item;
        }
    }

    private static class SaveSession {
        final String id;
        final OutputStream output;
        final boolean publicSave;
        final Uri uri;
        final String path;
        final String mimeType;

        SaveSession(String id, OutputStream output, boolean publicSave, Uri uri, String path, String mimeType) {
            this.id = id;
            this.output = output;
            this.publicSave = publicSave;
            this.uri = uri;
            this.path = path;
            this.mimeType = mimeType;
        }
    }
}
