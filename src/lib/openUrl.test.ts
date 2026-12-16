import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const openUrl = vi.fn();
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

import { installExternalLinkHandler, openExternalUrl } from "./openUrl";

function setTauri(on: boolean) {
  if (on) vi.stubGlobal("__TAURI_INTERNALS__", {});
  else delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
}

describe("openExternalUrl", () => {
  it("ignores an empty URL", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await openExternalUrl("");
    expect(open).not.toHaveBeenCalled();
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("falls back to window.open outside Tauri", async () => {
    setTauri(false);
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await openExternalUrl("https://example.com/");
    expect(open).toHaveBeenCalledWith("https://example.com/", "_blank", "noopener");
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("uses the opener plugin inside Tauri", async () => {
    setTauri(true);
    await openExternalUrl("https://example.com/");
    expect(openUrl).toHaveBeenCalledWith("https://example.com/");
  });

  it("swallows opener errors", async () => {
    setTauri(true);
    openUrl.mockRejectedValueOnce(new Error("scope denied"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(openExternalUrl("https://example.com/")).resolves.toBeUndefined();
  });
});

describe("installExternalLinkHandler", () => {
  let anchor: HTMLAnchorElement;

  beforeAll(() => {
    setTauri(true);
    installExternalLinkHandler();
  });

  beforeEach(() => {
    setTauri(true);
    anchor = document.createElement("a");
    anchor.target = "_blank";
    document.body.appendChild(anchor);
  });

  afterEach(() => {
    anchor.remove();
  });

  // Dispatches a click and reports whether the handler cancelled it. A second capture
  // listener (it runs after the handler's) cancels every click so jsdom doesn't try to
  // navigate and log "Not implemented".
  async function click(href: string, init: MouseEventInit = {}) {
    anchor.href = href;
    const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
    let handled = false;
    const probe = (e: Event) => {
      handled = e.defaultPrevented;
      e.preventDefault();
    };
    window.addEventListener("click", probe, true);
    anchor.dispatchEvent(event);
    window.removeEventListener("click", probe, true);
    return { defaultPrevented: handled };
  }

  it("opens https links through the plugin and cancels the default action", async () => {
    const event = await click("https://example.com/a");
    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledWith("https://example.com/a"));
    expect(openUrl).toHaveBeenCalledTimes(1);
  });

  it("opens http links", async () => {
    await click("http://example.com/");
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledWith("http://example.com/"));
  });

  it.each([
    "file:///C:/Windows/System32/calc.exe",
    "javascript:alert(1)",
    "mailto:someone@example.com",
    "ms-settings:network",
  ])("does not handle %s", async (href) => {
    const event = await click(href);
    expect(event.defaultPrevented).toBe(false);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("ignores links that do not open a new window", async () => {
    anchor.target = "";
    const event = await click("https://example.com/");
    expect(event.defaultPrevented).toBe(false);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("ignores non-primary mouse buttons", async () => {
    await click("https://example.com/", { button: 1 });
    expect(openUrl).not.toHaveBeenCalled();
  });
});
