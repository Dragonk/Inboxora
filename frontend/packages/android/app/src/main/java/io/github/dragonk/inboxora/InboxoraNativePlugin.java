package io.github.dragonk.inboxora;

import android.Manifest;
import android.app.AlertDialog;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.app.AlarmManager;
import android.os.Environment;
import android.os.PowerManager;
import android.provider.Settings;
import android.service.notification.StatusBarNotification;
import android.util.Log;
import android.webkit.WebView;
import android.app.DownloadManager;
import android.content.ContentValues;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.CookieManager;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URLDecoder;
import java.net.URL;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.HashMap;
import java.util.Map;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

@CapacitorPlugin(
    name = "InboxoraNative",
    permissions = {
        @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
    }
)
public class InboxoraNativePlugin extends Plugin {
    static final String ACTION_OPEN_MESSAGE = "io.github.dragonk.inboxora.OPEN_MESSAGE";
    static final String ACTION_REPLY_MESSAGE = "io.github.dragonk.inboxora.REPLY_MESSAGE";
    static final String ACTION_DELETE_MESSAGE = "io.github.dragonk.inboxora.DELETE_MESSAGE";
    static final String ACTION_STAR_MESSAGE = "io.github.dragonk.inboxora.STAR_MESSAGE";
    static final String ACTION_COMPOSE = "io.github.dragonk.inboxora.COMPOSE";
    static final String ACTION_SYNC = "io.github.dragonk.inboxora.SYNC";
    static final String ACTION_INSTALL_UPDATE = "io.github.dragonk.inboxora.INSTALL_UPDATE";
    private static final String EXTRA_INTENT_SECRET = "io.github.dragonk.inboxora.INTENT_SECRET";
    private static final String TAG = "InboxoraUpdater";
    private static final String CHANNEL_NEW_MAIL = "inboxora_new_mail";
    private static final String CHANNEL_UPDATES = "inboxora_updates";
    static final String CHANNEL_LIVE_PUSH = "inboxora_live_push";
    static final String CHANNEL_CALENDAR_REMINDERS = "calendar_reminders";
    static final String CHANNEL_CALENDAR_ALARM = "calendar_alarm";
    private static final String NOTIFICATION_GROUP = "inboxora_new_mail";
    static final int NOTIFICATION_SUMMARY_ID = 0x494e424f; // "INBO"
    private static final String PREFS_NAME = "inboxora-native";
    private static final String PREF_HOST = "host";
    private static final String PREF_INTENT_SECRET = "intent_secret";
    private static final String PREF_PENDING_OPEN_MESSAGE = "pending_open_message";
    // A notification target is a short-lived handoff: long enough to survive a
    // cold start or a WebView reload, short enough not to reopen old mail later.
    private static final long PENDING_OPEN_MESSAGE_TTL_MS = 30L * 60 * 1000;
    private static final Object PENDING_OPEN_LOCK = new Object();
    private static final String PREF_UPDATE_APK_PATH = "update_apk_path";
    private static final String PREF_UPDATE_VERSION = "update_version";
    private static final String PREF_UPDATE_RELEASE_NAME = "update_release_name";
    private static final String PREF_UPDATE_DIGEST = "update_digest";
    private static final String SETUP_URL = "file:///android_asset/public/index.html";
    private static final String UPDATE_RELEASE_URL = "https://api.github.com/repos/Dragonk/Inboxora/releases/latest";
    
    /* Old dev fork url
    private static final String UPDATE_RELEASE_URL = "https://api.github.com/repos/Dragonk/Inboxora/releases/latest";
    */
    
    private static final String UPDATE_ERROR_MESSAGE = "Could not check for Inboxora updates. Please visit the website instead.";
    private static final Pattern VERSION_PATTERN = Pattern.compile("\\d+(?:\\.\\d+){0,2}");

    private static final List<JSObject> pendingActions = new ArrayList<>();
    // Set by the web app only while it has an authenticated, unlocked session.
    // Intents that arrive earlier (deep links, notification taps) wait in
    // pendingActions instead of being handed to the login or lock screen.
    private static volatile boolean sessionReady = false;
    private static InboxoraNativePlugin instance;
    private ReleaseInfo updateInfo = null;
    private File downloadedUpdate = null;
    private boolean updateCheckStarted = false;
    private boolean installPendingPermission = false;

    static android.app.Activity currentActivity() {
        return instance != null ? instance.getActivity() : null;
    }

    @Override
    public void load() {
        instance = this;
        createNotificationChannel(getContext());
        restoreDownloadedUpdateState();
        // Re-assert the native push registration every launch: this recovers from a
        // rotated FCM token or a stale server row.
        InboxoraPushManager.ensureRegistered(getContext());
        InboxoraNativePush.enqueueRegistration(getContext());
        // The live push service and the AlarmManager reminder set both need a
        // nudge after process death: they survive only while scheduled.
        try { InboxoraLivePushService.ensureStarted(getContext()); } catch (Throwable ignored) {}
        try { InboxoraNativePush.scheduleReminderSync(getContext()); } catch (Throwable ignored) {}
        try { InboxoraNativePush.enqueueReminderSync(getContext()); } catch (Throwable ignored) {}
        checkForUpdatesInBackground(false, null);
    }

    @PluginMethod
    public void getLanguage(PluginCall call) {
        JSObject result = new JSObject();
        result.put("language", InboxoraNativeLocale.language(getContext()));
        call.resolve(result);
    }

    @PluginMethod
    public void setLanguage(PluginCall call) {
        String language = call.getString("language", "");
        if (language == null || language.length() > 24) { call.reject("Invalid language"); return; }
        JSObject result = new JSObject();
        result.put("language", InboxoraNativeLocale.setLanguage(getContext(), language));
        createNotificationChannel(getContext());
        call.resolve(result);
    }

    @PluginMethod
    public void getHost(PluginCall call) {
        JSObject result = new JSObject();
        result.put("host", getSavedHost(getContext()));
        call.resolve(result);
    }

    @PluginMethod
    public void saveHost(PluginCall call) {
        try {
        String host = call.getString("host", "");
        String normalizedHost = normalizeHost(host);

        if (normalizedHost == null) {
            call.reject(InboxoraNativeLocale.text(getContext(), R.string.native_host_https_required));
            return;
        }

        if (normalizedHost.startsWith("http://")) {
            if (getActivity() == null || getActivity().isFinishing()) {
                call.reject(InboxoraNativeLocale.text(getContext(), R.string.native_http_cancelled));
                return;
            }
            getActivity().runOnUiThread(() -> new AlertDialog.Builder(getActivity())
                .setTitle(InboxoraNativeLocale.text(getContext(), R.string.native_http_title))
                .setMessage(InboxoraNativeLocale.text(getContext(), R.string.native_http_message) + "\n\n" + InboxoraNativeLocale.text(getContext(), R.string.native_http_detail))
                .setPositiveButton(InboxoraNativeLocale.text(getContext(), R.string.native_http_allow), (dialog, which) -> {
                    persistHostAndLoad(getContext(), normalizedHost);
                    JSObject result = new JSObject();
                    result.put("host", normalizedHost);
                    call.resolve(result);
                })
                .setNegativeButton(InboxoraNativeLocale.text(getContext(), R.string.native_cancel), (dialog, which) -> call.reject(InboxoraNativeLocale.text(getContext(), R.string.native_http_cancelled)))
                .setOnCancelListener((dialog) -> call.reject(InboxoraNativeLocale.text(getContext(), R.string.native_http_cancelled)))
                .show());
            return;
        }

        persistHostAndLoad(getContext(), normalizedHost);
        JSObject result = new JSObject();
        result.put("host", normalizedHost);
        call.resolve(result);
        } catch (Exception error) {
            call.reject(InboxoraNativeLocale.text(getContext(), R.string.native_host_save_failed));
        }
    }

    private static void persistHostAndLoad(Context context, String normalizedHost) {
        String previousHost = getSavedHost(context);
        // Switching servers must not leave a native push subscription (and the
        // device token that authenticates it) alive for the previous account.
        if (previousHost != null && !previousHost.equals(normalizedHost)) {
            try { InboxoraPushManager.unregister(context); } catch (Throwable ignored) {}
            InboxoraNotificationDedupStore.clear(context);
            // An intent queued for the previous server must not run against the next one.
            discardPendingActions();
        }
        getPrefs(context).edit().putString(PREF_HOST, normalizedHost).apply();
        android.app.Activity activity = instance != null ? instance.getActivity() : null;
        if (activity instanceof MainActivity) {
            ((MainActivity) activity).configureNativeMessageBridge(normalizedHost);
        }
        // Background side effects must never stop the host from being saved or
        // the app from navigating to the server.
        try { InboxoraBackgroundSync.schedule(context); } catch (Throwable ignored) {}
        try { InboxoraPushManager.ensureRegistered(context); } catch (Throwable ignored) {}
        try { InboxoraNativePush.enqueueRegistration(context); } catch (Throwable ignored) {}
        try { InboxoraLivePushService.ensureStarted(context); } catch (Throwable ignored) {}
        try { InboxoraNativePush.enqueueReminderSync(context); } catch (Throwable ignored) {}

        // Load the server natively. The setup screen also calls
        // window.location.replace(), but a JS-initiated navigation can race the
        // preference write and be treated as an external URL, which made
        // "Continue" look like it did nothing. A direct loadUrl() bypasses the
        // URL-override hook and always lands in the configured host.
        WebView webView = instance != null && instance.getBridge() != null ? instance.getBridge().getWebView() : null;
        if (webView != null) {
            webView.post(() -> {
                try { webView.loadUrl(normalizedHost); } catch (Throwable ignored) {}
            });
        }
    }

