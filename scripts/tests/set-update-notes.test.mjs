// scripts/set-update-notes.mjs: replaces only `notes` in a latest.json, trimmed
// like the release workflow and tauri-action do, and refuses bad input
// without touching the file.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { updateNotesText } from "../set-update-notes.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "set-update-notes.mjs");

const LATEST = {
  version: "1.2.3",
  notes: "## What's Changed\n* old PR list",
  pub_date: "2026-12-01T10:00:00.000Z",
  platforms: {
    "windows-x86_64": { signature: "sig-win", url: "https://example.invalid/setup.exe" },
    "linux-x86_64": { signature: "sig-linux", url: "https://example.invalid/app.AppImage" },
  },
};

function withFiles(notes, fn, latest = JSON.stringify(LATEST, null, 2)) {
  const dir = mkdtempSync(join(tmpdir(), "hsm-set-notes-"));
  try {
    const json = join(dir, "latest.json");
    const md = join(dir, "notes.md");
    writeFileSync(json, latest);
    writeFileSync(md, notes);
    const r = spawnSync(process.execPath, [SCRIPT, json, md], { encoding: "utf8" });
    fn({ r, json, raw: readFileSync(json, "utf8") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("updateNotesText drops carriage returns and trims both ends", () => {
  assert.equal(updateNotesText("\n  ### New\r\n- One\r\n\r\n"), "### New\n- One");
});

test("only notes change, written as tauri-action writes latest.json", () => {
  withFiles("\r\nA fix release.\r\n\r\n- Faster start.\r\n\r\n", ({ r, raw }) => {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      raw,
      JSON.stringify({ ...LATEST, notes: "A fix release.\n\n- Faster start." }, null, 2),
    );
  });
});

test("bad notes are refused and latest.json is left alone", () => {
  for (const [notes, why] of [
    [" \n\t\r\n", /is empty/],
    [Buffer.from("\ufeffNotes\n", "utf16le"), /NUL bytes .*UTF-8/],
  ]) {
    withFiles(notes, ({ r, raw }) => {
      assert.equal(r.status, 1);
      assert.match(r.stderr, why);
      assert.equal(raw, JSON.stringify(LATEST, null, 2));
    });
  }
});

test("a file that isn't an updater latest.json is refused", () => {
  for (const bad of ["not json", JSON.stringify({ version: "1.2.3" }), "null"]) {
    withFiles(
      "Notes\n",
      ({ r, raw }) => {
        assert.equal(r.status, 1);
        assert.match(r.stderr, /set-update-notes: /);
        assert.equal(raw, bad);
      },
      bad,
    );
  }
});

test("wrong arguments print the usage", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "latest.json"], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage: node scripts\/set-update-notes\.mjs <latest\.json> <notes\.md>/);
});
