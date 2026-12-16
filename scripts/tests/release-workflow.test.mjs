// Static checks on .github/workflows/release.yml and its composite action:
// the signing key is reachable only from the `release` environment, the dry
// run signs with a throwaway key, third-party actions are pinned to commits,
// and multi-line shell steps stop on the first error. Also runs the throwaway
// key script for real.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeThrowawayKey } from "../throwaway-signing-key.mjs";
import { configuredPubkey, verifySignature } from "../verify-updater.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKFLOW = join(ROOT, ".github", "workflows", "release.yml");
const ACTIONS = join(ROOT, ".github", "actions");
const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");

function actionFiles() {
  return readdirSync(ACTIONS, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => join(ACTIONS, d.name, "action.yml"));
}

/** Top-level jobs of a workflow: { name: body text }. Two-space-indented keys under `jobs:`. */
export function jobsOf(text) {
  const lines = text.split("\n");
  const start = lines.indexOf("jobs:");
  assert.ok(start >= 0, "no jobs: block");
  const jobs = {};
  let current = null;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const m = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (m) {
      current = m[1];
      jobs[current] = "";
    } else if (current) {
      jobs[current] += `${line}\n`;
    }
  }
  return jobs;
}

const jobIf = (body) => body.match(/^ {4}if:\s*(.+)$/m)?.[1] ?? "";
const jobEnv = (body) => body.match(/^ {4}environment:\s*(\S+)\s*$/m)?.[1] ?? null;
const SIGNING = /secrets\.TAURI_SIGNING_PRIVATE_KEY(_PASSWORD)?\b/;
/** A `${{ ... secrets.X ... }}` expression (not the word in prose). */
const SECRET_EXPR = /\$\{\{[^}]*\bsecrets\.\w/;

test("only the `release` environment job references the signing secrets, and only on a real release", () => {
  const jobs = jobsOf(read(WORKFLOW));
  const signing = Object.entries(jobs).filter(([, body]) => SIGNING.test(body));
  assert.deepEqual(
    signing.map(([name]) => name),
    ["build"],
    "exactly one job may use the signing key",
  );
  for (const [name, body] of Object.entries(jobs)) {
    if (SIGNING.test(body))
      assert.equal(jobEnv(body), "release", `${name} uses the key outside the environment`);
    if (jobEnv(body) === "release") {
      assert.match(
        jobIf(body),
        /needs\.prepare\.outputs\.publish == 'true'/,
        `${name} must run only for a release`,
      );
    }
  }
});

test("the dry run has no secrets and signs with a throwaway key", () => {
  const body = jobsOf(read(WORKFLOW))["build-dry-run"];
  assert.ok(body, "build-dry-run job missing");
  assert.equal(jobEnv(body), null, "dry run must not enter an environment");
  assert.doesNotMatch(body, SECRET_EXPR, "dry run must not reference any secret");
  assert.match(jobIf(body), /needs\.prepare\.outputs\.publish == 'false'/);
  assert.match(body, /node scripts\/throwaway-signing-key\.mjs/);
  assert.match(body, /TAURI_SIGNING_PRIVATE_KEY: \$\{\{ steps\.key\.outputs\.key \}\}/);
  assert.match(body, /--config \$\{\{ steps\.key\.outputs\.config \}\}/);
  assert.match(body, /verify-updater\.mjs signatures .* --pubkey "\$PUBKEY"/);
  assert.doesNotMatch(body, /^\s+releaseId:/m, "dry run must not upload to a release");
  assert.match(body, /^ {4}permissions:\n {6}contents: read$/m);
});

test("workflow defaults to read-only; composite actions take no secrets", () => {
  assert.match(read(WORKFLOW), /^permissions:\n {2}contents: read$/m);
  for (const file of actionFiles()) assert.doesNotMatch(read(file), SECRET_EXPR, file);
});

test("third-party actions are pinned to a full commit SHA with the version in a comment", () => {
  for (const file of [WORKFLOW, ...actionFiles()]) {
    for (const [, ref] of read(file).matchAll(/^\s*(?:-\s+)?uses:\s*(.+)$/gm)) {
      if (ref.startsWith("./")) continue;
      assert.match(ref, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # \S+/, `${file}: ${ref}`);
    }
  }
});

test("every multi-line shell step starts with set -euo pipefail", () => {
  for (const file of [WORKFLOW, ...actionFiles()]) {
    const lines = read(file).split("\n");
    lines.forEach((line, i) => {
      if (!/^\s*run:\s*\|\s*$/.test(line)) return;
      const first = lines.slice(i + 1).find((l) => l.trim() !== "");
      assert.equal(first?.trim(), "set -euo pipefail", `${file}:${i + 1}`);
    });
  }
});

test("jobsOf finds every job", () => {
  assert.deepEqual(Object.keys(jobsOf(read(WORKFLOW))), [
    "prepare",
    "create-release",
    "build-dry-run",
    "build",
    "verify-release",
    "virustotal",
  ]);
});

test("throwaway key signs bundles that verify against it and not against the app's key", () => {
  const dir = mkdtempSync(join(tmpdir(), "hsm-throwaway-"));
  try {
    const k = makeThrowawayKey(join(dir, "key"));
    assert.notEqual(k.pubkey, configuredPubkey());
    assert.deepEqual(JSON.parse(readFileSync(k.config, "utf8")), {
      plugins: { updater: { pubkey: k.pubkey } },
    });
    assert.ok(!k.config.includes("\\"), "config path uses forward slashes");
    for (const v of Object.values(k)) assert.doesNotMatch(v, /[\r\n]/);

    const file = join(dir, "bundle.bin");
    writeFileSync(file, "pretend installer");
    const cli = join(ROOT, "node_modules", "@tauri-apps", "cli", "tauri.js");
    execFileSync(
      process.execPath,
      [cli, "signer", "sign", "-f", join(dir, "key", "throwaway.key"), "-p", k.password, file],
      {
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const sig = readFileSync(`${file}.sig`, "utf8");
    verifySignature(readFileSync(file), sig, k.pubkey);
    assert.throws(() => verifySignature(readFileSync(file), sig, configuredPubkey()));

    assert.throws(() => makeThrowawayKey(join(dir, "key")), /already exists/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("throwaway key script writes masked single-line GitHub outputs", () => {
  const dir = mkdtempSync(join(tmpdir(), "hsm-throwaway-gh-"));
  try {
    const out = join(dir, "github_output");
    writeFileSync(out, "");
    const r = spawnSync(
      process.execPath,
      [join(ROOT, "scripts", "throwaway-signing-key.mjs"), join(dir, "key")],
      {
        env: { ...process.env, GITHUB_OUTPUT: out },
        encoding: "utf8",
      },
    );
    assert.equal(r.status, 0, r.stderr);
    const outputs = Object.fromEntries(
      read(out)
        .split("\n")
        .filter(Boolean)
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    );
    assert.deepEqual(Object.keys(outputs).sort(), ["config", "key", "password", "pubkey"]);
    assert.ok(r.stdout.includes(`::add-mask::${outputs.key}`));
    assert.ok(r.stdout.includes(`::add-mask::${outputs.password}`));
    assert.ok(!r.stdout.includes(`password=`), "password not echoed as an output line");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
