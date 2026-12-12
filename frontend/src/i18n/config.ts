import i18n, { type BackendModule } from "i18next";
import { initReactI18next } from "react-i18next";
import LanguageDetector from "i18next-browser-languagedetector";

interface Catalog {
  [key: string]: string | Catalog;
}

// Use the files compiled into this build as the allowlist. Vite still splits each
// language into its own chunk, so an English visit doesn't fetch every locale.
const catalogs = import.meta.glob<Catalog>("./locales/*.json", { import: "default" });
const supportedLngs = Object.keys(catalogs).map(path => path.slice("./locales/".length, -5));

// The translation tools mark outstanding strings with [EN]. Omit those entries
// so i18next resolves the current English source, without exposing editor markup.
function localizedEntries(catalog: Catalog): Catalog {
  const entries: Catalog = {};
  for (const [key, value] of Object.entries(catalog)) {
    if (typeof value === "string") {
      if (!value.startsWith("[EN] ")) entries[key] = value;
    } else {
      entries[key] = localizedEntries(value);
    }
  }
  return entries;
}

const lazyLoadBackend: BackendModule = {
  type: "backend",
  init() {},
  read(language, _namespace, callback) {
    const load = catalogs[`./locales/${language}.json`];
    if (!load) {
      callback(new Error("Unsupported language"), null);
      return;
    }
    load().then(
      data => callback(null, language === "en" ? data : localizedEntries(data)),
      error => callback(error, null)
    );
  },
};

// App.tsx applies later branding updates. A second request here could override
// the setup wizard's selected language or contact the wrong origin.
const runtime = (window as Window & { __RUNTIME_BRANDING__?: { language?: string } }).__RUNTIME_BRANDING__;
const language = typeof runtime?.language === "string" ? runtime.language : undefined;

i18n.on("languageChanged", () => {
  document.documentElement.lang = i18n.resolvedLanguage || "en";
});

export const initPromise = i18n
  .use(lazyLoadBackend)
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    lng: language && supportedLngs.includes(language) ? language : undefined,
    fallbackLng: "en",
    supportedLngs,
    load: "languageOnly",
    interpolation: {
      escapeValue: false, // React escapes text nodes.
    },
    detection: {
      order: ["querystring", "localStorage", "navigator", "htmlTag"],
      caches: ["localStorage"],
    },
  });

export default i18n;
