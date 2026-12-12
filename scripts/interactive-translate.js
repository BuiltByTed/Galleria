#!/usr/bin/env node

/**
 * Interactive Translation Verification
 * 
 * For each "untranslated" string, show it to the user and let them:
 * - Keep it (it's correct as-is, will be whitelisted)
 * - Translate it (force AI translation)
 */

import { flattenLocale, getNestedValue, setNestedValue, readLocale, writeJson } from "./translation-utils.js";
import { readFileSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import readline from "readline";
import OpenAI from "openai";
import "dotenv/config";
import { languages as LANGUAGE_NAMES } from "./translation-languages.js";
import { translateBatch } from "./translate-batch.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const LOCALES_DIR = join(__dirname, "../frontend/src/i18n/locales");
const WHITELIST_FILE = join(__dirname, "language-whitelist.json");

let openai;

const UNIVERSAL_WORDS = new Set([
  "galleria", "openai", "google", "openobserve",
  "mfa", "smtp", "oauth", "api", "json", "iso",
]);

function isUniversalWord(str) {
  if (typeof str !== "string") return false;
  const lower = str.toLowerCase().trim();
  
  if (UNIVERSAL_WORDS.has(lower)) return true;
  
  // Template variables
  if (str.match(/{{[^}]+}}/)) return true;
  
  // Dots, emoji, URLs, etc
  if (str.match(/^[•]+$/) || str.match(/^[⚠️💡✓❌🔑📧]/) || str.includes("@") || str.includes("://")) return true;
  
  // Very short
  if (str.length <= 2) return true;
  
  return false;
}

function askQuestion(question) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.toLowerCase().trim());
    });
  });
}

async function main() {
  console.log("\n╔════════════════════════════════════════════════════╗");
  console.log("║  Interactive Translation Verification             ║");
  console.log("╚════════════════════════════════════════════════════╝\n");

  // Load English reference
  const enMap = flattenLocale(readLocale(join(LOCALES_DIR, "en.json")));
  const whitelist = existsSync(WHITELIST_FILE)
    ? JSON.parse(readFileSync(WHITELIST_FILE, "utf8"))
    : {};
  const translations = {};
  const languages = Object.keys(LANGUAGE_NAMES).filter(lang =>
    existsSync(join(LOCALES_DIR, `${lang}.json`))
  );

  for (const lang of languages) {
    console.log(`\n${"=".repeat(70)}`);
    console.log(`🌍 ${LANGUAGE_NAMES[lang].toUpperCase()} (${lang})`);
    console.log("=".repeat(70));

    const langData = readLocale(join(LOCALES_DIR, `${lang}.json`));
    const langMap = flattenLocale(langData);
    translations[lang] = [];

    // Find untranslated keys
    const untranslated = [];
    for (const [key, enValue] of Object.entries(enMap)) {
      if (typeof enValue !== "string" || enValue === "") continue;
      if (isUniversalWord(enValue) || whitelist._common?.includes(enValue) || whitelist[lang]?.includes(enValue)) continue;
      
      const langValue = langMap[key];
      if (langValue === enValue) {
        untranslated.push({ key, value: enValue });
      }
    }

    if (untranslated.length === 0) {
      console.log("✅ No untranslated strings found!\n");
      continue;
    }

    console.log(`\nFound ${untranslated.length} string(s) matching English.\n`);

    for (let i = 0; i < untranslated.length; i++) {
      const { key, value } = untranslated[i];
      
      console.log(`\n[${i + 1}/${untranslated.length}] Key: ${key}`);
      console.log(`English: "${value}"`);
      
      const answer = await askQuestion("\nOptions: (k)eep as-is, (t)ranslate, (s)kip: ");
      
      if (answer === "k" || answer === "keep") {
        console.log(`✓ Keeping "${value}" (will be whitelisted)`);
        whitelist[lang] ??= [];
        if (!whitelist[lang].includes(value)) whitelist[lang].push(value);
      } else if (answer === "t" || answer === "translate") {
        console.log("🔄 Translating...");
        try {
          openai ??= new OpenAI();
          const response = await translateBatch(openai, LANGUAGE_NAMES[lang], { [key]: value });
          const translated = response[key];
          console.log(`   Suggested translation: "${translated}"`);
          
          const confirm = await askQuestion("   Accept? (y/n): ");
          if (confirm === "y" || confirm === "yes") {
            translations[lang].push({ key, original: value, translated });
            console.log("✓ Translation accepted");
          } else {
            console.log("✗ Translation rejected, keeping original");
          }
        } catch (error) {
          const reason = error instanceof OpenAI.APIError ? `OpenAI request failed (${error.status ?? "connection"})` : error.message;
          console.log(`✗ Translation failed: ${reason}`);
          process.exitCode = 1;
        }
      } else {
        console.log("⊘ Skipped");
      }
    }
  }

  // Save whitelist
  console.log("\n\n" + "=".repeat(70));
  console.log("SAVING RESULTS");
  console.log("=".repeat(70));

  writeJson(WHITELIST_FILE, whitelist);
  console.log(`\n✓ Whitelist saved to: ${WHITELIST_FILE}`);

  // Apply translations
  let totalTranslations = 0;
  for (const [lang, items] of Object.entries(translations)) {
    if (items.length === 0) continue;
    
    const langPath = join(LOCALES_DIR, `${lang}.json`);
    const langData = readLocale(langPath);
    
    for (const { key, original, translated } of items) {
      if (getNestedValue(langData, key) !== original) {
        throw new Error(`${lang}.json: ${key} was edited during review. Skipping save.`);
      }
      setNestedValue(langData, key, translated);
      totalTranslations++;
    }
    
    writeJson(langPath, langData);
    console.log(`✓ Applied ${items.length} translation(s) to ${lang}.json`);
  }

  console.log(`\n✅ Complete! Applied ${totalTranslations} translation(s) total.`);
  console.log("\nNext steps:");
  console.log("1. Review the whitelist in: scripts/language-whitelist.json");
  console.log("2. Run: node scripts/validate-translations.js");
  console.log("3. If needed, update the validator with language-specific whitelists\n");
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});


