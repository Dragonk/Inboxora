import { lazy, Suspense, useEffect, useState } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { useStore } from './store/index.ts';
import { api } from './utils/api.ts';
import { applyTheme, getInitialTheme } from './themes.ts';
import { applyFontSet, effectiveFontSet } from './fonts.ts'; // still used for the instant localStorage apply on mount
import { applyLayout } from './layouts.ts';
import { savedPanelWidth } from './utils/panelWidth.ts';
import LockScreen from './components/LockScreen.tsx';
import RecoveryEmailConfirm from './components/RecoveryEmailConfirm.tsx';
import DesktopTitleBar from './components/desktop/DesktopTitleBar.tsx';
import { isElectronShell } from './utils/desktopShell.ts';
import { cleanupDesktopWebPush } from './utils/desktopWebPushCleanup.ts';
import { pendingMcpReturn, rememberMcpReturn } from './utils/mcp.ts';

// The MCP pages pull in the editor (TipTap/ProseMirror) and the attachment
// preview stack. They are only reachable on two routes, so keeping them out of
// the entry chunk removes ~126 KB gzip from the first load.
const McpPage = lazy(() => import('./components/mcp/McpPage.tsx'));
// The mail workspace and the login form are route-level trees. Splitting them
// keeps the signed-out screen from downloading the whole workspace (and vice
// versa); each chunk is loaded only when its route actually renders.
const MailApp = lazy(() => import('./components/MailApp.tsx'));
const LoginPage = lazy(() => import('./components/LoginPage.tsx'));

// Neutral full-screen placeholder for a route chunk. It reads the already
// applied theme variables, so a split route never flashes a different surface.
function RouteFallback() {
  return (
    <div style={{
      height: 'var(--app-height, 100svh)', display: 'flex', alignItems: 'center',
      justifyContent: 'center', background: 'var(--bg-primary)'
    }}>
      <div style={{
        width: 40, height: 40, borderRadius: '50%',
        border: '2px solid var(--border)', borderTopColor: 'var(--accent)',
        animation: 'spin 0.8s linear infinite'
      }} />
    </div>
  );
}

function McpLogin() {
  const location = useLocation();
  useEffect(() => { rememberMcpReturn(location.pathname + location.search); }, [location.pathname, location.search]);
  return <LoginPage />;
}
function PostLoginHome() { return <Navigate to={pendingMcpReturn() || '/'} replace />; }
function McpLandingHome() {
  const pending = pendingMcpReturn();
  return pending ? <Navigate to={pending} replace/> : <MailApp/>;
}

