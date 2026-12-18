// End-to-end tests for scripts/release.mjs in a throwaway clone with a local
// bare "origin": the push shape, where the release notes come from, and that
// every failure after the bump prints undo commands that really restore the clone.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  absoluteNotesArgs,
  bumpVersion,
  parseReleaseArgs,
  pushArgs,
  undoHint,
} from "../release.mjs";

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
  return releaseWithEnv(work, {}, ...args);
}

/**
 * Runs the script with `extra` env on top of a clean one. Without
 * npm_lifecycle_event, --notes paths resolve against cwd, not an outer INIT_CWD.
 */
function releaseWithEnv(work, extra, ...args) {
  const { npm_lifecycle_event, INIT_CWD, ...env } = process.env;
  return spawnSync(process.execPath, [join(work, "scripts", "release.mjs"), ...args], {
    cwd: work,
    encoding: "utf8",
    env: { ...env, ...extra },
  });
}

/** Make a symlink, or skip the test where the OS doesn't allow it. */
function symlinkOrSkip(t, target, path, type) {
  try {
    symlinkSync(target, path, type);
    return true;
  } catch (e) {
    if (e.code !== "EPERM") throw e;
    t.skip("symlinks not permitted here");
    return false;
  }
}

const NOTES = "A small fix release.\n\n- Faster start.\n";

/** Writes a notes file outside the clone and returns its path. */
function notesFile(s, text = NOTES) {
  const path = join(s.dir, "my-notes.md");
  writeFileSync(path, text);
  return path;
}

/** Commits release-notes/<next>.md to the clone and origin; the new base. */
function commitNotes(s, text = NOTES) {
  mkdirSync(join(s.work, "release-notes"), { recursive: true });
  writeFileSync(join(s.work, "release-notes", `${s.next}.md`), text);
  git(s.work, "add", ".");
  git(s.work, "commit", "-q", "-m", "notes");
  git(s.work, "push", "-q", "origin", "main");
  s.base = git(s.work, "rev-parse", "HEAD");
}

const notesIn = (s) => join(s.work, "release-notes", `${s.next}.md`);
/** Files changed by the commit at HEAD. */
const headFiles = (s) =>
  git(s.work, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean).sort();

/** Back at base: same HEAD, tracked files clean, no tag, origin untouched. */
function assertUntouched(s) {
  assertRestored(s);
  assert.equal(git(s.origin, "rev-parse", "refs/heads/main"), s.base);
  assert.equal(git(s.origin, "tag", "--list"), "");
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

  // A notes file the run copied in is deleted; the user's own file is kept.
  const copied = { ...ctx, notes: { source: "copy", target: "release-notes/1.2.3.md" } };
  const clean = "git clean -f -- release-notes/1.2.3.md";
  assert.deepEqual(undoHint("bump", copied), ["git checkout abc123 -- a.json b.toml", clean]);
  assert.deepEqual(undoHint("commit", copied), ["git reset --hard abc123", clean]);
  assert.deepEqual(undoHint("push", copied), [
    "git tag -d v1.2.3",
    "git reset --hard abc123",
    clean,
  ]);
  const own = { ...ctx, notes: { source: "own", target: "release-notes/1.2.3.md" } };
  assert.deepEqual(undoHint("bump", own), ["git checkout abc123 -- a.json b.toml"]);
  assert.deepEqual(undoHint("tag", own), [
    "git reset --mixed abc123",
    "git checkout abc123 -- a.json b.toml",
  ]);

  assert.deepEqual(pushArgs("main", "v1.2.3"), [
    "push",
    "--atomic",
    "--no-follow-tags",
    "origin",
    "refs/heads/main:refs/heads/main",
    "refs/tags/v1.2.3:refs/tags/v1.2.3",
  ]);
});

test("parseReleaseArgs", () => {
  assert.deepEqual(parseReleaseArgs(["patch"]), {
    kind: "patch",
    dryRun: false,
    notes: undefined,
    generatedNotes: false,
  });
  // The --notes value is never taken for the kind, whatever the order.
  assert.deepEqual(parseReleaseArgs(["--notes", "n.md", "minor", "--dry-run"]), {
    kind: "minor",
    dryRun: true,
    notes: "n.md",
    generatedNotes: false,
  });
  assert.equal(parseReleaseArgs(["major", "--generated-notes"]).generatedNotes, true);
  assert.throws(() => parseReleaseArgs([]), /usage:/);
  assert.throws(() => parseReleaseArgs(["huge"]), /usage:/);
  assert.throws(() => parseReleaseArgs(["patch", "minor"]), /usage:/);
  assert.throws(() => parseReleaseArgs(["patch", "--notes"]), /usage:/);
  assert.throws(() => parseReleaseArgs(["patch", "--bogus"]), /usage:/);
  assert.throws(
    () => parseReleaseArgs(["patch", "--notes", "n.md", "--generated-notes"]),
    /not both/,
  );
});

