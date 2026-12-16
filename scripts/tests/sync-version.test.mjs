// node --test scripts/tests

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bumpVersion } from "../release.mjs";
import {
  checkVersions,
  setCargoLockVersion,
  setCargoTomlVersion,
  setJsonTopLevelVersion,
  setPackageLockVersion,
  setPythonVersion,
  syncVersion,
} from "../sync-version.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FILES = [
  "package.json",
  "package-lock.json",
  "src-tauri/tauri.conf.json",
  "src-tauri/Cargo.toml",
  "src-tauri/Cargo.lock",
  "backend/config.py",
];

/** Copy the real version files into a temp root, converted to the given EOL. */
function fixture(eol) {
  const dir = mkdtempSync(join(tmpdir(), "hsm-sync-"));
  for (const f of FILES) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    const text = readFileSync(join(ROOT, f), "utf8").replace(/\r\n/g, "\n");
    writeFileSync(join(dir, f), eol === "\r\n" ? text.replace(/\n/g, "\r\n") : text);
  }
  return dir;
}

for (const eol of ["\n", "\r\n"]) {
  const label = eol === "\n" ? "LF" : "CRLF";

  test(`sync keeps ${label} line endings and changes only version strings`, () => {
    const dir = fixture(eol);
    try {
      const before = Object.fromEntries(FILES.map((f) => [f, readFileSync(join(dir, f), "utf8")]));
      const { changed } = syncVersion(dir, "9.8.7");
      assert.deepEqual([...changed].sort(), [...FILES].sort());
      for (const f of FILES) {
        const after = readFileSync(join(dir, f), "utf8");
        const lone = (s) => (s.match(/(?<!\r)\n/g) || []).length;
        if (eol === "\r\n") assert.equal(lone(after), 0, `${f} gained a bare LF`);
        else assert.ok(!after.includes("\r"), `${f} gained a CR`);
        // Same line count, same line-by-line content except the version lines.
        const a = before[f].split(eol);
        const b = after.split(eol);
        assert.equal(b.length, a.length, `${f} line count changed`);
        const diff = a.filter((line, i) => line !== b[i]);
        assert.ok(diff.length >= 1 && diff.length <= 2, `${f}: ${diff.length} lines changed`);
        for (const line of diff) assert.match(line, /version|MANAGER_VERSION/i);
      }
      assert.deepEqual(checkVersions("9.8.7", dir), []);
      // Idempotent: a second run writes nothing.
      assert.deepEqual(syncVersion(dir, "9.8.7").changed, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("tauri.conf.json keeps its missing trailing newline and nested version keys", () => {
  const text =
    '{\r\n  "version": "1.0.0",\r\n  "plugins": {\r\n    "x": { "version": "1.0.0" }\r\n  }\r\n}';
  const out = setJsonTopLevelVersion(text, "2.0.0");
  assert.equal(out, text.replace('"version": "1.0.0",', '"version": "2.0.0",'));
  assert.equal(JSON.parse(out).plugins.x.version, "1.0.0");
});

test("top-level version is found even when a nested one comes first", () => {
  const text = '{\n  "a": { "version": "1.0.0" },\n  "version": "1.0.0"\n}\n';
  const out = setJsonTopLevelVersion(text, "1.1.0");
  assert.equal(JSON.parse(out).version, "1.1.0");
  assert.equal(JSON.parse(out).a.version, "1.0.0");
  assert.ok(out.endsWith("}\n"));
});

test("package-lock: only the root version fields move", () => {
  const text = JSON.stringify(
    {
      name: "x",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: { "": { name: "x", version: "1.0.0" }, "node_modules/y": { version: "1.0.0" } },
    },
    null,
    2,
  );
  const out = JSON.parse(setPackageLockVersion(text, "1.0.1"));
  assert.equal(out.version, "1.0.1");
  assert.equal(out.packages[""].version, "1.0.1");
  assert.equal(out.packages["node_modules/y"].version, "1.0.0");
});

test("Cargo.toml: only the [package] version", () => {
  const text =
    '[package]\r\nname = "a"\r\nversion = "1.0.0"\r\n\r\n[dependencies]\r\nserde = { version = "1" }\r\n';
  assert.equal(
    setCargoTomlVersion(text, "2.0.0"),
    text.replace('version = "1.0.0"', 'version = "2.0.0"'),
  );
});

test("Cargo.lock: only this crate's entry, CRLF or LF", () => {
  for (const eol of ["\n", "\r\n"]) {
    const text = [
      "[[package]]",
      'name = "other"',
      'version = "1.0.0"',
      "",
      "[[package]]",
      'name = "hytale-server-manager"',
      'version = "1.0.0"',
      "",
    ].join(eol);
    const out = setCargoLockVersion(text, "1.2.3");
    assert.ok(out.includes(`name = "other"${eol}version = "1.0.0"`));
    assert.ok(out.includes(`name = "hytale-server-manager"${eol}version = "1.2.3"`));
  }
  assert.throws(() => setCargoLockVersion('[[package]]\nname = "x"\nversion = "1"\n', "2.0.0"));
});

test("config.py", () => {
  assert.equal(
    setPythonVersion('A = 1\r\nMANAGER_VERSION = "3.2.1"\r\n', "3.3.0"),
    'A = 1\r\nMANAGER_VERSION = "3.3.0"\r\n',
  );
});

test("checkVersions reports a mismatched file and a tag mismatch", () => {
  const dir = fixture("\n");
  try {
    syncVersion(dir, "1.2.3");
    assert.deepEqual(checkVersions("1.2.3", dir), []);
    const p = join(dir, "backend/config.py");
    writeFileSync(p, readFileSync(p, "utf8").replace("1.2.3", "1.2.2"));
    assert.ok(checkVersions(undefined, dir).some((m) => m.startsWith("backend/config.py")));
    syncVersion(dir, "1.2.3");
    assert.equal(checkVersions("1.2.4", dir).length, 7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bumpVersion", () => {
  assert.equal(bumpVersion("3.2.1", "patch"), "3.2.2");
  assert.equal(bumpVersion("3.2.1", "minor"), "3.3.0");
  assert.equal(bumpVersion("3.2.1", "major"), "4.0.0");
  assert.throws(() => bumpVersion("3.2.1", "pre"));
  assert.throws(() => bumpVersion("3.2", "patch"));
});
