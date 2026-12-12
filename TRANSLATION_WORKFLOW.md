# Maintaining translations

Galleria has English source files and 36 target languages. Keep UI text in
`frontend/src/i18n/locales/en.json` and email and push notification templates in
`backend/src/i18n/locales/en.json`. Edit the source files directly. Vite builds
a separate browser bundle for each frontend language. The Rust server embeds
email and push catalogs in the executable during compilation.

Run the translation tools from the repository root after `npm ci --include=dev`.
They use Node.js 22.13 or later. The production container runs the compiled
server and excludes these development tools.

## Add or update text

1. Add nested string keys to the relevant English file. Keep dots out of property
   names because the scripts use dots to separate levels.
2. From the repository root, run `node scripts/sync-translation-keys.js`. This
   adds missing text with an `[EN] ` prefix and leaves existing translations alone.
   Intentional blank spacers stay blank. An edited English message needs a manual
   review of the existing translations. To request a new translation, prefix the
   affected target string with `[EN] `.
3. Translate the marked strings manually or use `node scripts/auto-translate.js`.
   The optional command sends the English text and keys to OpenAI and may incur
   charges. Set `openai.apiKey` in the local `data/config.json` or set
   `OPENAI_API_KEY` in the environment or the root `.env`. Never commit credentials.
4. Run `npm run validate-translations` and `node scripts/validate-translations.js`.
   Review the diff and commit the source and affected translations together.
5. For backend edits, run
   `cargo test --locked --manifest-path backend/Cargo.toml email::tests`.
   Rebuild the affected components with `npm run build` for the browser or
   `npm run build:server` for Rust. Restart the native server after replacing
   its executable. Docker deployments need a rebuilt image.

The automatic translator sends up to 50 strings at a time. It checks that the
response includes each requested key with its formatting, HTML tags and variables.
It leaves a failed batch marked for review and exits with a nonzero status.
Successful batches can still be saved. Inspect any reported errors before retrying.

## What the checks cover

- `npm run validate-translations` compares the frontend and backend catalogs to
  their English sources. It detects missing files, missing and extra keys, invalid
  values, changed HTML tags, newline differences and invalid interpolation tokens.
  Older generic notification templates that omit optional details produce a warning.
- `node scripts/validate-translations.js` estimates frontend completeness. It
  reports `[EN]` placeholders and text matching English, excluding known technical
  terms and entries in `scripts/language-whitelist.json`. The existing threshold
  is 95% average completeness. A passing score still requires human review.
- `node --test scripts/translation-utils.test.js` runs local regression tests
  using temporary files and simulated model responses. No API key is required.

## Maintenance tools

`node scripts/interactive-translate.js` reviews frontend strings matching English.
Choose **keep** to add a term to the relevant language list. The **translate**
option uses `OPENAI_API_KEY` and asks before applying a suggestion.

`node scripts/find-unused-translations.js` reports keys without a literal code
reference. Check for dynamic keys before removing anything. The repair, splitting,
marking and deletion scripts can change many files. Run them in a clean working
tree, review each change and repeat both validation commands afterward.

## Add a language

1. Create `<code>.json` in both locale directories. The sync script accepts
   `{}` for a new catalog.
2. Register the language in `scripts/translation-languages.js` and
   `frontend/src/components/LanguageSwitcher.languages.ts`.
3. Add its code to `catalogs!` in `backend/src/email/locale.rs`. The Rust
   test checks the embedded list against the backend catalog directory.
4. Run the translation and validation steps above. Verify the language in
   **Settings → General** and preview an email or notification. Missing or
   marked translations fall back to English.
