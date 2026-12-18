// Static checks on .github/workflows/release.yml and its composite action:
// the signing key is reachable only from the `release` environment, the dry
// run signs with a throwaway key, third-party actions are pinned to commits,
// and multi-line shell steps stop on the first error. Also runs the throwaway
// key script for real.

import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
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

test("create-release checks out the tag without keeping the token", () => {
  const body = jobsOf(read(WORKFLOW))["create-release"];
  assert.match(
    body,
    /^ {6}- uses: actions\/checkout@[0-9a-f]{40} # \S+\n {8}with:\n {10}persist-credentials: false$/m,
  );
  // The default ref: on a real release that is the tag (prepare refuses anything else).
  assert.doesNotMatch(body, /^\s+ref:/m);
  assert.doesNotMatch(body, SECRET_EXPR, "create-release needs no secret");
});

// --- The create-release "draft" step, run for real against a stub `gh` ---

/** The `run: |` script of the step with `id: <id>` in `jobBody`, dedented. */
export function stepScript(jobBody, id) {
  const lines = jobBody.split("\n");
  const at = lines.findIndex((l) => l.trim() === `id: ${id}`);
  assert.ok(at >= 0, `no step with id ${id}`);
  const run = lines.findIndex((l, i) => i > at && /^\s*run:\s*\|\s*$/.test(l));
  assert.ok(run > at, `step ${id} has no run: | block`);
  const indent = lines[run].search(/\S/);
  const block = [];
  for (const l of lines.slice(run + 1)) {
    if (l.trim() !== "" && l.search(/\S/) <= indent) break;
    block.push(l);
  }
  const pad = Math.min(...block.filter((l) => l.trim()).map((l) => l.search(/\S/)));
  const script = block.map((l) => l.slice(pad)).join("\n");
  return `${script.trimEnd()}\n`;
}

/** Git Bash on Windows (not WSL's bash.exe), plain bash elsewhere. Null if not found. */
function findBash() {
  if (process.platform !== "win32") return "bash";
  const exec = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
  const bash = join(exec, "..", "..", "..", "bin", "bash.exe");
  return existsSync(bash) ? bash : null;
}

