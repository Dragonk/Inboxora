package io.github.dragonk.inboxora;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.util.HashSet;
import java.util.Set;

import javax.xml.parsers.DocumentBuilderFactory;

import org.junit.Test;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.NodeList;

/** Guards the packaged cleartext policy, which no runtime code can tighten later. */
public class NetworkSecurityConfigTest {
    private static final String ANDROID_NS = "http://schemas.android.com/apk/res/android";
    private static final Set<String> CLEARTEXT_HOSTS = new HashSet<>();

    static {
        CLEARTEXT_HOSTS.add("localhost");
        CLEARTEXT_HOSTS.add("127.0.0.1");
        CLEARTEXT_HOSTS.add("10.0.2.2");
    }

    @Test
    public void manifestUsesTheNetworkSecurityConfigAndDoesNotAllowCleartextGlobally() throws Exception {
        Element application = (Element) parse("src/main/AndroidManifest.xml")
            .getElementsByTagName("application").item(0);

        assertNotNull(application);
        assertEquals("@xml/network_security_config",
            application.getAttributeNS(ANDROID_NS, "networkSecurityConfig"));
        assertFalse(application.hasAttributeNS(ANDROID_NS, "usesCleartextTraffic"));
    }

    @Test
    public void cleartextIsDeniedByDefaultAndOnlyForLocalDevelopmentHosts() throws Exception {
        Element config = parse("src/main/res/xml/network_security_config.xml").getDocumentElement();
        assertEquals("network-security-config", config.getTagName());

        Element baseConfig = (Element) config.getElementsByTagName("base-config").item(0);
        assertNotNull(baseConfig);
        assertEquals("false", baseConfig.getAttribute("cleartextTrafficPermitted"));

        NodeList domainConfigs = config.getElementsByTagName("domain-config");
        Set<String> permitted = new HashSet<>();
        for (int i = 0; i < domainConfigs.getLength(); i++) {
            Element domainConfig = (Element) domainConfigs.item(i);
            NodeList domains = domainConfig.getElementsByTagName("domain");
            for (int j = 0; j < domains.getLength(); j++) {
                Element domain = (Element) domains.item(j);
                String host = domain.getTextContent().trim();
                assertTrue("unexpected cleartext host: " + host, CLEARTEXT_HOSTS.contains(host));
                assertEquals("false", domain.getAttribute("includeSubdomains"));
                if ("true".equals(domainConfig.getAttribute("cleartextTrafficPermitted"))) {
                    permitted.add(host);
                }
            }
        }

        assertEquals(CLEARTEXT_HOSTS, permitted);
        assertFalse(permitted.contains("example.com"));
        assertFalse(permitted.contains("192.168.1.20"));
    }

    private static Document parse(String path) throws Exception {
        File file = new File(path);
        assertTrue("missing " + path, file.isFile());
        DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
        factory.setNamespaceAware(true);
        factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
        return factory.newDocumentBuilder().parse(file);
    }
}
