import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatSize, SnapshotSizeCell } from "./SnapshotSizeCell";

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

function cellText(sizeBytes: number | null | undefined): string {
  act(() => {
    root.render(
      <table>
        <tbody>
          <tr>
            <SnapshotSizeCell sizeBytes={sizeBytes} className="x" />
          </tr>
        </tbody>
      </table>,
    );
  });
  return container.querySelector("td")?.textContent ?? "";
}

describe("SnapshotSizeCell", () => {
  it("shows the formatted size", () => {
    expect(cellText(5 * 1024 * 1024)).toBe("5.0 MB");
    expect(cellText(0)).toBe("0 B");
  });

  it("shows a dash when the size is unknown", () => {
    expect(cellText(null)).toBe("—");
    expect(cellText(undefined)).toBe("—");
  });
});

describe("formatSize", () => {
  it("scales through B, KB, MB and GB", () => {
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(1536)).toBe("1.5 KB");
    expect(formatSize(3 * 1024 * 1024)).toBe("3.0 MB");
    expect(formatSize(2.5 * 1024 * 1024 * 1024)).toBe("2.5 GB");
  });
});
