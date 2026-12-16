import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary, formatErrorDetails } from "./ErrorBoundary";

// React only checks act() usage when this flag is set.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  // React logs caught render errors; keep the test output readable.
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const control = { shouldThrow: true };

function Boom({ label = "view" }: { label?: string }) {
  if (control.shouldThrow) throw new Error(`${label} exploded`);
  return <p data-testid="ok">{label} is fine</p>;
}

function render(ui: React.ReactNode) {
  act(() => root.render(ui));
}

function button(name: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes(name),
  );
  if (!found) throw new Error(`no button "${name}"`);
  return found;
}

describe("ErrorBoundary", () => {
  beforeEach(() => {
    control.shouldThrow = true;
  });

  it("renders children when nothing throws", () => {
    control.shouldThrow = false;
    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );
    expect(container.querySelector("[data-testid=ok]")?.textContent).toBe("view is fine");
    expect(container.querySelector("[role=alert]")).toBeNull();
  });

  it("shows a calm panel with the message instead of blanking", () => {
    render(
      <ErrorBoundary scope="view" name="Dashboard">
        <Boom label="dashboard" />
      </ErrorBoundary>,
    );
    const alert = container.querySelector("[role=alert]");
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain("The Dashboard page ran into a problem");
    expect(alert?.textContent).toContain("dashboard exploded");
    expect(button("Reload view")).toBeTruthy();
    expect(button("Copy details")).toBeTruthy();
  });

  it("keeps siblings outside the view boundary rendered (sidebar survives a view crash)", () => {
    render(
      <div>
        <nav data-testid="sidebar">Sidebar</nav>
        <ErrorBoundary scope="view">
          <Boom />
        </ErrorBoundary>
      </div>,
    );
    expect(container.querySelector("[data-testid=sidebar]")?.textContent).toBe("Sidebar");
    expect(container.querySelector("[data-error-boundary=view]")).not.toBeNull();
  });

  it("an inner view boundary catches before the root boundary", () => {
    render(
      <ErrorBoundary scope="app">
        <header data-testid="shell">Shell</header>
        <ErrorBoundary scope="view">
          <Boom />
        </ErrorBoundary>
      </ErrorBoundary>,
    );
    expect(container.querySelector("[data-error-boundary=view]")).not.toBeNull();
    expect(container.querySelector("[data-error-boundary=app]")).toBeNull();
    expect(container.querySelector("[data-testid=shell]")).not.toBeNull();
  });

  it("Reload view resets the boundary and renders the children again", () => {
    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );
    expect(container.querySelector("[role=alert]")).not.toBeNull();
    control.shouldThrow = false;
    act(() => button("Reload view").click());
    expect(container.querySelector("[role=alert]")).toBeNull();
    expect(container.querySelector("[data-testid=ok]")).not.toBeNull();
  });

  it("a new key (navigating to another view) clears the error", () => {
    render(
      <ErrorBoundary key="config">
        <Boom />
      </ErrorBoundary>,
    );
    expect(container.querySelector("[role=alert]")).not.toBeNull();
    control.shouldThrow = false;
    render(
      <ErrorBoundary key="dashboard">
        <Boom />
      </ErrorBoundary>,
    );
    expect(container.querySelector("[role=alert]")).toBeNull();
  });

  it("resets when a reset key changes (switching server) without remounting healthy children", () => {
    let mounts = 0;
    function Counted() {
      useEffect(() => {
        mounts++;
      }, []);
      return <Boom />;
    }
    control.shouldThrow = false;
    render(
      <ErrorBoundary resetKeys={["A"]}>
        <Counted />
      </ErrorBoundary>,
    );
    const healthyMounts = mounts;
    render(
      <ErrorBoundary resetKeys={["B"]}>
        <Counted />
      </ErrorBoundary>,
    );
    // A healthy child just re-renders; the boundary doesn't remount it.
    expect(container.querySelector("[data-testid=ok]")).not.toBeNull();
    expect(healthyMounts).toBe(1);
    expect(mounts).toBe(healthyMounts);

    control.shouldThrow = true;
    render(
      <ErrorBoundary resetKeys={["B", 1]}>
        <Counted />
      </ErrorBoundary>,
    );
    expect(container.querySelector("[role=alert]")).not.toBeNull();
    // Same keys: the panel stays.
    render(
      <ErrorBoundary resetKeys={["B", 1]}>
        <Counted />
      </ErrorBoundary>,
    );
    expect(container.querySelector("[role=alert]")).not.toBeNull();
    control.shouldThrow = false;
    render(
      <ErrorBoundary resetKeys={["C", 1]}>
        <Counted />
      </ErrorBoundary>,
    );
    expect(container.querySelector("[role=alert]")).toBeNull();
    expect(container.querySelector("[data-testid=ok]")).not.toBeNull();
  });

  it("calls onError once with the error", () => {
    const onError = vi.fn();
    render(
      <ErrorBoundary onError={onError}>
        <Boom />
      </ErrorBoundary>,
    );
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0][0] as Error).message).toBe("view exploded");
  });

  it("Copy details writes the message and stacks to the clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    render(
      <ErrorBoundary name="Backups">
        <Boom />
      </ErrorBoundary>,
    );
    await act(async () => {
      button("Copy details").click();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const text = writeText.mock.calls[0][0] as string;
    expect(text).toContain("error in Backups");
    expect(text).toContain("Error: view exploded");
    expect(text).toContain("Component stack:");
    expect(container.textContent).toContain("Copied");
  });

  it("Copy details falls back when the clipboard API rejects", async () => {
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true });
    const textareasBefore = document.querySelectorAll("textarea").length;
    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );
    await act(async () => {
      button("Copy details").click();
    });
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(container.textContent).toContain("Copied");
    expect(document.querySelectorAll("textarea").length).toBe(textareasBefore);
  });

  it("Copy details says so when every copy method fails, and leaves no textarea behind", async () => {
    vi.stubGlobal("navigator", { ...navigator, clipboard: undefined });
    Object.defineProperty(document, "execCommand", {
      value: () => {
        throw new Error("not allowed");
      },
      configurable: true,
    });
    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );
    await act(async () => {
      button("Copy details").click();
    });
    expect(container.textContent).toContain("Couldn't copy");
    expect(document.querySelectorAll("textarea").length).toBe(0);
  });

  it("wraps non-Error throws", () => {
    function ThrowString(): React.ReactNode {
      throw "plain string";
    }
    render(
      <ErrorBoundary>
        <ThrowString />
      </ErrorBoundary>,
    );
    expect(container.querySelector("[role=alert]")?.textContent).toContain("plain string");
  });
});

describe("formatErrorDetails", () => {
  it("includes name, message and stacks", () => {
    const err = new Error("bad");
    err.stack = "Error: bad\n    at x";
    const text = formatErrorDetails(err, "\n    in Foo", "Mods");
    expect(text).toBe(
      [
        "Hytale Server Manager error in Mods",
        "Error: bad",
        "",
        "Stack:",
        "Error: bad\n    at x",
        "",
        "Component stack:",
        "in Foo",
      ].join("\n"),
    );
  });
});
