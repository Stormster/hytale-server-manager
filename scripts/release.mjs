#!/usr/bin/env node
/**
 * Cut a release: bump the version, commit, tag, push. GitHub Actions does the rest
 * (.github/workflows/release.yml builds the installers into a *draft* release that
 * you review and publish by hand).
 *
 *   npm run release -- patch|minor|major [--notes <file> | --generated-notes] [--dry-run]
 *
 * Refuses to run unless tracked files are unchanged, you are on `main`, and `main`
 * matches `origin/main`. `--dry-run` runs every check and prints the plan without
 * changing anything. If a step fails after the bump, it prints the exact commands
 * that undo what was done so far (see undoHint).
 *
 * Release notes: the workflow shows release-notes/X.Y.Z.md in the app's update
 * dialog, so the release needs that file (see resolveNotes). It is either
 * already committed, or passed with --notes and committed with the version bump.
 * --generated-notes releases without it (the app then shows GitHub's PR list).
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { checkVersions, readVersions, SEMVER, syncVersion } from "./sync-version.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = "Stormster/hytale-server-manager";
const BRANCH = "main";
const VERSION_FILES = [
  "package.json",
  "package-lock.json",
  "src-tauri/tauri.conf.json",
  "src-tauri/Cargo.toml",
  "src-tauri/Cargo.lock",
  "backend/config.py",
];

const USAGE =
  "usage: npm run release -- patch|minor|major [--notes <file> | --generated-notes] [--dry-run]";

/** Repo-relative path of a version's notes file (forward slashes, as git prints it). */
export function notesPath(version) {
  return `release-notes/${version}.md`;
}

/**
 * `argv` with a relative --notes path made absolute against `cwd`, for a
 * wrapper that runs this script from another directory (scripts/hsm.mjs).
 * Handles `--notes <path>` and `--notes=<path>`; leaves everything else alone.
 */
export function absoluteNotesArgs(argv, cwd) {
  return argv.map((arg, i) => {
    // A value that looks like a flag is left alone, so parseArgs rejects the missing path.
    if (argv[i - 1] === "--notes" && argv[i - 2] !== "--notes" && !arg.startsWith("-"))
      return resolve(cwd, arg);
    if (arg.startsWith("--notes=")) return `--notes=${resolve(cwd, arg.slice(8))}`;
    return arg;
  });
}

/** Throws with the usage line on anything it doesn't understand. */
export function parseReleaseArgs(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        "dry-run": { type: "boolean" },
        notes: { type: "string" },
        "generated-notes": { type: "boolean" },
      },
    });
  } catch (e) {
    throw new Error(`${e.message}\n${USAGE}`);
  }
  const { values, positionals } = parsed;
  const kind = positionals[0];
  if (positionals.length !== 1 || !["patch", "minor", "major"].includes(kind)) {
    throw new Error(USAGE);
  }
  if (values.notes !== undefined && values["generated-notes"]) {
    throw new Error(`use --notes or --generated-notes, not both.\n${USAGE}`);
  }
  return {
    kind,
    dryRun: values["dry-run"] === true,
    notes: values.notes,
    generatedNotes: values["generated-notes"] === true,
  };
}

/**
 * The text of a notes file, or throws saying what is wrong with it: missing, a
 * symlink (it could pull in any file), UTF-16 or binary (NUL bytes), or empty.
 * `label` names the file in the message.
 */
export function readNotes(file, label = file) {
  let st;
  try {
    st = lstatSync(file);
  } catch {
    throw new Error(`${label}: no such file (${file}).`);
  }
  if (st.isSymbolicLink()) throw new Error(`${label} is a symlink. Use a regular file.`);
  if (!st.isFile()) throw new Error(`${label}: not a file (${file}).`);
  const bytes = readFileSync(file);
  if (bytes.includes(0)) {
    throw new Error(`${label} contains NUL bytes (UTF-16?). Save it as UTF-8.`);
  }
  const text = bytes.toString("utf8");
  if (!/\S/.test(text)) throw new Error(`${label} is empty. Write the notes first.`);
  return text;
}
/** Like existsSync, but true for a symlink too, even a dangling one. */
const present = (path) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};
const samePath = (a, b) =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

