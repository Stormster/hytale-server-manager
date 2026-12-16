import { describe, expect, it } from "vitest";
import { parseLogLine } from "./consoleBuffer";
import { compileMatcher, filterEntries } from "./consoleFilter";

const entries = [
  "[14:00:00 INFO] Player Aldric joined",
  "[14:00:01 WARN] Tick took 214 ms",
  "[14:00:02 ERROR] Failed to load chunk (12, -40)",
  "[Manager] Stopping server...",
].map((line, i) => parseLogLine(line, i + 1));

const none = new Set<never>();

describe("compileMatcher / filterEntries", () => {
  it("returns the same array when nothing filters", () => {
    expect(filterEntries(entries, compileMatcher("", false), none)).toBe(entries);
  });

  it("matches a case-insensitive substring", () => {
    const out = filterEntries(entries, compileMatcher("ALDRIC", false), none);
    expect(out.map((e) => e.id)).toEqual([1]);
  });

  it("treats regex characters literally in substring mode", () => {
    expect(
      filterEntries(entries, compileMatcher("(12, -40)", false), none).map((e) => e.id),
    ).toEqual([3]);
  });

  it("matches a case-insensitive regex", () => {
    const out = filterEntries(entries, compileMatcher("tick|chunk", true), none);
    expect(out.map((e) => e.id)).toEqual([2, 3]);
  });

  it("reports an invalid regex and matches everything", () => {
    const matcher = compileMatcher("([", true);
    expect(matcher.error).toBeTruthy();
    expect(matcher.test).toBeNull();
    expect(filterEntries(entries, matcher, none)).toBe(entries);
  });

  it("filters by level chips; an empty set means all", () => {
    expect(
      filterEntries(entries, compileMatcher("", false), new Set(["warn", "error"])).map(
        (e) => e.id,
      ),
    ).toEqual([2, 3]);
    expect(
      filterEntries(entries, compileMatcher("", false), new Set(["other"])).map((e) => e.id),
    ).toEqual([4]);
  });

  it("combines text and level", () => {
    const out = filterEntries(entries, compileMatcher("ms", false), new Set(["warn"]));
    expect(out.map((e) => e.id)).toEqual([2]);
  });
});
