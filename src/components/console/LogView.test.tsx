import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConsoleStore } from "@/lib/consoleBuffer";
import { LogView } from "./LogView";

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

const render = (starting?: boolean) =>
  act(() => root.render(<LogView store={new ConsoleStore()} starting={starting} />));

describe("LogView empty text", () => {
  it("says the server is starting while a start is pending", () => {
    render(true);
    expect(container.textContent).toContain("Starting server…");
    expect(container.textContent).not.toContain("No output yet");
  });

  it("keeps 'No output yet...' otherwise", () => {
    render(false);
    expect(container.textContent).toContain("No output yet...");
    render(undefined);
    expect(container.textContent).toContain("No output yet...");
  });
});
