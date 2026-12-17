import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatUptime, isBackupOverdue, isStale, timeAgo } from "./timeAgo";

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

describe("isBackupOverdue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("is never overdue for a server that has no world yet", () => {
    expect(isBackupOverdue(null, false)).toBe(false);
  });

  it("still warns when there is an old backup but no world folder (world moved with --universe)", () => {
    expect(isBackupOverdue(ago(30 * 86_400_000), false)).toBe(true);
    expect(isBackupOverdue(ago(2 * 86_400_000), false)).toBe(false);
  });

  it("is overdue once the server has a world and no recent backup", () => {
    expect(isBackupOverdue(null, true)).toBe(true);
    expect(isBackupOverdue(ago(8 * 86_400_000), true)).toBe(true);
    expect(isBackupOverdue(ago(2 * 86_400_000), true)).toBe(false);
  });

  it("keeps the old rule when the backend doesn't report has_world", () => {
    expect(isBackupOverdue(null, undefined)).toBe(true);
  });
});
