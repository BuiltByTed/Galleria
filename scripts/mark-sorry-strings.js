#!/usr/bin/env node

/**
 * Mark Sorry Strings for Retranslation
 * 
 * Only replace apparent refusal messages in translations. A legitimate apology
 * in English is not evidence that its translation needs replacing.
 */

import { flattenLocale, setNestedValue, readLocale, writeJson } from "./translation-utils.js";
import { readdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const TRANSLATION_DIRS = [
  {
    name: "Frontend",
    path: join(__dirname, "../frontend/src/i18n/locales"),
  },
  {
    name: "Backend",
    path: join(__dirname, "../backend/src/i18n/locales"),
  },
];

// Keys that should never be translated (example values, not user-facing text)
const EXCLUDE_KEYS = new Set([
  "googleClientIdPlaceholder",
  "googleClientSecretPlaceholder",
  "emailPlaceholder",
  "confirmPasswordPlaceholder",
]);

/**
 * Check if a string looks like an OpenAI error message
 * Common patterns: "I'm sorry", "I can't assist", "cannot assist", etc.
 */
function looksLikeOpenAIError(str) {
  if (typeof str !== "string") return false;
  
  // Check for English "sorry" (catches untranslated errors)
  if (/^\s*(?:i['’]m |i am )?sorry\b.*\b(?:request|assist|help|translate)\b/i.test(str)) return true;
  
  // Check for common error message patterns in various languages
  // These are translations of "I'm sorry, I can't assist with that request"
  const errorPatterns = [
    /cannot assist/i,
    /can't assist/i,
    /can not assist/i,
    /tidak dapat membantu/i,        // Malay/Indonesian
    /maaf.*tidak.*bantu/i,         // Malay/Indonesian variations
    /saya.*maaf.*tidak.*bantu/i,   // Malay/Indonesian (I'm sorry, I can't help)
    /paenitet.*non.*poss/i,        // Latin
    /non possum.*adiuvare/i,        // Latin (cannot assist)
    /не могу помочь/i,              // Russian
    /не можу (?:допомогти|виконати цей запит)/i, // Ukrainian
    /nemohu pomoci/i,               // Czech
    /nemôžem pomôcť/i,              // Slovak
    /nemogu pomoći/i,               // Croatian/Serbian
    /ကျွန်ုပ်စိတ်မကောင်းပါ/i,        // Burmese (I'm sorry)
    /ကူညီပေးလို့မရပါဘူး/i,            // Burmese (can't help)
    /စိတ်မကောင်းပါ.*ကူညီ.*မရ/i,      // Burmese variations
  ];
  
  return errorPatterns.some(pattern => pattern.test(str));
}

let total = 0;
for (const dir of TRANSLATION_DIRS) {
  const reference = flattenLocale(readLocale(join(dir.path, "en.json")));
  for (const file of readdirSync(dir.path).filter(f => f.endsWith(".json") && f !== "en.json")) {
    const path = join(dir.path, file);
    const data = readLocale(path);
    const marked = [];
    for (const [key, value] of Object.entries(flattenLocale(data))) {
      const text = reference[key];
      if (!text || value.startsWith("[EN] ") || key.split(".").some(k => EXCLUDE_KEYS.has(k))) continue;
      if (looksLikeOpenAIError(value) && !looksLikeOpenAIError(text)) {
        setNestedValue(data, key, `[EN] ${text}`);
        marked.push(key);
      }
    }
    if (marked.length) {
      writeJson(path, data);
      total += marked.length;
      console.log(`${dir.name} ${file}: ${marked.join(", ")}`);
    }
  }
}
console.log(`Marked ${total} possible refusals for retranslation.`);
