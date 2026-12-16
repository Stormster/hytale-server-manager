import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatUptime, isStale, timeAgo } from "./timeAgo";

const NOW = new Date("2026-06-15T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("timeAgo", () => {
  it("handles a missing date", () => {
    expect(timeAgo(null)).toBe("Never");
  });

  it.each([
    [30_000, "Just now"],
    [5 * MIN, "5m ago"],
    [3 * HOUR, "3h ago"],
    [2 * DAY, "2d ago"],
    [15 * DAY, "2w ago"],
  ])("formats %d ms as %s", (ms, expected) => {
    expect(timeAgo(ago(ms))).toBe(expected);
  });
});

describe("formatUptime", () => {
  it.each([
    [null, "—"],
    [-1, "—"],
    [45, "45s"],
    [180, "3m 0s"],
    [2 * 3600 + 15 * 60, "2h 15m"],
    [3 * 86400 + 4 * 3600, "3d 4h"],
  ])("formats %s as %s", (seconds, expected) => {
    expect(formatUptime(seconds)).toBe(expected);
  });
});

describe("isStale", () => {
  it("treats a missing date as stale", () => {
    expect(isStale(null)).toBe(true);
  });

  it("is stale only after 7 days", () => {
    expect(isStale(ago(6 * DAY))).toBe(false);
    expect(isStale(ago(8 * DAY))).toBe(true);
  });
});
