import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConsoleStore, classifyLine, parseLogLine } from "./consoleBuffer";

describe("classifyLine / parseLogLine", () => {
  it("reads time and level from a Hytale-style prefix", () => {
    const e = parseLogLine("[2026/01/13 14:09:02   INFO] Autosave complete", 1);
    expect(e).toMatchObject({ time: "14:09:02", level: "info", levelLabel: "INFO" });
    expect(e.parts.map((p) => p.text).join("")).toBe("Autosave complete");
  });

  it("maps WARN, WARNING, SEVERE, ERROR and FATAL", () => {
    expect(classifyLine("[14:00:00 WARN] x").level).toBe("warn");
    expect(classifyLine("[14:00:00 WARNING] x").level).toBe("warn");
    expect(classifyLine("[14:00:00 SEVERE] x").level).toBe("error");
    expect(classifyLine("[14:00:00 ERROR] x").level).toBe("error");
    expect(classifyLine("[14:00:00 FATAL] x").level).toBe("error");
  });

  it("keeps DEBUG as the printed label but files it under other", () => {
    expect(parseLogLine("[14:00:00 DEBUG] x", 1)).toMatchObject({
      level: "other",
      levelLabel: "DEBUG",
    });
  });

  it("reads a level from a second bracket", () => {
    const e = parseLogLine("[14:09:02] [Server thread/WARN]: low tps", 1);
    expect(e).toMatchObject({ time: "14:09:02", level: "warn" });
    expect(e.plain).toBe("[14:09:02] [Server thread/WARN]: low tps");
    expect(e.parts.map((p) => p.text).join("")).toBe("low tps");
  });

  it("treats unprefixed and manager lines as other", () => {
    expect(classifyLine("[Manager] Stopping server...").level).toBe("other");
    expect(classifyLine("just text with ERROR inside").level).toBe("other");
    expect(parseLogLine("[Manager] hi", 1).levelLabel).toBeNull();
  });

  it("lets stack-trace lines inherit the level of the line above", () => {
    expect(parseLogLine("    at com.x.Y(Y.java:12)", 2, "error").level).toBe("error");
    expect(parseLogLine("Caused by: boom", 3, "warn").level).toBe("warn");
    expect(parseLogLine("    at com.x.Y(Y.java:12)", 2, "info").level).toBe("other");
    expect(parseLogLine("plain line", 2, "error").level).toBe("other");
  });

  it("strips ANSI from plain text and keeps colour in parts", () => {
    const e = parseLogLine("[14:00:00 INFO] \x1b[31mred\x1b[0m done", 1);
    expect(e.plain).toBe("[14:00:00 INFO] red done");
    expect(e.parts[0]).toMatchObject({ text: "red", color: "#ef4444" });
  });

  it("splits URLs into link parts once", () => {
    const e = parseLogLine("open https://example.com/a?b=1 now", 1);
    expect(e.parts).toEqual([
      expect.objectContaining({ text: "open " }),
      expect.objectContaining({
        text: "https://example.com/a?b=1",
        url: "https://example.com/a?b=1",
      }),
      expect.objectContaining({ text: " now" }),
    ]);
  });

  it("handles an empty line", () => {
    const e = parseLogLine("", 1);
    expect(e.plain).toBe("");
    expect(e.parts).toEqual([{ text: "" }]);
  });
});

describe("ConsoleStore", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("batches pushes into one notification per flush interval", () => {
    const store = new ConsoleStore({ flushMs: 50 });
    const listener = vi.fn();
    store.subscribe(listener);
    for (let i = 0; i < 1000; i++) store.push(`line ${i}`);
    expect(listener).not.toHaveBeenCalled();
    expect(store.getSnapshot().entries).toHaveLength(0);
    vi.advanceTimersByTime(50);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().entries).toHaveLength(1000);
  });

  it("keeps only the newest `capacity` lines", () => {
    const store = new ConsoleStore({ capacity: 5 });
    for (let i = 1; i <= 12; i++) store.push(`l${i}`);
    store.flush();
    expect(store.getSnapshot().entries.map((e) => e.plain)).toEqual([
      "l8",
      "l9",
      "l10",
      "l11",
      "l12",
    ]);
    store.push("l13");
    store.flush();
    expect(store.getSnapshot().entries.map((e) => e.plain)).toEqual([
      "l9",
      "l10",
      "l11",
      "l12",
      "l13",
    ]);
  });

  it("gives monotonically increasing ids that survive trimming and clearing", () => {
    const store = new ConsoleStore({ capacity: 3 });
    for (let i = 0; i < 10; i++) store.push(`l${i}`);
    store.flush();
    const ids = store.getSnapshot().entries.map((e) => e.id);
    expect(ids).toEqual([8, 9, 10]);
    expect(store.getSnapshot().lastId).toBe(10);
    store.clear();
    expect(store.getSnapshot().entries).toHaveLength(0);
    store.push("again");
    store.flush();
    expect(store.getSnapshot().entries[0].id).toBe(11);
  });

  it("parses each line once: entries keep their identity across flushes", () => {
    const store = new ConsoleStore({ capacity: 100 });
    store.push("a");
    store.flush();
    const first = store.getSnapshot().entries[0];
    store.push("b");
    store.flush();
    expect(store.getSnapshot().entries[0]).toBe(first);
  });

  it("counts lines per level and updates counts when lines are trimmed", () => {
    const store = new ConsoleStore({ capacity: 3 });
    store.push("[14:00:00 ERROR] a");
    store.push("[14:00:00 INFO] b");
    store.push("[14:00:00 INFO] c");
    store.flush();
    expect(store.getSnapshot().counts).toEqual({ info: 2, warn: 0, error: 1, other: 0 });
    store.push("[14:00:00 INFO] d");
    store.flush();
    expect(store.getSnapshot().counts).toEqual({ info: 3, warn: 0, error: 0, other: 0 });
  });

  it("drops queued lines on clear", () => {
    const store = new ConsoleStore();
    store.push("a");
    store.clear();
    vi.advanceTimersByTime(1000);
    expect(store.getSnapshot().entries).toHaveLength(0);
  });

  it("splits a pushed string with newlines into lines", () => {
    const store = new ConsoleStore();
    store.push("a\nb\r\nc");
    store.flush();
    expect(store.getSnapshot().entries.map((e) => e.plain)).toEqual(["a", "b", "c"]);
  });

  it("bounds the queue itself when nothing flushes", () => {
    const store = new ConsoleStore({ capacity: 10 });
    for (let i = 0; i < 100; i++) store.push(`l${i}`);
    store.flush();
    const plains = store.getSnapshot().entries.map((e) => e.plain);
    expect(plains).toHaveLength(10);
    expect(plains[9]).toBe("l99");
  });
});
