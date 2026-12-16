/** Counts for the dashboard header chips. Pure, so it is unit-tested. */
import type { ServerState } from "@/lib/instanceStatus";

export interface SummaryChip {
  state: ServerState;
  count: number;
  /** "1 running", "2 crashed", "1 update". */
  text: string;
}

const ORDER: { state: ServerState; word: string }[] = [
  { state: "running", word: "running" },
  { state: "starting", word: "starting" },
  { state: "stopping", word: "stopping" },
  { state: "restarting", word: "restarting" },
  { state: "crashed", word: "crashed" },
  { state: "stopped", word: "stopped" },
  { state: "warning", word: "not installed" },
];

/** One chip per non-empty state, in a fixed order, plus an "update" chip when updates exist. */
export function summarizeStates(states: readonly ServerState[], updates: number): SummaryChip[] {
  const chips: SummaryChip[] = [];
  for (const { state, word } of ORDER) {
    const count = states.filter((s) => s === state).length;
    if (count > 0) chips.push({ state, count, text: `${count} ${word}` });
  }
  if (updates > 0) {
    chips.push({
      state: "update",
      count: updates,
      text: `${updates} ${updates === 1 ? "update" : "updates"}`,
    });
  }
  return chips;
}
