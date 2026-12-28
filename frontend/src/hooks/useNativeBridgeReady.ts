import { useEffect, useState } from 'react';

/** Whether the page currently has a native preload or Android/Capacitor bridge. */
export function hasNativeBridgeNow(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(window.inboxoraNative || window.Capacitor?.isNativePlatform?.());
}

/** Track native bridge availability, including document-start compat injection after mount. */
export function useNativeBridgeReady(): boolean {
  const [hasNativeBridge, setHasNativeBridge] = useState(hasNativeBridgeNow);
  useEffect(() => {
    const refreshNativeBridge = () => setHasNativeBridge(hasNativeBridgeNow());
    refreshNativeBridge();
    window.addEventListener('inboxora:native-bridge-ready', refreshNativeBridge);
    return () => window.removeEventListener('inboxora:native-bridge-ready', refreshNativeBridge);
  }, []);
  return hasNativeBridge;
}
