import { StatusIndicator } from "@/components/StatusIndicator";
import type { SummaryChip } from "@/lib/dashboardSummary";

/** Header chips: a glyph and text per state ("1 running", "1 crashed", "1 update"). */
export function StatusSummary({ chips }: { chips: SummaryChip[] }) {
  if (chips.length === 0) return null;
  return (
    <ul
      className="m-0 flex list-none flex-wrap justify-end gap-1.5 p-0"
      aria-label="Server summary"
    >
      {chips.map((c) => (
        <li key={c.state} className="rounded-[4px] border border-border bg-card px-2.5 py-0.5">
          <StatusIndicator state={c.state} label={c.text} />
        </li>
      ))}
    </ul>
  );
}
