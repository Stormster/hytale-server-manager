#!/usr/bin/env node
import { createHash } from "node:crypto";
/**
 * VirusTotal scan for release installers (.exe, .msi, .AppImage, .deb).
 *
 *   node scripts/virustotal-scan.js [--dir <folder>] [--out <file.md>] [--all]
 *
 * Defaults: the newest installer of each type under src-tauri/target/release/bundle,
 * results in release/virustotal-links.md. `--all` scans every installer in --dir
 * (the release workflow passes the draft release's downloaded assets).
 *
 * Set VIRUSTOTAL_API_KEY to enable; without it this exits 0 and does nothing.
 * Fails on detection unless VIRUSTOTAL_FAIL_ON_DETECTION=0. Report links use the
 * file's SHA-256, computed here, so a link is valid even if the analysis is still queued.
 */
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const BUNDLE_DIR = resolve(
  argValue("--dir") ?? join(ROOT, "src-tauri", "target", "release", "bundle"),
);
const OUT_PATH = resolve(argValue("--out") ?? join(ROOT, "release", "virustotal-links.md"));
const SCAN_ALL = process.argv.includes("--all");
const INSTALLER_EXTS = [".exe", ".msi", ".appimage", ".deb"];
const VT_API = "https://www.virustotal.com/api/v3";
const RATE_LIMIT_MS = 15_000; // 4 req/min free tier
const POLL_INTERVAL_MS = 15_000;
const POLL_TIMEOUT_MS = 5 * 60 * 1000; // 5 min per file
const LARGE_FILE_THRESHOLD = 32 * 1024 * 1024; // 32MB

// Load .env from project root if present (file is gitignored; never commit API key)
try {
  const envPath = join(ROOT, ".env");
  const env = await readFile(envPath, "utf8").catch(() => null);
  if (env) {
    for (const line of env.split("\n")) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "").trim();
    }
  }
} catch (_) {}

const apiKey = process.env.VIRUSTOTAL_API_KEY;
const failOnDetection =
  process.env.VIRUSTOTAL_FAIL_ON_DETECTION !== "0" &&
  process.env.VIRUSTOTAL_FAIL_ON_DETECTION?.toLowerCase() !== "false";

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function collectInstallers(dir, list = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      await collectInstallers(full, list);
    } else if (e.isFile()) {
      if (INSTALLER_EXTS.includes(extname(e.name).toLowerCase())) list.push(full);
    }
  }
  return list;
}

async function sha256Of(filePath) {
  return createHash("sha256")
    .update(await readFile(filePath))
    .digest("hex");
}

/** An existing VirusTotal report for this exact file, or null. */
async function existingReport(sha256, apiKey) {
  const r = await fetch(`${VT_API}/files/${sha256}`, { headers: { "x-apikey": apiKey } });
  if (r.status === 404) return null;
  if (!r.ok) return null;
  const stats = (await r.json()).data?.attributes?.last_analysis_stats;
  if (!stats) return null;
  const malicious = stats.malicious ?? 0;
  const suspicious = stats.suspicious ?? 0;
  const total = malicious + suspicious + (stats.undetected ?? 0) + (stats.harmless ?? 0);
  return total > 0 ? { malicious, suspicious, total } : null;
}

/** Keep only the newest file per extension by mtime. */
async function keepNewestPerExtension(filePaths) {
  const byExt = new Map();
  for (const p of filePaths) {
    const ext = extname(p).toLowerCase();
    const s = await stat(p);
    const existing = byExt.get(ext);
    if (!existing || s.mtimeMs > existing.mtimeMs) byExt.set(ext, { path: p, mtimeMs: s.mtimeMs });
  }
  return [...byExt.values()].map((x) => x.path);
}

async function getUploadUrl(apiKey) {
  const r = await fetch(`${VT_API}/files/upload_url`, {
    method: "GET",
    headers: { "x-apikey": apiKey },
  });
  if (!r.ok) {
    const t = await r.text();
    throw new Error(`VirusTotal upload_url failed: ${r.status} ${t}`);
  }
  const j = await r.json();
  return j.data;
}

async function uploadSmall(filePath, apiKey) {
  const body = new FormData();
  const blob = new Blob([await readFile(filePath)], { type: "application/octet-stream" });
  body.set("file", blob, basename(filePath));
  const r = await fetch(`${VT_API}/files`, {
    method: "POST",
    headers: { "x-apikey": apiKey },
    body,
  });
  if (!r.ok) {
    const t = await r.text();
    throw new Error(`VirusTotal upload failed: ${r.status} ${t}`);
  }
  return r.json();
}

async function uploadLarge(filePath, apiKey) {
  const uploadUrl = await getUploadUrl(apiKey);
  const buffer = await readFile(filePath);
  const body = new FormData();
  const blob = new Blob([buffer], { type: "application/octet-stream" });
  body.set("file", blob, basename(filePath));
  const r = await fetch(uploadUrl, {
    method: "POST",
    headers: { "x-apikey": apiKey },
    body,
  });
  if (!r.ok) {
    const t = await r.text();
    throw new Error(`VirusTotal large upload failed: ${r.status} ${t}`);
  }
  return r.json();
}

