import { useSyncExternalStore } from 'react';

const MOBILE_QUERY = '(max-width: 767px)';

// One shared viewport store for every useMobile() consumer. Each component used to
// create its own matchMedia listener, ResizeObserver and 100 ms timer (25 call sites).
let media: MediaQueryList | null = null;
let observer: ResizeObserver | null = null;
let postViewportTimer: number | null = null;
let mobile = false;
const listeners = new Set<() => void>();

function mediaQuery(): MediaQueryList {
  if (!media) media = window.matchMedia(MOBILE_QUERY);
  return media;
}

function read(): boolean {
  return mediaQuery().matches;
}

function emit(): void {
  const next = read();
  if (next === mobile) return;
  mobile = next;
  for (const listener of listeners) listener();
}

function start(): void {
  if (observer) return;
  const query = mediaQuery();
  mobile = query.matches;
  // Mobile browsers can apply the viewport meta tag after the first render
  // without emitting a MediaQueryList change event. ResizeObserver supplies
  // an initial post-layout notification and also covers that transition.
  observer = new ResizeObserver(emit);
  observer.observe(document.documentElement);
  postViewportTimer = window.setTimeout(emit, 100);
  query.addEventListener('change', emit);
}

function stop(): void {
  observer?.disconnect();
  observer = null;
  if (postViewportTimer !== null) {
    window.clearTimeout(postViewportTimer);
    postViewportTimer = null;
  }
  media?.removeEventListener('change', emit);
  media = null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) start();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) stop();
  };
}

function getSnapshot(): boolean {
  if (!media) return read();
  return mobile;
}

function getServerSnapshot(): boolean {
  return false;
}

export function useMobile(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
