import { describe, expect, it } from "vitest";
import { parseAnsi } from "./ansiParser";

describe("parseAnsi", () => {
  it("returns plain text as one unstyled segment", () => {
    expect(parseAnsi("hello")).toEqual([{ text: "hello", color: undefined, bold: false }]);
  });

  it("applies a color and resets it", () => {
    const segs = parseAnsi("\x1b[31mred\x1b[0m plain");
    expect(segs.map((s) => s.text)).toEqual(["red", " plain"]);
    expect(segs[0].color).toBe("#ef4444");
    expect(segs[1].color).toBeUndefined();
  });

  it("tracks bold", () => {
    const segs = parseAnsi("\x1b[1mstrong\x1b[22m");
    expect(segs[0]).toMatchObject({ text: "strong", bold: true });
  });

  it("never leaks escape bytes into the text", () => {
    const text = parseAnsi("a\x1b[32mb\x1b[1;33mc\x1b[0m")
      .map((s) => s.text)
      .join("");
    expect(text).toBe("abc");
  });
});
