#!/usr/bin/env node
/**
 * Cut a release: bump the version, commit, tag, push. GitHub Actions does the rest
 * (.github/workflows/release.yml builds the installers into a *draft* release that
 * you review and publish by hand).
 *
 *   npm run release -- patch|minor|major [--dry-run]
 *
 * Refuses to run unless tracked files are unchanged, you are on `main`, and `main`
 * matches `origin/main`. `--dry-run` runs every check and prints the plan without
 * changing anything. If a step fails after the bump, it prints the exact commands
 * that undo what was done so far (see undoHint).
 */
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
 * Plain git commands only, so they paste into PowerShell or bash alike.
 */
export function undoHint(stage, { base, tag, files }) {
  const restore = `git checkout ${base} -- ${files.join(" ")}`;
  const reset = `git reset --hard ${base}`;
  const dropTag = `git tag -d ${tag}`;
  switch (stage) {
    case "bump":
      return [restore];
    case "commit":
    case "tag":
      // reset --hard covers "commit made" and "commit refused, files staged".
      return [reset];
    case "push":
      return [dropTag, reset];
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
  const dryRun = argv.includes("--dry-run");
  const kind = argv.find((a) => !a.startsWith("--"));
  if (!["patch", "minor", "major"].includes(kind)) {
    fail("usage: npm run release -- patch|minor|major [--dry-run]");
  }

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

  console.log(`\n${current} -> ${next} (${kind})`);
  console.log(`Will commit "Release ${tag}", tag ${tag}, and push ${BRANCH} + ${tag} to origin.`);
  if (dryRun) {
    console.log("\n--dry-run: nothing changed.");
    return;
  }

  // 2. Bump, commit, tag, push. Each step names how to undo everything so far.
  const ctx = { base: head, tag, files: VERSION_FILES };
  let stage = "bump";
  try {
    const { changed } = syncVersion(ROOT, next);
    const after = checkVersions(next);
    if (after.length) throw new Error(`version bump left mismatches: ${after.join("; ")}`);
    console.log(`Updated ${changed.join(", ")}`);

    stage = "commit";
    git(["add", "--", ...VERSION_FILES]);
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
