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

// i18next backend that resolves a locale from its on-demand chunk. Missing
// languages answer with no data so i18next falls back to English.
const localeBackend: BackendModule = {
  type: 'backend',
  callbackApi: true,
  init() {},
  read(language, _namespace, callback) {
    const loader = localeLoaders[language];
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
      lng: savedLanguage(),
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

/**
 * Loads the requested catalog on demand and activates it. English remains
 * bundled as the fallback when a catalog cannot be loaded.
 */
export async function changeLanguage(lng: string): Promise<void> {
  if (!i18n.isInitialized) await initI18n();
  // Retry a language whose chunk failed to load earlier instead of treating
  // the language code alone as success.
  if (i18n.language === lng && i18n.hasResourceBundle(lng, 'translation')) return;
  await i18n.changeLanguage(lng);
}

export default i18n;