/**
 * Where the release notes for `next` come from. `tracked(path)` gives git's mode
 * for a tracked repo-relative path ("100644", "120000" for a symlink) or "" if
 * untracked; `notes` is the --notes value, resolved against `cwd`.
 *   committed  release-notes/<next>.md is committed: use it as it is
 *   copy       --notes <file>: copy it there and commit it with the bump
 *   own        --notes names that path itself (untracked): commit it with the bump
 *   generated  --generated-notes and no file: GitHub's generated notes
 * Throws with what to do otherwise, and for a file readNotes refuses.
 */
export function resolveNotes({ root, cwd, next, notes, generatedNotes, tracked }) {
  const target = notesPath(next);
  const abs = resolve(root, target);
  const options =
    `Either:\n` +
    `  - commit ${target} first (for example in the PR with the changes), or\n` +
    `  - pass --notes <file>: it is copied to ${target} and committed with the version bump, or\n` +
    `  - pass --generated-notes to release without it (the app's update dialog then shows\n` +
    `    GitHub's generated list of PR titles).\n` +
    `See release-notes/README.md.`;
  const from = notes === undefined ? null : resolve(cwd, notes);
  const dir = resolve(root, "release-notes");
  if (present(dir) && lstatSync(dir).isSymbolicLink()) {
    throw new Error("release-notes/ is a symlink. Use a regular folder.");
  }

  const mode = tracked(target);
  if (mode) {
    if (from && !samePath(from, abs)) {
      throw new Error(
        `${target} is already committed, so --notes ${notes} would be ignored. ` +
          `Run again without --notes, or change the committed file first.`,
      );
    }
    // Git records a symlink as mode 120000 even where the checkout is a plain file.
    if (mode === "120000")
      throw new Error(`${target} is committed as a symlink. Commit a regular file.`);
    readNotes(abs, `${target} (committed)`);
    return { source: "committed", target };
  }

  if (from) {
    readNotes(from, `--notes ${notes}`);
    if (samePath(from, abs)) return { source: "own", target, from };
    if (present(abs)) {
      throw new Error(
        `${target} already exists (not committed) and --notes would overwrite it. ` +
          `Delete it, or pass --notes ${target} to use it.`,
      );
    }
    return { source: "copy", target, from };
  }

  if (present(abs)) {
    throw new Error(
      `${target} exists but is not committed, so the release would not include it.\n${options}`,
    );
  }
  if (generatedNotes) return { source: "generated", target };
  throw new Error(`no release notes for ${next}: ${target} is not committed.\n${options}`);
}

/** One line for the plan: where the notes come from. */
export function describeNotes(n) {
  switch (n.source) {
    case "committed":
      return `Notes: ${n.target} (committed).`;
    case "copy":
      return `Notes: copy ${n.from} to ${n.target} and commit it with the version bump.`;
    case "own":
      return `Notes: commit ${n.target} with the version bump.`;
    case "generated":
      return `Notes: none (--generated-notes). The app's update dialog will show GitHub's generated PR list.`;
    default:
      throw new Error(`unknown notes source: ${n.source}`);
  }
}

export function bumpVersion(current, kind) {
  if (!SEMVER.test(current)) throw new Error(`current version is not X.Y.Z: ${current}`);
  const [major, minor, patch] = current.split(".").map(Number);
  switch (kind) {
    case "major":
      return `${major + 1}.0.0`;
    case "minor":
      return `${major}.${minor + 1}.0`;
    case "patch":
      return `${major}.${minor}.${patch + 1}`;
    default:
      throw new Error(`expected patch, minor or major, got: ${kind ?? "(nothing)"}`);
  }
}

