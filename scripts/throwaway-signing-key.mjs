#!/usr/bin/env node
/**
 * Make a one-off updater signing key for a release dry run.
 *
 * The real key lives only in the GitHub `release` environment, which only
 * vX.Y.Z tags can enter, so a dry run (workflow_dispatch on a branch) has no
 * key. Instead it signs with a fresh key from this script and verifies against
 * that key's public half, exercising the same signing and verification steps.
 * A dry-run build therefore can't be installed as an update by anyone: the app
 * only trusts plugins.updater.pubkey.
 *
 *   node scripts/throwaway-signing-key.mjs <out-dir>
 *
 * Writes <out-dir>/throwaway.key(.pub) and <out-dir>/updater-pubkey.conf.json
 * (a `tauri build --config` override that swaps in the throwaway public key).
 * Prints {key, password, pubkey, config} as JSON; under GitHub Actions also
 * writes them to $GITHUB_OUTPUT (key and password masked in the log).
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configuredPubkey, parsePublicKey } from "./verify-updater.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "node_modules", "@tauri-apps", "cli", "tauri.js");

export function makeThrowawayKey(outDir, { root = ROOT } = {}) {
  mkdirSync(outDir, { recursive: true });
  const keyPath = join(outDir, "throwaway.key");
  if (existsSync(keyPath)) throw new Error(`${keyPath} already exists; use a fresh directory`);
  // Hex: never starts with "-", which the CLI would read as a flag.
  const password = randomBytes(24).toString("hex");
  execFileSync(
    process.execPath,
    [CLI, "signer", "generate", "--ci", "-w", keyPath, "-p", password],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const key = readFileSync(keyPath, "utf8").trim();
  const pubkey = readFileSync(`${keyPath}.pub`, "utf8").trim();
  parsePublicKey(pubkey); // throws if the CLI's output format ever changes
  if (pubkey === configuredPubkey(root)) {
    throw new Error("throwaway key equals the app's real public key; refusing");
  }
  const config = join(outDir, "updater-pubkey.conf.json");
  writeFileSync(config, `${JSON.stringify({ plugins: { updater: { pubkey } } }, null, 2)}\n`);
  // Forward slashes: the path ends up in tauri-action's space-split `args`,
  // and Windows accepts them.
  return { key, password, pubkey, config: config.replace(/\\/g, "/") };
}

function toGithubOutput(result) {
  const out = process.env.GITHUB_OUTPUT;
  if (!out) return;
  // Not secret (thrown away after the job), but keep it out of logs anyway.
  console.log(`::add-mask::${result.key}`);
  console.log(`::add-mask::${result.password}`);
  for (const [name, value] of Object.entries(result)) {
    if (/[\r\n]/.test(value))
      throw new Error(`${name} spans lines; can't write it to GITHUB_OUTPUT`);
    appendFileSync(out, `${name}=${value}\n`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outDir = process.argv[2];
  if (!outDir) {
    console.error("usage: throwaway-signing-key.mjs <out-dir>");
    process.exit(2);
  }
  const result = makeThrowawayKey(resolve(outDir));
  toGithubOutput(result);
  if (!process.env.GITHUB_OUTPUT) console.log(JSON.stringify(result, null, 2));
  else console.log(`Throwaway updater key ready; config override: ${result.config}`);
}