    private static void resetHostAndLoad(Context context) {
        // Forget the server-side device registration and every local trace of it
        // before the host is dropped.
        try { InboxoraLivePushService.stop(context); } catch (Throwable ignored) {}
        try { InboxoraReminderScheduler.cancelAll(context); } catch (Throwable ignored) {}
        try { InboxoraPushManager.unregister(context); } catch (Throwable ignored) {}
        InboxoraNotificationDedupStore.clear(context);
        getPrefs(context).edit().remove(PREF_HOST).apply();
        discardPendingActions();
        android.app.Activity activity = instance != null ? instance.getActivity() : null;
        if (activity instanceof MainActivity) {
            ((MainActivity) activity).configureNativeMessageBridge(null);
        }
        WebView webView = instance != null && instance.getBridge() != null ? instance.getBridge().getWebView() : null;
        if (webView != null) {
            if (activity != null) activity.runOnUiThread(() -> webView.loadUrl(SETUP_URL));
            else webView.post(() -> webView.loadUrl(SETUP_URL));
        }
    }

    @PluginMethod
    public void resetHost(PluginCall call) {
        resetHostAndLoad(getContext());
        call.resolve();
    }

    @PluginMethod
    public void setUnreadCount(PluginCall call) {
        Integer count = call.getInt("count");
        if (count != null) {
            InboxoraBackgroundWorker.updateUnreadBaseline(getContext(), count);
            InboxoraBackgroundSync.schedule(getContext());
        }
        call.resolve();
    }

    @PluginMethod
    public void checkForUpdates(PluginCall call) {
        checkForUpdatesInBackground(Boolean.TRUE.equals(call.getBoolean("verbose")), call);
    }

    private void checkForUpdatesInBackground(boolean verbose, PluginCall call) {
        if (!verbose && updateCheckStarted) {
            if (call != null) {
                JSObject result = new JSObject();
                result.put("updateAvailable", false);
                result.put("skipped", true);
                call.resolve(result);
            }
            return;
        }

        updateCheckStarted = true;
        if (verbose) {
            sendUpdateStatus(updateStatus("checking"));
        }

        new Thread(() -> {
            try {
                Log.i(TAG, "Checking for updates from " + UPDATE_RELEASE_URL);
                ReleaseInfo release = fetchLatestRelease();
                Log.i(TAG, "Latest release " + release.version + ", installed " + getInstalledVersion() + ", APK " + release.downloadUrl);
                if (!isNewerVersion(release.version, getInstalledVersion())) {
                    clearDownloadedUpdateState();
                    if (verbose) {
                        sendUpdateStatus(updateStatus("up-to-date"));
                    }

                    if (call != null) {
                        JSObject result = new JSObject();
                        result.put("updateAvailable", false);
                        call.resolve(result);
                    }
                    return;
                }

                if (release.downloadUrl == null) {
                    sendUpdateError("A Inboxora update is available, but no Android APK was found.");
                    if (call != null) {
                        JSObject result = new JSObject();
                        result.put("updateAvailable", true);
                        result.put("downloadAvailable", false);
                        call.resolve(result);
                    }
                    return;
                }

                updateInfo = release;
                downloadedUpdate = null;
                sendUpdateStatus(updateStatus("available", release.toStatusData()));

                if (call != null) {
                    JSObject result = new JSObject();
                    result.put("updateAvailable", true);
                    result.put("downloadAvailable", true);
                    call.resolve(result);
                }

                downloadUpdate(release);
            } catch (Exception error) {
                Log.e(TAG, "Update check failed", error);
                sendUpdateError(UPDATE_ERROR_MESSAGE);
                if (call != null) {
                    JSObject result = new JSObject();
                    result.put("updateAvailable", false);
                    result.put("error", error.getMessage());
                    call.resolve(result);
                }
            }
        }).start();
    }

    @PluginMethod
    public void installDownloadedUpdate(PluginCall call) {
        JSObject result = showUpdateReadyDialog();
        call.resolve(result);
    }

    @PluginMethod
    public void openDownloadedUpdate(PluginCall call) {
        JSObject result = showUpdateReadyDialog();
        call.resolve(result);
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (hasNotificationPermission()) {
            call.resolve(notificationPermissionResult("granted"));
            return;
        }

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            call.resolve(notificationPermissionResult("denied"));
            return;
        }

