import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

// react-router 7's exports map resolves every condition to dist/development/*,
// so a production bundle would keep its development warnings (ENABLE_DEV_WARNINGS).
// The production entry exports the same API; alias it for builds only, so `vite dev`
// keeps the helpful warnings.
const reactRouterProductionAliases = [
  { find: /^react-router$/, replacement: fileURLToPath(new URL('./node_modules/react-router/dist/production/index.mjs', import.meta.url)) },
  { find: /^react-router\/dom$/, replacement: fileURLToPath(new URL('./node_modules/react-router/dist/production/dom-export.mjs', import.meta.url)) },
];

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const apiTarget = env.VITE_E2E_API_TARGET || 'http://backend:3000';
  const proxy = env.VITE_E2E_MOCKED === 'true' ? {} : {
    '/api': { target: apiTarget, changeOrigin: true },
    '/mcp': { target: apiTarget, changeOrigin: false },
    '/.well-known/oauth-': { target: apiTarget, changeOrigin: false },
    '/oauth/': { target: apiTarget, changeOrigin: false },
    '/ws': { target: apiTarget.replace(/^http/, 'ws'), ws: true },
  };
  return {
    plugins: [react()],
    worker: { format: 'es' },
    resolve: { alias: command === 'build' ? reactRouterProductionAliases : [] },
    server: {
      port: 5173,
      proxy,
    },
  };
});
