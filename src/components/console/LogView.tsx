import { Copy, Regex, Search, Trash2 } from "lucide-react";
import {
  memo,
  useCallback,
  useDeferredValue,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { LogList } from "@/components/console/LogList";
import { Button } from "@/components/ui/button";
import type { ConsoleStore, LogLevel } from "@/lib/consoleBuffer";
import { compileMatcher, filterEntries, LOG_LEVELS } from "@/lib/consoleFilter";
import { cn } from "@/lib/utils";

const LEVEL_LABEL: Record<LogLevel, string> = {
  info: "INFO",
  warn: "WARN",
  error: "ERROR",
  other: "Other",
};

/**
 * Toolbar (level chips, text/regex filter, clear, copy) plus the virtualized
 * list over the console store. It subscribes to the store itself, so the rest
 * of the page does not re-render per log line, and typing in the command box
 * (state elsewhere) never reaches it.
 */
export const LogView = memo(function LogView({
  store,
  starting = false,
}: {
  store: ConsoleStore;
  /** A start is pending: say so instead of "No output yet...". */
  starting?: boolean;
}) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [text, setText] = useState("");
  const [regex, setRegex] = useState(false);
  const [levels, setLevels] = useState<ReadonlySet<LogLevel>>(() => new Set());

  // Filtering runs at low priority: the input stays responsive on a full buffer.
  const deferredText = useDeferredValue(text);
  const deferredRegex = useDeferredValue(regex);
  const deferredLevels = useDeferredValue(levels);

  const matcher = useMemo(
    () => compileMatcher(deferredText, deferredRegex),
    [deferredText, deferredRegex],
  );
  const filterError = matcher.error;
  const visible = useMemo(
    () => filterEntries(snapshot.entries, matcher, deferredLevels),
    [snapshot.entries, matcher, deferredLevels],
  );

  const toggleLevel = useCallback((level: LogLevel) => {
    setLevels((prev) => {
      const next = new Set(prev);
      if (next.has(level)) next.delete(level);
      else next.add(level);
      return next;
    });
  }, []);

  const copyVisible = useCallback(async () => {
    const out = visible.map((e) => e.plain).join("\n");
    try {
      await navigator.clipboard.writeText(out);
      toast.success(`Copied ${visible.length.toLocaleString()} lines`);
    } catch {
      toast.error("Could not copy to the clipboard");
    }
  }, [visible]);

  const filtering = visible !== snapshot.entries;
  const total = snapshot.entries.length;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-1.5 border-b px-3 py-2">
        <button
          type="button"
          aria-pressed={levels.size === 0}
          onClick={() => setLevels(new Set())}
          className={cn(
            "rounded-md border px-2 py-1 text-xs font-semibold",
            levels.size === 0
              ? "bg-accent text-accent-foreground"
              : "text-muted-foreground hover:bg-accent/50",
          )}
        >
          All{" "}
          <span className="ml-0.5 font-normal tabular-nums text-muted-foreground">
            {total.toLocaleString()}
          </span>
        </button>
        {LOG_LEVELS.map((level) => (
          <button
            key={level}
            type="button"
            aria-pressed={levels.has(level)}
            onClick={() => toggleLevel(level)}
            className={cn(
              "rounded-md border px-2 py-1 text-xs font-semibold",
              levels.has(level)
                ? "bg-accent text-accent-foreground"
                : "text-muted-foreground hover:bg-accent/50",
            )}
          >
            {LEVEL_LABEL[level]}{" "}
            <span className="font-normal tabular-nums text-muted-foreground">
              {snapshot.counts[level].toLocaleString()}
            </span>
          </button>
        ))}
        <div className="ml-auto flex min-w-[11rem] flex-1 items-center gap-1 sm:max-w-xs">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={regex ? "Filter (regex)" : "Filter log"}
              aria-label="Filter log"
              aria-invalid={filterError ? true : undefined}
              title={filterError ?? undefined}
              className={cn(
                "h-7 w-full rounded-md border bg-transparent pr-2 pl-7 text-xs placeholder:text-muted-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring",
                filterError && "border-destructive",
              )}
            />
          </div>
          <Button
            type="button"
            variant={regex ? "secondary" : "ghost"}
            size="icon"
            className="h-7 w-7"
            aria-pressed={regex}
            onClick={() => setRegex((r) => !r)}
            title="Use a regular expression"
          >
            <Regex className="h-3.5 w-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            onClick={copyVisible}
            disabled={visible.length === 0}
            title={filtering ? "Copy the filtered lines" : "Copy all lines"}
          >
            <Copy className="h-3.5 w-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            onClick={() => store.clear()}
            disabled={total === 0}
            title="Clear the view"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>
      {filterError && (
        <p
          role="alert"
          className="border-b bg-destructive/10 px-3 py-1 text-xs text-destructive-foreground"
        >
          Invalid regular expression: {filterError}. Showing every line.
        </p>
      )}
      <LogList
        entries={visible}
        emptyText={
          total === 0
            ? starting
              ? "Starting server…"
              : "No output yet..."
            : "No lines match the filter."
        }
      />
    </div>
  );
});
