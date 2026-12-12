import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import sharp from "sharp";

test("first-run setup cannot be reopened by a branding change or a missing file", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "galleria-setup-"));
  const previous = { ...process.env };
  Object.assign(process.env, {
    DATA_DIR: directory, GALLERIA_INSTALL_ANALYTICS: "false",
    DOMAIN: "", API_URL: "", BACKEND_DOMAIN: "", FRONTEND_DOMAIN: "",
  });
  t.after(() => {
    process.env = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(directory, "GeoLite2-City.mmdb"), "fixture");
  const { default: setup } = await import("./setup.js");
  const { default: configRouter } = await import("./config.js");
  const { default: brandingRouter } = await import("./branding.js");
  const { getDatabase, closeDatabase } = await import("../database.js");
  const db = getDatabase();
  const app = express();
  app.use(express.json(), setup);
  app.use("/branding", brandingRouter);
  app.use("/config", (req, _res, next) => {
    // Exercise the config handlers as the local administrator.
    const owner = db.prepare("SELECT id FROM users WHERE email = ?").get("owner");
    Object.assign(req, { session: { userId: owner?.id } });
    next();
  }, configRouter);
  let events = 0;
  app.on("setupComplete", () => { events++; });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    closeDatabase();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const initialize = (options: object = {}) => fetch(base + "/initialize", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      siteName: "Your Name", authMethod: "password", adminName: "Owner",
      adminUsername: "owner", adminPassword: "test-owner-password",
      primaryColor: "#010203", secondaryColor: "#aBcDef", ...options,
    }),
  });

  assert.equal((await (await fetch(base + "/status")).json()).setupComplete, false);
  assert.equal((await (await fetch(base + "/branding")).json()).siteName, "Galleria");
  assert.equal((await initialize({ primaryColor: "invalid" })).status, 400);
  // A restored database must remain locked even when config.json was lost.
  db.prepare("INSERT INTO users (email, is_active) VALUES (?, 0)").run("old-owner");
  assert.equal((await initialize()).status, 409);
  db.prepare("DELETE FROM users WHERE email = ?").run("old-owner");

  const upload = new FormData();
  const png = await sharp({ create: { width: 20, height: 15, channels: 3, background: "green" } }).png().toBuffer();
  upload.append("avatar", new Blob([png], { type: "image/png" }), "image.png");
  assert.equal((await fetch(base + "/upload-avatar", { method: "POST", body: upload })).status, 200);
  const header = await sharp(path.join(directory, "photos", "avatar-header.webp")).metadata();
  assert.deepEqual([header.format, header.width, header.height], ["webp", 80, 80]);
  const icon = fs.readFileSync(path.join(directory, "icons", "favicon.ico"));
  assert.equal(icon.readUInt32LE(14), icon.length - 22);

  // A failed publish must roll back the inserted account and permit a retry.
  const publish = t.mock.method(fs, "renameSync", () => {
    throw new Error("Fixture simulated a disk error");
  });
  const failed = await initialize();
  publish.mock.restore();
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { error: "Failed to initialize configuration" });
  assert.equal(db.prepare("SELECT 1 FROM users LIMIT 1").get(), undefined);
  assert.equal(events, 0);

  const response = await initialize();
  assert.equal(response.status, 200);
  assert.equal(events, 1);
  const file = path.join(directory, "config.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(config.branding.primaryColor, "#010203");
  assert.equal(config.branding.secondaryColor, "#aBcDef");
  assert.equal(config.branding.siteName, "Your Name");
  assert.equal(config.environment.auth.google.clientSecret, "");
  assert.equal((await (await fetch(base + "/status")).json()).setupComplete, true);
  assert.equal((await initialize({ adminUsername: "another" })).status, 409);
  assert.equal((await fetch(base + "/upload-avatar", { method: "POST", body: upload })).status, 409);
  const getSettings = await fetch(base + "/config");
  assert.equal(getSettings.headers.get("cache-control"), "private, no-store");
  assert.equal((await getSettings.json()).environment.auth.sessionSecret, "********");
  const change = (patch: object) => fetch(base + "/config", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch),
  });
  assert.equal((await change({ environment: { logging: { level: "silent" } } })).status, 200);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(saved.environment.logging.level, "silent");
  assert.deepEqual(saved.environment.auth, config.environment.auth);
  assert.equal((await change({ environment: { auth: { sessionSecret: "" } } })).status, 400);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), saved);
  fs.rmSync(file);
  assert.equal((await initialize({ adminUsername: "another" })).status, 409);
  assert.deepEqual(db.prepare("SELECT email,role FROM users").all(), [{ email: "owner", role: "admin" }]);
  assert.equal(events, 1);
});
