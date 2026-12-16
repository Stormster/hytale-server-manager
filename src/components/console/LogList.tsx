import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown } from "lucide-react";
import { memo, useCallback, useLayoutEffect, useRef, useState } from "react";
import type { LogEntry, LogLevel } from "@/lib/consoleBuffer";
import { openExternalUrl } from "@/lib/openUrl";
import { cn } from "@/lib/utils";

/** Within this many pixels of the bottom the list keeps following new output. */
export const SCROLL_AT_BOTTOM_THRESHOLD = 120;
const ESTIMATED_ROW_HEIGHT = 22;

const ROW_TINT: Record<LogLevel, string> = {
  info: "border-transparent",
  warn: "border-amber-500 bg-amber-500/10",
  error: "border-red-500 bg-red-500/10",
  other: "border-transparent",
};

const LEVEL_TEXT: Record<LogLevel, string> = {
  info: "text-sky-400",
  warn: "text-amber-400",
  error: "text-red-400",
  other: "text-muted-foreground",
};

const LogRow = memo(function LogRow({
  entry,
  index,
  start,
  measureRef,
}: {
  entry: LogEntry;
  index: number;
  start: number;
  measureRef: (el: HTMLElement | null) => void;
}) {
  return (
    <div
      data-index={index}
      ref={measureRef}
      className={cn(
        "absolute top-0 left-0 w-full border-l-2 py-px pr-4 pl-3 leading-relaxed",
        ROW_TINT[entry.level],
      )}
      style={{ transform: `translateY(${start}px)` }}
    >
      <div className="flex gap-3">
        <span className="w-[4.25rem] shrink-0 tabular-nums text-muted-foreground">
          {entry.time}
        </span>
        <span className={cn("w-12 shrink-0 font-bold", LEVEL_TEXT[entry.level])}>
          {entry.levelLabel}
        </span>
        <span
          className={cn(
            "min-w-0 flex-1 whitespace-pre-wrap break-words",
            entry.level === "error" && "font-medium text-red-300",
            entry.level === "warn" && "text-amber-200",
            entry.level === "other" && entry.levelLabel && "text-muted-foreground",
            entry.level === "info" && "text-foreground/80",
            !entry.levelLabel && entry.level === "other" && "text-foreground/80",
          )}
        >
          {entry.parts.map((p, i) =>
            p.url ? (
              <a
                key={i}
                href={p.url}
                target="_blank"
                rel="noreferrer noopener"
                className="break-all text-sky-400 hover:underline"
                onClick={(e) => {
                  e.preventDefault();
                  void openExternalUrl(p.url as string);
                }}
              >
                {p.text}
              </a>
            ) : p.color || p.bold ? (
              <span key={i} style={{ color: p.color, fontWeight: p.bold ? "bold" : undefined }}>
                {p.text}
              </span>
            ) : (
              p.text
            ),
          )}
        </span>
      </div>
    </div>
  );
});

interface LogListProps {
  entries: readonly LogEntry[];
  emptyText: string;
}

/**
 * The virtualized log: only the rows in view (plus a few) are in the DOM, so a
 * full 5,000-line buffer costs the same as a short one. Rows are measured, so
 * wrapped lines are fine. Follows new output while at the bottom and offers a
 * "Jump to latest" button once the user scrolls up.
 */
export function LogList({ entries, emptyText }: LogListProps) {
  const parentRef = useRef<HTMLDivElement>(null);
  const stuckRef = useRef(true);
  const [stuck, setStuck] = useState(true);
  const seenIdRef = useRef(0);
  const newestIdRef = useRef(0);
  newestIdRef.current = entries.length ? entries[entries.length - 1].id : 0;

  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    overscan: 12,
    getItemKey: (index) => entries[index]?.id ?? index,
  });
  const total = virtualizer.getTotalSize();

  // Follow the output: after every change of content or measured height.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when content or height changes
  useLayoutEffect(() => {
    if (!stuckRef.current) return;
    const el = parentRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    seenIdRef.current = newestIdRef.current;
  }, [entries, total]);

  const handleScroll = useCallback(() => {
    const el = parentRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < SCROLL_AT_BOTTOM_THRESHOLD;
    if (atBottom === stuckRef.current) return;
    stuckRef.current = atBottom;
    if (atBottom) seenIdRef.current = newestIdRef.current;
    setStuck(atBottom);
  }, []);

  const jumpToLatest = useCallback(() => {
    const el = parentRef.current;
    stuckRef.current = true;
    seenIdRef.current = newestIdRef.current;
    setStuck(true);
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  let unseen = 0;
  if (!stuck) {
    for (let i = entries.length - 1; i >= 0 && entries[i].id > seenIdRef.current; i--) unseen++;
  }

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={parentRef}
        onScroll={handleScroll}
        className="h-full overflow-y-auto overflow-x-hidden font-mono text-[13px] select-text [overflow-anchor:none]"
      >
        {entries.length === 0 ? (
          <p className="p-4 text-muted-foreground">{emptyText}</p>
        ) : (
          <div className="relative w-full" style={{ height: total }}>
            {virtualizer.getVirtualItems().map((item) => (
              <LogRow
                key={item.key}
                entry={entries[item.index]}
                index={item.index}
                start={item.start}
                measureRef={virtualizer.measureElement}
              />
            ))}
          </div>
        )}
      </div>
      {!stuck && entries.length > 0 && (
        <button
          type="button"
          onClick={jumpToLatest}
          className="absolute right-4 bottom-3 flex items-center gap-1.5 rounded-md border bg-card px-3 py-1.5 text-xs font-medium shadow-sm hover:bg-accent"
        >
          <ArrowDown className="h-3.5 w-3.5" />
          {unseen > 0 ? `Jump to latest (${unseen.toLocaleString()} new)` : "Jump to latest"}
        </button>
      )}
    </div>
  );
}