function git(args, opts = {}) {
  // With inherited stdout execFileSync returns null, hence the `?? ""`.
  const out = execFileSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  });
  return (out ?? "").trim();
}

function fail(msg) {
  console.error(`\nrelease: ${msg}`);
  process.exit(1);
}

/** The single push: branch and tag by full ref, all or nothing, no other tags. */
export function pushArgs(branch, tag) {
  return [
    "push",
    "--atomic",
    "--no-follow-tags",
    "origin",
    `refs/heads/${branch}:refs/heads/${branch}`,
    `refs/tags/${tag}:refs/tags/${tag}`,
  ];
}

/**
 * Commands that return the clone to `base` (the commit release started from)
 * after a failure at `stage`. Nothing has reached origin before the push, and the
 * push is atomic, so these are all local.
 *   bump    version files may be partly rewritten
 *   commit  files staged; the release commit may or may not exist
 *   tag     the commit exists; a failed `git tag` creates no tag
 *   push    commit and tag exist locally only
 * `notes` is the resolveNotes result when this run adds the notes file:
 *   copy  the run copied the file in, so the undo deletes it (`git clean` on a
 *         path that is already gone does nothing)
 *   own   the file is the user's own, so the undo must keep it: reset --hard
 *         would delete a staged new file, hence a mixed reset plus a checkout
 * Plain git commands only, so they paste into PowerShell or bash alike.
 */
export function undoHint(stage, { base, tag, files, notes }) {
  const restore = `git checkout ${base} -- ${files.join(" ")}`;
  const own = notes?.source === "own";
  // reset --hard covers "commit made" and "commit refused, files staged".
  const reset = own ? [`git reset --mixed ${base}`, restore] : [`git reset --hard ${base}`];
  const clean = notes?.source === "copy" ? [`git clean -f -- ${notes.target}`] : [];
  const dropTag = `git tag -d ${tag}`;
  switch (stage) {
    case "bump":
      return [restore, ...clean];
    case "commit":
    case "tag":
      return [...reset, ...clean];
    case "push":
      return [dropTag, ...reset, ...clean];
    default:
      throw new Error(`unknown stage: ${stage}`);
  }
}

function failAt(stage, err, ctx) {
  const why = err?.message ? err.message.split("\n")[0] : String(err);
  if (stage === "push") {
    // A push can fail on the way back after origin took it; never advise
    // deleting a release that is already building.
    let landed = "";
    try {
      landed = git(["ls-remote", "--tags", "origin", `refs/tags/${ctx.tag}`]);
    } catch {
      landed = "unknown";
    }
    if (landed) {
      fail(
        `the push reported an error (${why}), but ` +
          (landed === "unknown"
            ? `origin could not be asked whether ${ctx.tag} arrived. Check before undoing anything:\n  git ls-remote origin refs/tags/${ctx.tag}\n`
            : `${ctx.tag} is on origin, so the release went out. Do not undo it; check the release workflow.\n`) +
          `If the tag is not on origin, undo with:\n  ${undoHint(stage, ctx).join("\n  ")}\n`,
      );
    }
  }
  const retry =
    stage === "push"
      ? `To retry the push instead:\n  git ${pushArgs(BRANCH, ctx.tag).join(" ")}\n`
      : "";
  fail(
    `the ${stage} step failed (${why}). Nothing was pushed.\n` +
      `To undo everything this run changed:\n  ${undoHint(stage, ctx).join("\n  ")}\n` +
      retry,
  );
}