test("release pushes main and only its own tag; untracked files don't block it", () => {
  const s = sandbox();
  try {
    writeFileSync(join(s.work, "untracked.txt"), "local notes\n");
    // An annotated tag on main that push.followTags would otherwise carry along.
    git(s.work, "tag", "-a", "not-for-origin", "-m", "local only");
    git(s.work, "config", "push.followTags", "true");
    const r = release(s.work, "patch", "--generated-notes");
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
    const r = release(s.work, "patch", "--generated-notes");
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
    const r = release(s.work, "patch", "--generated-notes");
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
    const r = release(s.work, "patch", "--generated-notes");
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

// --- Release notes ---

test("without notes or --generated-notes the release stops and explains the options", () => {
  const s = sandbox();
  try {
    const r = release(s.work, "patch");
    assert.equal(r.status, 1);
    assert.match(r.stderr, new RegExp(`no release notes for ${s.next.replaceAll(".", "\\.")}`));
    assert.match(r.stderr, /commit release-notes\/.*\.md first/);
    assert.match(r.stderr, /--notes <file>/);
    assert.match(r.stderr, /--generated-notes/);
    assertUntouched(s);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("--notes copies the file into release-notes/ and commits it with the bump", () => {
  const s = sandbox();
  try {
    const r = release(s.work, "patch", "--notes", notesFile(s));
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /Notes: copy .*my-notes\.md to release-notes\//);
    assert.equal(git(s.work, "log", "-1", "--format=%s"), `Release v${s.next}`);
    assert.deepEqual(headFiles(s), [...VERSION_FILES, `release-notes/${s.next}.md`].sort());
    assert.equal(git(s.origin, "show", `v${s.next}:release-notes/${s.next}.md`), NOTES.trimEnd());
    assert.equal(git(s.work, "status", "--porcelain"), "");
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("--notes with a relative path resolves against the current directory", () => {
  const s = sandbox();
  try {
    writeFileSync(join(s.work, "draft-notes.md"), NOTES);
    const r = release(s.work, "patch", "--notes", "draft-notes.md");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(headFiles(s).includes(`release-notes/${s.next}.md`));
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("a committed notes file is used as it is", () => {
  const s = sandbox();
  try {
    commitNotes(s);
    const r = release(s.work, "patch");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /Notes: release-notes\/.*\.md \(committed\)/);
    assert.deepEqual(headFiles(s), [...VERSION_FILES].sort());
    assert.equal(git(s.origin, "show", `v${s.next}:release-notes/${s.next}.md`), NOTES.trimEnd());
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("a committed notes file and a different --notes file is refused", () => {
  const s = sandbox();
  try {
    commitNotes(s);
    const r = release(s.work, "patch", "--notes", notesFile(s, "Other text\n"));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /already committed, so --notes .* would be ignored/);
    assertUntouched(s);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("--generated-notes releases without a notes file and says what the app will show", () => {
  const s = sandbox();
  try {
    const r = release(s.work, "patch", "--generated-notes");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /generated PR list/);
    assert.deepEqual(headFiles(s), [...VERSION_FILES].sort());
    assert.ok(!existsSync(notesIn(s)));
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("an empty or whitespace-only notes file is refused, committed or passed", () => {
  for (const text of ["", " \n\t\r\n"]) {
    const s = sandbox();
    try {
      const r = release(s.work, "patch", "--notes", notesFile(s, text));
      assert.equal(r.status, 1);
      assert.match(r.stderr, /--notes .* is empty/);
      assertUntouched(s);

      commitNotes(s, text);
      const c = release(s.work, "patch");
      assert.equal(c.status, 1);
      assert.match(c.stderr, /\(committed\) is empty/);
      assert.equal(git(s.work, "rev-parse", "HEAD"), s.base);
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  }
});

test("--notes naming a missing file is refused", () => {
  const s = sandbox();
  try {
    const r = release(s.work, "patch", "--notes", join(s.dir, "nope.md"));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--notes .*: no such file/);
    assertUntouched(s);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("an uncommitted notes file at the target needs --notes pointing at it", () => {
  const s = sandbox();
  try {
    mkdirSync(join(s.work, "release-notes"));
    writeFileSync(notesIn(s), NOTES);
    const bare = release(s.work, "patch");
    assert.equal(bare.status, 1);
    assert.match(bare.stderr, /exists but is not committed/);
    const other = release(s.work, "patch", "--notes", notesFile(s, "Other\n"));
    assert.equal(other.status, 1);
    assert.match(other.stderr, /--notes would overwrite it/);
    assert.equal(readFileSync(notesIn(s), "utf8"), NOTES, "the user's file is untouched");

    const r = release(s.work, "patch", "--notes", `release-notes/${s.next}.md`);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /Notes: commit release-notes\/.* with the version bump/);
    assert.ok(headFiles(s).includes(`release-notes/${s.next}.md`));
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("--dry-run reports the notes source and changes nothing", () => {
  const s = sandbox();
  try {
    const copy = release(s.work, "patch", "--dry-run", "--notes", notesFile(s));
    assert.equal(copy.status, 0, copy.stderr + copy.stdout);
    assert.match(copy.stdout, /Notes: copy .*my-notes\.md to release-notes\//);
    assert.match(copy.stdout, /--dry-run: nothing changed/);
    assert.ok(!existsSync(notesIn(s)), "dry run copied nothing");
    assertUntouched(s);

    const gen = release(s.work, "patch", "--dry-run", "--generated-notes");
    assert.equal(gen.status, 0, gen.stderr + gen.stdout);
    assert.match(gen.stdout, /Notes: none .*generated PR list/);

    // Checks still run in a dry run: an empty file is refused.
    const empty = release(s.work, "patch", "--dry-run", "--notes", notesFile(s, "\n"));
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /is empty/);

    const none = release(s.work, "patch", "--dry-run");
    assert.equal(none.status, 1);
    assert.match(none.stderr, /no release notes/);

    commitNotes(s);
    const committed = release(s.work, "patch", "--dry-run");
    assert.equal(committed.status, 0, committed.stderr + committed.stdout);
    assert.match(committed.stdout, /\(committed\)/);
    assertUntouched(s);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

const rootSkip = process.getuid?.() === 0 ? "root ignores read-only files" : false;

test("after a failed bump, the undo restores the version files and removes copied notes", {
  skip: rootSkip,
}, () => {
  const s = sandbox();
  // The last file the bump writes; read-only makes the bump fail after the copy
  // and after the earlier version files were rewritten.
  const locked = join(s.work, "backend", "config.py");
  try {
    chmodSync(locked, 0o444);
    const r = release(s.work, "patch", "--notes", notesFile(s));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /the bump step failed/);
    assert.ok(existsSync(notesIn(s)), "the run had copied the file in");
    assert.notEqual(git(s.work, "status", "--porcelain", "--untracked-files=no"), "");
    chmodSync(locked, 0o644);
    for (const cmd of undoCommands(r.stderr)) git(s.work, ...cmd);
    assertUntouched(s);
    assert.ok(!existsSync(notesIn(s)), "copied notes file removed");
  } finally {
    chmodSync(locked, 0o644);
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("after a refused commit, the undo also removes the notes file the run copied in", () => {
  const s = sandbox();
  try {
    hook(join(s.work, ".git"), "pre-commit");
    const r = release(s.work, "patch", "--notes", notesFile(s));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /the commit step failed/);
    assert.ok(existsSync(notesIn(s)), "the run had copied the file in");
    for (const cmd of undoCommands(r.stderr)) git(s.work, ...cmd);
    assertUntouched(s);
    assert.ok(!existsSync(notesIn(s)), "copied notes file removed");
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("after a refused push, the undo removes copied notes; the user's own file is kept", () => {
  const s = sandbox();
  try {
    hook(s.origin, "pre-receive");
    const r = release(s.work, "patch", "--notes", notesFile(s));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /the push step failed/);
    for (const cmd of undoCommands(r.stderr)) git(s.work, ...cmd);
    assertUntouched(s);
    assert.ok(!existsSync(notesIn(s)), "copied notes file removed");

    // The same failure with the user's own uncommitted file at the target.
    mkdirSync(dirname(notesIn(s)), { recursive: true });
    writeFileSync(notesIn(s), NOTES);
    const own = release(s.work, "patch", "--notes", `release-notes/${s.next}.md`);
    assert.equal(own.status, 1);
    assert.match(own.stderr, /the push step failed/);
    for (const cmd of undoCommands(own.stderr)) git(s.work, ...cmd);
    assertUntouched(s);
    assert.equal(readFileSync(notesIn(s), "utf8"), NOTES, "the user's notes are kept");
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("absoluteNotesArgs leaves a flag after a bare --notes alone", () => {
  const args = ["patch", "--notes", "--dry-run"];
  assert.deepEqual(absoluteNotesArgs(args, "/somewhere"), args);
  assert.throws(() => parseReleaseArgs(args));
});

test("absoluteNotesArgs makes only the --notes path absolute", () => {
  const cwd = resolve("/home/me/notes-dir");
  assert.deepEqual(absoluteNotesArgs(["patch", "--notes", "n.md", "--dry-run"], cwd), [
    "patch",
    "--notes",
    join(cwd, "n.md"),
    "--dry-run",
  ]);
  assert.deepEqual(absoluteNotesArgs(["--notes=../n.md", "minor"], cwd), [
    `--notes=${resolve(cwd, "../n.md")}`,
    "minor",
  ]);
  const abs = resolve("/elsewhere/n.md");
  assert.deepEqual(absoluteNotesArgs(["patch", "--notes", abs], cwd), ["patch", "--notes", abs]);
  assert.deepEqual(absoluteNotesArgs(["patch", "--generated-notes"], cwd), [
    "patch",
    "--generated-notes",
  ]);
});

test("under npm, a relative --notes resolves against INIT_CWD (where you typed it)", () => {
  const s = sandbox();
  try {
    notesFile(s); // s.dir/my-notes.md; the script runs with cwd = s.work
    const npm = { npm_lifecycle_event: "release", INIT_CWD: s.dir };
    const r = releaseWithEnv(s.work, npm, "patch", "--dry-run", "--notes", "my-notes.md");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(r.stdout.includes(`copy ${join(s.dir, "my-notes.md")} to`), r.stdout);

    // INIT_CWD only counts for npm's "release" script.
    const other = { npm_lifecycle_event: "test", INIT_CWD: s.dir };
    const o = releaseWithEnv(s.work, other, "patch", "--dry-run", "--notes", "my-notes.md");
    assert.equal(o.status, 1);
    assert.match(o.stderr, /no such file/);
    assertUntouched(s);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("a UTF-16 notes file is refused with a hint to save it as UTF-8", () => {
  const s = sandbox();
  try {
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(NOTES, "utf16le")]);
    const r = release(s.work, "patch", "--notes", notesFile(s, utf16));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /contains NUL bytes \(UTF-16\?\)\. Save it as UTF-8/);
    assertUntouched(s);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("a notes file committed as a symlink is refused, whatever the checkout made of it", () => {
  const s = sandbox();
  try {
    // Mode 120000 in git; a plain file holding the target path where symlinks are off.
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: s.work,
      input: "../../outside.md",
      encoding: "utf8",
    }).trim();
    git(
      s.work,
      "update-index",
      "--add",
      "--cacheinfo",
      `120000,${blob},release-notes/${s.next}.md`,
    );
    git(s.work, "commit", "-q", "-m", "symlinked notes");
    git(s.work, "checkout", "--", `release-notes/${s.next}.md`);
    git(s.work, "push", "-q", "origin", "main");
    s.base = git(s.work, "rev-parse", "HEAD");
    const r = release(s.work, "patch");
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /committed as a symlink/);
    assertUntouched(s);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("a symlinked --notes file or release-notes/ folder is refused", (t) => {
  const s = sandbox();
  try {
    const real = notesFile(s);
    if (!symlinkOrSkip(t, real, join(s.dir, "link.md"))) return;
    const r = release(s.work, "patch", "--notes", join(s.dir, "link.md"));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--notes .*link\.md is a symlink/);
    assertUntouched(s);

    mkdirSync(join(s.dir, "elsewhere"));
    if (!symlinkOrSkip(t, join(s.dir, "elsewhere"), join(s.work, "release-notes"), "junction"))
      return;
    const d = release(s.work, "patch", "--notes", real);
    assert.equal(d.status, 1);
    assert.match(d.stderr, /release-notes\/ is a symlink/);
    assert.deepEqual(readdirSync(join(s.dir, "elsewhere")), [], "nothing copied through it");
    assertUntouched(s);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("hsm release runs the script directly with --notes made absolute", () => {
  const hsm = readFileSync(join(ROOT, "scripts", "hsm.mjs"), "utf8").replace(/\r\n/g, "\n");
  const block = hsm.match(/ {2}case "release":\n([\s\S]*?)\n {4}break;/)?.[1] ?? "";
  assert.match(block, /process\.execPath/);
  assert.match(
    block,
    /join\(__dirname, "release\.mjs"\), \.\.\.absoluteNotesArgs\(rest, process\.cwd\(\)\)/,
  );
  assert.match(block, /shell: false/);
});
