package io.github.dragonk.inboxora;

import static org.junit.Assert.assertTrue;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

import org.junit.Test;

/** Guards the document-start compatibility bridge loaded into the remote WebView. */
public class InboxoraNativeCompatAssetTest {
    private static final String ASSET = "src/main/assets/native-bridge-compat.js";

    private static String read(String path) throws Exception {
        File file = new File(path);
        assertTrue("missing " + path, file.isFile());
        return new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
    }

    @Test
    public void compatAssetSetsMarkersAndExposesTheNativeApi() throws Exception {
        String script = read(ASSET);
        assertTrue(script.contains("window.__inboxoraNativeCompat = true"));
        assertTrue(script.contains("native.__compat = true"));
        assertTrue(script.contains("capacitor.isNativePlatform = function () { return true; }"));
        for (String method : new String[] {
            "getLanguage", "setLanguage", "getHost", "saveHost", "resetHost",
            "setReady", "setUnreadCount", "downloadAttachment", "saveAttachmentBegin",
            "saveAttachmentChunk", "saveAttachmentFinish", "saveAttachmentAbort",
            "checkForUpdates", "installDownloadedUpdate", "openDownloadedUpdate",
            "checkNotificationPermission", "requestNotificationPermission", "openNotificationSettings",
            "showNewMail", "getPushStatus", "registerPush", "clearPush", "openLiveChannelSettings",
            "cancelMessageNotifications", "syncReminders", "getReminderStatus",
            "requestExactAlarmPermission", "requestIgnoreBatteryOptimizations",
            "getPendingActions", "ackAction", "getPendingOpenMessage", "ackPendingOpenMessage",
        }) {
            assertTrue("compat bridge is missing " + method, script.contains(method));
        }
        assertTrue(script.contains("entry.reject(new Error(String(response.error)))"));
        assertTrue(script.contains("inboxora:native-bridge-ready"));
    }

    @Test
    public void pluginLoadsTheCompatAssetAndBridgeRegistersDocumentStartScript() throws Exception {
        String plugin = read("src/main/java/io/github/dragonk/inboxora/InboxoraNativePlugin.java");
        assertTrue(plugin.contains("getAssets().open(\"native-bridge-compat.js\")"));
        assertTrue(plugin.contains("static String buildCompatScript(Context context)"));
        assertTrue(plugin.contains("\"downloadAttachment\".equals(method)"));
        assertTrue(plugin.contains("\"saveAttachmentBegin\".equals(method)"));
        assertTrue(plugin.contains("\"cancelMessageNotifications\".equals(method)"));

        String bridge = read("src/main/java/io/github/dragonk/inboxora/InboxoraNativeMessageBridge.java");
        assertTrue(bridge.contains("WebViewFeature.DOCUMENT_START_SCRIPT"));
        assertTrue(bridge.contains("WebViewCompat.addDocumentStartJavaScript("));
        assertTrue(bridge.contains("Collections.singleton(configuredHost)"));
        assertTrue(bridge.contains("documentStartScriptHandler.remove()"));
    }

    @Test
    public void pluginCompatibilityScriptDoesNotEmbedASecondInlineBridge() throws Exception {
        String plugin = read("src/main/java/io/github/dragonk/inboxora/InboxoraNativePlugin.java");
        assertTrue(plugin.contains("injectCapacitorCompat(WebView webView)"));
        assertTrue(!plugin.contains("var nativeCall=function(method,args,fallback)"));
    }
}
