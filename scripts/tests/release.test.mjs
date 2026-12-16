// End-to-end tests for scripts/release.mjs in a throwaway clone with a local
// bare "origin": the push shape, and that every failure after the bump prints
// undo commands that really restore the clone.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bumpVersion, pushArgs, undoHint } from "../release.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const VERSION_FILES = [
  "package.json",
  "package-lock.json",
  "src-tauri/tauri.conf.json",
  "src-tauri/Cargo.toml",
  "src-tauri/Cargo.lock",
  "backend/config.py",
];
const SCRIPTS = ["scripts/release.mjs", "scripts/sync-version.js"];

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function hook(dir, name) {
  const path = join(dir, "hooks", name);
  writeFileSync(path, "#!/bin/sh\necho refused by test hook >&2\nexit 1\n");
  chmodSync(path, 0o755);
}

/** A clone of a bare origin holding only the version files and the two scripts. */
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "hsm-release-"));
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "init", "-q", "-b", "main", work);
  git(work, "config", "user.name", "Release Test");
  git(work, "config", "user.email", "release-test@example.invalid");
  git(work, "config", "core.autocrlf", "false");
  for (const f of [...VERSION_FILES, ...SCRIPTS]) {
    mkdirSync(dirname(join(work, f)), { recursive: true });
    copyFileSync(join(ROOT, f), join(work, f));
  }
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "base");
  git(work, "remote", "add", "origin", origin);
  git(work, "push", "-q", "origin", "main");
  const base = git(work, "rev-parse", "HEAD");
  const version = JSON.parse(readFileSync(join(work, "package.json"), "utf8")).version;
  return { dir, origin, work, base, version, next: bumpVersion(version, "patch") };
}

function release(work, ...args) {
  return spawnSync(process.execPath, [join(work, "scripts", "release.mjs"), ...args], {
    cwd: work,
    encoding: "utf8",
  });
}

/** The commands listed under "To undo everything this run changed:". */
function undoCommands(stderr) {
  const lines = stderr.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith("To undo everything this run changed:"));
  assert.ok(start >= 0, `no undo hint in:\n${stderr}`);
  const cmds = [];
  for (const l of lines.slice(start + 1)) {
    if (!l.startsWith("  git ")) break;
    cmds.push(l.trim().split(/\s+/).slice(1));
  }
  assert.ok(cmds.length > 0, stderr);
  return cmds;
}

function assertRestored(s) {
  assert.equal(git(s.work, "rev-parse", "HEAD"), s.base);
  assert.equal(git(s.work, "status", "--porcelain", "--untracked-files=no"), "");
  assert.equal(git(s.work, "tag", "--list", `v${s.next}`), "");
  assert.equal(JSON.parse(readFileSync(join(s.work, "package.json"), "utf8")).version, s.version);
}

test("undoHint and pushArgs", () => {
  const ctx = { base: "abc123", tag: "v1.2.3", files: ["a.json", "b.toml"] };
  assert.deepEqual(undoHint("bump", ctx), ["git checkout abc123 -- a.json b.toml"]);
  assert.deepEqual(undoHint("commit", ctx), ["git reset --hard abc123"]);
  assert.deepEqual(undoHint("tag", ctx), ["git reset --hard abc123"]);
  assert.deepEqual(undoHint("push", ctx), ["git tag -d v1.2.3", "git reset --hard abc123"]);
  assert.throws(() => undoHint("later", ctx));
  assert.deepEqual(pushArgs("main", "v1.2.3"), [
    "push",
    "--atomic",
    "--no-follow-tags",
    "origin",
    "refs/heads/main:refs/heads/main",
    "refs/tags/v1.2.3:refs/tags/v1.2.3",
  ]);
});

test("release pushes main and only its own tag; untracked files don't block it", () => {
  const s = sandbox();
  try {
    writeFileSync(join(s.work, "untracked.txt"), "local notes\n");
    // An annotated tag on main that push.followTags would otherwise carry along.
    git(s.work, "tag", "-a", "not-for-origin", "-m", "local only");
    git(s.work, "config", "push.followTags", "true");
    const r = release(s.work, "patch");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const head = git(s.work, "rev-parse", "HEAD");
    assert.equal(git(s.origin, "rev-parse", "refs/heads/main"), head);
    assert.equal(git(s.origin, "rev-parse", `refs/tags/v${s.next}^{commit}`), head);
    assert.equal(git(s.origin, "tag", "--list", "not-for-origin"), "");
    assert.equal(git(s.work, "log", "-1", "--format=%s"), `Release v${s.next}`);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("a modified tracked file blocks the release", () => {
  const s = sandbox();
  try {
    writeFileSync(
      join(s.work, "backend/config.py"),
      `${readFileSync(join(s.work, "backend/config.py"), "utf8")}\n# edit\n`,
    );
    const r = release(s.work, "patch");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /tracked files have changes/);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("a refused commit prints undo commands that restore the clone", () => {
  const s = sandbox();
  try {
    hook(join(s.work, ".git"), "pre-commit");
    const r = release(s.work, "patch");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /the commit step failed/);
    assert.match(r.stderr, /Nothing was pushed/);
    for (const cmd of undoCommands(r.stderr)) git(s.work, ...cmd);
    assertRestored(s);
    assert.equal(git(s.origin, "rev-parse", "refs/heads/main"), s.base);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("a refused push leaves origin untouched and prints working undo and retry commands", () => {
  const s = sandbox();
  try {
    hook(s.origin, "pre-receive");
    const r = release(s.work, "patch");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /the push step failed/);
    assert.ok(r.stderr.includes(`git ${pushArgs("main", `v${s.next}`).join(" ")}`), r.stderr);
    assert.equal(git(s.origin, "rev-parse", "refs/heads/main"), s.base);
    assert.equal(git(s.origin, "tag", "--list"), "");
    for (const cmd of undoCommands(r.stderr)) git(s.work, ...cmd);
    assertRestored(s);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});
