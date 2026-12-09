import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const config = readFileSync(new URL('./nginx.conf', import.meta.url), 'utf8');
const nativeConfig = readFileSync(new URL('../contrib/nginx.conf', import.meta.url), 'utf8');
const devCompose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
const ghcrCompose = readFileSync(new URL('../docker-compose.ghcr.yml', import.meta.url), 'utf8');
const caddyfile = readFileSync(new URL('../Caddyfile', import.meta.url), 'utf8');

function serverBlocks(source) {
  return source.split(/\nserver \{/).slice(1);
}

describe('Live push (/ws) reverse proxy contract', () => {
  it('upgrades the app socket and the Android live push socket with a long timeout', () => {
    assert.doesNotMatch(config, /ntfy/);
    assert.doesNotMatch(config, /\$connection_upgrade/);
    assert.doesNotMatch(config, /location = \/push \{/);
    assert.doesNotMatch(config, /location \^~ \/push\//);
    assert.doesNotMatch(config, /location ~ "\^\/up/);
    assert.doesNotMatch(config, /location \^~ \/v1\//);
    for (const server of serverBlocks(config)) {
      assert.match(server, /location \/ws \{[\s\S]*?proxy_pass\s+http:\/\/mailflow_api;/);
      assert.match(server, /location \/ws \{[\s\S]*?proxy_set_header\s+Upgrade \$http_upgrade;/);
      assert.match(server, /location \/ws \{[\s\S]*?Connection "upgrade";/);
      assert.match(server, /location \/ws \{[\s\S]*?proxy_read_timeout\s+86400s;/);
      // The Android live push socket rides under /api/, where the standard
      // API proxy has neither upgrade headers nor a long-enough read timeout,
      // so it needs an exact-match location of its own.
      assert.match(server, /location = \/api\/push\/native\/ws \{[\s\S]*?proxy_pass\s+http:\/\/mailflow_api;/);
      assert.match(server, /location = \/api\/push\/native\/ws \{[\s\S]*?proxy_set_header\s+Upgrade \$http_upgrade;/);
      assert.match(server, /location = \/api\/push\/native\/ws \{[\s\S]*?Connection "upgrade";/);
      assert.match(server, /location = \/api\/push\/native\/ws \{[\s\S]*?proxy_read_timeout\s+86400s;/);
    }
  });

  it('documents the same WebSocket routing for native nginx installations', () => {
    for (const source of [nativeConfig, nativeConfig.replace(/^#\s?/gm, '')]) {
      assert.match(source, /location \/ws \{[\s\S]*?proxy_pass\s+http:\/\/127\.0\.0\.1:3000;/);
      assert.match(source, /location \/ws \{[\s\S]*?proxy_set_header\s+Upgrade \$http_upgrade;/);
      assert.match(source, /location \/ws \{[\s\S]*?Connection "upgrade";/);
      assert.match(source, /location \/ws \{[\s\S]*?proxy_read_timeout\s+86400s;/);
      assert.match(source, /location = \/api\/push\/native\/ws \{[\s\S]*?proxy_pass\s+http:\/\/127\.0\.0\.1:3000;/);
      assert.match(source, /location = \/api\/push\/native\/ws \{[\s\S]*?proxy_set_header\s+Upgrade \$http_upgrade;/);
      assert.match(source, /location = \/api\/push\/native\/ws \{[\s\S]*?Connection "upgrade";/);
      assert.match(source, /location = \/api\/push\/native\/ws \{[\s\S]*?proxy_read_timeout\s+86400s;/);
      assert.doesNotMatch(source, /ntfy/);
      assert.doesNotMatch(source, /location \^~ \/push\//);
    }
  });
});

describe('DAV reverse proxy contract', () => {
  it('forwards CardDAV, CalDAV and RFC 6764 discovery paths in every public server block', () => {
    assert.match(config, /server backend:3000 resolve;/);
    assert.match(config, /resolver 127\.0\.0\.11 valid=10s/);
    for (const server of serverBlocks(config)) {
      assert.match(server, /location \/carddav\/ \{[\s\S]*?proxy_pass\s+http:\/\/mailflow_api;/);
      assert.match(server, /location \/caldav\/ \{[\s\S]*?proxy_pass\s+http:\/\/mailflow_api;/);
      assert.match(server, /location = \/\.well-known\/carddav \{[\s\S]*?proxy_pass\s+http:\/\/mailflow_api;/);
      assert.match(server, /location = \/\.well-known\/caldav \{[\s\S]*?proxy_pass\s+http:\/\/mailflow_api;/);
    }
  });

  it('documents the same DAV routing for native nginx installations', () => {
    const uncommentedNativeConfig = nativeConfig.replace(/^#\s?/gm, '');

    for (const path of ['carddav', 'caldav']) {
      assert.match(
        uncommentedNativeConfig,
        new RegExp(`location = /\\.well-known/${path} \\{[\\s\\S]*?proxy_pass\\s+http://127\\.0\\.0\\.1:3000;`),
      );
      assert.match(
        uncommentedNativeConfig,
        new RegExp(`location /${path}/ \\{[\\s\\S]*?proxy_pass\\s+http://127\\.0\\.0\\.1:3000;`),
      );
    }
  });
});

describe('HTTP compression contract', () => {
  // Commented directives are documentation, not configuration: strip them so a
  // regex cannot be satisfied by a comment (and cannot run across blocks).
  const withoutComments = (source: string) => source.replace(/^\s*#.*$/gm, '');

  it('compresses text assets at the edge in the Docker and native nginx configs', () => {
    for (const source of [config, nativeConfig].map(withoutComments)) {
      assert.match(source, /^\s*gzip on;$/m);
      assert.match(source, /^\s*gzip_vary on;$/m);
      assert.match(source, /^\s*gzip_types[^;]*application\/javascript/m);
      assert.match(source, /^\s*gzip_types[^;]*application\/json/m);
      // Already-compressed binary formats must stay out of the list.
      assert.doesNotMatch(source, /^\s*gzip_types[^;]*image\/png/m);
      assert.doesNotMatch(source, /^\s*gzip_types[^;]*font\/woff2/m);
    }
  });

  it('keeps native gzip directives inside server blocks so an inherited http setting is overridden', () => {
    const source = withoutComments(nativeConfig);
    const beforeFirstServer = source.slice(0, source.indexOf('server {'));
    assert.doesNotMatch(beforeFirstServer, /gzip on;/);
    assert.match(source, /server \{[\s\S]*?gzip on;/);
  });

  it('enables compression in the Caddy TLS profile', () => {
    assert.match(withoutComments(caddyfile), /encode gzip/);
  });
});

describe('MCP reverse proxy contract', () => {
  it('serves MCP directly on TLS and only through an HTTPS-forwarding trusted HTTP hop', () => {
    const blocks = serverBlocks(config);
    const tls = blocks.find(block => block.includes('listen 443 ssl;'));
    const http = blocks.find(block => block.includes('listen 80;'));
    assert.ok(tls, 'TLS server block missing');
    assert.ok(http, 'internal HTTP server block missing');

    assert.match(tls, /location = \/mcp \{[\s\S]*?proxy_pass http:\/\/mailflow_api;/);
    assert.match(tls, /location = \/mcp \{[\s\S]*?proxy_buffering off;/);
    assert.doesNotMatch(tls, /location = \/mcp \{[\s\S]*?return 426;/);

    const guard = 'if ($http_x_forwarded_proto != "https") { return 426; }';
    assert.ok(http.includes(guard), 'plaintext MCP requests must be refused');
    assert.match(http, /location = \/mcp \{[\s\S]*?proxy_pass http:\/\/mailflow_api;/);
    assert.match(http, /location \^~ \/oauth\/mcp\/ \{[\s\S]*?return 426;/);
    assert.match(http, /location \^~ \/\.well-known\/oauth- \{[\s\S]*?return 426;/);
    assert.doesNotMatch(http, /proxy_pass http:\/\/backend:3000;/);
  });

  it('does not publish the HTTP reverse-proxy listener on public interfaces by default', () => {
    const binding = '${APP_HTTP_BIND:-127.0.0.1}:${APP_HTTP_PORT:-80}:80';
    assert.ok(devCompose.includes(binding));
    assert.ok(ghcrCompose.includes(binding));
    assert.match(nativeConfig, /listen 127\.0\.0\.1:80;/);
    assert.match(nativeConfig, /location = \/mcp \{[\s\S]*?if \(\$http_x_forwarded_proto != "https"\) \{ return 426; \}/);
  });
});
