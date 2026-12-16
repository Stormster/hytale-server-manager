/**
 * Keep the manager version in step everywhere it is written down.
 *
 *   node scripts/sync-version.js            copy package.json's version to the files below
 *   node scripts/sync-version.js --check [X.Y.Z]
 *                                           fail unless every file has the same version
 *                                           (and it equals X.Y.Z when given; a leading "v" is ignored)
 *
 * Files: package.json (source of truth), package-lock.json, src-tauri/tauri.conf.json,
 * src-tauri/Cargo.toml, src-tauri/Cargo.lock, backend/config.py.
 *
 * Every edit replaces only the version string, so each file keeps its line endings
 * (CRLF on a Windows checkout), indentation and trailing newline. A file is only
 * written when its content actually changes.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const SEMVER = /^\d+\.\d+\.\d+$/;

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Set the top-level "version" of a JSON document without re-serialising it.
 * Tries each `"version": "..."` occurrence and keeps the first whose replacement
 * changes exactly the top-level field, so nested "version" keys are never touched.
 */
export function setJsonTopLevelVersion(text, version) {
  const parsed = JSON.parse(text);
  if (typeof parsed.version !== "string") {
    throw new Error('no top-level "version" string');
  }
  if (parsed.version === version) return text;
  const expected = { ...parsed, version };
  const re = /("version"\s*:\s*")([^"]*)(")/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const candidate =
      text.slice(0, m.index) + m[1] + version + m[3] + text.slice(m.index + m[0].length);
    try {
      if (deepEqual(JSON.parse(candidate), expected)) return candidate;
    } catch {
      /* not this one */
    }
  }
  throw new Error('could not locate the top-level "version" field');
}

/** package-lock.json: the top-level version and packages[""].version. */
export function setPackageLockVersion(text, version) {
  const parsed = JSON.parse(text);
  const expected = JSON.parse(text);
  expected.version = version;
  if (expected.packages && expected.packages[""]) expected.packages[""].version = version;
  if (deepEqual(parsed, expected)) return text;
  // Both fields sit before any dependency entry, so the first two "version" keys are them.
  let out = text;
  let replaced = 0;
  const re = /("version"\s*:\s*")([^"]*)(")/g;
  let m;
  while ((m = re.exec(out)) !== null && replaced < 2) {
    out = out.slice(0, m.index) + m[1] + version + m[3] + out.slice(m.index + m[0].length);
    re.lastIndex = m.index + m[1].length + version.length + 1;
    replaced++;
  }
  if (!deepEqual(JSON.parse(out), expected)) {
    throw new Error("unexpected package-lock.json layout");
  }
  return out;
}

/** Cargo.toml: `version = "..."` inside the [package] table only. */
export function setCargoTomlVersion(text, version) {
  const re = /(^\[package\][^[]*?^version\s*=\s*")([^"]*)(")/m;
  if (!re.test(text)) throw new Error("no version in the [package] table");
  return text.replace(re, `$1${version}$3`);
}

/** Cargo.lock: the version line of this crate's [[package]] entry. */
export function setCargoLockVersion(text, version, crate = "hytale-server-manager") {
  const escaped = crate.replace(/[-.]/g, "\\$&");
  const re = new RegExp(
    `(\\[\\[package\\]\\]\\r?\\nname = "${escaped}"\\r?\\nversion = ")([^"]*)(")`,
  );
  if (!re.test(text)) throw new Error(`no [[package]] entry for ${crate}`);
  return text.replace(re, `$1${version}$3`);
}

/** backend/config.py: MANAGER_VERSION = "...". */
export function setPythonVersion(text, version) {
  const re = /(^MANAGER_VERSION\s*=\s*")([^"]*)(")/m;
  if (!re.test(text)) throw new Error("no MANAGER_VERSION");
  return text.replace(re, `$1${version}$3`);
}

/** Read the version each file currently declares. */
export function readVersions(root = ROOT) {
  const read = (p) => readFileSync(join(root, p), "utf8");
  const lock = JSON.parse(read("package-lock.json"));
  const cargoToml = read("src-tauri/Cargo.toml").match(
    /^\[package\][^[]*?^version\s*=\s*"([^"]*)"/m,
  );
  const cargoLock = read("src-tauri/Cargo.lock").match(
    /\[\[package\]\]\r?\nname = "hytale-server-manager"\r?\nversion = "([^"]*)"/,
  );
  const py = read("backend/config.py").match(/^MANAGER_VERSION\s*=\s*"([^"]*)"/m);
  return {
    "package.json": JSON.parse(read("package.json")).version,
    "package-lock.json": lock.version,
    'package-lock.json packages[""]': lock.packages?.[""]?.version,
    "src-tauri/tauri.conf.json": JSON.parse(read("src-tauri/tauri.conf.json")).version,
    "src-tauri/Cargo.toml": cargoToml?.[1],
    "src-tauri/Cargo.lock": cargoLock?.[1],
    "backend/config.py": py?.[1],
  };
}

/** Return a list of problems (empty when every file says `expected`). */
export function checkVersions(expected, root = ROOT) {
  const versions = readVersions(root);
  const want = expected ?? versions["package.json"];
  const problems = [];
  if (!want || !SEMVER.test(want)) problems.push(`not an X.Y.Z version: ${want}`);
  for (const [file, v] of Object.entries(versions)) {
    if (v !== want) problems.push(`${file} has ${v ?? "no version"}, expected ${want}`);
  }
  return problems;
}

/** Write package.json's version (or `version`) into every other file. Returns changed paths. */
export function syncVersion(root = ROOT, version) {
  const pkgPath = join(root, "package.json");
  const v = version ?? JSON.parse(readFileSync(pkgPath, "utf8")).version;
  if (!v || !SEMVER.test(v)) throw new Error(`package.json version is not X.Y.Z: ${v}`);
  const edits = [
    ["package.json", setJsonTopLevelVersion],
    ["package-lock.json", setPackageLockVersion],
    ["src-tauri/tauri.conf.json", setJsonTopLevelVersion],
    ["src-tauri/Cargo.toml", setCargoTomlVersion],
    ["src-tauri/Cargo.lock", setCargoLockVersion],
    ["backend/config.py", setPythonVersion],
  ];
  const changed = [];
  for (const [rel, edit] of edits) {
    const path = join(root, rel);
    const before = readFileSync(path, "utf8");
    let after;
    try {
      after = edit(before, v);
    } catch (e) {
      throw new Error(`${rel}: ${e.message}`);
    }
    if (after !== before) {
      writeFileSync(path, after);
      changed.push(rel);
    }
  }
  return { version: v, changed };
}

function main(argv) {
  if (argv[0] === "--check") {
    const expected = argv[1]?.replace(/^refs\/tags\//, "").replace(/^v/, "");
    const problems = checkVersions(expected);
    if (problems.length) {
      console.error("Version mismatch:");
      for (const p of problems) console.error(`  - ${p}`);
      if (expected) {
        console.error(
          `Tag and files disagree. Release with "npm run release -- patch" so they match.`,
        );
      } else {
        console.error(`Run "npm run version:sync" to copy package.json's version everywhere.`);
      }
      process.exit(1);
    }
    console.log(`All version fields agree: ${expected ?? readVersions()["package.json"]}`);
    return;
  }
  const { version, changed } = syncVersion();
  console.log(
    changed.length
      ? `Synced version ${version} to ${changed.join(", ")}`
      : `Version ${version} already in sync`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`sync-version: ${e.message}`);
    process.exit(1);
  }
}