/** The real gh CLI is on PATH (it is on GitHub's runners). */
function hasGh() {
  try {
    execFileSync("gh", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Stub for the `gh api` calls the draft step makes. It answers with the JSON the
 * real API would return for the scenario in STUB_SCENARIO and, for a call with
 * --jq, has the real gh apply that exact filter: it serves the JSON on 127.0.0.1
 * and runs `gh api http://127.0.0.1:<port>/ --jq <filter>` (gh's built-in gojq,
 * as on the runner; a dummy token, and gh sends none to that host). Each call is
 * logged to STUB_LOG, with the body file's text for a create.
 */
const STUB_GH = `
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
const args = process.argv.slice(2);
const s = JSON.parse(readFileSync(process.env.STUB_SCENARIO, "utf8"));
const fields = {};
let jq = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--jq") jq = args[++i];
  else if (args[i] === "-f" || args[i] === "-F") {
    const [k, ...v] = args[++i].split("=");
    const value = v.join("=");
    fields[k] = value.startsWith("@") ? { file: readFileSync(value.slice(1), "utf8") } : value;
  }
}
const post = args.includes("POST");
const path = args.find((a) => a.startsWith("repos/"));
appendFileSync(process.env.STUB_LOG, JSON.stringify({ post, path, fields, jq }) + "\\n");
const failWith = (msg) => { process.stderr.write(msg + "\\n"); process.exit(1); };
let response;
if (path.includes("releases?per_page=")) {
  if (s.listFail) failWith("HTTP 502: Bad Gateway");
  response = s.releases ?? [];
} else if (post && path.endsWith("/releases/generate-notes")) {
  if (!("generated" in s)) failWith("HTTP 500");
  response = { name: "v1.2.3", body: s.generated };
} else if (post && path.endsWith("/releases")) {
  response = { id: s.newId ?? 42, draft: true };
} else if (!post && /\\/releases\\/\\d+$/.test(path)) {
  response = { id: Number(path.split("/").pop()), body: s.body ?? null };
} else failWith("unexpected gh call: " + args.join(" "));
if (jq === null) {
  process.stdout.write(JSON.stringify(response) + "\\n");
} else {
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(response));
  });
  server.listen(0, "127.0.0.1", () => {
    const url = "http://127.0.0.1:" + server.address().port + "/";
    const gh = spawn("gh", ["api", url, "--jq", jq], {
      env: {
        ...process.env,
        PATH: process.env.STUB_REAL_PATH,
        GH_TOKEN: "stub-token",
        GH_CONFIG_DIR: process.env.STUB_GH_CONFIG,
        GH_NO_UPDATE_NOTIFIER: "1",
        GH_PROMPT_DISABLED: "1",
      },
      stdio: ["ignore", "inherit", "inherit"],
    });
    gh.on("close", (code) => { server.close(); process.exit(code ?? 1); });
  });
}
`;

/** GITHUB_OUTPUT text -> { name: value }, including name<<DELIM blocks. */
function parseOutputs(text) {
  const lines = text.split("\n");
  const out = {};
  for (let i = 0; i < lines.length; i++) {
    const heredoc = lines[i].match(/^([\w-]+)<<(.+)$/);
    if (heredoc) {
      const end = lines.indexOf(heredoc[2], i + 1);
      assert.ok(end > i, `no closing delimiter for ${heredoc[1]}`);
      out[heredoc[1]] = lines.slice(i + 1, end).join("\n");
      i = end;
    } else if (lines[i].includes("=")) {
      out[lines[i].slice(0, lines[i].indexOf("="))] = lines[i].slice(lines[i].indexOf("=") + 1);
    }
  }
  return out;
}

const BASH = findBash();
const DRAFT_SKIP = !BASH ? "Git Bash not found" : !hasGh() ? "gh CLI not found" : false;
const draftTest = (name, fn) => test(`draft step: ${name}`, { skip: DRAFT_SKIP }, fn);

/**
 * Run the draft step in a temp checkout. `notesFile`: the text of
 * release-notes/1.2.3.md (null for none). `setup(work, dir)` may change the
 * checkout first. The rest is the stub's scenario.
 */
function runDraft({ notesFile = null, setup, ...scenario }) {
  const dir = mkdtempSync(join(tmpdir(), "hsm-draft-"));
  try {
    const stub = join(dir, "stub");
    mkdirSync(stub);
    mkdirSync(join(dir, "gh-config"));
    writeFileSync(join(stub, "gh.mjs"), STUB_GH);
    writeFileSync(join(stub, "gh"), '#!/bin/sh\nexec node "$STUB_JS" "$@"\n', { mode: 0o755 });
    writeFileSync(join(dir, "scenario.json"), JSON.stringify(scenario));
    writeFileSync(join(dir, "log.jsonl"), "");
    writeFileSync(join(dir, "github_output"), "");
    const work = join(dir, "work");
    mkdirSync(join(work, "release-notes"), { recursive: true });
    if (notesFile !== null) writeFileSync(join(work, "release-notes", "1.2.3.md"), notesFile);
    setup?.(work, dir);
    const script = join(dir, "draft.sh");
    writeFileSync(script, stepScript(jobsOf(read(WORKFLOW))["create-release"], "draft"));
    const r = spawnSync(BASH, [script], {
      cwd: work,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${stub}${delimiter}${process.env.PATH}`,
        STUB_REAL_PATH: process.env.PATH,
        STUB_JS: join(stub, "gh.mjs"),
        STUB_SCENARIO: join(dir, "scenario.json"),
        STUB_LOG: join(dir, "log.jsonl"),
        STUB_GH_CONFIG: join(dir, "gh-config"),
        GITHUB_OUTPUT: join(dir, "github_output"),
        RUNNER_TEMP: dir,
        GH_TOKEN: "stub-token",
        REPO: "owner/repo",
        TAG: "v1.2.3",
        VERSION: "1.2.3",
      },
    });
    const calls = read(join(dir, "log.jsonl"))
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    return {
      status: r.status,
      log: r.stdout + r.stderr,
      rawOutput: read(join(dir, "github_output")),
      outputs: parseOutputs(read(join(dir, "github_output"))),
      calls,
      create: calls.find((c) => c.post && c.path === "repos/owner/repo/releases"),
      leftovers: readdirSync(work).filter((f) => f !== "release-notes"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const NOTES = "A fix release.\n\n### Better\n- Faster start.\n";
const CHANGELOG = "**Full Changelog**: https://github.com/owner/repo/compare/v1.2.2...v1.2.3";
const GENERATED = `## What's Changed\r\n* Thing by @someone in https://x/pull/1\r\n\r\n\r\n${CHANGELOG}\r\n`;
const OTHER = { id: 3, tag_name: "v1.2.2", draft: false };
const DRAFT = { id: 7, tag_name: "v1.2.3", draft: true };

draftTest("with a notes file, the draft body is the file plus the changelog link", () => {
  const r = runDraft({ notesFile: NOTES, releases: [OTHER], generated: GENERATED });
  assert.equal(r.status, 0, r.log);
  assert.equal(r.create.fields.generate_release_notes, "false");
  assert.equal(r.create.fields.body.file, `${NOTES}\n${CHANGELOG}\n`);
  assert.equal(r.outputs.release_id, "42");
  assert.equal(r.outputs.notes, NOTES.trimEnd(), "in-app notes are the file only");
  assert.doesNotMatch(r.log, /::warning::/);
});

// The Full Changelog filter run by gh's own jq: no match, empty and null bodies
// must leave the link out, never print "null".
for (const [what, generated] of [
  ["no changelog line", "## What's Changed\n* Thing"],
  ["an empty body", ""],
  ["a null body", null],
]) {
  draftTest(`generate-notes with ${what} gives the notes alone`, () => {
    const r = runDraft({ notesFile: NOTES, releases: [], generated });
    assert.equal(r.status, 0, r.log);
    assert.equal(r.create.fields.body.file, NOTES);
    assert.match(r.log, /::notice::Could not get the Full Changelog link/);
  });
}

draftTest("CRLF and no final newline in the file still give clean outputs", () => {
  const r = runDraft({ notesFile: "Line one\r\n- Line two", releases: [], generated: GENERATED });
  assert.equal(r.status, 0, r.log);
  assert.equal(r.outputs.notes, "Line one\n- Line two");
  assert.equal(r.create.fields.body.file, `Line one\n- Line two\n\n${CHANGELOG}\n`);
});

draftTest("a failed generate-notes call only drops the changelog link", () => {
  const r = runDraft({ notesFile: NOTES, releases: [] });
  assert.equal(r.status, 0, r.log);
  assert.equal(r.create.fields.body.file, NOTES);
  assert.equal(r.outputs.notes, NOTES.trimEnd());
});

draftTest("notes are passed through verbatim: nothing in them runs or sets outputs", () => {
  const hostile = [
    "Run $(touch pwned-subst) and `touch pwned-tick` and $HOME.",
    "::set-output name=release_id::999",
    "::add-mask::stub-token",
    "NOTES_0123456789abcdef",
    "release_id=999",
    "notes<<EOF",
    "EOF",
  ].join("\n");
  const r = runDraft({ notesFile: `${hostile}\n`, releases: [], generated: GENERATED });
  assert.equal(r.status, 0, r.log);
  assert.equal(r.outputs.notes, hostile);
  assert.equal(r.outputs.release_id, "42");
  assert.equal(r.rawOutput.match(/^release_id=/gm).length, 2, "one real, one inside the notes");
  assert.ok(r.rawOutput.startsWith("release_id=42\n"), r.rawOutput);
  assert.equal(r.create.fields.body.file, `${hostile}\n\n${CHANGELOG}\n`);
  assert.deepEqual(r.leftovers, [], "nothing in the notes was executed");
  // The runner acts on workflow commands in the step's output, not in GITHUB_OUTPUT.
  assert.doesNotMatch(r.log, /::set-output|::add-mask::|pwned/, "notes never reach the step log");
});

draftTest("without a notes file, generated notes are used and copied, with a warning", () => {
  const r = runDraft({ releases: [OTHER], body: GENERATED });
  assert.equal(r.status, 0, r.log);
  assert.equal(r.create.fields.generate_release_notes, "true");
  assert.equal(r.create.fields.body, undefined);
  assert.ok(!r.calls.some((c) => c.path.endsWith("/generate-notes")));
  assert.equal(r.outputs.notes, GENERATED.replaceAll("\r", "").trimEnd());
  assert.match(r.log, /::warning::No release-notes\/1\.2\.3\.md .*generated PR list/);
});

draftTest("an empty notes file counts as missing", () => {
  const r = runDraft({ notesFile: " \n\t\n", releases: [], body: "generated" });
  assert.equal(r.status, 0, r.log);
  assert.equal(r.create.fields.generate_release_notes, "true");
  assert.equal(r.outputs.notes, "generated");
  assert.match(r.log, /::warning::release-notes\/1\.2\.3\.md is empty/);
});

draftTest("a reused draft keeps its body; notes come from the file", () => {
  const r = runDraft({ notesFile: NOTES, releases: [OTHER, DRAFT], body: "edited by hand" });
  assert.equal(r.status, 0, r.log);
  assert.ok(!r.calls.some((c) => c.post), "no create, no generate-notes");
  assert.equal(r.outputs.release_id, "7");
  assert.equal(r.outputs.notes, NOTES.trimEnd());
});

draftTest("a reused draft without a file copies its body, as before", () => {
  const r = runDraft({ releases: [DRAFT], body: "existing body\nline 2" });
  assert.equal(r.status, 0, r.log);
  assert.ok(!r.calls.some((c) => c.post));
  assert.equal(r.outputs.notes, "existing body\nline 2");
});

draftTest("a reused draft's VirusTotal section never reaches the in-app notes", () => {
  const body =
    "Generated notes\r\n\r\n<!-- virustotal:start -->\r\n## VirusTotal\r\n- setup.exe: 0/70\r\n<!-- virustotal:end -->\r\n";
  const r = runDraft({ releases: [DRAFT], body });
  assert.equal(r.status, 0, r.log);
  assert.equal(r.outputs.notes, "Generated notes");
});

draftTest("a reused draft with a null body gives empty notes, not 'null'", () => {
  const r = runDraft({ releases: [DRAFT], body: null });
  assert.equal(r.status, 0, r.log);
  assert.equal(r.outputs.notes, "");
});

draftTest("a published release for the tag stops the job", () => {
  const r = runDraft({ notesFile: NOTES, releases: [{ ...DRAFT, draft: false }] });
  assert.equal(r.status, 1);
  assert.match(r.log, /already published/);
  assert.ok(!r.calls.some((c) => c.post));
  assert.equal(r.outputs.release_id, undefined);
});

draftTest("a failed release lookup stops the job before creating anything", () => {
  const r = runDraft({ notesFile: NOTES, listFail: true });
  assert.equal(r.status, 1, r.log);
  assert.ok(!r.calls.some((c) => c.post), "no create after a failed lookup");
  assert.equal(r.rawOutput, "");
});

/** Runs real gh's --jq `filter` on `json` served from 127.0.0.1: { code, out, err }. */
function ghJq(json, filter) {
  return new Promise((done) => {
    const config = mkdtempSync(join(tmpdir(), "hsm-ghjq-"));
    const server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(json));
    });
    server.listen(0, "127.0.0.1", () => {
      const url = `http://127.0.0.1:${server.address().port}/`;
      const env = { ...process.env, GH_TOKEN: "stub-token", GH_CONFIG_DIR: config };
      execFile("gh", ["api", url, "--jq", filter], { env }, (err, out, stderr) => {
        server.close();
        rmSync(config, { recursive: true, force: true });
        done({ code: err ? (err.code ?? 1) : 0, out, err: stderr });
      });
    });
  });
}

/** The single-quoted --jq filter of the gh call that mentions `marker` in the draft step. */
function draftFilter(marker) {
  const script = stepScript(jobsOf(read(WORKFLOW))["create-release"], "draft");
  const m = script.match(new RegExp(`${marker}[^)]*?--jq '([^']+)'`, "s"));
  assert.ok(m, `no --jq filter after ${marker}`);
  return m[1];
}

// The workflow's own filter strings, run by gh's gojq and compared byte for byte.
draftTest("the Full Changelog filter: match (CRLF), no match, empty and null bodies", async () => {
  const filter = draftFilter("releases/generate-notes");
  for (const [body, want] of [
    [GENERATED, `${CHANGELOG}\n`],
    ["## What's Changed\n* Thing\n", "\n"],
    ["", "\n"],
    [null, "\n"],
  ]) {
    const r = await ghJq({ body }, filter);
    assert.deepEqual([r.code, r.out], [0, want], `body ${JSON.stringify(body)}: ${r.err}`);
  }
});

draftTest("the fallback body filter prints an empty line for a null body", async () => {
  const filter = draftFilter('releases/\\$id"');
  for (const [body, want] of [
    ["text\nmore", "text\nmore\n"],
    [null, "\n"],
  ]) {
    const r = await ghJq({ body }, filter);
    assert.deepEqual([r.code, r.out], [0, want], r.err);
  }
});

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

draftTest("a symlinked notes file or folder stops the job", (t) => {
  for (const linkDir of [false, true]) {
    let linked = true;
    const r = runDraft({
      releases: [],
      generated: GENERATED,
      setup: (work, dir) => {
        writeFileSync(join(dir, "secret.txt"), "runner secrets\n");
        if (linkDir) {
          rmSync(join(work, "release-notes"), { recursive: true });
          mkdirSync(join(dir, "elsewhere"));
          writeFileSync(join(dir, "elsewhere", "1.2.3.md"), "runner secrets\n");
          linked = symlinkOrSkip(
            t,
            join(dir, "elsewhere"),
            join(work, "release-notes"),
            "junction",
          );
        } else {
          linked = symlinkOrSkip(
            t,
            join(dir, "secret.txt"),
            join(work, "release-notes", "1.2.3.md"),
          );
        }
      },
    });
    if (!linked) return;
    assert.equal(r.status, 1, r.log);
    assert.match(r.log, /::error::release-notes\/1\.2\.3\.md \(or release-notes\/\) is a symlink/);
    assert.ok(!r.calls.some((c) => c.post));
    assert.equal(r.rawOutput, "");
  }
});

test("the build job hands the create-release notes to tauri-action", () => {
  const body = jobsOf(read(WORKFLOW)).build;
  assert.match(body, /^ {10}releaseBody: \$\{\{ needs\.create-release\.outputs\.notes \}\}$/m);
  assert.match(body, /^ {10}releaseId: \$\{\{ needs\.create-release\.outputs\.release_id \}\}$/m);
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
