#!/usr/bin/env node
/**
 * Replace the update notes in a release's latest.json with a notes file:
 *
 *   node scripts/set-update-notes.mjs latest.json release-notes/X.Y.Z.md
 *
 * For fixing the in-app notes of a draft after tagging (DEVELOPMENT.md
 * "Releasing"): download the draft's latest.json, run this, upload it back.
 * Only `notes` changes. The text is prepared the way the release workflow and
 * tauri-action prepare it: carriage returns removed, whitespace trimmed at both
 * ends. The file is written as tauri-action writes it (2-space JSON).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readNotes } from "./release.mjs";

const USAGE = "usage: node scripts/set-update-notes.mjs <latest.json> <notes.md>";

/** The notes text as it ends up in latest.json. */
export function updateNotesText(text) {
  return text.replace(/\r/g, "").trim();
}

/** Sets `notes` in `latestJson` (a path) from `notesFile`; returns the new notes. */
export function setUpdateNotes(latestJson, notesFile) {
  let data;
  try {
    data = JSON.parse(readFileSync(latestJson, "utf8"));
  } catch (e) {
    throw new Error(`${latestJson} is not readable JSON (${e.message}).`);
  }
  if (
    !data ||
    typeof data !== "object" ||
    typeof data.version !== "string" ||
    !data.platforms ||
    typeof data.platforms !== "object"
  ) {
    throw new Error(
      `${latestJson} does not look like an updater latest.json (version, platforms).`,
    );
  }
  const notes = updateNotesText(readNotes(notesFile));
  data.notes = notes;
  writeFileSync(latestJson, JSON.stringify(data, null, 2));
  return notes;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args.some((a) => a.startsWith("-"))) {
    console.error(USAGE);
    process.exit(1);
  }
  try {
    const notes = setUpdateNotes(args[0], args[1]);
    console.log(`Set the notes in ${args[0]} (${notes.split("\n").length} lines). Now upload it.`);
  } catch (e) {
    console.error(`set-update-notes: ${e.message}`);
    process.exit(1);
  }
}
