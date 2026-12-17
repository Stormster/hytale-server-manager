import assert from "node:assert/strict";
import { test } from "node:test";
import { impact } from "../package-impact.mjs";

test("documentation candidates never include a build input or an unknown diff", () => {
  assert.equal(impact([]), "unknown");
  assert.equal(impact(["README.md", "docs/install.md"]), "documentation");
  for (const path of [
    "backend/tests/a.py",
    "src-tauri/Cargo.lock",
    "src-tauri/installer.nsi",
    "package-lock.json",
    "release/README.md",
    "src/index.ts",
    ".github/workflows/build.yml",
    "docs/icon.png",
    "new-file",
  ]) {
    assert.equal(impact(["README.md", path]), "build", path);
  }
});
