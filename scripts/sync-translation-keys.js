#!/usr/bin/env node
/** Add missing translation keys without replacing existing text or removing extras. */
import { readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { flattenLocale, readLocale, getNestedValue, setNestedValue, writeJson } from "./translation-utils.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
let totalAdded = 0;
for (const scope of ["frontend", "backend"]) {
  const dir = join(root, scope, "src/i18n/locales");
  const reference = flattenLocale(readLocale(join(dir, "en.json")));
  for (const file of readdirSync(dir).filter(f => f.endsWith(".json") && f !== "en.json")) {
    const path = join(dir, file);
    try {
      const data = readLocale(path, { allowEmpty: true });
      let added = 0;
      for (const [key, text] of Object.entries(reference)) {
        const value = getNestedValue(data, key);
        if (typeof value === "string") continue;
        setNestedValue(data, key, text.trim() ? `[EN] ${text}` : text);
        added++;
      }
      if (added) {
        writeJson(path, data);
        totalAdded += added;
        console.log(`${scope}/${file}: added ${added} keys`);
      }
    } catch (error) {
      process.exitCode = 1;
      console.error(`${scope}/${file}: ${error.message}`);
    }
  }
}
console.log(`Added ${totalAdded} missing keys.`);
if (totalAdded) console.log("Review the [EN] placeholders or run node scripts/auto-translate.js.");
