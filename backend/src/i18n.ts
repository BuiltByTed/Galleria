/** Email and notification catalogs. Both the server and maintenance scripts use this loader. */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { error as logError } from './utils/logger.js';

// Prefer canonical sources when a checkout also contains an older dist/ snapshot.
const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, '../src/i18n/locales');
const catalogs = existsSync(source) ? source : join(here, 'i18n/locales');
const translations = new Map<string, unknown>();

async function loadTranslations() {
  for (const file of readdirSync(catalogs)) {
    if (!/^[a-z]{2}\.json$/.test(file)) continue;
    const locale = file.slice(0, -5);
    try {
      translations.set(locale, JSON.parse(readFileSync(join(catalogs, file), 'utf8')));
    } catch (error) {
      logError(`[i18n] Failed to load ${locale} translations`, error);
    }
  }
  if (!translations.has('en')) throw new Error('English fallback translations are unavailable');
}

// Keep synchronous lookups available to standalone scripts. Server startup awaits this check.
export const initPromise = loadTranslations();

function lookup(locale: string, key: string): string | undefined {
  let value = translations.get(locale);
  for (const part of key.split('.')) {
    if (!value || typeof value !== 'object' || !Object.prototype.hasOwnProperty.call(value, part)) {
      return undefined;
    }
    value = (value as Record<string, unknown>)[part];
  }
  return typeof value === 'string' && value.length ? value : undefined;
}

export function translateBackend(key: string, locale = 'en'): string {
  const language = typeof locale === 'string' ? locale.toLowerCase().split(/[-_]/, 1)[0] : 'en';
  return lookup(language, key) ?? lookup('en', key) ?? key;
}
