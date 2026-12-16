#!/usr/bin/env node
/**
 * Release gate for the in-app updater.
 *
 * The Tauri CLI only *warns* when TAURI_SIGNING_PRIVATE_KEY does not match
 * plugins.updater.pubkey, and a release signed with the wrong key would make every
 * installed copy reject the update. This script checks, with the public key the app
 * ships with (src-tauri/tauri.conf.json), what the app itself will check.
 *
 *   node scripts/verify-updater.mjs signatures <bundle-dir> [--expect nsis|appimage,deb] [--pubkey <base64>]
 *       Every *.sig under <bundle-dir> verifies against the file next to it, and the
 *       expected bundle kinds each have one.
 *
 *   node scripts/verify-updater.mjs latest-json <latest.json> <assets-dir> --version X.Y.Z [--pubkey <base64>] [--repo owner/name]
 *       latest.json (as uploaded to the release) lists every platform key the app
 *       looks up, each URL is an asset of this release in this repo (an API asset
 *       URL listed in <assets-dir>/assets.json = [{id, name}], or the tag's
 *       download URL), and each signature verifies against that file. The repo
 *       defaults to the one in plugins.updater.endpoints.
 */
import { createHash, createPublicKey, verify as edVerify } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Platform keys the updater looks up for the bundles we ship (see the plugin's get_urls). */
export const REQUIRED_PLATFORM_KEYS = [
  "windows-x86_64",
  "windows-x86_64-nsis",
  "linux-x86_64",
  "linux-x86_64-appimage",
  "linux-x86_64-deb",
];

const BUNDLE_KINDS = {
  nsis: (name) => name.endsWith("-setup.exe"),
  appimage: (name) => name.endsWith(".AppImage"),
  deb: (name) => name.endsWith(".deb"),
};

export function configuredPubkey(root = ROOT) {
  const conf = JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  const key = conf.plugins?.updater?.pubkey;
  if (!key) throw new Error("plugins.updater.pubkey is not set in src-tauri/tauri.conf.json");
  return key;
}

function b64lines(b64) {
  return Buffer.from(b64.trim(), "base64").toString("utf8").split(/\r?\n/);
}

/** Parse a Tauri pubkey (base64 of a minisign public key file). */
export function parsePublicKey(pubkeyB64) {
  const lines = b64lines(pubkeyB64);
  const raw = Buffer.from((lines[1] || "").trim(), "base64");
  if (raw.length !== 42 || raw.subarray(0, 2).toString("latin1") !== "Ed") {
    throw new Error("pubkey is not a minisign Ed25519 public key");
  }
  const keyId = raw.subarray(2, 10);
  const key = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: raw.subarray(10, 42).toString("base64url") },
    format: "jwk",
  });
  return { keyId, key };
}

/** Parse a Tauri signature (base64 of a minisign .sig file). */
export function parseSignature(sigB64) {
  const lines = b64lines(sigB64);
  const raw = Buffer.from((lines[1] || "").trim(), "base64");
  const trusted = lines[2] || "";
  const global = Buffer.from((lines[3] || "").trim(), "base64");
  if (raw.length !== 74 || !trusted.startsWith("trusted comment: ") || global.length !== 64) {
    throw new Error("not a minisign signature");
  }
  const alg = raw.subarray(0, 2).toString("latin1");
  if (alg !== "Ed" && alg !== "ED") throw new Error(`unknown signature algorithm ${alg}`);
  return {
    prehashed: alg === "ED",
    keyId: raw.subarray(2, 10),
    signature: raw.subarray(10, 74),
    trustedComment: trusted.slice("trusted comment: ".length),
    globalSignature: global,
  };
}

const keyIdHex = (b) => Buffer.from(b).reverse().toString("hex").toUpperCase();

