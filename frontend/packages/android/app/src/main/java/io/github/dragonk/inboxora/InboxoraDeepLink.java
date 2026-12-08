package io.github.dragonk.inboxora;

import java.net.URI;
import java.util.Locale;

/**
 * Validates links that arrive from outside the app before they reach the WebView.
 *
 * <p>Custom-scheme intents cannot be authenticated: any installed app may send
 * {@code inboxora://...} or {@code mailto:...}. They are therefore limited to the
 * small navigation surface that needs no secret, and only the documented shape
 * is accepted. Whether the action may actually run is decided later by the
 * session gate in {@link InboxoraNativePlugin}.</p>
 */
final class InboxoraDeepLink {
    /** Bounds the URL before it is parsed or copied into a WebView script. */
    static final int MAX_URL_LENGTH = 8192;

    private static final String SCHEME = "inboxora";
    private static final String MAILTO_SCHEME = "mailto:";

    enum Route {
        COMPOSE("compose"),
        CALENDAR("calendar"),
        CONTACTS("contacts"),
        SYNC("sync");

        final String host;

        Route(String host) {
            this.host = host;
        }

        static Route fromHost(String host) {
            for (Route route : values()) {
                if (route.host.equals(host)) return route;
            }
            return null;
        }
    }

    private InboxoraDeepLink() {}

    /** Returns the accepted route, or null when the link is malformed or out of scope. */
    static Route routeFor(String rawUrl) {
        URI uri = parse(rawUrl);
        if (uri == null || !SCHEME.equalsIgnoreCase(uri.getScheme())) return null;
        // Reject credentials, ports, queries, fragments and any path beyond "/":
        // the app only ever publishes inboxora://<route>.
        if (uri.getRawUserInfo() != null || uri.getPort() != -1) return null;
        if (uri.getRawQuery() != null || uri.getRawFragment() != null) return null;
        String path = uri.getPath();
        if (path != null && !path.isEmpty() && !"/".equals(path)) return null;
        String host = uri.getHost();
        if (host == null) return null;
        return Route.fromHost(host.toLowerCase(Locale.ROOT));
    }

    /**
     * mailto: is opaque (address and headers live in the scheme-specific part),
     * so only the scheme and the length are checked here; parsing the fields is
     * done by the compose bridge.
     */
    static boolean isAllowedMailto(String rawUrl) {
        return rawUrl != null
            && rawUrl.length() <= MAX_URL_LENGTH
            && rawUrl.regionMatches(true, 0, MAILTO_SCHEME, 0, MAILTO_SCHEME.length());
    }

    private static URI parse(String rawUrl) {
        if (rawUrl == null || rawUrl.isEmpty() || rawUrl.length() > MAX_URL_LENGTH) return null;
        try {
            return new URI(rawUrl);
        } catch (Exception ignored) {
            return null;
        }
    }
}
