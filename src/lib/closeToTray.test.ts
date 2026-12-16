import { describe, expect, it } from "vitest";
import { decideCloseAction, shouldShowTrayHint } from "./closeToTray";

describe("decideCloseAction", () => {
  it("hides to the tray when the setting is on and a tray is confirmed", () => {
    expect(decideCloseAction({ closeToTray: true, trayAvailable: true })).toBe("hide");
  });

  it("never hides without a tray: minimizes instead", () => {
    expect(decideCloseAction({ closeToTray: true, trayAvailable: false })).toBe("minimize");
    expect(decideCloseAction({ closeToTray: undefined, trayAvailable: false })).toBe("minimize");
  });

  it("runs the normal exit flow when the setting is off, tray or not", () => {
    expect(decideCloseAction({ closeToTray: false, trayAvailable: true })).toBe("exit");
    expect(decideCloseAction({ closeToTray: false, trayAvailable: false })).toBe("exit");
  });

  it("treats settings that haven't loaded yet as the default (on)", () => {
    expect(decideCloseAction({ closeToTray: undefined, trayAvailable: true })).toBe("hide");
  });
});

describe("shouldShowTrayHint", () => {
  it("shows once, the first time the window really hid", () => {
    expect(shouldShowTrayHint(true, false, false)).toBe(true);
    expect(shouldShowTrayHint(true, false, true)).toBe(false);
    expect(shouldShowTrayHint(true, true, false)).toBe(false);
  });

  it("not when the window was only minimized or settings are unknown", () => {
    expect(shouldShowTrayHint(false, false, false)).toBe(false);
    expect(shouldShowTrayHint(true, undefined, false)).toBe(false);
  });
});
