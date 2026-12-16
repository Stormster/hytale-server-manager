import { useCallback, useState } from "react";

const STORAGE_KEY = "console-command-history";
export const COMMAND_HISTORY_MAX = 30;

export interface HistoryItem {
  command: string;
  /** Epoch milliseconds when it was sent. */
  at: number;
}

function load(): HistoryItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const arr: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(arr)) return [];
    return arr
      .filter(
        (x): x is HistoryItem =>
          typeof x === "object" &&
          x !== null &&
          typeof x.command === "string" &&
          typeof x.at === "number",
      )
      .slice(0, COMMAND_HISTORY_MAX);
  } catch {
    return [];
  }
}

function save(items: HistoryItem[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    // ignore
  }
}

/** Newest-first list of commands sent from the console, kept across restarts. */
export function addToHistory(items: HistoryItem[], command: string, at: number): HistoryItem[] {
  const next = [{ command, at }, ...items.filter((i) => i.command !== command)];
  return next.slice(0, COMMAND_HISTORY_MAX);
}

export function useCommandHistory() {
  const [history, setHistory] = useState<HistoryItem[]>(load);

  const add = useCallback((command: string) => {
    setHistory((prev) => {
      const next = addToHistory(prev, command, Date.now());
      save(next);
      return next;
    });
  }, []);

  const clear = useCallback(() => {
    save([]);
    setHistory([]);
  }, []);

  return { history, add, clear };
}
