import { describe, expect, it } from "vitest";
import { summarizeStates } from "./dashboardSummary";

describe("summarizeStates", () => {
  it("returns nothing for no servers", () => {
    expect(summarizeStates([], 0)).toEqual([]);
  });

  it("counts per state in a fixed order and skips empty states", () => {
    const chips = summarizeStates(["stopped", "running", "crashed", "running"], 0);
    expect(chips.map((c) => c.text)).toEqual(["2 running", "1 crashed", "1 stopped"]);
  });

  it("adds an update chip with singular and plural text", () => {
    expect(summarizeStates(["running"], 1)[1]).toEqual({
      state: "update",
      count: 1,
      text: "1 update",
    });
    expect(summarizeStates([], 3)[0].text).toBe("3 updates");
  });

  it("labels warning as not installed", () => {
    expect(summarizeStates(["warning"], 0)[0].text).toBe("1 not installed");
  });
});
