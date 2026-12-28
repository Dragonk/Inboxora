package io.github.dragonk.inboxora;

import android.content.Context;
import android.webkit.WebView;
import androidx.webkit.ScriptHandler;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.JSObject;
import java.util.Collections;
import org.json.JSONObject;

final class InboxoraNativeMessageBridge {
    private static final String BRIDGE_NAME = "InboxoraAndroid";
    private static ScriptHandler documentStartScriptHandler;

    private InboxoraNativeMessageBridge() {}

    static void configure(WebView webView, Context context, String configuredHost) {
        if (webView == null || context == null) return;

        if (documentStartScriptHandler != null) {
            try { documentStartScriptHandler.remove(); } catch (Exception ignored) {}
            documentStartScriptHandler = null;
        }
        try {
            WebViewCompat.removeWebMessageListener(webView, BRIDGE_NAME);
        } catch (Exception ignored) {}

        if (configuredHost == null) return;

        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            try {
                WebViewCompat.addWebMessageListener(
                    webView,
                    BRIDGE_NAME,
                    Collections.singleton(configuredHost),
                    (view, message, sourceOrigin, isMainFrame, replyProxy) -> {
                        if (!isMainFrame || sourceOrigin == null) return;
                        if (!NativeSecurity.isSameOrigin(configuredHost, sourceOrigin.toString())) return;

                        JSObject response = new JSObject();
                        try {
                            JSONObject request = new JSONObject(message.getData());
                            response.put("id", request.optString("id", ""));
                            response.put(
                                "result",
                                InboxoraNativePlugin.handleNativeBridgeRequest(
                                    context.getApplicationContext(),
                                    request.optString("method", ""),
                                    request.optJSONObject("args")
                                )
                            );
                        } catch (Exception error) {
                            try {
                                JSONObject request = new JSONObject(message.getData());
                                response.put("id", request.optString("id", ""));
                            } catch (Exception ignored) {}
                            response.put("error", error.getMessage() == null ? "Native request failed" : error.getMessage());
                        }
                        replyProxy.postMessage(response.toString());
                    }
                );
            } catch (Exception error) {
                // Older WebView builds omit the listener; onPageFinished injection
                // remains the fallback for those devices.
            }
        }

        // The remote server page is not served by Capacitor's local bridge, so
        // install the compatibility API before any application script runs.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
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
}