function main(argv) {
  let args;
  try {
    args = parseReleaseArgs(argv);
  } catch (e) {
    fail(e.message);
  }
  const { kind, dryRun } = args;

  // 1. Preconditions. Untracked files (e.g. .claude/ worktrees) don't matter:
  // only VERSION_FILES are staged.
  const status = git(["status", "--porcelain", "--untracked-files=no"]);
  if (status) fail(`tracked files have changes:\n${status}\nCommit or stash first.`);
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch !== BRANCH) fail(`you are on "${branch}"; switch to ${BRANCH} first.`);
  console.log("Fetching origin...");
  git(["fetch", "origin", BRANCH, "--tags"], { stdio: ["ignore", "pipe", "inherit"] });
  const head = git(["rev-parse", "HEAD"]);
  const upstream = git(["rev-parse", `origin/${BRANCH}`]);
  if (head !== upstream) {
    fail(
      `${BRANCH} (${head.slice(0, 7)}) is not the same as origin/${BRANCH} (${upstream.slice(0, 7)}). Pull or push first.`,
    );
  }
  const problems = checkVersions();
  if (problems.length)
    fail(
      `version fields disagree before the bump:\n  - ${problems.join("\n  - ")}\nRun "npm run version:sync" and commit first.`,
    );

  const current = readVersions()["package.json"];
  const next = bumpVersion(current, kind);
  const tag = `v${next}`;
  if (git(["tag", "--list", tag])) fail(`tag ${tag} already exists locally.`);
  if (git(["ls-remote", "--tags", "origin", `refs/tags/${tag}`]))
    fail(`tag ${tag} already exists on origin.`);

  // npm runs scripts from the package root; INIT_CWD is where you typed the command.
  const cwd =
    process.env.npm_lifecycle_event === "release" && process.env.INIT_CWD
      ? process.env.INIT_CWD
      : process.cwd();
  let notes;
  try {
    notes = resolveNotes({
      root: ROOT,
      cwd,
      next,
      notes: args.notes,
      generatedNotes: args.generatedNotes,
      tracked: (path) => git(["ls-files", "--stage", "--", path]).split(" ")[0],
    });
  } catch (e) {
    fail(e.message);
  }
  if (notes.source === "committed" && args.generatedNotes) {
    console.log(`(${notes.target} is committed, so --generated-notes does not apply.)`);
  }

  console.log(`\n${current} -> ${next} (${kind})`);
  console.log(describeNotes(notes));
  console.log(`Will commit "Release ${tag}", tag ${tag}, and push ${BRANCH} + ${tag} to origin.`);
  if (dryRun) {
    console.log("\n--dry-run: nothing changed.");
    return;
  }

  // 2. Bump, commit, tag, push. Each step names how to undo everything so far.
  const adds = notes.source === "copy" || notes.source === "own";
  const ctx = { base: head, tag, files: VERSION_FILES, notes: adds ? notes : undefined };
  let stage = "bump";
  try {
    if (notes.source === "copy") {
      mkdirSync(dirname(join(ROOT, notes.target)), { recursive: true });
      copyFileSync(notes.from, join(ROOT, notes.target));
      console.log(`Copied ${notes.from} to ${notes.target}`);
    }
    const { changed } = syncVersion(ROOT, next);
    const after = checkVersions(next);
    if (after.length) throw new Error(`version bump left mismatches: ${after.join("; ")}`);
    console.log(`Updated ${changed.join(", ")}`);

    stage = "commit";
    git(["add", "--", ...VERSION_FILES, ...(adds ? [notes.target] : [])]);
    git(["commit", "-m", `Release ${tag}`], { stdio: ["ignore", "inherit", "inherit"] });

    stage = "tag";
    git(["tag", "-a", tag, "-m", `Release ${tag}`]);

    // One atomic push: either the branch and the tag land, or neither.
    stage = "push";
    console.log(`\nPushing ${BRANCH} and ${tag}...`);
    git(pushArgs(BRANCH, tag), { stdio: ["ignore", "inherit", "inherit"] });
  } catch (err) {
    failAt(stage, err, ctx);
  }

  console.log(`\nDone. The release workflow is building ${tag}:`);
  console.log(`  https://github.com/${REPO}/actions/workflows/release.yml`);
  console.log(`When it finishes, review and publish the draft:`);
  console.log(`  https://github.com/${REPO}/releases`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    fail(e.message);
  }
}
