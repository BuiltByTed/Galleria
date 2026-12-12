import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

// Scripts use dotted paths. Reject ambiguous or inherited keys before touching any files.
function checkKey(key) {
  if (!key || key.includes(".") || ["__proto__", "prototype", "constructor"].includes(key)) {
    throw new Error(`Invalid translation key: ${key}`);
  }
}

function isGroup(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function flattenLocale(data, prefix = "", flat = Object.create(null)) {
  if (!isGroup(data)) throw new Error(`Expected translation group at ${prefix || "root"}`);
  for (const [key, value] of Object.entries(data)) {
    checkKey(key);
    const path = prefix ? `${prefix}.${key}` : key;
    if (isGroup(value)) flattenLocale(value, path, flat);
    else if (typeof value === "string") flat[path] = value;
    else throw new Error(`Expected string or translation group at ${path}`);
  }
  return flat;
}

export function readLocale(file, { allowEmpty = false } = {}) {
  const data = JSON.parse(readFileSync(file, "utf8"));
  if (!Object.keys(flattenLocale(data)).length && !allowEmpty) throw new Error(`Empty locale: ${file}`);
  return data;
}

// Each replacement is atomic so an interrupted script never truncates the original.
export function writeJson(file, data) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function getNestedValue(obj, path) {
  for (const key of path.split(".")) {
    checkKey(key);
    if (!isGroup(obj) || !Object.hasOwn(obj, key)) return undefined;
    obj = obj[key];
  }
  return obj;
}

export function setNestedValue(obj, path, value) {
  const parts = path.split(".");
  parts.forEach(checkKey);
  const last = parts.pop();
  for (const key of parts) {
    if (!Object.hasOwn(obj, key)) obj[key] = {};
    if (!isGroup(obj[key])) throw new Error(`Translation group conflicts with existing text: ${path}`);
    obj = obj[key];
  }
  if (Object.hasOwn(obj, last) && isGroup(obj[last])) throw new Error(`Translation text conflicts with existing group: ${path}`);
  obj[last] = value;
}

export function deleteNestedKey(obj, path) {
  const parts = path.split(".");
  parts.forEach(checkKey);
  const last = parts.pop();
  const parents = [];
  for (const key of parts) {
    if (!Object.hasOwn(obj, key) || !isGroup(obj[key])) return false;
    parents.push([obj, key]);
    obj = obj[key];
  }
  if (!Object.hasOwn(obj, last) || isGroup(obj[last])) return false;
  delete obj[last];
  while (parents.length && !Object.keys(obj).length) {
    const [parent, key] = parents.pop();
    delete parent[key];
    obj = parent;
  }
  return true;
}

// Preserve current translations, including the server's more detailed message templates.
export function addMissingTranslations(target, defaults) {
  let added = 0;
  for (const [key, text] of Object.entries(flattenLocale(defaults))) {
    const current = getNestedValue(target, key);
    if (isGroup(current)) throw new Error(`Translation group already exists at ${key}`);
    if (current === undefined) {
      setNestedValue(target, key, text);
      added++;
    }
  }
  return added;
}

export function translationIssue(source, translated) {
  if (typeof translated !== "string" || (source.trim() && !translated.trim())) return "empty translation";
  if (source.split("\n").length !== translated.split("\n").length) return "newline count changed";
  const variables = text => text.match(/{{[^{}]+}}/g) ?? [];
  const remaining = variables(source);
  if (/{{|}}/.test(translated.replace(/{{[^{}]+}}/g, ""))) return "malformed variable";
  for (const token of variables(translated)) {
    const index = remaining.indexOf(token);
    if (index < 0) return `unexpected variable ${token}`;
    remaining.splice(index, 1);
  }
  if (remaining.length) return `missing variable(s) ${remaining.join(", ")}`;
  const tags = text => (text.match(/<\/?[a-zA-Z][^>]*>/g) ?? []).join("\n");
  if (tags(source) !== tags(translated)) return "HTML tags changed";
  return null;
}