export default function App() {
  const user = useStore((s) => s.user);
  const setUser = useStore((s) => s.setUser);
  const loadPreferences = useStore((s) => s.loadPreferences);
  const isLocked = useStore((s) => s.isLocked);
  const setLocked = useStore((s) => s.setLocked);
  const authEpoch = useStore((s) => s.authEpoch);
  const [checking, setChecking] = useState(true);
  // Captured once: the confirmation component clears the query string on mount.
  const [recoveryEmailToken] = useState(() => new URLSearchParams(window.location.search).get('recovery_email_token'));

  // Register service worker on first mount — independent of auth state.
  // The SW itself does nothing until the user explicitly grants push permission.
  // The Electron shell never registers it: its service worker existed only for
  // Web Push, and the desktop notifications come from the app's WebSocket.
  useEffect(() => {
    if (isElectronShell()) return;
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js?v=inboxora-3').catch((err) =>
        console.warn('Service worker registration failed:', err)
      );
    }
  }, []);

  // One-time migration for desktop installs that already had a Web Push
  // subscription from an earlier build (see cleanupDesktopWebPush). Re-run after
  // sign-in so a server-side unsubscribe that needed a session can complete.
  useEffect(() => {
    if (isElectronShell()) void cleanupDesktopWebPush();
  }, [user]);

  useEffect(() => {
    const onExpired = () => { setUser(null); setLocked(false); };
    const onLocked = () => setLocked(true);
    window.addEventListener('inboxora:session_expired', onExpired);
    window.addEventListener('inboxora:locked', onLocked);
    return () => {
      window.removeEventListener('inboxora:session_expired', onExpired);
      window.removeEventListener('inboxora:locked', onLocked);
    };
  }, [setUser, setLocked]);

  // While the theme mode is "system", swap between the light and dark defaults as
  // the operating system colour scheme changes. The store ignores the event under
  // a forced light/dark mode, so this is safe to keep mounted.
  useEffect(() => {
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!media) return undefined;
    const onSchemeChange = () => useStore.getState().syncSystemTheme();
    if (media.addEventListener) {
      media.addEventListener('change', onSchemeChange);
      return () => media.removeEventListener('change', onSchemeChange);
    }
    media.addListener(onSchemeChange); // Safari < 14
    return () => media.removeListener(onSchemeChange);
  }, []);

  useEffect(() => {
    // Apply localStorage immediately so there's no flash while we check auth.
    // getInitialTheme() resolves the stored light/dark defaults + mode here, so the
    // first paint already matches the chosen appearance and the OS colour scheme.
    const bootTheme = getInitialTheme();
    applyTheme(bootTheme);
    applyFontSet(effectiveFontSet(bootTheme, localStorage.getItem('mailflow_font') || 'default'));
    applyLayout(localStorage.getItem('mailflow_layout') || 'comfortable', savedPanelWidth());

    // Handle OAuth popup callback
    const params = new URLSearchParams(window.location.search);
    const oauthSuccess = params.get('oauth_success');
    const oauthError = params.get('oauth_error');
    const oauthPending = params.get('oauth_pending');
    if ((oauthSuccess || oauthError || oauthPending) && window.opener) {
      if (oauthSuccess) {
        // The result the opener needs to update the account card it started from: which provider, which
        // purpose, which account, and whether the first synchronisation ran. No token, no secret, and the
        // connection id is deliberately left on the server.
        window.opener.postMessage({
          type: 'oauth_success',
          provider: oauthSuccess,
          purpose: params.get('purpose'),
          accountId: params.get('accountId'),
          authorized: params.get('authorized') === '1',
          synchronized: params.get('synchronized') === '1',
          syncErrorCode: params.get('syncErrorCode'),
        }, window.location.origin);
      } else if (oauthPending) {
        // A duplicate callback arrived while the first is still exchanging the code or finalizing the mailbox.
        // Reporting success here would promise a result that has not happened yet, so the opener is told the
        // work is still in progress and keeps its waiting state.
        window.opener.postMessage({
          type: 'oauth_pending',
          provider: oauthPending,
          accountId: params.get('accountId'),
        }, window.location.origin);
      } else {
        window.opener.postMessage({ type: 'oauth_error', error: oauthError, accountId: params.get('accountId'), purpose: params.get('purpose') }, window.location.origin);
      }
      window.close();
      return;
    }

    api.me()
      .then((data) => {
        setUser(data.user);
        // Server is authoritative for the screen lock (#235). Reconcile the overlay:
        // show it if the session is locked; clear a stale client lock otherwise. Skip
        // loading prefs while locked (the API is 423'd until unlock).
        if (data.user?.locked) {
          setLocked(true);
          return;
        }
        if (localStorage.getItem('mailflow_locked') === '1') setLocked(false);
        // Server preferences overwrite localStorage so settings survive cache clears
        // and stay consistent across devices, but the locally stored values are
        // already applied, so the shell must not wait for this request: accounts,
        // unread counts and the scheduled queue start fetching as soon as /auth/me
        // resolves, in parallel with /auth/preferences.
        void loadPreferences().catch((err: unknown) => {
          console.warn('Failed to load preferences:', err);
        });
      })
      .catch(() => {
        const params = new URLSearchParams(window.location.search);
        const m = params.get('m');
        if (m) sessionStorage.setItem('mailflow_deep_link_id', m);
        const resetToken = params.get('reset_token');
        if (resetToken) sessionStorage.setItem('mailflow_reset_token', resetToken);
        setUser(null);
        // Clear any stale client lock so a locked session that has since expired
        // doesn't strand the user back on the lock screen after they re-login (#235).
        setLocked(false);
      })
      .finally(() => setChecking(false));
  }, [loadPreferences, setUser, setLocked]);

  if (recoveryEmailToken) {
    return <RecoveryEmailConfirm token={recoveryEmailToken} />;
  }

  if (checking) {
    return (
      <>
        {/* No in-app toolbar exists yet, but the hidden-title-bar Electron window
            still needs a draggable strip while the session is checked. */}
        <DesktopTitleBar variant="drag" />
        <RouteFallback />
      </>
    );
  }

  // The lock screen is deliberately NOT lazy: it must render synchronously from
  // the entry chunk, even offline or after a failed chunk fetch, or a locked
  // session could be delayed or left unlocked. The mail workspace is never
  // mounted underneath it - the branches below replace it, they do not overlay
  // it - and the lock transition is a plain render, never a startTransition
  // (which could keep the mail UI interactive while the lock is pending).
  return (
    <>
      {/* Login and lock screens have no app toolbar, but the Electron window still
          needs a draggable strip because its native title bar is hidden. */}
      {(!user || isLocked) && <DesktopTitleBar variant="drag" />}
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/ai/mcp/authorize" element={user ? (isLocked ? <LockScreen/> : <McpPage key={authEpoch}/>) : <McpLogin/>}/>
          <Route path="/ai/mcp/confirm/:id" element={user ? (isLocked ? <LockScreen/> : <McpPage key={authEpoch}/>) : <McpLogin/>}/>
          <Route path="/login" element={user ? <PostLoginHome /> : <LoginPage />} />
          <Route path="/register" element={user ? <PostLoginHome /> : <LoginPage />} />
          <Route path="/*" element={user ? (isLocked ? <LockScreen /> : <McpLandingHome />) : <Navigate to="/login" replace />} />
        </Routes>
      </Suspense>
    </>
  );
}
