import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Only explicit documentation paths are candidates. A package can include
// non-code assets, installer templates, icons, locks or generated inputs.
export function impact(paths) {
  if (!paths.length) return "unknown";
  return paths.every((path) =>
    /^(?:README\.md|CONTRIBUTING\.md|DEVELOPMENT\.md|docs\/.+\.md)$/.test(path),
  )
    ? "documentation"
    : "build";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let result = "unknown";
  const base = process.env.BASE_SHA ?? "";
  if (/^[0-9a-f]{40}$/.test(base) && !/^0+$/.test(base)) {
    try {
      const diff = execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", base, "HEAD"]);
      result = impact(diff.toString().split("\0").filter(Boolean));
    } catch {
      console.warn("No comparable base available. Assume packaging is needed.");
    }
  }
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `Packaging impact (shadow) — ${result}. Full packaging remains enabled.\n`,
  );
}
