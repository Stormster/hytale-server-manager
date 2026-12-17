import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseSaveWindow,
  SaveWindowField,
  saveWindowText,
  storedSaveWindow,
} from "./SaveWindowField";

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

/** Mimics the editor: holds the text and passes the parsed value to onSave. */
function Harness({
  initial,
  saved,
  onSave,
}: {
  initial: string;
  saved?: number | null;
  onSave: (s: number | null) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <div>
      <SaveWindowField
        value={value}
        onChange={setValue}
        savedSeconds={saved === undefined ? (initial === "" ? null : Number(initial)) : saved}
      />
      <button
        type="button"
        id="save"
        onClick={() => {
          const p = parseSaveWindow(value);
          if (p.ok) onSave(p.seconds);
        }}
      >
        save
      </button>
    </div>
  );
}

const input = () => container.querySelector<HTMLInputElement>("#save-window");
const click = (el: Element | null) =>
  act(() => el?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
const reset = () =>
  Array.from(container.querySelectorAll("button")).find(
    (b) => b.textContent === "Reset to default",
  );

function type(el: HTMLInputElement, text: string) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("SaveWindowField", () => {
  it("renders the current value and the help text", () => {
    act(() => root.render(<Harness initial="120" onSave={() => {}} />));
    expect(input()?.value).toBe("120");
    expect(container.textContent).toContain(
      "How long the server gets to save the world when you stop it, before it is forced to close. Default 90 s.",
    );
    expect(container.querySelector("[data-testid=save-window-effective]")?.textContent).toBe(
      "Current: 120 s",
    );
  });

  it("keeps showing the saved value while an unsaved one is typed", () => {
    act(() => root.render(<Harness initial="120" onSave={() => {}} />));
    const el = input();
    if (!el) throw new Error("no input");
    type(el, "200");
    expect(container.querySelector("[data-testid=save-window-effective]")?.textContent).toBe(
      "Current: 120 s",
    );
  });

  it("shows the default as the effective value when unset", () => {
    act(() => root.render(<Harness initial="" onSave={() => {}} />));
    expect(container.querySelector("[data-testid=save-window-effective]")?.textContent).toBe(
      "Current: 90 s (default)",
    );
    expect(reset()?.disabled).toBe(true);
  });

  it("saves the typed value", () => {
    const onSave = vi.fn();
    act(() => root.render(<Harness initial="" onSave={onSave} />));
    const el = input();
    if (!el) throw new Error("no input");
    type(el, "200");
    click(container.querySelector("#save"));
    expect(onSave).toHaveBeenCalledWith(200);
  });

  it("reset to default clears the value and saves null", () => {
    const onSave = vi.fn();
    act(() => root.render(<Harness initial="300" onSave={onSave} />));
    click(reset() ?? null);
    expect(input()?.value).toBe("");
    click(container.querySelector("#save"));
    expect(onSave).toHaveBeenCalledWith(null);
  });

  it("keeps half-typed text visible and flags it instead of resetting to the default", () => {
    const onSave = vi.fn();
    act(() => root.render(<Harness initial="120" onSave={onSave} />));
    const el = input();
    if (!el) throw new Error("no input");
    type(el, "1e");
    expect(input()?.value).toBe("1e");
    expect(container.querySelector("[role=alert]")).not.toBeNull();
    click(container.querySelector("#save"));
    expect(onSave).not.toHaveBeenCalled();
  });

  it("flags out-of-range input and does not save it", () => {
    const onSave = vi.fn();
    act(() => root.render(<Harness initial="" onSave={onSave} />));
    const el = input();
    if (!el) throw new Error("no input");
    type(el, "5");
    expect(container.querySelector("[role=alert]")?.textContent).toContain("10 to 600");
    click(container.querySelector("#save"));
    expect(onSave).not.toHaveBeenCalled();
  });
});

describe("parseSaveWindow", () => {
  it("accepts the range edges and empty, rejects the rest", () => {
    expect(parseSaveWindow("")).toEqual({ ok: true, seconds: null });
    expect(parseSaveWindow("10")).toEqual({ ok: true, seconds: 10 });
    expect(parseSaveWindow("600")).toEqual({ ok: true, seconds: 600 });
    expect(parseSaveWindow(" 90 ")).toEqual({ ok: true, seconds: 90 });
    for (const bad of ["9", "601", "1.5", "abc", "-1", "1e2", "1e", "0x14", "+90"])
      expect(parseSaveWindow(bad).ok).toBe(false);
  });
});

describe("stored values", () => {
  it("clamps and rounds old or hand-edited values so they never block a save", () => {
    expect(storedSaveWindow(null)).toBe(null);
    expect(storedSaveWindow(Number.NaN)).toBe(null);
    expect(storedSaveWindow(900)).toBe(600);
    expect(storedSaveWindow(3)).toBe(10);
    expect(saveWindowText(90.5)).toBe("91");
    expect(saveWindowText(undefined)).toBe("");
    expect(parseSaveWindow(saveWindowText(90.5)).ok).toBe(true);
  });
});
