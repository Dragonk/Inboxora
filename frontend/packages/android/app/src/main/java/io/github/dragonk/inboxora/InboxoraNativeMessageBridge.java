package io.github.dragonk.inboxora;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.webkit.WebView;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.ScriptHandler;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.JSObject;
import java.util.Collections;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONObject;

final class InboxoraNativeMessageBridge {
    private static final String BRIDGE_NAME = "InboxoraAndroid";
    private static final int PERMISSION_REQUEST_BASE = 0x4e60;
    private static final AtomicInteger nextPermissionRequestCode = new AtomicInteger(PERMISSION_REQUEST_BASE);
    private static final Map<Integer, PendingPermissionReply> pendingPermissionReplies = new ConcurrentHashMap<>();
    private static ScriptHandler documentStartScriptHandler;
    private static volatile boolean listenerAttached = false;

    private static final class PendingPermissionReply {
        final String requestId;
        final JavaScriptReplyProxy replyProxy;

        PendingPermissionReply(String requestId, JavaScriptReplyProxy replyProxy) {
            this.requestId = requestId;
            this.replyProxy = replyProxy;
        }
    }

    private InboxoraNativeMessageBridge() {}

    static boolean hasActiveListener() {
        return listenerAttached;
    }

    private static void postPermissionResult(PendingPermissionReply pending, String permission) {
        JSObject response = new JSObject();
        response.put("id", pending.requestId);
        response.put("result", InboxoraNativePlugin.notificationPermissionResult(permission));
        try {
            pending.replyProxy.postMessage(response.toString());
        } catch (Exception ignored) {}
    }

    private static void postPermissionError(PendingPermissionReply pending, String message) {
        JSObject response = new JSObject();
        response.put("id", pending.requestId);
        response.put("error", message == null || message.isEmpty() ? "Notification permission request failed" : message);
        try {
            pending.replyProxy.postMessage(response.toString());
        } catch (Exception ignored) {}
    }

    static boolean onRequestPermissionsResult(int requestCode, int[] grantResults) {
        PendingPermissionReply pending = pendingPermissionReplies.remove(requestCode);
        if (pending == null) return false;
        boolean granted = grantResults != null && grantResults.length > 0
            && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        postPermissionResult(pending, granted ? "granted" : "denied");
        return true;
    }

    static void configure(WebView webView, Context context, String configuredHost) {
        if (webView == null || context == null) return;

        listenerAttached = false;
        if (documentStartScriptHandler != null) {
            try { documentStartScriptHandler.remove(); } catch (Exception ignored) {}
            documentStartScriptHandler = null;
        }
        try {
            WebViewCompat.removeWebMessageListener(webView, BRIDGE_NAME);
        } catch (Exception ignored) {}

        if (configuredHost == null) return;

        boolean listenerAdded = false;
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            try {
                WebViewCompat.addWebMessageListener(
                    webView,
                    BRIDGE_NAME,
                    Collections.singleton(configuredHost),
                    (view, message, sourceOrigin, isMainFrame, replyProxy) -> {
                        if (!isMainFrame || sourceOrigin == null) return;
                        if (!NativeSecurity.isSameOrigin(configuredHost, sourceOrigin.toString())) return;

                        try {
                            JSONObject request = new JSONObject(message.getData());
                            String requestId = request.optString("id", "");
                            String method = request.optString("method", "");
                            if ("requestNotificationPermission".equals(method)) {
                                Context appContext = context.getApplicationContext();
                                if (!InboxoraNativePlugin.hasNotificationPermission(appContext)
                                    && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                                    android.app.Activity activity = InboxoraNativePlugin.currentActivity();
                                    if (activity != null) {
                                        int requestCode = nextPermissionRequestCode.getAndIncrement();
                                        PendingPermissionReply pending = new PendingPermissionReply(requestId, replyProxy);
                                        pendingPermissionReplies.put(requestCode, pending);
                                        activity.runOnUiThread(() -> {
                                            try {
                                                activity.requestPermissions(
                                                    new String[] { Manifest.permission.POST_NOTIFICATIONS },
                                                    requestCode
                                                );
                                            } catch (Exception error) {
                                                pendingPermissionReplies.remove(requestCode);
                                                postPermissionError(pending, error.getMessage());
                                            }
                                        });
                                        return;
                                    }
                                }
                            }
                            JSObject response = new JSObject();
                            response.put("id", requestId);
                            response.put(
                                "result",
                                InboxoraNativePlugin.handleNativeBridgeRequest(
                                    appContextOrSelf(context),
                                    method,
                                    request.optJSONObject("args")
                                )
                            );
                            replyProxy.postMessage(response.toString());
                        } catch (Exception error) {
                            JSObject response = new JSObject();
                            try {
                                JSONObject request = new JSONObject(message.getData());
                                response.put("id", request.optString("id", ""));
                            } catch (Exception ignored) {}
                            response.put("error", error.getMessage() == null ? "Native request failed" : error.getMessage());
                            try { replyProxy.postMessage(response.toString()); } catch (Exception ignored) {}
                        }
                    }
                );
                listenerAdded = true;
                listenerAttached = true;
            } catch (Exception error) {
                // Older WebView builds omit the listener; onPageFinished injection
                // remains the fallback for those devices.
            }
        }

        // The remote server page is not served by Capacitor's local bridge, so
        // install the compatibility API before any application script runs. A page
        // without the native listener must not receive a compat object that can
        // never reach the native side.
        if (listenerAdded && WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            try {
                String script = InboxoraNativePlugin.buildCompatScript(context);
                if (!script.isEmpty()) {
                    documentStartScriptHandler = WebViewCompat.addDocumentStartJavaScript(
                        webView,
                        script,
                        Collections.singleton(configuredHost)
                    );
                }
            } catch (Exception ignored) {}
        }
    }

    private static Context appContextOrSelf(Context context) {
        return context.getApplicationContext() == null ? context : context.getApplicationContext();
    }
}
