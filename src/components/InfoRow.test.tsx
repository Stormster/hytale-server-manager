import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InfoRow, splitTrailingDetail } from "./InfoRow";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("splitTrailingDetail", () => {
  it("separates the version from the path", () => {
    expect(
      splitTrailingDetail(
        "Java 25.0.2 (C:\\Program Files\\Eclipse Adoptium\\jdk-25.0.2.10-hotspot\\bin\\java.exe)",
      ),
    ).toEqual({
      value: "Java 25.0.2",
      detail: "C:\\Program Files\\Eclipse Adoptium\\jdk-25.0.2.10-hotspot\\bin\\java.exe",
    });
  });

  it("keeps parentheses inside the path and handles the too-old message", () => {
    expect(
      splitTrailingDetail("Java 25+ required, found 17 (C:\\Program Files (x86)\\j\\java.exe)"),
    ).toEqual({
      value: "Java 25+ required, found 17",
      detail: "C:\\Program Files (x86)\\j\\java.exe",
    });
  });

  it("leaves text without a trailing parenthesis alone", () => {
    expect(splitTrailingDetail("Java not found")).toEqual({ value: "Java not found" });
    expect(splitTrailingDetail("...")).toEqual({ value: "..." });
  });
});

describe("InfoRow", () => {
  it("shows the detail on its own line with a title", () => {
    act(() => root.render(<InfoRow label="Java" value="Java 25" detail={"C:\\x\\java.exe"} />));
    const detail = container.querySelector("[title]");
    expect(detail?.textContent).toBe("C:\\x\\java.exe");
    expect(detail?.className).toContain("break-all");
    expect(container.textContent).toContain("Java 25");
  });

  it("renders no detail line when none is given", () => {
    act(() => root.render(<InfoRow label="Downloader" value="Found" />));
    expect(container.querySelector("[title]")).toBeNull();
  });
});
