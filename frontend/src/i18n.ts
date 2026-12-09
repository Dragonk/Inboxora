import i18n, { type BackendModule, type ResourceKey } from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from './locales/en.json';

const LANGUAGE_STORAGE_KEY = 'mailflow_language';

// Only English (the fallback) is part of the initial bundle. Every other
// catalog is a separate chunk fetched the first time that language is needed.
type LocaleLoader = () => Promise<{ default: ResourceKey }>;
const localeLoaders: Record<string, LocaleLoader | undefined> = {
  de: () => import('./locales/de.json'),
  fr: () => import('./locales/fr.json'),
  es: () => import('./locales/es.json'),
  it: () => import('./locales/it.json'),
  ru: () => import('./locales/ru.json'),
  zhCN: () => import('./locales/zhCN.json'),
  pl: () => import('./locales/pl.json'),
  cs: () => import('./locales/cs.json'),
};

// Own properties only: language codes come from stored preferences, and a
// value such as 'constructor' or 'toString' must not resolve to Object.
function localeLoader(language: string): LocaleLoader | undefined {
  return Object.hasOwn(localeLoaders, language) ? localeLoaders[language] : undefined;
}

// i18next's bookkeeping uses plain objects keyed by language code, so inherited
// names such as 'constructor' break it even when no catalog exists. Keep known
// codes (and regional variants of a known base) and send everything else to the
// bundled English fallback.
function resolveLanguage(lng: string): string {
  if (lng === 'en' || localeLoader(lng)) return lng;
  const base = lng.split(/[-_]/)[0];
  if (base === 'en' || localeLoader(base)) return lng;
  return 'en';
}

// i18next backend that resolves a locale from its on-demand chunk. Missing
// languages answer with no data so i18next falls back to English.
const localeBackend: BackendModule = {
  type: 'backend',
  callbackApi: true,
  init() {},
  read(language, _namespace, callback) {
    const loader = localeLoader(language);
    if (!loader) {
      callback(null, null);
      return;
    }
    loader().then(
      bundle => callback(null, bundle.default),
      (error: unknown) => callback(error instanceof Error ? error : new Error(String(error)), null),
    );
  },
};

function savedLanguage(): string {
  if (typeof localStorage === 'undefined') return 'en';
  return localStorage.getItem(LANGUAGE_STORAGE_KEY) || 'en';
}

let initPromise: Promise<typeof i18n> | null = null;

/**
 * Initializes i18next with the bundled English fallback and the saved
 * language. The saved catalog is loaded before the promise resolves, so the
 * first render never shows English for a non-English user.
 */
export async function initI18n(): Promise<typeof i18n> {
  initPromise ??= i18n
    .use(localeBackend)
    .use(initReactI18next)
    .init({
      resources: { en: { translation: en } },
      lng: resolveLanguage(savedLanguage()),
      fallbackLng: 'en',
      interpolation: { escapeValue: false },
      // Some catalogs are bundled and the rest arrive through localeBackend.
      partialBundledLanguages: true,
    })
    .then(() => i18n)
    .catch((error: unknown) => {
      initPromise = null;
      throw error;
    });
  return initPromise;
}

// i18next remembers a failed backend read as a negative state and will not ask
// the backend for that language again. Clear it before activation so picking
// the language after a failure retries the download instead of doing nothing.
function clearFailedCatalog(lng: string): void {
  const connector = i18n.services?.backendConnector as { state?: Record<string, number> } | undefined;
  const stateKey = `${lng}|translation`;
  if (connector?.state?.[stateKey] === -1) delete connector.state[stateKey];
}

// Language whose switch has started but not settled yet. A newer pick must be
// forwarded to i18next even when it targets the language that is still active,
// otherwise the pending switch would win and override the newer choice.
let pendingLanguage: string | null = null;

/**
 * Loads the requested catalog on demand and activates it. English remains
 * bundled as the fallback when a catalog cannot be loaded.
 */
export async function changeLanguage(lng: string): Promise<void> {
  if (!i18n.isInitialized) await initI18n();
  const language = resolveLanguage(lng);
  const supersedesPending = pendingLanguage !== null && pendingLanguage !== language;
  // No-op only when nothing is loading and the requested language is already
  // active with its catalog present.
  if (!supersedesPending && i18n.language === language && i18n.hasResourceBundle(language, 'translation')) return;
  pendingLanguage = language;
  try {
    clearFailedCatalog(language);
    await i18n.changeLanguage(language);
  } finally {
    if (pendingLanguage === language) pendingLanguage = null;
  }
}

export default i18n;
