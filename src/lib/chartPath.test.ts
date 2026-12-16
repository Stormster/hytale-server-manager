import { describe, expect, it } from "vitest";
import { buildPaths, gapIndices, lastValue, niceDomain, splitSegments } from "./chartPath";

describe("splitSegments", () => {
  it("returns one run for continuous data", () => {
    expect(splitSegments([1, 2, 3])).toEqual([[0, 1, 2]]);
  });

  it("breaks the line at null, not zero", () => {
    expect(splitSegments([1, null, 3, 4, null, null, 7])).toEqual([[0], [2, 3], [6]]);
  });

  it("starts a new run at a restart gap even when the value is present", () => {
    expect(splitSegments([1, 2, 3, 4], [false, false, true, false])).toEqual([
      [0, 1],
      [2, 3],
    ]);
  });

  it("returns nothing for empty or all-null data", () => {
    expect(splitSegments([])).toEqual([]);
    expect(splitSegments([null, null])).toEqual([]);
  });
});

describe("buildPaths", () => {
  const scale = { x: (i: number) => i * 10, y: (v: number) => 100 - v };

  it("makes one line and one area per run", () => {
    const { lines, areas } = buildPaths([10, 20, null, 30, 40], undefined, scale, 100);
    expect(lines).toEqual(["M0 90L10 80", "M30 70L40 60"]);
    expect(areas).toHaveLength(2);
    expect(areas[0]).toBe("M0 100L0 90L10 80L10 100Z");
  });

  it("draws a lone sample as a dot, without an area", () => {
    const { lines, areas } = buildPaths([null, 50, null], undefined, scale, 100);
    expect(lines).toEqual(["M10 50h0"]);
    expect(areas).toEqual([]);
  });

  it("never connects across a restart gap", () => {
    const { lines } = buildPaths([10, 20, 30, 40], [false, false, true, false], scale, 100);
    expect(lines).toEqual(["M0 90L10 80", "M20 70L30 60"]);
  });

  it("produces no paths for all-null data", () => {
    expect(buildPaths([null, null], undefined, scale, 100)).toEqual({ lines: [], areas: [] });
  });
});

describe("helpers", () => {
  it("lists gap indices", () => {
    expect(gapIndices([false, true, false, true])).toEqual([1, 3]);
    expect(gapIndices(undefined)).toEqual([]);
  });

  it("finds the newest non-null value", () => {
    expect(lastValue([1, 2, null, null])).toBe(2);
    expect(lastValue([null])).toBeNull();
    expect(lastValue([])).toBeNull();
  });

  it("builds a rounded zero-based domain", () => {
    expect(niceDomain([3, 18, 12], { zeroBased: true, minSpan: 10 })).toEqual({ min: 0, max: 20 });
  });

  it("keeps a flat zero line at the minimum span", () => {
    expect(niceDomain([0, 0], { zeroBased: true, minSpan: 10 })).toEqual({ min: 0, max: 10 });
    expect(niceDomain([], { zeroBased: true, minSpan: 10 })).toEqual({ min: 0, max: 10 });
  });

  it("hugs the data for a non-zero-based domain", () => {
    const d = niceDomain([3100, 3400, 3300], { zeroBased: false, minSpan: 256 });
    expect(d.min).toBeLessThanOrEqual(3100);
    expect(d.max).toBeGreaterThanOrEqual(3400);
    expect(d.min).toBeGreaterThan(2000);
  });
});
