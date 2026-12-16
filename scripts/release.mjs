#!/usr/bin/env node
/**
 * Cut a release: bump the version, commit, tag, push. GitHub Actions does the rest
 * (.github/workflows/release.yml builds the installers into a *draft* release that
 * you review and publish by hand).
 *
 *   npm run release -- patch|minor|major [--dry-run]
 *
 * Refuses to run unless the working tree is clean, you are on `main`, and `main`
 * matches `origin/main`. `--dry-run` runs every check and prints the plan without
 * changing anything.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { checkVersions, syncVersion, readVersions, SEMVER } from "./sync-version.js";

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
  const out = execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
  return (out ?? "").trim();
}

function fail(msg) {
  console.error(`\nrelease: ${msg}`);
  process.exit(1);
}

function main(argv) {
  const dryRun = argv.includes("--dry-run");
  const kind = argv.find((a) => !a.startsWith("--"));
  if (!["patch", "minor", "major"].includes(kind)) {
    fail("usage: npm run release -- patch|minor|major [--dry-run]");
  }

  // 1. Preconditions.
  const status = git(["status", "--porcelain"]);
  if (status) fail(`the working tree is not clean:\n${status}\nCommit or stash first.`);
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch !== BRANCH) fail(`you are on "${branch}"; switch to ${BRANCH} first.`);
  console.log("Fetching origin...");
  git(["fetch", "origin", BRANCH, "--tags"], { stdio: ["ignore", "pipe", "inherit"] });
  const head = git(["rev-parse", "HEAD"]);
  const upstream = git(["rev-parse", `origin/${BRANCH}`]);
  if (head !== upstream) {
    fail(`${BRANCH} (${head.slice(0, 7)}) is not the same as origin/${BRANCH} (${upstream.slice(0, 7)}). Pull or push first.`);
  }
  const problems = checkVersions();
  if (problems.length) fail(`version fields disagree before the bump:\n  - ${problems.join("\n  - ")}\nRun "npm run version:sync" and commit first.`);

  const current = readVersions()["package.json"];
  const next = bumpVersion(current, kind);
  const tag = `v${next}`;
  if (git(["tag", "--list", tag])) fail(`tag ${tag} already exists locally.`);
  if (git(["ls-remote", "--tags", "origin", `refs/tags/${tag}`])) fail(`tag ${tag} already exists on origin.`);

  console.log(`\n${current} -> ${next} (${kind})`);
  console.log(`Will commit "Release ${tag}", tag ${tag}, and push ${BRANCH} + ${tag} to origin.`);
  if (dryRun) {
    console.log("\n--dry-run: nothing changed.");
    return;
  }

  // 2. Bump, commit, tag.
  const { changed } = syncVersion(ROOT, next);
  const after = checkVersions(next);
  if (after.length) fail(`version bump left mismatches:\n  - ${after.join("\n  - ")}`);
  console.log(`Updated ${changed.join(", ")}`);
  git(["add", "--", ...VERSION_FILES]);
  git(["commit", "-m", `Release ${tag}`], { stdio: ["ignore", "inherit", "inherit"] });
  git(["tag", "-a", tag, "-m", `Release ${tag}`]);

  // 3. Push both in one atomic push: either the branch and the tag land, or neither.
  console.log(`\nPushing ${BRANCH} and ${tag}...`);
  try {
    git(["push", "--atomic", "origin", BRANCH, tag], { stdio: ["ignore", "inherit", "inherit"] });
  } catch {
    fail(
      `push failed. The release commit and tag exist only locally. Fix the cause, then run:\n` +
        `  git push --atomic origin ${BRANCH} ${tag}\n` +
        `or undo them with:\n  git tag -d ${tag} && git reset --hard origin/${BRANCH}`
    );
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
