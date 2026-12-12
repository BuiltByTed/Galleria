import webPush from "web-push";
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { updatedConfiguration, ConfigInputError } from "./config-update.js";
import { maskSensitiveFields, SECRET_MASK } from "./config-secrets.js";
import { publicLinks, validLinks } from "./external-links.js";
import { writeConfig } from "./write-config.js";

function existing() {
  const config = JSON.parse(fs.readFileSync(new URL("../../../config/config.defaults.json", import.meta.url), "utf8"));
  config.environment.auth.sessionSecret = "a".repeat(64);
  config.environment.auth.authorizedEmails = ["admin@example.com"];
  config.openai.apiKey = "stored-key";
  config.email = { smtp: { host: "smtp.example.com", auth: { user: "user", pass: "secret" } } };
  config.analytics.openobserve = { endpoint: "https://metrics.example.com/", serviceToken: "stored-token" };
  return config;
}

test("nested settings updates preserve unrelated values and credentials, and replace arrays", () => {
  const current = existing();
  const updated = updatedConfiguration(current, {
    environment: { optimization: { images: { thumbnail: { quality: 83 } } }, auth: { authorizedEmails: [] } },
    openai: { apiKey: SECRET_MASK },
    analytics: { openobserve: { serviceToken: SECRET_MASK } },
  });
  assert.equal(updated.environment.optimization.images.thumbnail.quality, 83);
  assert.equal(updated.environment.optimization.images.thumbnail.maxDimension, 640);
  assert.equal(updated.environment.auth.sessionSecret, current.environment.auth.sessionSecret);
  assert.deepEqual(updated.environment.auth.authorizedEmails, []);
  assert.equal(updated.openai.apiKey, "stored-key");
  assert.equal(updated.analytics.openobserve.serviceToken, "stored-token");
  assert.deepEqual(current, existing());
  const masked = maskSensitiveFields(current);
  assert.equal(masked.analytics.openobserve.serviceToken, SECRET_MASK);
  assert.deepEqual(updatedConfiguration(current, masked), current);
});

test("refuse to forward masked or omitted credentials to changed destinations", () => {
  const current = existing();
  assert.throws(() => updatedConfiguration(current, {
    email: { smtp: { host: "other.example.com" } },
  }), ConfigInputError);
  assert.throws(() => updatedConfiguration(current, {
    analytics: { openobserve: { endpoint: "https://other.example.com/", serviceToken: SECRET_MASK } },
  }), ConfigInputError);
  assert.throws(() => updatedConfiguration(current, {
    analytics: { openobserve: { endpoint: "https://other.example.com/", serviceToken: "" } },
  }, { ANALYTICS_SERVICE_TOKEN: "runtime-token" }), ConfigInputError);
  const cleared = updatedConfiguration(current, {
    email: { smtp: { host: "other.example.com", auth: { pass: "" } } },
  });
  assert.equal(cleared.email.smtp.auth.pass, "");
});

test("invalid configuration changes fail before publication", () => {
  const current = existing();
  for (const patch of [
    [], null, { environment: null }, { environment: { auth: { sessionSecret: "" } } },
    { environment: { frontend: { apiUrl: "bad domain" } } },
    { environment: { optimization: { concurrency: -1 } } },
    { environment: { optimization: { images: { download: { quality: 0 } } } } },
    { environment: { optimization: { video: { resolutions: { "360p": { videoBitrate: "bad" } } } } } },
    { environment: { optimization: { video: { resolutions: { "not-a-resolution": {} } } } } },
    { branding: { customCSS: "</style>" } }, { branding: { headerOpacity: 2 } },
    { externalLinks: [{ title: "Invalid", url: "file:///example" }] },
    JSON.parse('{"environment":{"__proto__":{}}}'),
  ]) {
    assert.throws(() => updatedConfiguration(current, patch), ConfigInputError);
  }
});

test("external links keep only titled HTTP(S) and site-relative links", () => {
  const valid = [
    { title: "About", url: "/about?item=1" },
    { title: "Site", url: "https://example.com/" },
  ];
  const invalid = [null, ...["//example.com", "/\\example.com", "https://user:secret@example.com", "data:,abc", 1]
    .map(url => ({ title: "Skip", url }))];
  assert.equal(validLinks(valid), true);
  assert.equal(validLinks(invalid), false);
  assert.deepEqual(publicLinks([...valid.map(link => ({ ...link, private: true })), ...invalid]), valid);
});

test("atomic config writes are private and leave no temporary file after failure", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "galleria-config-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const destination = path.join(directory, "config.json");
  writeConfig(destination, { version: 1 });
  writeConfig(destination, { version: 2 });
  assert.deepEqual(JSON.parse(fs.readFileSync(destination, "utf8")), { version: 2 });
  if (process.platform !== "win32") assert.equal(fs.statSync(destination).mode & 0o077, 0);
  fs.mkdirSync(path.join(directory, "blocked"));
  assert.throws(() => writeConfig(path.join(directory, "blocked"), { version: 3 }));
  assert.deepEqual(fs.readdirSync(directory).sort(), ["blocked", "config.json"]);
});

test("enabling OpenObserve validates its destination and accepts server credentials without saving them", () => {
  const current = existing();
  const patch = { analytics: { openobserve: { enabled: true, organization: "team", stream: "site", serviceToken: "" } } };
  assert.throws(() => updatedConfiguration(current, patch, {}), ConfigInputError);
  const result = updatedConfiguration(current, patch, { ANALYTICS_SERVICE_TOKEN: "server-token" });
  assert.equal(result.analytics.openobserve.enabled, true);
  assert.equal(result.analytics.openobserve.serviceToken, "");
  patch.analytics.openobserve.stream = "invalid/stream";
  assert.throws(() => updatedConfiguration(current, patch, { ANALYTICS_SERVICE_TOKEN: "server-token" }), ConfigInputError);
});

test("VAPID changes validate key pairs and contacts after restoring masked keys", () => {
  const current = existing();
  const pair = webPush.generateVAPIDKeys();
  const saved = updatedConfiguration(current, { pushNotifications: {
    vapidPrivateKey: pair.privateKey, vapidPublicKey: pair.publicKey, vapidSubject: "https://example.org/contact",
  } });
  const update = (patch: object) => updatedConfiguration(saved, { pushNotifications: patch });
  assert.equal(update({ vapidPrivateKey: SECRET_MASK, vapidSubject: "mailto:admin@example.org" })
    .pushNotifications.vapidPrivateKey, pair.privateKey);
  assert.throws(() => update({ vapidPrivateKey: webPush.generateVAPIDKeys().privateKey }), ConfigInputError);
  assert.throws(() => update({ vapidPublicKey: webPush.generateVAPIDKeys().publicKey, vapidPrivateKey: SECRET_MASK }), ConfigInputError);
  assert.throws(() => update({ vapidPrivateKey: "" }), ConfigInputError);
  for (const vapidSubject of ["http://example.org", "mailto:", "invalid", "https://user:pass@example.org"]) {
    assert.throws(() => update({ vapidSubject }), ConfigInputError);
  }
});