        requestPermissionForAlias("notifications", call, "notificationPermissionCallback");
    }

    @PluginMethod
    public void checkNotificationPermission(PluginCall call) {
        call.resolve(notificationPermissionResult(getNotificationPermissionState()));
    }

    static String notificationPermissionState(Context context) {
        if (hasNotificationPermission(context)) return "granted";
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return "denied";
        return "default";
    }

    @PluginMethod
    public void openNotificationSettings(PluginCall call) {
        openNotificationSettings(getContext());
        call.resolve();
    }

    static void openNotificationSettings(Context context) {
        Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, context.getPackageName());
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);

        try {
            context.startActivity(intent);
        } catch (ActivityNotFoundException err) {
            Intent fallbackIntent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                .setData(Uri.parse("package:" + context.getPackageName()));
            fallbackIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try { context.startActivity(fallbackIntent); } catch (Exception ignored) {}
        }
    }

    // Native push status for the settings screen. Exposes no endpoint or token.
    @PluginMethod
    public void getPushStatus(PluginCall call) {
        call.resolve(pushStatus(getContext()));
    }

    static JSObject pushStatus(Context context) {
        JSObject result = new JSObject();
        result.put("status", InboxoraPushManager.status(context));
        result.put("transport", InboxoraNativePush.transport(context));
        result.put("deviceId", InboxoraNativePush.deviceId(context));
        result.put("hasDeviceToken", InboxoraNativePush.deviceToken(context) != null);
        result.put("hasEndpoint", InboxoraNativePush.endpoint(context) != null);
        result.put("live", InboxoraNativePush.liveStatus(context));
        return result;
    }

    // Settings action: retry provider + server registration now.
    @PluginMethod
    public void registerPush(PluginCall call) {
        InboxoraPushManager.ensureRegistered(getContext());
        InboxoraNativePush.enqueueRegistration(getContext());
        JSObject result = new JSObject();
        result.put("status", InboxoraPushManager.status(getContext()));
        call.resolve(result);
    }

    // Settings action / logout: drop the provider registration and the local
    // device token so no notification can arrive for the old session.
    @PluginMethod
    public void clearPush(PluginCall call) {
        call.resolve(clearPush(getContext()));
    }

    static JSObject clearPush(Context context) {
        try { InboxoraLivePushService.stop(context); } catch (Throwable ignored) {}
        try { InboxoraReminderScheduler.cancelAll(context); } catch (Throwable ignored) {}
        InboxoraPushManager.unregister(context);
        InboxoraNotificationDedupStore.clear(context);
        JSObject result = new JSObject();
        result.put("status", InboxoraPushManager.status(context));
        return result;
    }

    // Open the live-push channel settings so the persistent foreground card can
    // be hidden without stopping the socket.
    @PluginMethod
    public void openLiveChannelSettings(PluginCall call) {
        InboxoraLivePushService.openChannelSettings(getContext());
        call.resolve();
    }

    // Settings action / read-state cleanup: dismiss the native notification of
    // messages that were read elsewhere (the WebView calls this when its own
    // mail_state_changed handling notices the change first).
    @PluginMethod
    public void cancelMessageNotifications(PluginCall call) {
        JSArray ids = call.getArray("messageIds", null);
        cancelMessageNotifications(getContext(), ids);
        call.resolve();
    }

    static void cancelMessageNotifications(Context context, JSONArray ids) {
        if (context == null || ids == null) return;
        for (int i = 0; i < ids.length(); i++) {
            String id = ids.optString(i, null);
            if (id != null && !id.isEmpty()) InboxoraLivePushService.cancelMessageNotification(context, id);
        }
        // The group summary has no message of its own; drop it once no card remains.
        synchronized (InboxoraNotificationDedupStore.LOCK) {
            cancelNewMailSummaryIfEmpty(context);
        }
    }

    /** Cancel the new-mail group summary only when no new-mail card is active. */
    static void cancelNewMailSummaryIfEmpty(Context context) {
        if (context == null) return;
        try {
            NotificationManagerCompat manager = NotificationManagerCompat.from(context);
            for (StatusBarNotification active : manager.getActiveNotifications()) {
                if (active == null || active.getId() == NOTIFICATION_SUMMARY_ID) continue;
                Notification notification = active.getNotification();
                if (notification != null && NOTIFICATION_GROUP.equals(notification.getGroup())) return;
            }
            manager.cancel(NOTIFICATION_SUMMARY_ID);
        } catch (Exception ignored) {}
    }

    // Settings action: refresh the AlarmManager calendar reminder set now.
    @PluginMethod
    public void syncReminders(PluginCall call) {
        call.resolve(syncReminders(getContext()));
    }

    static JSObject syncReminders(Context context) {
        InboxoraNativePush.enqueueReminderSync(context);
        JSObject result = new JSObject();
        result.put("scheduled", InboxoraReminderScheduler.scheduledCount(context));
        return result;
    }

    // Reminder health for the settings screen. No secrets.
    @PluginMethod
    public void getReminderStatus(PluginCall call) {
        call.resolve(reminderStatus(getContext()));
    }

    static JSObject reminderStatus(Context context) {
        JSObject result = new JSObject();
        result.put("exactAlarmsGranted", exactAlarmsGranted(context));
        result.put("remindersScheduled", InboxoraReminderScheduler.scheduledCount(context));
        PowerManager power = context.getSystemService(PowerManager.class);
        result.put("batteryOptimized", power == null || !power.isIgnoringBatteryOptimizations(context.getPackageName()));
        result.put("live", InboxoraNativePush.liveStatus(context));
        return result;
    }

    private static boolean exactAlarmsGranted(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true;
        AlarmManager manager = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        return manager == null || manager.canScheduleExactAlarms();
    }

    // Deep-link to the Android 12+ exact alarm permission prompt.
    @PluginMethod
    public void requestExactAlarmPermission(PluginCall call) {
        call.resolve(requestExactAlarmPermission(getContext()));
    }

    static JSObject requestExactAlarmPermission(Context context) {
        boolean granted = exactAlarmsGranted(context);
        if (!granted) {
            try {
                Intent intent = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM);
                intent.setData(Uri.parse("package:" + context.getPackageName()));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(intent);
            } catch (Exception ignored) {}
        }
        JSObject result = new JSObject();
        result.put("granted", granted);
        return result;
    }

    // Deep-link to the battery-optimization exemption prompt.
    @PluginMethod
    public void requestIgnoreBatteryOptimizations(PluginCall call) {
        call.resolve(requestIgnoreBatteryOptimizations(getContext()));
    }

    static JSObject requestIgnoreBatteryOptimizations(Context context) {
        PowerManager power = context.getSystemService(PowerManager.class);
        boolean ignoring = power != null && power.isIgnoringBatteryOptimizations(context.getPackageName());
        if (!ignoring) {
            try {
                Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                intent.setData(Uri.parse("package:" + context.getPackageName()));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(intent);
            } catch (Exception ignored) {}
        }
        JSObject result = new JSObject();
        result.put("ignored", ignoring);
        return result;
    }
    @PluginMethod
    public void showNewMail(PluginCall call) {
        String title = call.getString("title", InboxoraNativeLocale.text(getContext(), R.string.native_new_mail));
        String body = call.getString("body", InboxoraNativeLocale.text(getContext(), R.string.native_new_mail_body));
        String messageId = call.getString("messageId", null);
        String accountId = call.getString("accountId", null);
        String folder = call.getString("folder", "INBOX");
        JSObject message = call.getObject("message");

        boolean shown = postNewMailNotification(getContext(), title, body, messageId, accountId, folder, message);
        JSObject result = new JSObject();
        result.put("shown", shown);
        call.resolve(result);
    }

    static boolean postNewMailNotification(Context context, String title, String body, String messageId, String accountId, String folder, JSObject message) {
        if (!hasNotificationPermission(context)) return false;

        final String eventId = (messageId == null || messageId.isEmpty()) ? null : messageId;
        synchronized (InboxoraNotificationDedupStore.LOCK) {
        InboxoraNotificationDedup dedup = InboxoraNotificationDedupStore.load(context);
        long now = System.currentTimeMillis();
        // The same persisted message can reach the device over the live WebSocket,
        // native push and the reconciliation worker. One stable event id => one card.
        if (eventId != null && dedup.isDuplicate(eventId, now)) return false;

        Intent intent = new Intent(context, MainActivity.class);
        intent.setAction(ACTION_OPEN_MESSAGE);
        authenticateIntent(context, intent);
        intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        putExtra(intent, "messageId", messageId);
        putExtra(intent, "accountId", accountId);
        putExtra(intent, "folder", folder);
        if (message != null) putExtra(intent, "message", message.toString());

        // Deterministic id: a repeat for the same message updates the existing
        // notification instead of stacking a second one.
        int notificationId = eventId != null
            ? InboxoraNotificationDedup.stableNotificationId(eventId)
            : Math.abs(UUID.randomUUID().hashCode());
        PendingIntent pendingIntent = PendingIntent.getActivity(
            context,
            notificationId,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        PendingIntent replyPendingIntent = messageActionPendingIntent(
            context,
            notificationId,
            ACTION_REPLY_MESSAGE,
            messageId,
            accountId,
            folder,
            message
        );
        PendingIntent deletePendingIntent = messageActionPendingIntent(
            context,
            notificationId,
            ACTION_DELETE_MESSAGE,
            messageId,
            accountId,
            folder,
            message
        );
        PendingIntent starPendingIntent = messageActionPendingIntent(
            context,
            notificationId,
            ACTION_STAR_MESSAGE,
            messageId,
            accountId,
            folder,
            message
        );

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_NEW_MAIL)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(pendingIntent)
            .addAction(R.mipmap.ic_launcher, InboxoraNativeLocale.text(context, R.string.native_reply), replyPendingIntent)
            .addAction(R.mipmap.ic_launcher, InboxoraNativeLocale.text(context, R.string.native_delete), deletePendingIntent)
            .addAction(R.mipmap.ic_launcher, InboxoraNativeLocale.text(context, R.string.native_star), starPendingIntent)
            .setAutoCancel(true)
            .setGroup(NOTIFICATION_GROUP)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT);

        try {
            NotificationManagerCompat manager = NotificationManagerCompat.from(context);
            manager.notify(notificationId, builder.build());
            // A group summary collapses several arrivals into one expandable card
            // (and keeps the shade tidy when a batch lands at once).
            NotificationCompat.Builder summary = new NotificationCompat.Builder(context, CHANNEL_NEW_MAIL)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setContentIntent(pendingIntent)
                .setGroup(NOTIFICATION_GROUP)
                .setGroupSummary(true)
                .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT);
            manager.notify(NOTIFICATION_SUMMARY_ID, summary.build());
        } catch (SecurityException ignored) {}

        if (eventId != null) {
            dedup.remember(eventId, now);
            InboxoraNotificationDedupStore.save(context, dedup);
        }
        return true;
        }
    }

    private static PendingIntent messageActionPendingIntent(Context context, int notificationId, String action, String messageId, String accountId, String folder, JSObject message) {
        boolean backgroundAction = ACTION_DELETE_MESSAGE.equals(action) || ACTION_STAR_MESSAGE.equals(action);
        Intent intent = new Intent(
            context,
            backgroundAction ? InboxoraNotificationActionReceiver.class : MainActivity.class
        );
        intent.setAction(action);
        authenticateIntent(context, intent);
        if (!backgroundAction) {
            intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        }
        intent.putExtra("notificationId", notificationId);
        putExtra(intent, "messageId", messageId);
        putExtra(intent, "accountId", accountId);
        putExtra(intent, "folder", folder);
        if (message != null) putExtra(intent, "message", message.toString());

        int requestCode = Math.abs((action + ":" + notificationId).hashCode());
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        return backgroundAction
            ? PendingIntent.getBroadcast(context, requestCode, intent, flags)
            : PendingIntent.getActivity(context, requestCode, intent, flags);
    }

    @PluginMethod
    public void getPendingActions(PluginCall call) {
        call.resolve(pendingActionsResult());
    }

    private static JSObject pendingActionsResult() {
        JSObject result = new JSObject();
        synchronized (pendingActions) {
            result.put("actions", new JSArray(new ArrayList<>(pendingActions)));
        }
        return result;
    }

    // The web app declares whether an authenticated, unlocked session is on
    // screen. Queued intents are released once it is, and held back again on
    // logout or lock so they cannot act on a later, unrelated session.
    @PluginMethod
    public void setSessionReady(PluginCall call) {
        setSessionReady(getContext(), Boolean.TRUE.equals(call.getBoolean("ready", false)));
        call.resolve();
    }

    static void setSessionReady(Context context, boolean ready) {
        // Only the configured Inboxora origin may open the gate: an SSO page
        // loaded in the same WebView during login must not.
        if (ready && !isConfiguredHost(context, currentWebViewUrl())) ready = false;
        sessionReady = ready;
        if (ready && instance != null) instance.injectPendingActionsToWebView();
    }

    private static String currentWebViewUrl() {
        if (instance == null || instance.getBridge() == null || instance.getBridge().getWebView() == null) return null;
        return instance.getBridge().getWebView().getUrl();
    }

    @PluginMethod
    public void ackAction(PluginCall call) {
        ackAction(call.getString("id", null));
        call.resolve();
    }

    private static void ackAction(String id) {
        if (id == null) return;
        synchronized (pendingActions) {
            pendingActions.removeIf((action) -> id.equals(action.getString("id")));
        }
    }

    static String getSavedHost(Context context) {
        return normalizeHost(getPrefs(context).getString(PREF_HOST, null));
    }

    static boolean isPrivilegedNativeAction(String action) {
        return ACTION_OPEN_MESSAGE.equals(action)
            || ACTION_REPLY_MESSAGE.equals(action)
            || ACTION_DELETE_MESSAGE.equals(action)
            || ACTION_STAR_MESSAGE.equals(action)
            || ACTION_COMPOSE.equals(action)
            || ACTION_SYNC.equals(action)
            || ACTION_INSTALL_UPDATE.equals(action);
    }

    static boolean isRepeatableLaunch(String action, String scheme, String route) {
        if (ACTION_COMPOSE.equals(action) || ACTION_SYNC.equals(action)) return true;
        if ((Intent.ACTION_VIEW.equals(action) || Intent.ACTION_SENDTO.equals(action)) && "mailto".equalsIgnoreCase(scheme)) return true;
        if (!Intent.ACTION_VIEW.equals(action) || !"inboxora".equalsIgnoreCase(scheme)) return false;
        return "compose".equalsIgnoreCase(route) || "calendar".equalsIgnoreCase(route)
            || "contacts".equalsIgnoreCase(route) || "sync".equalsIgnoreCase(route);
    }

    static boolean isTrustedNativeIntent(Context context, Intent intent) {
        if (context == null || intent == null || !isPrivilegedNativeAction(intent.getAction())) {
            return false;
        }
        return NativeSecurity.secretsMatch(
            getIntentSecret(context),
            intent.getStringExtra(EXTRA_INTENT_SECRET)
        );
    }

    private static void authenticateIntent(Context context, Intent intent) {
        intent.putExtra(EXTRA_INTENT_SECRET, getIntentSecret(context));
    }

    private static String getIntentSecret(Context context) {
        SharedPreferences prefs = getPrefs(context);
        String existing = prefs.getString(PREF_INTENT_SECRET, null);
        if (existing != null && !existing.isEmpty()) return existing;

        String generated = UUID.randomUUID().toString();
        prefs.edit().putString(PREF_INTENT_SECRET, generated).apply();
        return generated;
    }

    /**
     * Keeps a tapped notification's target until the web app confirms it opened
     * it. The in-memory action queue is lost on process death or a WebView reload,
     * and the notification itself is auto-cancelled on tap, so without this the
     * target would disappear silently.
     */
    static void rememberPendingOpenMessage(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String messageId = intent.getStringExtra("messageId");
        if (messageId == null || messageId.isEmpty()) return;

        try {
            JSObject record = pendingOpenRecord(
                messageId,
                intent.getStringExtra("accountId"),
                intent.getStringExtra("folder"),
                intent.getStringExtra("message"),
                System.currentTimeMillis()
            );
            synchronized (PENDING_OPEN_LOCK) {
                getPrefs(context).edit().putString(PREF_PENDING_OPEN_MESSAGE, record.toString()).apply();
            }
        } catch (JSONException ignored) {}
    }

    /** One serialized target; kept separate from storage so it can be unit-tested. */
    static JSObject pendingOpenRecord(String messageId, String accountId, String folder, String messageJson, long at) throws JSONException {
        JSObject record = new JSObject();
        record.put("messageId", messageId);
        if (accountId != null) record.put("accountId", accountId);
        if (folder != null) record.put("folder", folder);
        if (messageJson != null) {
            try { record.put("message", new JSObject(messageJson)); } catch (JSONException ignored) {}
        }
        record.put("at", at);
        return record;
    }

    static boolean pendingOpenIsFresh(JSObject record, long now) {
        long at = record == null ? 0 : record.optLong("at", 0);
        // A timestamp from the "future" (clock moved backwards) is not trusted.
        return at > 0 && now >= at && now - at <= PENDING_OPEN_MESSAGE_TTL_MS;
    }

    static JSObject readPendingOpenMessage(Context context) {
        if (context == null) return null;
        synchronized (PENDING_OPEN_LOCK) {
            SharedPreferences prefs = getPrefs(context);
            String raw = prefs.getString(PREF_PENDING_OPEN_MESSAGE, null);
            if (raw == null || raw.isEmpty()) return null;
            try {
                JSObject record = new JSObject(raw);
                if (!pendingOpenIsFresh(record, System.currentTimeMillis())) {
                    prefs.edit().remove(PREF_PENDING_OPEN_MESSAGE).apply();
                    return null;
                }
                return record;
            } catch (JSONException malformed) {
                prefs.edit().remove(PREF_PENDING_OPEN_MESSAGE).apply();
                return null;
            }
        }
    }

    /** Clears the handoff only when it still names the same message. */
    static void clearPendingOpenMessage(Context context, String messageId) {
        if (context == null) return;
        synchronized (PENDING_OPEN_LOCK) {
            SharedPreferences prefs = getPrefs(context);
            String raw = prefs.getString(PREF_PENDING_OPEN_MESSAGE, null);
            if (raw == null) return;
            if (messageId == null) {
                prefs.edit().remove(PREF_PENDING_OPEN_MESSAGE).apply();
                return;
            }
            try {
                JSObject record = new JSObject(raw);
                if (messageId.equals(record.optString("messageId", null))) {
                    prefs.edit().remove(PREF_PENDING_OPEN_MESSAGE).apply();
                }
            } catch (JSONException malformed) {
                prefs.edit().remove(PREF_PENDING_OPEN_MESSAGE).apply();
            }
        }
    }

    @PluginMethod
    public void getPendingOpenMessage(PluginCall call) {
        JSObject pending = readPendingOpenMessage(getContext());
        if (pending == null) {
            call.resolve();
            return;
        }
        call.resolve(pending);
    }

    @PluginMethod
    public void ackPendingOpenMessage(PluginCall call) {
        clearPendingOpenMessage(getContext(), call.getString("messageId", null));
        call.resolve();
    }

    static void injectPendingActions(WebView webView, Context context) {
        if (webView == null || context == null || !isConfiguredHost(context, webView.getUrl())) return;
        // Do not hand an intent to the page before the user is signed in and the
        // session is unlocked; it stays queued until setSessionReady(true).
        if (!sessionReady) return;

        injectCapacitorCompat(webView);

        List<JSObject> actions;
        synchronized (pendingActions) {
            if (pendingActions.isEmpty()) return;
            actions = new ArrayList<>(pendingActions);
            pendingActions.clear();
        }

        String actionJson = new JSArray(actions).toString();
        String script = "(function(actions){"
            + "window.__inboxoraPendingNativeActions=(window.__inboxoraPendingNativeActions||[]).concat(actions);"
            + "var delivered=false;"
            + "var deliver=function(force){"
            + "if(delivered)return true;"
            + "if(!force&&window.__inboxoraNativeBridgeReady!==true)return false;"
            + "delivered=true;"
            + "actions.forEach(function(payload){"
            + "window.dispatchEvent(new CustomEvent('inboxora:native-action',{detail:payload}));"
            + "});"
            + "window.dispatchEvent(new CustomEvent('inboxora:native-actions-ready'));"
            + "return true;"
            + "};"
            + "if(!deliver(false)){"
            + "var attempts=0;"
            + "var timer=window.setInterval(function(){attempts+=1;if(deliver(false)||attempts>=100){if(!delivered)deliver(true);window.clearInterval(timer);}},100);"
            + "}"
            + "})( " + actionJson + " );";

        webView.post(() -> webView.evaluateJavascript(script, null));
    }

    private static volatile String compatScriptCache;

    static String buildCompatScript(Context context) {
        String cached = compatScriptCache;
        if (cached != null) return cached;
        try (InputStream stream = context.getAssets().open("native-bridge-compat.js")) {
            String script = readStream(stream);
            compatScriptCache = script;
            return script;
        } catch (Exception error) {
            Log.w(TAG, "Native bridge compatibility script could not be loaded", error);
            return "";
        }
    }

    static void injectCapacitorCompat(WebView webView) {
        if (webView == null || webView.getContext() == null) return;
        if (!InboxoraNativeMessageBridge.hasActiveListener()) return;
        String script = buildCompatScript(webView.getContext());
        if (script.isEmpty()) return;
        webView.post(() -> webView.evaluateJavascript(script, null));
    }

    static void sendOpenMessageAction(Intent intent) {
        JSObject action = newAction("open-message");
        copyStringExtra(intent, action, "messageId");
        copyStringExtra(intent, action, "accountId");
        copyStringExtra(intent, action, "folder");

        String messageJson = intent.getStringExtra("message");
        if (messageJson != null) {
            try {
                action.put("message", new JSObject(messageJson));
            } catch (JSONException ignored) {}
        }

        dispatchAction(action);
    }

    static void sendReplyMessageAction(Intent intent) {
        sendMessageNotificationAction(intent, "reply-message");
    }

    static void sendDeleteMessageAction(Intent intent) {
        sendMessageNotificationAction(intent, "delete-message");
    }

    static void sendStarMessageAction(Intent intent) {
        sendMessageNotificationAction(intent, "star-message");
    }

    private static void sendMessageNotificationAction(Intent intent, String actionName) {
        int notificationId = intent.getIntExtra("notificationId", -1);
        if (notificationId != -1 && instance != null) {
            NotificationManagerCompat.from(instance.getContext()).cancel(notificationId);
        }

        JSObject action = newAction(actionName);
        copyStringExtra(intent, action, "messageId");
        copyStringExtra(intent, action, "accountId");
        copyStringExtra(intent, action, "folder");

        String messageJson = intent.getStringExtra("message");
        if (messageJson != null) {
            try {
                action.put("message", new JSObject(messageJson));
            } catch (JSONException ignored) {}
        }

        dispatchAction(action);
    }

    static void sendMailtoAction(Uri uri) {
        JSObject composeData = parseMailto(uri);
        if (composeData == null) return;

        JSObject action = newAction("new-mail");
        action.put("composeData", composeData);
        action.put("source", "mailto");
        dispatchAction(action);
    }

    static void sendComposeAction() {
        JSObject action = newAction("new-mail");
        action.put("composeData", new JSObject());
        action.put("source", "shortcut");
        dispatchAction(action);
    }

    static void sendNavigationAction(String route) {
        if (!"calendar".equals(route) && !"contacts".equals(route)) return;
        JSObject action = newAction("calendar".equals(route) ? "open-calendar" : "open-contacts");
        action.put("source", "shortcut");
        dispatchAction(action);
    }

    static void sendSyncAction() {
        JSObject action = newAction("sync");
        action.put("source", "shortcut");
        dispatchAction(action);
    }

    static void installDownloadedUpdateFromIntent() {
        if (instance != null) {
            instance.showUpdateReadyDialog();
        }
    }

    static void resumePendingUpdateInstall() {
        if (instance != null) {
            instance.continuePendingUpdateInstall();
        }
    }

    private static void dispatchAction(JSObject action) {
        synchronized (pendingActions) {
            pendingActions.add(action);
        }

        if (instance != null) {
            instance.injectPendingActionsToWebView();
        }
    }

    private static void discardPendingActions() {
        synchronized (pendingActions) {
            pendingActions.clear();
        }
        sessionReady = false;
    }

    // The WebView that vouched for the session is gone (activity destroyed);
    // no queued intent may be injected until a new session says it is ready.
    static void clearSessionReady() {
        sessionReady = false;
    }

    private void injectPendingActionsToWebView() {
        if (getBridge() == null) return;
        injectPendingActions(getBridge().getWebView(), getContext());
    }

    private static JSObject newAction(String actionName) {
        JSObject action = new JSObject();
        action.put("id", UUID.randomUUID().toString());
        action.put("action", actionName);
        return action;
    }

    private static JSObject parseMailto(Uri uri) {
        if (uri == null || !"mailto".equalsIgnoreCase(uri.getScheme())) return null;

        String schemeSpecificPart = uri.getEncodedSchemeSpecificPart();
        String[] parts = (schemeSpecificPart == null ? "" : schemeSpecificPart).split("\\?", 2);
        String addressPart = parts.length > 0 ? parts[0] : "";
        String queryPart = parts.length > 1 ? parts[1] : "";

        JSObject composeData = new JSObject();
        composeData.put("to", new JSArray(unique(splitAddresses(decodePath(addressPart)))));
        composeData.put("cc", new JSArray());
        composeData.put("bcc", new JSArray());
        composeData.put("subject", "");
        composeData.put("body", "");

        for (String pair : queryPart.split("&")) {
            if (pair.isEmpty()) continue;

            String[] queryParts = pair.split("=", 2);
            String normalizedName = decodeQuery(queryParts[0]).toLowerCase();
            String value = queryParts.length > 1 ? decodeQuery(queryParts[1]) : "";

            if ("to".equals(normalizedName)) {
                composeData.put("to", new JSArray(unique(merge(composeData.optJSONArray("to"), splitAddresses(value)))));
            } else if ("cc".equals(normalizedName)) {
                composeData.put("cc", new JSArray(unique(splitAddresses(value))));
            } else if ("bcc".equals(normalizedName)) {
                composeData.put("bcc", new JSArray(unique(splitAddresses(value))));
            } else if ("subject".equals(normalizedName)) {
                composeData.put("subject", value);
            } else if ("body".equals(normalizedName)) {
                composeData.put("body", value);
            }
        }

        return composeData;
    }

    private static List<String> splitAddresses(String value) {
        List<String> addresses = new ArrayList<>();
        if (value == null) return addresses;
        for (String item : value.split(",")) {
            String address = item.trim();
            if (!address.isEmpty()) addresses.add(address);
        }
        return addresses;
    }

    private static List<String> merge(org.json.JSONArray current, List<String> next) {
        List<String> merged = new ArrayList<>();
        if (current != null) {
            for (int i = 0; i < current.length(); i++) {
                String value = current.optString(i, "");
                if (!value.isEmpty()) merged.add(value);
            }
        }
        merged.addAll(next);
        return merged;
    }

    private static List<String> unique(List<String> values) {
        Set<String> set = new LinkedHashSet<>(values);
        return new ArrayList<>(set);
    }

    private static String decodePath(String value) {
        return decodeQuery((value == null ? "" : value).replace("+", "%2B"));
    }

    private static String decodeQuery(String value) {
        try {
            return URLDecoder.decode(value == null ? "" : value, "UTF-8");
        } catch (Exception ignored) {
            return value == null ? "" : value;
        }
    }

    private static String normalizeHost(String host) {
        return NativeSecurity.normalizeHost(host);
    }

    private static SharedPreferences getPrefs(Context context) {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    private ReleaseInfo fetchLatestRelease() throws Exception {
        JSONObject release = requestJson(UPDATE_RELEASE_URL);
        org.json.JSONArray assets = release.optJSONArray("assets");
        JSONObject apkAsset = null;

        if (assets != null) {
            for (int i = 0; i < assets.length(); i++) {
                JSONObject asset = assets.optJSONObject(i);
                if (asset == null) continue;

                String name = asset.optString("name", "");
                String downloadUrl = asset.optString("browser_download_url", "");
                if (name.toLowerCase().endsWith(".apk") && !downloadUrl.isEmpty()) {
                    apkAsset = asset;
                    break;
                }
            }
        }

        ReleaseInfo info = new ReleaseInfo();
        info.version = release.optString("tag_name", release.optString("name", ""));
        info.releaseName = release.optString("name", info.version);
        info.releaseNotes = release.optString("body", "");
        info.releaseDate = release.optString("published_at", "");

        if (apkAsset != null) {
            info.assetName = apkAsset.optString("name", "Inboxora.apk");
            info.downloadUrl = apkAsset.optString("browser_download_url", null);
            info.digest = apkAsset.optString("digest", null);
        }

        return info;
    }

    private JSONObject requestJson(String url) throws Exception {
        HttpURLConnection connection = openFollowingHttpsRedirects(url);
        int status = connection.getResponseCode();

        if (status < 200 || status >= 300) {
            connection.disconnect();
            throw new Exception("Update request failed with status " + status);
        }

        try (InputStream stream = connection.getInputStream()) {
            return new JSONObject(readStream(stream));
        } finally {
            connection.disconnect();
        }
    }

    private void downloadUpdate(ReleaseInfo release) {
        sendUpdateStatus(updateStatus("downloading"));

        new Thread(() -> {
            try {
                Log.i(TAG, "Downloading update APK from " + release.downloadUrl);
                File directory = getContext().getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                if (directory == null) directory = getContext().getCacheDir();
                directory = new File(directory, "updates");
                if (!directory.exists()) directory.mkdirs();

                File output = uniqueFile(directory, sanitizeApkName(release.assetName));
                HttpURLConnection connection = openFollowingHttpsRedirects(release.downloadUrl);
                int status = connection.getResponseCode();
                if (status < 200 || status >= 300) {
                    connection.disconnect();
                    throw new Exception("APK download failed with status " + status);
                }

                try (
                    InputStream input = new BufferedInputStream(connection.getInputStream());
                    FileOutputStream outputStream = new FileOutputStream(output)
                ) {
                    byte[] buffer = new byte[8192];
                    int read;
                    while ((read = input.read(buffer)) != -1) {
                        outputStream.write(buffer, 0, read);
                    }
                } finally {
                    connection.disconnect();
                }

                verifyReleaseDigest(release, output);
                downloadedUpdate = output;
                persistDownloadedUpdateState(release, output);
                Log.i(TAG, "Downloaded update APK to " + output.getAbsolutePath());
                sendUpdateStatus(updateStatus("downloaded", release.toStatusData(output.getAbsolutePath())));
                postUpdateReadyNotification(release);
            } catch (Exception error) {
                Log.e(TAG, "Update download failed", error);
                sendUpdateError("The Inboxora update could not be downloaded.");
            }
        }).start();
    }

    private HttpURLConnection openConnection(String url) throws Exception {
        if (!NativeSecurity.isHttpsUrl(url)) {
            throw new Exception("Update URLs must use HTTPS.");
        }
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(15000);
        connection.setReadTimeout(30000);
        connection.setRequestProperty("Accept", "application/vnd.github+json");
        connection.setRequestProperty("User-Agent", "Inboxora/" + getInstalledVersion());
        return connection;
    }

    private HttpURLConnection openFollowingHttpsRedirects(String initialUrl) throws Exception {
        String url = initialUrl;
        for (int redirects = 0; redirects <= 5; redirects++) {
            HttpURLConnection connection = openConnection(url);
            int status = connection.getResponseCode();
            if (status < 300 || status >= 400) return connection;

            String location = connection.getHeaderField("Location");
            connection.disconnect();
            if (location == null || redirects == 5) {
                throw new Exception("Update redirect could not be followed safely.");
            }
            url = new URL(new URL(url), location).toString();
        }
        throw new Exception("Too many update redirects.");
    }

    private String getInstalledVersion() {
        try {
            return getContext()
                .getPackageManager()
                .getPackageInfo(getContext().getPackageName(), 0)
                .versionName;
        } catch (Exception ignored) {
            return "0.0.0";
        }
    }

    private JSObject startDownloadedUpdateInstall() {
        JSObject result = new JSObject();
        restoreDownloadedUpdateState();

        if (downloadedUpdate == null || !downloadedUpdate.exists()) {
            Log.w(TAG, "Install requested with no downloaded APK");
            result.put("installed", false);
            result.put("reason", "missing-download");
            return result;
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getContext().getPackageManager().canRequestPackageInstalls()) {
            Log.i(TAG, "Install requires unknown-apps permission");
            installPendingPermission = true;
            openInstallPermissionSettings();
            result.put("installed", false);
            result.put("reason", "permission-required");
            return result;
        }

        try {
            verifyReleaseDigest(updateInfo, downloadedUpdate);
            installPendingPermission = false;
            Uri uri = FileProvider.getUriForFile(
                getContext(),
                getContext().getPackageName() + ".fileprovider",
                downloadedUpdate
            );
            Intent intent = new Intent(Intent.ACTION_INSTALL_PACKAGE);
            intent.setData(uri);
            intent.putExtra(Intent.EXTRA_NOT_UNKNOWN_SOURCE, true);
            intent.putExtra(Intent.EXTRA_RETURN_RESULT, true);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

            getActivity().startActivity(intent);
            Log.i(TAG, "Started Android package installer for " + downloadedUpdate.getAbsolutePath());
            result.put("installed", true);
            return result;
        } catch (Exception error) {
            Log.e(TAG, "Could not start package installer", error);
            sendUpdateError("The update was downloaded, but Inboxora could not start the installer.");
            result.put("installed", false);
            result.put("reason", "launch-failed");
            result.put("error", error.getMessage());
            return result;
        }
    }

    private void continuePendingUpdateInstall() {
        if (!installPendingPermission || downloadedUpdate == null || !downloadedUpdate.exists()) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getContext().getPackageManager().canRequestPackageInstalls()) return;
        startDownloadedUpdateInstall();
    }

    private JSObject showUpdateReadyDialog() {
        JSObject result = new JSObject();
        restoreDownloadedUpdateState();

        if (downloadedUpdate == null || !downloadedUpdate.exists()) {
            Log.w(TAG, "Install dialog requested with no downloaded APK");
            result.put("installed", false);
            result.put("reason", "missing-download");
            return result;
        }

        if (getActivity() == null || getActivity().isFinishing()) {
            return startDownloadedUpdateInstall();
        }

        String version = updateInfo == null || updateInfo.version == null || updateInfo.version.isEmpty()
            ? "update"
            : updateInfo.version;

        getActivity().runOnUiThread(() -> {
            if (getActivity() == null || getActivity().isFinishing()) {
                startDownloadedUpdateInstall();
                return;
            }

            new AlertDialog.Builder(getActivity())
                .setTitle("Update ready")
                .setMessage("Inboxora " + version + " has been downloaded and is ready to install.")
                .setPositiveButton("Install", (dialog, which) -> startDownloadedUpdateInstall())
                .setNegativeButton("Later", null)
                .show();
        });

        result.put("installed", true);
        result.put("dialog", true);
        return result;
    }

    private void persistDownloadedUpdateState(ReleaseInfo release, File file) {
        if (release == null || file == null) return;

        getPrefs(getContext())
            .edit()
            .putString(PREF_UPDATE_APK_PATH, file.getAbsolutePath())
            .putString(PREF_UPDATE_VERSION, release.version == null ? "" : release.version)
            .putString(PREF_UPDATE_RELEASE_NAME, release.releaseName == null ? "" : release.releaseName)
            .putString(PREF_UPDATE_DIGEST, release.digest == null ? "" : release.digest)
            .apply();
    }

    private void restoreDownloadedUpdateState() {
        if (downloadedUpdate != null && downloadedUpdate.exists()) return;

        SharedPreferences prefs = getPrefs(getContext());
        String path = prefs.getString(PREF_UPDATE_APK_PATH, null);
        if (path == null || path.isEmpty()) return;

        File file = new File(path);
        if (!file.exists()) {
            clearDownloadedUpdateState();
            return;
        }

        downloadedUpdate = file;
        if (updateInfo == null) {
            ReleaseInfo restored = new ReleaseInfo();
            restored.version = prefs.getString(PREF_UPDATE_VERSION, "");
            restored.releaseName = prefs.getString(PREF_UPDATE_RELEASE_NAME, restored.version);
            restored.assetName = file.getName();
            restored.digest = prefs.getString(PREF_UPDATE_DIGEST, "");
            updateInfo = restored;
        }
    }

    private void clearDownloadedUpdateState() {
        downloadedUpdate = null;
        installPendingPermission = false;
        getPrefs(getContext())
            .edit()
            .remove(PREF_UPDATE_APK_PATH)
            .remove(PREF_UPDATE_VERSION)
            .remove(PREF_UPDATE_RELEASE_NAME)
            .remove(PREF_UPDATE_DIGEST)
            .apply();
    }

    private void openInstallPermissionSettings() {
        Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES)
            .setData(Uri.parse("package:" + getContext().getPackageName()));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
    }

    private void sendUpdateError(String message) {
        JSObject status = updateStatus("error");
        status.put("message", message);
        sendUpdateStatus(status);
    }

    private void postUpdateReadyNotification(ReleaseInfo release) {
        Intent openIntent = new Intent(getContext(), MainActivity.class);
        openIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);

        PendingIntent openPendingIntent = PendingIntent.getActivity(
            getContext(),
            1002,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Intent installIntent = new Intent(getContext(), MainActivity.class);
        installIntent.setAction(ACTION_INSTALL_UPDATE);
        authenticateIntent(getContext(), installIntent);
        installIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);

        PendingIntent installPendingIntent = PendingIntent.getActivity(
            getContext(),
            1003,
            installIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        NotificationCompat.Builder builder = new NotificationCompat.Builder(getContext(), CHANNEL_UPDATES)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("Inboxora update ready")
            .setContentText("Inboxora " + release.version + " has been downloaded.")
            .setStyle(new NotificationCompat.BigTextStyle().bigText("Inboxora " + release.version + " has been downloaded and is ready to install."))
            .setContentIntent(openPendingIntent)
            .addAction(R.mipmap.ic_launcher, "Install", installPendingIntent)
            .setAutoCancel(false)
            .setOngoing(false)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT);

        if (hasNotificationPermission(getContext())) {
            try {
                NotificationManagerCompat.from(getContext()).notify(1002, builder.build());
            } catch (SecurityException ignored) {}
        }
    }

    private void sendUpdateStatus(JSObject status) {
        notifyListeners("updateStatus", status);

        if (getBridge() == null || getBridge().getWebView() == null) return;
        String script = "(function(status){"
            + "window.dispatchEvent(new CustomEvent('inboxora:update-status',{detail:status}));"
            + "})(" + status.toString() + ");";
        getBridge().getWebView().post(() -> getBridge().getWebView().evaluateJavascript(script, null));
    }

    private JSObject updateStatus(String type) {
        JSObject status = new JSObject();
        status.put("type", type);
        return status;
    }

    private JSObject updateStatus(String type, JSObject data) {
        JSObject status = updateStatus(type);
        status.put("data", data);
        return status;
    }

    private static boolean isNewerVersion(String candidate, String current) {
        int[] next = parseVersion(candidate);
        int[] installed = parseVersion(current);
        if (next == null || installed == null) return false;

        for (int i = 0; i < 3; i++) {
            if (next[i] > installed[i]) return true;
            if (next[i] < installed[i]) return false;
        }

        return false;
    }

    private static int[] parseVersion(String value) {
        Matcher matcher = VERSION_PATTERN.matcher(value == null ? "" : value);
        if (!matcher.find()) return null;

        String[] parts = matcher.group().split("\\.");
        int[] version = new int[] { 0, 0, 0 };
        for (int i = 0; i < Math.min(parts.length, 3); i++) {
            try {
                version[i] = Integer.parseInt(parts[i]);
            } catch (NumberFormatException ignored) {
                return null;
            }
        }
        return version;
    }

    private static String readStream(InputStream stream) throws Exception {
        StringBuilder builder = new StringBuilder();
        byte[] buffer = new byte[8192];
        int read;
        while ((read = stream.read(buffer)) != -1) {
            builder.append(new String(buffer, 0, read, "UTF-8"));
        }
        return builder.toString();
    }

    private static File uniqueFile(File directory, String filename) {
        File file = new File(directory, filename);
        if (!file.exists()) return file;

        String base = filename.replaceFirst("\\.apk$", "");
        for (int i = 1; i < 1000; i++) {
            file = new File(directory, base + " (" + i + ").apk");
            if (!file.exists()) return file;
        }
        return new File(directory, base + "-" + UUID.randomUUID() + ".apk");
    }

    private static String sanitizeApkName(String value) {
        String name = value == null ? "Inboxora.apk" : value.replaceAll("[^A-Za-z0-9._ -]", "_");
        if (!name.toLowerCase().endsWith(".apk")) name += ".apk";
        return name;
    }

    private static void verifyReleaseDigest(ReleaseInfo release, File file) throws Exception {
        String digest = release == null || release.digest == null ? "" : release.digest.trim();
        if (digest.isEmpty()) return;
        if (!digest.matches("(?i)^sha256:[a-f0-9]{64}$")) {
            throw new Exception("The release asset has an unsupported digest.");
        }

        MessageDigest hasher = MessageDigest.getInstance("SHA-256");
        try (FileInputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = input.read(buffer)) != -1) {
                hasher.update(buffer, 0, read);
            }
        }

        StringBuilder actual = new StringBuilder();
        for (byte value : hasher.digest()) {
            actual.append(String.format("%02x", value & 0xff));
        }
        if (!NativeSecurity.secretsMatch(digest.substring("sha256:".length()).toLowerCase(java.util.Locale.ROOT), actual.toString())) {
            throw new Exception("The update digest does not match the release asset.");
        }
    }

    private static boolean isConfiguredHost(Context context, String url) {
        String host = getSavedHost(context);
        return host != null && NativeSecurity.isSameOrigin(host, url);
    }

    private static class ReleaseInfo {
        String version;
        String releaseName;
        String releaseNotes;
        String releaseDate;
        String assetName;
        String downloadUrl;
        String digest;

        JSObject toStatusData() {
            return toStatusData(null);
        }

        JSObject toStatusData(String filePath) {
            JSObject data = new JSObject();
            data.put("releaseNotes", releaseNotes);
            data.put("releaseName", releaseName);
            data.put("releaseDate", releaseDate);
            data.put("updateUrl", downloadUrl);
            data.put("manual", true);
            if (filePath != null) data.put("filePath", filePath);
            return data;
        }
    }

    static void createNotificationChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;

        NotificationChannel channel = new NotificationChannel(
            CHANNEL_NEW_MAIL,
            InboxoraNativeLocale.text(context, R.string.native_new_mail),
            NotificationManager.IMPORTANCE_DEFAULT
        );
        channel.setDescription(InboxoraNativeLocale.text(context, R.string.native_channel_description));
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager != null) {
            manager.createNotificationChannel(channel);

            NotificationChannel updatesChannel = new NotificationChannel(
                CHANNEL_UPDATES,
                "Updates",
                NotificationManager.IMPORTANCE_DEFAULT
            );
            updatesChannel.setDescription("Inboxora app update notifications.");
            manager.createNotificationChannel(updatesChannel);
            NotificationChannel liveChannel = new NotificationChannel(
                CHANNEL_LIVE_PUSH,
                InboxoraNativeLocale.text(context, R.string.native_live_push_title),
                NotificationManager.IMPORTANCE_MIN
            );
            liveChannel.setDescription(InboxoraNativeLocale.text(context, R.string.native_live_push_body));
            liveChannel.setShowBadge(false);
            manager.createNotificationChannel(liveChannel);

            NotificationChannel reminderChannel = new NotificationChannel(
                CHANNEL_CALENDAR_REMINDERS,
                InboxoraNativeLocale.text(context, R.string.native_calendar_reminder_title),
                NotificationManager.IMPORTANCE_HIGH
            );
            reminderChannel.setDescription(InboxoraNativeLocale.text(context, R.string.native_calendar_reminders_channel));
            manager.createNotificationChannel(reminderChannel);

            NotificationChannel alarmChannel = new NotificationChannel(
                CHANNEL_CALENDAR_ALARM,
                InboxoraNativeLocale.text(context, R.string.native_calendar_alarm_title),
                NotificationManager.IMPORTANCE_HIGH
            );
            alarmChannel.setDescription(InboxoraNativeLocale.text(context, R.string.native_calendar_alarms_channel));
            alarmChannel.setSound(android.media.RingtoneManager.getDefaultUri(android.media.RingtoneManager.TYPE_ALARM),
                new android.media.AudioAttributes.Builder()
                    .setUsage(android.media.AudioAttributes.USAGE_ALARM)
                    .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build());
            manager.createNotificationChannel(alarmChannel);
        }
    }

    @PermissionCallback
    private void notificationPermissionCallback(PluginCall call) {
        call.resolve(notificationPermissionResult(getNotificationPermissionState()));
    }

    private boolean hasNotificationPermission() {
        return hasNotificationPermission(getContext());
    }

    static boolean hasNotificationPermission(Context context) {
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) {
            return false;
        }

        return Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED;
    }

    private String getNotificationPermissionState() {
        if (hasNotificationPermission()) {
            return "granted";
        }

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return "denied";

        PermissionState state = getPermissionState("notifications");
        if (state == PermissionState.DENIED) return "denied";
        return "default";
    }

    static JSObject notificationPermissionResult(String permission) {
        JSObject result = new JSObject();
        result.put("permission", permission);
        return result;
    }

    static JSObject handleNativeBridgeRequest(Context context, String method, JSONObject args) throws JSONException {
        if (context == null || method == null) throw new JSONException("Native request is unavailable");
        JSONObject params = args == null ? new JSONObject() : args;

        if ("getLanguage".equals(method) || "setLanguage".equals(method)) {
            JSObject result = new JSObject();
            String language = params.optString("language", "");
            if ("setLanguage".equals(method) && language.length() <= 24) {
                result.put("language", InboxoraNativeLocale.setLanguage(context, language));
                createNotificationChannel(context);
            } else result.put("language", InboxoraNativeLocale.language(context));
            return result;
        }
        if ("getHost".equals(method)) {
            JSObject result = new JSObject();
            String host = getSavedHost(context);
            if (host != null) result.put("host", host);
            return result;
        }
        if ("saveHost".equals(method)) {
            String normalizedHost = normalizeHost(params.optString("host", ""));
            if (normalizedHost == null) {
                throw new JSONException(InboxoraNativeLocale.text(context, R.string.native_host_https_required));
            }
            // Cleartext hosts require the interactive warning on the setup screen.
            if (normalizedHost.startsWith("http://") && !normalizedHost.equals(getSavedHost(context))) {
                throw new JSONException(InboxoraNativeLocale.text(context, R.string.native_http_cancelled));
            }
            persistHostAndLoad(context, normalizedHost);
            JSObject result = new JSObject();
            result.put("host", normalizedHost);
            return result;
        }
        if ("resetHost".equals(method)) {
            resetHostAndLoad(context);
            return new JSObject();
        }
        if ("setSessionReady".equals(method)) {
            setSessionReady(context, params.optBoolean("ready", false));
            return new JSObject();
        }
        if ("setUnreadCount".equals(method)) {
            Object rawCount = params.opt("count");
            if (rawCount instanceof Number) {
                int count = Math.max(0, ((Number) rawCount).intValue());
                InboxoraBackgroundWorker.updateUnreadBaseline(context, count);
                InboxoraBackgroundSync.schedule(context);
            }
            return new JSObject();
        }
        if ("checkForUpdates".equals(method)) {
            if (instance != null) {
                instance.checkForUpdatesInBackground(params.optBoolean("verbose", false), null);
            }
            JSObject result = new JSObject();
            result.put("started", instance != null);
            return result;
        }
        if ("installDownloadedUpdate".equals(method) || "openDownloadedUpdate".equals(method)) {
            if (instance != null) return instance.showUpdateReadyDialog();
            JSObject result = new JSObject();
            result.put("installed", false);
            result.put("reason", "unavailable");
            return result;
        }
        if ("requestNotificationPermission".equals(method)) {
            if (hasNotificationPermission(context)) return notificationPermissionResult("granted");
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return notificationPermissionResult("denied");
            android.app.Activity activity = instance != null ? instance.getActivity() : null;
            if (activity != null) {
                try {
                    activity.requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, 0x4e50);
                } catch (Exception ignored) {}
            }
            return notificationPermissionResult(notificationPermissionState(context));
        }
        if ("checkNotificationPermission".equals(method)) {
            return notificationPermissionResult(notificationPermissionState(context));
        }
        if ("openNotificationSettings".equals(method)) {
            openNotificationSettings(context);
            return new JSObject();
        }
        if ("getPushStatus".equals(method)) return pushStatus(context);
        if ("registerPush".equals(method)) {
            InboxoraPushManager.ensureRegistered(context);
            InboxoraNativePush.enqueueRegistration(context);
            JSObject result = new JSObject();
            result.put("status", InboxoraPushManager.status(context));
            return result;
        }
        if ("clearPush".equals(method)) return clearPush(context);
        if ("openLiveChannelSettings".equals(method)) {
            InboxoraLivePushService.openChannelSettings(context);
            return new JSObject();
        }
        if ("cancelMessageNotifications".equals(method)) {
            cancelMessageNotifications(context, params.optJSONArray("messageIds"));
            return new JSObject();
        }
        if ("syncReminders".equals(method)) return syncReminders(context);
        if ("getReminderStatus".equals(method)) return reminderStatus(context);
        if ("requestExactAlarmPermission".equals(method)) return requestExactAlarmPermission(context);
        if ("requestIgnoreBatteryOptimizations".equals(method)) return requestIgnoreBatteryOptimizations(context);
        if ("showNewMail".equals(method)) {
            JSONObject notification = params;
            JSONObject messageObject = notification.optJSONObject("message");
            JSObject message = messageObject == null ? null : JSObject.fromJSONObject(messageObject);
            boolean shown = postNewMailNotification(
                context,
                notification.optString("title", InboxoraNativeLocale.text(context, R.string.native_new_mail)),
                notification.optString("body", InboxoraNativeLocale.text(context, R.string.native_new_mail_body)),
                notification.optString("messageId", null),
                notification.optString("accountId", null),
                notification.optString("folder", "INBOX"),
                message
            );
            JSObject result = new JSObject();
            result.put("shown", shown);
            return result;
        }
        if ("getPendingActions".equals(method)) return pendingActionsResult();
        if ("ackAction".equals(method)) {
            ackAction(params.optString("id", null));
            return new JSObject();
        }
        if ("getPendingOpenMessage".equals(method)) {
            JSObject pending = readPendingOpenMessage(context);
            return pending != null ? pending : new JSObject();
        }
        if ("ackPendingOpenMessage".equals(method)) {
            clearPendingOpenMessage(context, params.optString("messageId", null));
            return new JSObject();
        }
        if ("downloadAttachment".equals(method)) {
            try {
                return enqueueAttachmentDownload(context, params.optString("url", null), params.optString("filename", null));
            } catch (Exception error) {
                throw new JSONException(error.getMessage() == null ? "Attachment download failed" : error.getMessage());
            }
        }
        if ("saveAttachmentBegin".equals(method)) {
            try {
                return beginAttachmentSave(context, params.optString("filename", null), params.optString("mimeType", null));
            } catch (Exception error) {
                throw new JSONException(error.getMessage() == null ? "Attachment save failed" : error.getMessage());
            }
        }
        if ("saveAttachmentChunk".equals(method)) {
            try {
                return appendAttachmentSaveChunk(context, params.optString("id", null), params.optString("data", null));
            } catch (Exception error) {
                throw new JSONException(error.getMessage() == null ? "Attachment save failed" : error.getMessage());
            }
        }
        if ("saveAttachmentFinish".equals(method)) {
            try {
                return finishAttachmentSave(context, params.optString("id", null));
            } catch (Exception error) {
                throw new JSONException(error.getMessage() == null ? "Attachment save failed" : error.getMessage());
            }
        }
        if ("saveAttachmentAbort".equals(method)) {
            abortAttachmentSave(context, params.optString("id", null));
            return new JSObject();
        }

        JSObject result = new JSObject();
        result.put("status", "unavailable");
        return result;
    }

    // --- Attachment downloads ------------------------------------------------
    //
    // Only application attachment URLs are accepted here; the bridge is reachable
    // from the configured page, but must not become a same-origin download proxy
    // for arbitrary API paths.
    private static final Pattern ATTACHMENT_PATH = Pattern.compile(
        "^(?:/api/mail/(?:messages|scheduled)/[^/?#]+/(?:attachments/[^/?#]+(?:\\?revision=\\d+)?|attachments\\.zip)"
        + "|/api/mcp/operations/[0-9a-f-]+/attachments/\\d+)$"
    );

    static boolean isAllowedAttachmentPath(String path) {
        return path != null && ATTACHMENT_PATH.matcher(path).matches();
    }

    private static boolean isAllowedAttachmentUrl(Context context, String url) {
        if (url == null || !isConfiguredHost(context, url)) return false;
        Uri uri = Uri.parse(url);
        if (uri.getUserInfo() != null || uri.getEncodedFragment() != null) return false;
        String path = uri.getEncodedPath();
        if (path == null) return false;
        String query = uri.getEncodedQuery();
        if (query != null) path += "?" + query;
        return isAllowedAttachmentPath(path);
    }

    // The WebView cannot save files: an <a download> click that works in Chrome
    // silently does nothing inside the app. Two shapes exist:
    //   - an attachment the server can serve by URL (top-level files, the zip):
    //     DownloadManager streams it with the session cookie and the CSRF header
    //     the API requires, into Downloads/Inboxora;
    //   - a blob the frontend already holds (archive entries, exports): base64
    //     chunks reassembled through MediaStore (API 29+), or the app's external
    //     files directory on older releases where public storage would need a
    //     legacy write permission this app does not request.
    // Chunks stay well under the 1 MB Binder limit; the id is a session token,
    // not a file name, and a failed or abandoned save deletes its partial file.

    private static class AttachmentSaveSession {
        String filename;
        String mimeType;
        Uri pendingUri;
        File legacyFile;
        OutputStream stream;

        void closeQuietly() {
            try {
                if (stream != null) stream.close();
            } catch (Exception ignored) {
            }
        }

        void discard(Context context) {
            closeQuietly();
            if (pendingUri != null) {
                try {
                    context.getContentResolver().delete(pendingUri, null, null);
                } catch (Exception ignored) {
                }
            }
            if (legacyFile != null && legacyFile.exists()) {
                try {
                    legacyFile.delete();
                } catch (Exception ignored) {
                }
            }
        }
    }

    private static final Map<String, AttachmentSaveSession> attachmentSaves = new HashMap<>();

    static JSObject enqueueAttachmentDownload(Context context, String url, String filenameValue) throws Exception {
        if (url == null || !isAllowedAttachmentUrl(context, url)) {
            throw new Exception("Attachments can only be downloaded from the configured Inboxora server.");
        }
        String filename = sanitizeAttachmentName(filenameValue);
        DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
        request.setTitle(filename);
        request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
        request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "Inboxora/" + filename);
        // The server requires the same CSRF header the API client sends.
        request.addRequestHeader("X-Requested-With", "MailFlow");
        String cookies = CookieManager.getInstance().getCookie(url);
        if (cookies != null && !cookies.isEmpty()) request.addRequestHeader("Cookie", cookies);
        DownloadManager manager = (DownloadManager) context.getSystemService(Context.DOWNLOAD_SERVICE);
        if (manager == null) throw new Exception("The download manager is unavailable.");
        long downloadId = manager.enqueue(request);
        JSObject result = new JSObject();
        result.put("queued", true);
        result.put("id", downloadId);
        result.put("filename", filename);
        return result;
    }

    static JSObject beginAttachmentSave(Context context, String filenameValue, String mimeTypeValue) throws Exception {
        String filename = sanitizeAttachmentName(filenameValue);
        String mimeType = mimeTypeValue;
        if (mimeType == null || mimeType.trim().isEmpty()) mimeType = "application/octet-stream";
        AttachmentSaveSession session = new AttachmentSaveSession();
        session.filename = filename;
        session.mimeType = mimeType;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.MediaColumns.DISPLAY_NAME, filename);
                values.put(MediaStore.MediaColumns.MIME_TYPE, mimeType);
                values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Inboxora");
                values.put(MediaStore.MediaColumns.IS_PENDING, 1);
                session.pendingUri = context.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (session.pendingUri != null) session.stream = context.getContentResolver().openOutputStream(session.pendingUri);
            } else {
                File directory = new File(context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "Inboxora");
                if (!directory.exists()) directory.mkdirs();
                session.legacyFile = uniqueDownloadFile(directory, filename);
                session.stream = new FileOutputStream(session.legacyFile);
            }
            if (session.stream == null) throw new Exception("The destination could not be opened.");
            String id = UUID.randomUUID().toString();
            synchronized (attachmentSaves) {
                attachmentSaves.put(id, session);
            }
            JSObject result = new JSObject();
            result.put("id", id);
            return result;
        } catch (Exception error) {
            session.discard(context);
            throw error;
        }
    }

    static JSObject appendAttachmentSaveChunk(Context context, String id, String data) throws Exception {
        AttachmentSaveSession session;
        synchronized (attachmentSaves) {
            session = attachmentSaves.get(id);
        }
        if (session == null || data == null) {
            throw new Exception("This download is no longer active.");
        }
        try {
            byte[] chunk = Base64.decode(data, Base64.NO_WRAP);
            session.stream.write(chunk);
            JSObject result = new JSObject();
            result.put("id", id);
            result.put("bytes", chunk.length);
            return result;
        } catch (Exception error) {
            synchronized (attachmentSaves) {
                attachmentSaves.remove(id);
            }
            session.discard(context);
            throw error;
        }
    }

    static JSObject finishAttachmentSave(Context context, String id) throws Exception {
        AttachmentSaveSession session;
        synchronized (attachmentSaves) {
            session = attachmentSaves.remove(id);
        }
        if (session == null) {
            throw new Exception("This download is no longer active.");
        }
        try {
            session.closeQuietly();
            if (session.pendingUri != null && context != null) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.MediaColumns.IS_PENDING, 0);
                context.getContentResolver().update(session.pendingUri, values, null, null);
            }
            JSObject result = new JSObject();
            result.put("ok", true);
            result.put("filename", session.filename);
            if (session.legacyFile != null) result.put("path", session.legacyFile.getAbsolutePath());
            return result;
        } catch (Exception error) {
            session.discard(context);
            throw error;
        }
    }

    static void abortAttachmentSave(Context context, String id) {
        AttachmentSaveSession session;
        synchronized (attachmentSaves) {
            session = attachmentSaves.remove(id);
        }
        if (session != null) session.discard(context);
    }

    @PluginMethod
    public void downloadAttachment(PluginCall call) {
        try {
            call.resolve(enqueueAttachmentDownload(getContext(), call.getString("url"), call.getString("filename")));
        } catch (Exception error) {
            Log.w(TAG, "Attachment download could not be queued", error);
            call.reject("The download could not be started.");
        }
    }

    @PluginMethod
    public void saveAttachmentBegin(PluginCall call) {
        try {
            call.resolve(beginAttachmentSave(getContext(), call.getString("filename"), call.getString("mimeType")));
        } catch (Exception error) {
            Log.w(TAG, "Attachment save could not start", error);
            call.reject("The download could not be started.");
        }
    }

    @PluginMethod
    public void saveAttachmentChunk(PluginCall call) {
        try {
            call.resolve(appendAttachmentSaveChunk(getContext(), call.getString("id"), call.getString("data")));
        } catch (Exception error) {
            Log.w(TAG, "Attachment save chunk failed", error);
            call.reject("The download could not be saved.");
        }
    }

    @PluginMethod
    public void saveAttachmentFinish(PluginCall call) {
        try {
            call.resolve(finishAttachmentSave(getContext(), call.getString("id")));
        } catch (Exception error) {
            Log.w(TAG, "Attachment save failed", error);
            call.reject("The download could not be saved.");
        }
    }

    @PluginMethod
    public void saveAttachmentAbort(PluginCall call) {
        abortAttachmentSave(getContext(), call.getString("id"));
        call.resolve();
    }

    /** Keep unicode names readable; remove only what a file system cannot store. */
    private static String sanitizeAttachmentName(String value) {
        String name = value == null ? "" : value.trim();
        name = stripUnsafeAttachmentChars(name);
        while (!name.isEmpty() && name.charAt(0) == (char) 46) name = name.substring(1);
        if (name.isEmpty()) name = "attachment";
        if (name.length() > 200) name = name.substring(name.length() - 200);
        return name;
    }

    /** Replace characters a file system cannot store in a filename. */
    private static String stripUnsafeAttachmentChars(String value) {
        StringBuilder cleaned = new StringBuilder(value.length());
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            cleaned.append(c == (char) 47 || c == (char) 92 || c < 32 ? (char) 95 : c);
        }
        return cleaned.toString();
    }

    private static File uniqueDownloadFile(File directory, String filename) {
        File file = new File(directory, filename);
        if (!file.exists()) return file;
        int dot = filename.lastIndexOf('.');
        String base = dot > 0 ? filename.substring(0, dot) : filename;
        String extension = dot > 0 ? filename.substring(dot) : "";
        for (int i = 1; i < 1000; i++) {
            file = new File(directory, base + " (" + i + ")" + extension);
            if (!file.exists()) return file;
        }
        return new File(directory, base + "-" + UUID.randomUUID() + extension);
    }

    private static void putExtra(Intent intent, String key, String value) {
        if (value != null) intent.putExtra(key, value);
    }

    private static void copyStringExtra(Intent intent, JSObject target, String key) {
        String value = intent.getStringExtra(key);
        if (value != null) target.put(key, value);
    }
}
