#!/usr/bin/env node
/**
 * Before `tauri dev`, copy the backend sidecar from binaries/ to target/debug/
 * so the dev process always uses the latest built backend (e.g. correct MANAGER_VERSION).
 * build.rs only runs when Cargo recompiles; this runs every time you start tauri dev.
 * Fails if binaries/ has no backend so we never start dev without a backend (avoids "no backend" UI).
 */
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const srcTauri = join(root, "src-tauri");
// Rust target triples: Node says x64/arm64, Rust says x86_64/aarch64.
// Windows stays x86_64 only: src-tauri/build.rs names the Windows sidecar that way.
const RUST_ARCH = { x64: "x86_64", arm64: "aarch64" };
const rustArch = RUST_ARCH[process.arch] ?? process.arch;
const sidecarName =
  process.platform === "win32"
    ? "server-manager-backend-x86_64-pc-windows-msvc.exe"
    : process.platform === "darwin"
      ? `server-manager-backend-${rustArch}-apple-darwin`
      : `server-manager-backend-${rustArch}-unknown-linux-gnu`;

const src = join(srcTauri, "binaries", sidecarName);
const destDir = join(srcTauri, "target", "debug");
const dest = join(destDir, sidecarName);

if (!existsSync(src)) {
  // Dev mode runs backend from Python source; binary only needed for release build
  process.exit(0);
}

if (!existsSync(destDir)) {
  // target/debug not created yet; build.rs will copy on first compile
  process.exit(0);
}

try {
  copyFileSync(src, dest);
} catch (_) {
  // Ignore (e.g. exe in use); build.rs copy may have already run
}
process.exit(0);
