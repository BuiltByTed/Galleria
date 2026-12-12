import { getCurrentConfig } from './config.js';
import { translateBackend } from './i18n.js';
import { error as logError } from './utils/logger.js';

export { translateBackend };

export function getGlobalLocale(): string {
  try {
    const language = getCurrentConfig().branding?.language;
    return typeof language === 'string' && language ? language : 'en';
  } catch (error) {
    logError('[i18n] Failed to get global locale from config', error);
    return 'en';
  }
}

export async function translateNotification(key: string, variables?: Record<string, unknown>): Promise<string> {
  const template = translateBackend(key, getGlobalLocale());
  if (!variables) return template;

  // One pass keeps user-provided names containing "$&" or other placeholders literal.
  return template.replace(/{{\s*(\w+)\s*}}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(variables, name) ? String(variables[name]) : match
  );
}