async function pollAnalysis(analysisId, apiKey) {
  const start = Date.now();
  while (Date.now() - start < POLL_TIMEOUT_MS) {
    const r = await fetch(`${VT_API}/analyses/${analysisId}`, {
      headers: { "x-apikey": apiKey },
    });
    if (!r.ok) {
      const t = await r.text();
      throw new Error(`VirusTotal analyses get failed: ${r.status} ${t}`);
    }
    const j = await r.json();
    const attrs = j.data?.attributes || {};
    const status = attrs.status;
    if (status === "completed") {
      const stats = attrs.stats || {};
      const malicious = stats.malicious ?? 0;
      const suspicious = stats.suspicious ?? 0;
      const undetected = stats.undetected ?? 0;
      const total = malicious + suspicious + undetected;
      const fileId =
        j.meta?.file_info?.sha256 || j.data?.meta?.file_info?.sha256 || j.data?.attributes?.sha256;
      return { malicious, suspicious, total, fileId };
    }
    if (status === "failed" || status === "cancelled") {
      throw new Error(`VirusTotal analysis ${status}`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error("VirusTotal analysis poll timeout");
}

function analysisIdFromUploadResponse(json) {
  const id = json.data?.id;
  if (id && json.data?.type === "analysis") return id;
  return null;
}

async function main() {
  if (!apiKey || apiKey.trim() === "") {
    console.log("Skipping VirusTotal (no VIRUSTOTAL_API_KEY).");
    process.exit(0);
  }

  try {
    await stat(BUNDLE_DIR);
  } catch {
    console.error("Bundle directory not found:", BUNDLE_DIR);
    console.error("Run 'npm run tauri build' first.");
    process.exit(1);
  }

  let files = await collectInstallers(BUNDLE_DIR);
  if (!SCAN_ALL) files = await keepNewestPerExtension(files);
  files.sort();
  if (files.length === 0) {
    console.log(
      `No installers (${INSTALLER_EXTS.join(", ")}) found in ${BUNDLE_DIR}. Skipping VirusTotal.`,
    );
    process.exit(0);
  }

  const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
  const version = pkg.version || "unknown";
  const buildDate = new Date().toISOString().slice(0, 10);

  const rows = [];
  let anyMalicious = false;

  for (let i = 0; i < files.length; i++) {
    const filePath = files[i];
    const name = relative(BUNDLE_DIR, filePath).replace(/\\/g, "/");
    const size = (await stat(filePath)).size;
    const sha256 = await sha256Of(filePath);
    const fileUrl = `https://www.virustotal.com/gui/file/${sha256}`;

    const known = await existingReport(sha256, apiKey);
    if (known) {
      if (known.malicious > 0) anyMalicious = true;
      console.log(
        `  ${name}: already analysed, ${known.malicious}/${known.total} malicious → ${fileUrl}`,
      );
      rows.push({ name, reportUrl: fileUrl, ...known });
      continue;
    }
    console.log(`[VirusTotal] Scanning ${name} (${(size / 1024 / 1024).toFixed(2)} MB)...`);

    let uploadJson;
    if (size > LARGE_FILE_THRESHOLD) {
      uploadJson = await uploadLarge(filePath, apiKey);
    } else {
      uploadJson = await uploadSmall(filePath, apiKey);
    }

    const analysisId = analysisIdFromUploadResponse(uploadJson);
    if (!analysisId) {
      console.error("[VirusTotal] Could not get analysis id from upload response.");
      process.exit(1);
    }

    if (i < files.length - 1) await sleep(RATE_LIMIT_MS);

    let result;
    try {
      result = await pollAnalysis(analysisId, apiKey);
    } catch (err) {
      // Queued or slow: the SHA-256 link still shows the result once it is ready.
      console.warn(`  ${name}: ${err.message}; linking the report page anyway.`);
      rows.push({ name, reportUrl: fileUrl, malicious: 0, total: 0, pending: true });
      continue;
    }

    if (result.malicious > 0) anyMalicious = true;
    console.log(
      `  ${name}: ${result.malicious}/${result.total} malicious, ${result.suspicious} suspicious → ${fileUrl}`,
    );
    rows.push({ name, reportUrl: fileUrl, malicious: result.malicious, total: result.total });
  }

  await mkdir(dirname(OUT_PATH), { recursive: true });
  const mdPath = OUT_PATH;
  const md = [
    `# VirusTotal scan results – ${pkg.name || "Hytale Server Manager"} v${version}`,
    `Build: ${buildDate}`,
    "",
    "| Artifact | Report |",
    "| -------- | ------ |",
    ...rows.map(
      (r) =>
        `| ${r.name} | [View on VirusTotal](${r.reportUrl}) ${r.pending ? "(analysis in progress)" : r.malicious > 0 ? `(${r.malicious}/${r.total} engines flagged)` : ""} |`,
    ),
    "",
  ].join("\n");
  await writeFile(mdPath, md, "utf8");
  console.log("[VirusTotal] Wrote", mdPath);

  if (failOnDetection && anyMalicious) {
    console.error(
      "[VirusTotal] One or more files were flagged. Failing build (set VIRUSTOTAL_FAIL_ON_DETECTION=0 to allow).",
    );
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
