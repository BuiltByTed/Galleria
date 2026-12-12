#!/usr/bin/env node
/** Check every supported locale, even when a file is missing entirely. */
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { languages } from "./translation-languages.js";
import { flattenLocale, readLocale, translationIssue } from "./translation-utils.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
let total = 0;
let invalid = 0;

for (const scope of ["frontend", "backend"]) {
  const dir = join(root, scope, "src/i18n/locales");
  const reference = flattenLocale(readLocale(join(dir, "en.json")));
  const files = new Set([
    ...Object.keys(languages).map(code => `${code}.json`),
    ...readdirSync(dir).filter(file => file.endsWith(".json") && file !== "en.json"),
  ]);
  console.log(`${scope}: ${Object.keys(reference).length} English keys and ${files.size} target files`);
  for (const file of files) {
    total++;
    const errors = [];
    try {
      const target = flattenLocale(readLocale(join(dir, file)));
      for (const [key, text] of Object.entries(reference)) {
        if (!Object.hasOwn(target, key)) {
          errors.push(`${key}: missing`);
          continue;
        }
        const issue = translationIssue(text, target[key]);
        if (issue) errors.push(`${key}: ${issue}`);
      }
      for (const key of Object.keys(target)) {
        if (!Object.hasOwn(reference, key)) errors.push(`${key}: extra`);
      }
    } catch (error) {
      errors.push(error.message);
    }
    if (errors.length) {
      invalid++;
      console.error(`${scope}/${file}: ${errors.length} issue(s)\n  ${errors.join("\n  ")}`);
    }
  }
}

console.log(`${total - invalid} of ${total} translation files have valid schemas.`);
if (invalid) process.exitCode = 1;
