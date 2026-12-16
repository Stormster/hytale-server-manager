import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StatusBadge } from "./StatusBadge";
import { type ServerState, StatusIndicator } from "./StatusIndicator";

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

function render(ui: React.ReactNode) {
  act(() => root.render(ui));
}

const STATES: ServerState[] = [
  "running",
  "stopped",
  "starting",
  "stopping",
  "restarting",
  "crashed",
  "update",
  "warning",
  "info",
];

describe("StatusIndicator", () => {
  it.each(STATES)("%s: visible text plus a decorative shape, never colour alone", (state) => {
    render(<StatusIndicator state={state} />);
    const el = container.querySelector(`[data-status=${state}]`);
    expect(el).not.toBeNull();
    expect(el?.textContent?.trim().length).toBeGreaterThan(0);
    const svg = el?.querySelector("svg");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
    expect(svg?.getAttribute("data-status-glyph")).toBe(state);
  });

  it("uses distinct shapes for the core states: filled circle, hollow square, spinner, triangle, arrow", () => {
    const tokens = (state: ServerState) => {
      render(<StatusIndicator state={state} />);
      return (container.querySelector("svg")?.getAttribute("class") ?? "").split(/\s+/);
    };
    const running = tokens("running");
    expect(running).toContain("lucide-circle");
    expect(running).toContain("fill-current");
    const stopped = tokens("stopped");
    expect(stopped).toContain("lucide-square");
    expect(stopped).not.toContain("fill-current");
    expect(tokens("starting")).toContain("lucide-loader-circle");
    const crashed = tokens("crashed");
    expect(crashed).toContain("lucide-triangle-exclamation-point");
    expect(crashed).toContain("fill-current");
    expect(tokens("update")).toContain("lucide-circle-arrow-up");
  });

  it("spins only when motion is allowed (prefers-reduced-motion stops it)", () => {
    for (const state of ["starting", "stopping", "restarting"] as const) {
      render(<StatusIndicator state={state} />);
      const cls = container.querySelector("svg")?.getAttribute("class") ?? "";
      expect(cls).toContain("motion-safe:animate-spin");
      expect(cls).not.toMatch(/(^|\s)animate-spin/);
    }
  });

  it("shows the restart countdown", () => {
    render(<StatusIndicator state="restarting" countdownSeconds={30} />);
    expect(container.textContent).toBe("Restarting in 30s");
  });

  it("a custom label replaces the default text", () => {
    render(<StatusIndicator state="stopped" label="Not running" />);
    expect(container.textContent).toBe("Not running");
  });
});

describe("StatusBadge (old text/variant API)", () => {
  it("maps variants onto the status language and keeps the text", () => {
    render(<StatusBadge text="Running" variant="ok" />);
    expect(container.querySelector("[data-status=running]")?.textContent).toBe("Running");
    render(<StatusBadge text="Stopped" />);
    expect(container.querySelector("[data-status=stopped]")?.textContent).toBe("Stopped");
    render(<StatusBadge text="Not Installed" variant="warning" />);
    const warn = container.querySelector("[data-status=warning]");
    expect(warn?.textContent).toBe("Not Installed");
    // A warning is static: no spinner.
    expect(warn?.querySelector("svg")?.getAttribute("class")).not.toContain("animate-spin");
  });

  it("an explicit state wins over the variant", () => {
    render(<StatusBadge text="Stopping" variant="ok" state="stopping" />);
    expect(container.querySelector("[data-status=stopping]")?.textContent).toBe("Stopping");
  });
});
