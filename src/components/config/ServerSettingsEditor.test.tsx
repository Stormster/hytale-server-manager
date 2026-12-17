import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mutate = vi.fn();

vi.mock("@/api/hooks/useSettings", () => ({
  useSettings: () => ({
    data: {
      active_instance: "Alpha",
      instance_server_settings: { Alpha: { stop_timeout_seconds: 120 } },
    },
  }),
  useUpdateSettings: () => ({ mutate, isPending: false }),
}));
vi.mock("@/api/hooks/useAutoRestart", () => ({
  useSetAutoRestart: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/api/client", () => ({ api: vi.fn().mockResolvedValue({}) }));

import { TooltipProvider } from "@/components/ui/tooltip";
import { ServerSettingsEditor, type ServerSettingsEditorRef } from "./ServerSettingsEditor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const ref = createRef<ServerSettingsEditorRef>();

beforeEach(() => {
  mutate.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <TooltipProvider>
        <ServerSettingsEditor ref={ref} noFooter />
      </TooltipProvider>,
    ),
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const input = () => container.querySelector<HTMLInputElement>("#save-window") as HTMLInputElement;

function type(text: string) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input(), text);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const savedWindow = () =>
  mutate.mock.calls[mutate.mock.calls.length - 1]?.[0].instance_server_settings
    .stop_timeout_seconds;

describe("ServerSettingsEditor save window", () => {
  it("loads the saved value", () => {
    expect(input().value).toBe("120");
  });

  it("sends the typed value on save", () => {
    type("200");
    act(() => ref.current?.save());
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0][0].instance_name).toBe("Alpha");
    expect(savedWindow()).toBe(200);
  });

  it("sends null after Reset to default", () => {
    const reset = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Reset to default",
    );
    act(() => reset?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    act(() => ref.current?.save());
    expect(savedWindow()).toBeNull();
  });

  it("does not save an out-of-range value", () => {
    type("5");
    act(() => ref.current?.save());
    expect(mutate).not.toHaveBeenCalled();
  });
});
