package io.github.dragonk.inboxora;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class InboxoraDeepLinkTest {
    @Test
    public void acceptsOnlyThePublishedRoutes() {
        assertEquals(InboxoraDeepLink.Route.COMPOSE, InboxoraDeepLink.routeFor("inboxora://compose"));
        assertEquals(InboxoraDeepLink.Route.CALENDAR, InboxoraDeepLink.routeFor("inboxora://calendar"));
        assertEquals(InboxoraDeepLink.Route.CONTACTS, InboxoraDeepLink.routeFor("inboxora://contacts/"));
        assertEquals(InboxoraDeepLink.Route.SYNC, InboxoraDeepLink.routeFor("INBOXORA://SYNC"));
    }

    @Test
    public void rejectsUnknownRoutesAndSchemes() {
        assertNull(InboxoraDeepLink.routeFor(null));
        assertNull(InboxoraDeepLink.routeFor(""));
        assertNull(InboxoraDeepLink.routeFor("inboxora://delete"));
        assertNull(InboxoraDeepLink.routeFor("https://compose"));
        assertNull(InboxoraDeepLink.routeFor("inboxora:///compose"));
        assertNull(InboxoraDeepLink.routeFor("inboxora:compose"));
        assertNull(InboxoraDeepLink.routeFor("not a url"));
    }

    @Test
    public void rejectsAuthorityTricks() {
        assertNull(InboxoraDeepLink.routeFor("inboxora://user@compose"));
        assertNull(InboxoraDeepLink.routeFor("inboxora://compose:8080"));
        assertNull(InboxoraDeepLink.routeFor("inboxora://compose?to=evil@example.com"));
        assertNull(InboxoraDeepLink.routeFor("inboxora://compose#fragment"));
        assertNull(InboxoraDeepLink.routeFor("inboxora://compose/extra"));
        assertNull(InboxoraDeepLink.routeFor("inboxora://compose/../sync"));
    }

    @Test
    public void rejectsOversizedUrls() {
        StringBuilder link = new StringBuilder("inboxora://compose");
        while (link.length() <= InboxoraDeepLink.MAX_URL_LENGTH) link.append('a');
        assertNull(InboxoraDeepLink.routeFor(link.toString()));

        StringBuilder mailto = new StringBuilder("mailto:user@example.com?body=");
        while (mailto.length() <= InboxoraDeepLink.MAX_URL_LENGTH) mailto.append('a');
        assertFalse(InboxoraDeepLink.isAllowedMailto(mailto.toString()));
    }

    @Test
    public void mailtoIsLimitedToItsSchemeAndLength() {
        assertTrue(InboxoraDeepLink.isAllowedMailto("mailto:user@example.com"));
        assertTrue(InboxoraDeepLink.isAllowedMailto("MAILTO:user@example.com?subject=Hello%20World"));
        assertTrue(InboxoraDeepLink.isAllowedMailto("mailto:"));
        assertFalse(InboxoraDeepLink.isAllowedMailto(null));
        assertFalse(InboxoraDeepLink.isAllowedMailto("inboxora://compose"));
        assertFalse(InboxoraDeepLink.isAllowedMailto("https://example.com"));
    }
}
