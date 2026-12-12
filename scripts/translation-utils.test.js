import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { translateBatch } from "./translate-batch.js";
import { flattenLocale, readLocale, setNestedValue, translationIssue, writeJson } from "./translation-utils.js";

function fakeClient(result, finish_reason = "stop") {
  return {
    chat: {
      completions: {
        create: async () => ({
          choices: [{ finish_reason, message: { content: JSON.stringify(result) } }],
        }),
      },
    },
  };
}

test("multiline translations stay attached to their keys even in a reordered response", async () => {
  const source = { "general.css": "/* CSS */\n.header {\n}", "general.saved": "Saved!" };
  const translated = { "general.saved": "Gespeichert!", "general.css": "/* Stil */\n.header {\n}" };
  assert.deepEqual(await translateBatch(fakeClient(translated), "German", source), translated);
});

test("partial, miskeyed, truncated, refused or malformed batches fail before writing", async () => {
  const source = { title: "Hello {{name}}", body: "<strong>First</strong>\nSecond" };
  for (const result of [
    { title: source.title },
    { title: source.title, unexpected: source.body },
    { ...source, title: "Hallo {{username}}" },
    { ...source, title: "Hallo {{name}} {{name}}" },
    { ...source, title: "Hallo" },
    { ...source, title: " " },
    { ...source, title: "[EN] Hello {{name}}" },
    { ...source, body: "First\nSecond" },
    { ...source, body: "<strong>First</strong> Second" },
    { ...source, body: "<strong>First</strong>\n<img>Second" },
  ]) {
    await assert.rejects(translateBatch(fakeClient(result), "German", source));
  }
  await assert.rejects(translateBatch(fakeClient(source, "length"), "German", source));
  await assert.rejects(translateBatch(fakeClient({ body: "I cannot assist." }), "German", { body: "More" }));
  assert.equal(translationIssue("{{a}} {{b}}", "{{b}} {{a}}"), null);
  assert.equal(translationIssue("", ""), null);
  assert.match(translationIssue("Invited {{userEmail}}", "Invitation envoyée"), /missing variable/);
});

test("locale paths cannot traverse prototypes or overwrite translation groups", () => {
  for (const path of ["__proto__.label", "section.constructor.prototype.label", "section..label"]) {
    assert.throws(() => setNestedValue({}, path, "value"), /Invalid translation key/);
  }
  assert.throws(() => flattenLocale({ "section.label": "text" }));
  assert.throws(() => flattenLocale({ section: [1, 2] }));
  assert.throws(() => setNestedValue({ section: { label: "keep" } }, "section", "drop"));
  assert.throws(() => setNestedValue({ section: "keep" }, "section.key", "drop"));
});

function fixture(t, script) {
  const root = mkdtempSync(join(tmpdir(), "galleria-locales-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scripts = join(root, "scripts");
  mkdirSync(scripts);
  writeJson(join(root, "package.json"), { type: "module" });
  for (const file of [script, "translation-utils.js"]) {
    copyFileSync(new URL(file, import.meta.url), join(scripts, file));
  }
  const dirs = ["frontend", "backend"].map(scope => {
    const dir = join(root, scope, "src/i18n/locales");
    mkdirSync(dir, { recursive: true });
    return dir;
  });
  return {
    frontend: dirs[0],
    backend: dirs[1],
    run: () => spawnSync(process.execPath, [join(scripts, script)], { encoding: "utf8" }),
  };
}

test("sync preserves blank spacers and existing text and fails on a conflicting key", t => {
  const { frontend, backend, run } = fixture(t, "sync-translation-keys.js");
  const de = join(frontend, "de.json");
  const fr = join(frontend, "fr.json");
  writeJson(join(frontend, "en.json"), { title: "Title", settings: { save: "Save", spacer: "" } });
  writeJson(join(backend, "en.json"), { title: "Title" });
  writeJson(de, { title: "Titel" });
  writeJson(fr, { settings: "Réglages" });
  const before = readFileSync(fr, "utf8");
  assert.equal(run().status, 1);
  assert.equal(readFileSync(fr, "utf8"), before);
  assert.deepEqual(readLocale(de), { title: "Titel", settings: { save: "[EN] Save", spacer: "" } });
  writeJson(fr, {});
  assert.equal(run().status, 0);
  assert.deepEqual(readLocale(fr).settings, { save: "[EN] Save", spacer: "" });
});

test("splitting translations preserves existing backend templates across repeated runs", t => {
  const { frontend, backend, run } = fixture(t, "split-translations.js");
  const source = join(frontend, "en.json");
  const destination = join(backend, "en.json");
  writeJson(source, { notifications: { label: "Alerts", backend: { share: "Shared" } }, email: { title: "Join" } });
  writeJson(destination, { notifications: { backend: { share: "Shared {{album}}", admin: "Admin" } } });
  assert.equal(run().status, 0);
  assert.equal(run().status, 0);
  assert.deepEqual(readLocale(source), { notifications: { label: "Alerts" } });
  assert.deepEqual(readLocale(destination), {
    notifications: { backend: { share: "Shared {{album}}", admin: "Admin" } },
    email: { title: "Join" },
  });
});

test("refusal checks leave translated apologies and usage policies intact", t => {
  const { frontend, backend, run } = fixture(t, "mark-sorry-strings.js");
  const original = {
    error: "Sorry, the file is missing",
    policy: "Visitors cannot modify these photos",
    button: "Save",
  };
  writeJson(join(frontend, "en.json"), original);
  writeJson(join(backend, "en.json"), { title: "Title" });
  const target = join(frontend, "uk.json");
  const translated = {
    error: "Вибачте, файл відсутній",
    policy: "Відвідувачі не можуть змінювати ці фотографії",
    button: "I'm sorry, I cannot assist with that request.",
  };
  writeJson(target, translated);
  assert.equal(run().status, 0);
  assert.deepEqual(readLocale(target), { ...translated, button: "[EN] Save" });
});

test("adding notification defaults keeps existing UI, email and push strings", t => {
  const { frontend, backend, run } = fixture(t, "add-notification-translations.js");
  const ui = join(frontend, "en.json");
  const server = join(backend, "en.json");
  writeJson(ui, { notifications: { subscribe: "Subscribe" }, settings: { notifications: { title: "Alerts" } } });
  writeJson(server, { notifications: { backend: { userDeletedBody: "Deleted {{userEmail}}" } }, email: { title: "Join" } });
  assert.equal(run().status, 0);
  assert.deepEqual(readLocale(ui).notifications, { subscribe: "Subscribe" });
  assert.equal(readLocale(ui).settings.notifications.title, "Alerts");
  assert.equal(readLocale(server).notifications.backend.userDeletedBody, "Deleted {{userEmail}}");
  assert.equal(readLocale(server).email.title, "Join");
  assert.equal(readLocale(server).notifications.backend.userDeletedTitle, "User Deleted");
});
