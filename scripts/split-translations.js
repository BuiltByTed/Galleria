#!/usr/bin/env node
/**
 * Move legacy email and push templates to their backend locale files.
 * Preserve server-specific templates and leave the original intact on write failure.
 */
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { addMissingTranslations, readLocale, writeJson } from "./translation-utils.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const frontend = join(root, "frontend/src/i18n/locales");
const backend = join(root, "backend/src/i18n/locales");
mkdirSync(backend, { recursive: true });

for (const file of readdirSync(frontend).filter(file => file.endsWith(".json"))) {
  const source = join(frontend, file);
  const destination = join(backend, file);
  const data = readLocale(source, { allowEmpty: true });
  if (!data.notifications?.backend && !data.email) continue;

  const server = existsSync(destination) ? readLocale(destination, { allowEmpty: true }) : {};
  const added = addMissingTranslations(server, {
    notifications: { backend: data.notifications?.backend ?? {} },
    email: data.email ?? {},
  });
  if (added) writeJson(destination, server);
  if (data.notifications) delete data.notifications.backend;
  delete data.email;
  writeJson(source, data);
  console.log(`${file}: added ${added} backend translations, removed frontend copies`);
}
