import type { LogEntry, LogLevel } from "./consoleBuffer";

export const LOG_LEVELS: readonly LogLevel[] = ["info", "warn", "error", "other"];

export interface LineMatcher {
  /** Null when there is nothing to match (empty text, or an invalid regex). */
  test: ((entry: LogEntry) => boolean) | null;
  /** Message for the UI when the regex does not compile. */
  error: string | null;
}

/** Case-insensitive substring, or a case-insensitive regex. An invalid regex matches everything. */
export function compileMatcher(text: string, regex: boolean): LineMatcher {
  if (!text) return { test: null, error: null };
  if (!regex) {
    const needle = text.toLowerCase();
    return { test: (e) => e.lower.includes(needle), error: null };
  }
  if (text.length > 200) {
    return { test: null, error: "Pattern is too long (200 characters at most)" };
  }
  try {
    const re = new RegExp(text, "i");
    return { test: (e) => re.test(e.plain), error: null };
  } catch (err) {
    return { test: null, error: err instanceof Error ? err.message : "Invalid regular expression" };
  }
}

/**
 * Filter by level chips and text. An empty `levels` set means every level.
 * Returns the input array itself when nothing filters, so memoized children stay stable.
 */
export function filterEntries(
  entries: readonly LogEntry[],
  matcher: LineMatcher,
  levels: ReadonlySet<LogLevel>,
): readonly LogEntry[] {
  const { test } = matcher;
  if (!test && levels.size === 0) return entries;
  return entries.filter((e) => (levels.size === 0 || levels.has(e.level)) && (!test || test(e)));
}
