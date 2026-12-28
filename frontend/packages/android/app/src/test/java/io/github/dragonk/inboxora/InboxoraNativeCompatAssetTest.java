package io.github.dragonk.inboxora;

import static org.junit.Assert.assertFalse;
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
        assertTrue(script.contains("pendingNativeCalls"));
        assertTrue(script.contains("flushPendingNativeCalls"));
        assertTrue(script.indexOf("blob.arrayBuffer().then") >= 0);
        assertTrue(script.indexOf("blob.arrayBuffer().then") < script.indexOf("return nativeCall('saveAttachmentBegin'"));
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
        assertTrue(bridge.contains("if (listenerAdded && WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT))"));
        assertTrue(bridge.contains("onRequestPermissionsResult"));
    }

    @Test
    public void nativeDownloadAcceptsOnlyApplicationAttachmentPaths() {
        assertTrue(InboxoraNativePlugin.isAllowedAttachmentPath("/api/mail/messages/m1/attachments/0"));
        assertTrue(InboxoraNativePlugin.isAllowedAttachmentPath("/api/mail/messages/m1/attachments/report.pdf?revision=2"));
        assertTrue(InboxoraNativePlugin.isAllowedAttachmentPath("/api/mail/scheduled/q/attachments/3?revision=1"));
        assertTrue(InboxoraNativePlugin.isAllowedAttachmentPath("/api/mail/messages/m1/attachments.zip"));
        assertTrue(InboxoraNativePlugin.isAllowedAttachmentPath("/api/mcp/operations/123e4567-e89b-12d3-a456-426614174000/attachments/0"));
        assertFalse(InboxoraNativePlugin.isAllowedAttachmentPath("/api/mail/messages/m1"));
        assertFalse(InboxoraNativePlugin.isAllowedAttachmentPath("/api/auth/me"));
        assertFalse(InboxoraNativePlugin.isAllowedAttachmentPath("/api/mail/messages/m1/attachments/0?password=x"));
        assertFalse(InboxoraNativePlugin.isAllowedAttachmentPath("https://evil.test/api/mail/messages/m1/attachments/0"));
        assertFalse(InboxoraNativePlugin.isAllowedAttachmentPath(null));
    }

    @Test
    public void pluginCompatibilityScriptDoesNotEmbedASecondInlineBridge() throws Exception {
        String plugin = read("src/main/java/io/github/dragonk/inboxora/InboxoraNativePlugin.java");
        assertTrue(plugin.contains("injectCapacitorCompat(WebView webView)"));
        assertTrue(!plugin.contains("var nativeCall=function(method,args,fallback)"));
    }
}
