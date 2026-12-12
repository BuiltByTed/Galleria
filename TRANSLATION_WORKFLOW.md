# Maintaining translations

Galleria has English source files and 36 target languages. Keep UI text in
`frontend/src/i18n/locales/en.json` and email and push notification templates in
`backend/src/i18n/locales/en.json`. Edit the source files directly. The build
produces the runtime copies.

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

When adding a language, create a locale file in both source directories, register
its code and name in `scripts/translation-languages.js`, update the app's language
selection, then rerun the workflow. Starting a new locale from `{}` is supported
by the sync script.
