import { describe, expect, it, vi } from "vitest";
import { decideCloseAction, runCloseRequest, shouldShowTrayHint } from "./closeToTray";

describe("decideCloseAction", () => {
  it("hides to the tray when the setting is on and a tray is confirmed", () => {
    expect(decideCloseAction({ closeToTray: true, trayAvailable: true })).toBe("hide");
  });

  it("runs the normal exit flow without a tray, even with the setting on", () => {
    expect(decideCloseAction({ closeToTray: true, trayAvailable: false })).toBe("exit");
    expect(decideCloseAction({ closeToTray: undefined, trayAvailable: false })).toBe("exit");
  });

  it("runs the normal exit flow when the setting is off, tray or not", () => {
    expect(decideCloseAction({ closeToTray: false, trayAvailable: true })).toBe("exit");
    expect(decideCloseAction({ closeToTray: false, trayAvailable: false })).toBe("exit");
  });

  it("treats settings that haven't loaded yet as the default (on)", () => {
    expect(decideCloseAction({ closeToTray: undefined, trayAvailable: true })).toBe("hide");
  });
});

function deps(over: { closeToTray: boolean | undefined; tray: boolean; hides?: boolean }) {
  const d = {
    closeToTray: over.closeToTray,
    trayAvailable: vi.fn(async () => over.tray),
    hideToTray: vi.fn(async () => over.hides ?? true),
    exit: vi.fn(async () => {}),
  };
  return d;
}

describe("runCloseRequest", () => {
  it("hides and does not exit when the setting is on and a tray is confirmed", async () => {
    const d = deps({ closeToTray: true, tray: true });
    await expect(runCloseRequest(d)).resolves.toBe("hidden");
    expect(d.hideToTray).toHaveBeenCalledOnce();
    expect(d.exit).not.toHaveBeenCalled();
  });

  it("without a tray, runs the exit flow and never asks the shell to hide", async () => {
    for (const closeToTray of [true, undefined]) {
      const d = deps({ closeToTray, tray: false });
      await expect(runCloseRequest(d)).resolves.toBe("exit");
      expect(d.hideToTray).not.toHaveBeenCalled();
      expect(d.exit).toHaveBeenCalledOnce();
    }
  });

  it("with the setting off, runs the exit flow without asking about the tray", async () => {
    const d = deps({ closeToTray: false, tray: true });
    await expect(runCloseRequest(d)).resolves.toBe("exit");
    expect(d.trayAvailable).not.toHaveBeenCalled();
    expect(d.hideToTray).not.toHaveBeenCalled();
    expect(d.exit).toHaveBeenCalledOnce();
  });

  it("falls back to the exit flow when the hide fails (tray gone since the check)", async () => {
    const d = deps({ closeToTray: true, tray: true, hides: false });
    await expect(runCloseRequest(d)).resolves.toBe("exit");
    expect(d.hideToTray).toHaveBeenCalledOnce();
    expect(d.exit).toHaveBeenCalledOnce();
  });
});

describe("shouldShowTrayHint", () => {
  it("shows once, the first time the window really hid", () => {
    expect(shouldShowTrayHint(true, false, false)).toBe(true);
    expect(shouldShowTrayHint(true, false, true)).toBe(false);
    expect(shouldShowTrayHint(true, true, false)).toBe(false);
  });

  it("not when the window did not hide or settings are unknown", () => {
    expect(shouldShowTrayHint(false, false, false)).toBe(false);
    expect(shouldShowTrayHint(true, undefined, false)).toBe(false);
  });
});
