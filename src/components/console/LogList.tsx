import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown } from "lucide-react";
import { memo, useCallback, useLayoutEffect, useRef, useState } from "react";
import type { LogEntry, LogLevel } from "@/lib/consoleBuffer";
import { openExternalUrl } from "@/lib/openUrl";
import { cn } from "@/lib/utils";

/** Within this many pixels of the bottom the list keeps following new output. */
export const SCROLL_AT_BOTTOM_THRESHOLD = 120;
const ESTIMATED_ROW_HEIGHT = 22;
/**
 * The virtualizer never prunes its size cache, so rows are keyed by id modulo
 * this (larger than the buffer): the cache stays bounded however long the console runs.
 */
const ROW_KEY_SPACE = 16384;

const ROW_TINT: Record<LogLevel, string> = {
  info: "border-transparent",
  warn: "border-status-busy bg-status-busy/10",
  error: "border-status-crashed bg-status-crashed/10",
  other: "border-transparent",
};

const LEVEL_TEXT: Record<LogLevel, string> = {
  info: "text-status-update",
  warn: "text-status-busy",
  error: "text-status-crashed",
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
            entry.level === "error" && "font-medium text-status-crashed",
            entry.level === "warn" && "text-foreground",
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
                className="break-all text-status-update hover:underline"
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
  // First visible row and its distance from the top of the viewport, so a view that is
  // scrolled up stays put when old lines are trimmed off the top of the buffer.
  const anchorRef = useRef<{ id: number; offset: number } | null>(null);
  newestIdRef.current = entries.length ? entries[entries.length - 1].id : 0;

  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    overscan: 12,
    getItemKey: (index) => (entries[index]?.id ?? index) % ROW_KEY_SPACE,
  });
  const total = virtualizer.getTotalSize();

  // Follow the output: after every change of content or measured height.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when content or height changes
  useLayoutEffect(() => {
    const el = parentRef.current;
    if (!el) return;
    if (stuckRef.current) {
      el.scrollTop = el.scrollHeight;
      seenIdRef.current = newestIdRef.current;
      return;
    }
    const anchor = anchorRef.current;
    if (!anchor) return;
    // Entries are in id order: binary search for the anchor row.
    let lo = 0;
    let hi = entries.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (entries[mid].id < anchor.id) lo = mid + 1;
      else hi = mid;
    }
    const start =
      entries[lo]?.id === anchor.id ? virtualizer.measurementsCache[lo]?.start : undefined;
    if (start !== undefined) el.scrollTop = start - anchor.offset;
  }, [entries, total]);

  const handleScroll = useCallback(() => {
    const el = parentRef.current;
    if (!el) return;
    const first = virtualizer.getVirtualItems()[0];
    if (first) {
      anchorRef.current = { id: entries[first.index]?.id ?? 0, offset: first.start - el.scrollTop };
    }
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < SCROLL_AT_BOTTOM_THRESHOLD;
    if (atBottom === stuckRef.current) return;
    stuckRef.current = atBottom;
    if (atBottom) seenIdRef.current = newestIdRef.current;
    setStuck(atBottom);
  }, [virtualizer, entries]);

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
        role="log"
        aria-label="Server console"
        aria-live="off"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users must be able to scroll the log
        tabIndex={0}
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