/** Throw unless `sigB64` is a valid signature of `data` by `pubkeyB64`. */
export function verifySignature(data, sigB64, pubkeyB64) {
  const pub = parsePublicKey(pubkeyB64);
  const sig = parseSignature(sigB64);
  if (!sig.keyId.equals(pub.keyId)) {
    throw new Error(
      `signed with key ${keyIdHex(sig.keyId)}, but the app trusts key ${keyIdHex(pub.keyId)}. ` +
        "TAURI_SIGNING_PRIVATE_KEY does not belong to plugins.updater.pubkey.",
    );
  }
  const message = sig.prehashed ? createHash("blake2b512").update(data).digest() : data;
  if (!edVerify(null, message, pub.key, sig.signature)) {
    throw new Error("signature does not match the file (corrupted or replaced)");
  }
  const globalMsg = Buffer.concat([sig.signature, Buffer.from(sig.trustedComment, "utf8")]);
  if (!edVerify(null, globalMsg, pub.key, sig.globalSignature)) {
    throw new Error("trusted comment signature is invalid");
  }
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

export function verifyBundleDir(dir, { expect = [], pubkey }) {
  const sigs = walk(dir).filter((p) => p.endsWith(".sig"));
  const errors = [];
  const verified = [];
  for (const sigPath of sigs) {
    const target = sigPath.slice(0, -".sig".length);
    try {
      if (!existsSync(target)) throw new Error("the signed file is missing");
      verifySignature(readFileSync(target), readFileSync(sigPath, "utf8"), pubkey);
      verified.push(basename(target));
    } catch (e) {
      errors.push(`${basename(sigPath)}: ${e.message}`);
    }
  }
  for (const kind of expect) {
    if (!verified.some((n) => BUNDLE_KINDS[kind]?.(n))) {
      errors.push(`no signed ${kind} bundle found under ${dir}`);
    }
  }
  return { verified, errors };
}

/** "owner/name" of the repo the app's updater endpoint points at. */
export function configuredRepo(root = ROOT) {
  const conf = JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  const endpoint = conf?.plugins?.updater?.endpoints?.[0] || "";
  const m = endpoint.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\//);
  if (!m) throw new Error(`plugins.updater.endpoints[0] is not a GitHub release URL: ${endpoint}`);
  return m[1];
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Map a latest.json URL to the name of an asset of this release, or undefined.
 * Only two exact forms count, both in `repo`: the API asset URL tauri-action
 * writes (id listed in `assets`), and the download URL for tag v<version>.
 */
export function assetNameForUrl(url, assets, { repo, version }) {
  if (typeof url !== "string") return undefined;
  const r = escapeRegExp(repo);
  const api = url.match(
    new RegExp(`^https://api\\.github\\.com/repos/${r}/releases/assets/(\\d+)$`, "i"),
  );
  if (api) return assets.find((a) => String(a.id) === api[1])?.name;
  const tag = escapeRegExp(`v${version}`);
  const dl = url.match(
    new RegExp(`^https://github\\.com/${r}/releases/download/${tag}/([^/?#]+)$`, "i"),
  );
  if (!dl) return undefined;
  let name;
  try {
    name = decodeURIComponent(dl[1]);
  } catch {
    return undefined;
  }
  return assets.some((a) => a.name === name) ? name : undefined;
}

export function verifyLatestJson(latest, assetsDir, { version, pubkey, repo = configuredRepo() }) {
  const errors = [];
  const assets = JSON.parse(readFileSync(join(assetsDir, "assets.json"), "utf8"));
  if (latest.version?.replace(/^v/, "") !== version) {
    errors.push(`latest.json version is ${latest.version}, expected ${version}`);
  }
  const platforms = latest.platforms || {};
  for (const key of REQUIRED_PLATFORM_KEYS) {
    if (!platforms[key]) errors.push(`latest.json has no "${key}" entry`);
  }
  for (const [key, entry] of Object.entries(platforms)) {
    const name = assetNameForUrl(entry?.url, assets, { repo, version });
    if (!name) {
      errors.push(`${key}: URL ${entry?.url} is not an asset of this release`);
      continue;
    }
    if (!name.includes(`_${version}_`)) errors.push(`${key}: ${name} is not version ${version}`);
    const expectedKind = key.startsWith("windows")
      ? "nsis"
      : key.endsWith("-deb")
        ? "deb"
        : "appimage"; // linux-x86_64 and linux-x86_64-appimage
    if (!BUNDLE_KINDS[expectedKind](name))
      errors.push(`${key}: ${name} is not a ${expectedKind} bundle`);
    const file = join(assetsDir, name);
    try {
      if (!existsSync(file)) throw new Error(`asset ${name} was not downloaded`);
      verifySignature(readFileSync(file), entry.signature || "", pubkey);
    } catch (e) {
      errors.push(`${key} (${name}): ${e.message}`);
    }
  }
  return errors;
}

function option(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function main(argv) {
  const [mode, a, b] = argv;
  const pubkey = option(argv, "--pubkey") || configuredPubkey();
  if (mode === "signatures" && a) {
    const expect = (option(argv, "--expect") || "").split(",").filter(Boolean);
    const { verified, errors } = verifyBundleDir(resolve(a), { expect, pubkey });
    for (const v of verified) console.log(`ok  ${v}`);
    if (errors.length) {
      for (const e of errors) console.error(`ERR ${e}`);
      process.exit(1);
    }
    console.log(`${verified.length} updater signature(s) verified against plugins.updater.pubkey.`);
    return;
  }
  if (mode === "latest-json" && a && b) {
    const version = option(argv, "--version")?.replace(/^v/, "");
    if (!version) throw new Error("--version is required");
    const latest = JSON.parse(readFileSync(resolve(a), "utf8"));
    const repo = option(argv, "--repo") || configuredRepo();
    const errors = verifyLatestJson(latest, resolve(b), { version, pubkey, repo });
    if (errors.length) {
      for (const e of errors) console.error(`ERR ${e}`);
      process.exit(1);
    }
    console.log(`latest.json OK: ${Object.keys(latest.platforms).sort().join(", ")}`);
    return;
  }
  console.error(
    "usage: verify-updater.mjs signatures <dir> [--expect ...] | latest-json <file> <assets-dir> --version X.Y.Z [--repo owner/name]",
  );
  process.exit(2);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`verify-updater: ${e.message}`);
    process.exit(1);
  }
}
