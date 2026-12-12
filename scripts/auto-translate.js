#!/usr/bin/env node

import OpenAI from "openai";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import { languages } from "./translation-languages.js";
import { translateBatch } from "./translate-batch.js";
import { flattenLocale, readLocale, setNestedValue, writeJson } from "./translation-utils.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const envPath = join(root, ".env");
if (existsSync(envPath)) loadEnv({ path: envPath });

function createClient() {
  const configPath = join(root, "data/config.json");
  let config = {};
  if (existsSync(configPath)) {
    try {
      config = JSON.parse(readFileSync(configPath, "utf8"));
    } catch {
      // A parse error can contain the credentials themselves.
      if (!process.env.OPENAI_API_KEY) throw new Error("Could not read data/config.json");
    }
  }
  const apiKey = config.openai?.apiKey || process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("Set OPENAI_API_KEY or configure openai.apiKey in data/config.json");
  // The SDK retries transient network failures. Never retry refused requests.
  return new OpenAI({ apiKey });
}

let client;
let failures = 0;
let total = 0;
for (const scope of ["frontend", "backend"]) {
  const dir = join(root, scope, "src/i18n/locales");
  const reference = flattenLocale(readLocale(join(dir, "en.json")));
  for (const [code, language] of Object.entries(languages)) {
    const file = join(dir, `${code}.json`);
    try {
      const data = readLocale(file);
      const original = JSON.stringify(data);
      const pending = Object.entries(flattenLocale(data))
        .filter(([, value]) => value.startsWith("[EN] "))
        .map(([key]) => {
          // Always use the current English text, even for stale placeholders.
          if (!Object.hasOwn(reference, key)) throw new Error(`No English source for ${key}`);
          return [key, reference[key]];
        });
      if (!pending.length) continue;
      client ??= createClient();
      let count = 0;
      for (let i = 0; i < pending.length; i += 50) {
        const batch = Object.fromEntries(pending.slice(i, i + 50));
        try {
          const result = await translateBatch(client, language, batch);
          for (const [key, value] of Object.entries(result)) setNestedValue(data, key, value);
          count += Object.keys(result).length;
        } catch (error) {
          failures++;
          const reason = error instanceof OpenAI.APIError ? `OpenAI request failed (${error.status ?? "connection"})` : error.message;
          console.error(`${scope}/${code}.json, batch ${i / 50 + 1}: ${reason}`);
        }
      }
      if (count) {
        if (JSON.stringify(readLocale(file)) !== original) {
          throw new Error("The file was edited during translation. Skipping save.");
        }
        writeJson(file, data);
        total += count;
        console.log(`${scope}/${code}.json: translated ${count} of ${pending.length} strings`);
      }
    } catch (error) {
      failures++;
      console.error(`${scope}/${code}.json: ${error.message}`);
    }
  }
}

console.log(`Translated ${total} strings. ${failures} failed files or batches.`);
if (failures) process.exitCode = 1;
