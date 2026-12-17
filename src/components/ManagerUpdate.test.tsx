import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  managerUpdate: {
    update_available: true,
    latest_version: "4.0.2",
    download_url: "https://gh/rel",
  } as { update_available: boolean; latest_version: string; download_url: string } | undefined,
  checkForAppUpdate: vi.fn(),
  tauri: true,
}));

vi.mock("@/api/hooks/useInfo", () => ({
  useManagerUpdate: () => ({ data: h.managerUpdate }),
  useAppInfo: () => ({ data: { manager_version: "4.0.1", github_repo: "o/r" } }),
}));
vi.mock("@/components/AppLifecycleProvider", () => ({
  useAppLifecycle: () => ({ requestUpdate: vi.fn() }),
}));
vi.mock("@/lib/appUpdater", async (orig) => ({
  ...(await orig<typeof import("@/lib/appUpdater")>()),
  isTauri: () => h.tauri,
  checkForAppUpdate: h.checkForAppUpdate,
}));

import { AppUpdateProvider } from "@/components/AppUpdateProvider";
import { ManagerUpdateBanner } from "@/components/dashboard/ManagerUpdateBanner";
import { ManagerUpdateItem } from "@/components/ManagerUpdateItem";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const found = {
  version: "4.0.2",
  current_version: "4.0.1",
  notes: "### New\n- **Bold** thing",
  installer: "nsis",
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  h.tauri = true;
  h.managerUpdate = {
    update_available: true,
    latest_version: "4.0.2",
    download_url: "https://gh/rel",
  };
  h.checkForAppUpdate.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function mount(ui: React.ReactNode) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <AppUpdateProvider>{ui}</AppUpdateProvider>
      </QueryClientProvider>,
    );
  });
}

const buttons = () => [...container.querySelectorAll("button")];
const button = (label: string) => buttons().find((b) => b.textContent?.includes(label));
const links = () => [...container.querySelectorAll("a")].map((a) => a.textContent?.trim());

describe("manager update fallback (Updates view)", () => {
  it("auto-checks once on desktop and swaps to Update now with formatted notes", async () => {
    h.checkForAppUpdate.mockResolvedValue(found);
    await mount(<ManagerUpdateItem />);
    expect(h.checkForAppUpdate).toHaveBeenCalledTimes(1);
    expect(button("Update now")).toBeTruthy();
    expect(links()).not.toContain("Download manager update");
    expect(container.querySelector("h4")?.textContent).toBe("New");
    expect(container.querySelector("li strong")?.textContent).toBe("Bold");
  });

  it("shows Check for updates (no GitHub download link) and calls checkNow", async () => {
    h.checkForAppUpdate.mockResolvedValue(null);
    await mount(<ManagerUpdateItem />);
    expect(h.checkForAppUpdate).toHaveBeenCalledTimes(1); // the automatic one
    expect(links()).not.toContain("Download manager update");
    expect(buttons().filter((b) => b.textContent?.includes("Check for updates"))).toHaveLength(1);
    // The automatic check found nothing, so the last-resort link is offered.
    expect(links()).toContain("Open the releases page");
    await act(async () => button("Check for updates")?.click());
    expect(h.checkForAppUpdate).toHaveBeenCalledTimes(2);
  });

  it("does not repeat the automatic check for the same version, even after re-renders", async () => {
    h.checkForAppUpdate.mockResolvedValue(null);
    await mount(<ManagerUpdateItem />);
    await mount(<ManagerUpdateItem />);
    await act(async () => {});
    expect(h.checkForAppUpdate).toHaveBeenCalledTimes(1);
  });

  it("checks again when the backend reports a different newer version", async () => {
    h.checkForAppUpdate.mockResolvedValue(null);
    await mount(<ManagerUpdateItem />);
    expect(h.checkForAppUpdate).toHaveBeenCalledTimes(1);
    h.managerUpdate = { update_available: true, latest_version: "4.0.3", download_url: "" };
    await mount(<ManagerUpdateItem />);
    await act(async () => {});
    expect(h.checkForAppUpdate).toHaveBeenCalledTimes(2);
  });

  it("auto-checks again when the backend reports a newer version than the updater knows", async () => {
    h.managerUpdate = { update_available: false, latest_version: "4.0.1", download_url: "" };
    h.checkForAppUpdate.mockResolvedValue({ ...found, version: "4.0.1" });
    await mount(<ManagerUpdateItem />);
    await act(async () => button("Check for updates")?.click());
    expect(h.checkForAppUpdate).toHaveBeenCalledTimes(1);
    // The updater knows 4.0.1; the backend now reports the same version: nothing to do.
    h.managerUpdate = { update_available: true, latest_version: "4.0.1", download_url: "" };
    await mount(<ManagerUpdateItem />);
    expect(h.checkForAppUpdate).toHaveBeenCalledTimes(1);
    // A newer reported version triggers one more check, only once.
    h.checkForAppUpdate.mockResolvedValue({ ...found, version: "4.0.10" });
    h.managerUpdate = { update_available: true, latest_version: "4.0.10", download_url: "" };
    await mount(<ManagerUpdateItem />);
    await mount(<ManagerUpdateItem />);
    expect(h.checkForAppUpdate).toHaveBeenCalledTimes(2);
  });

  it("does not loop when latest.json lags behind the backend", async () => {
    h.managerUpdate = { update_available: true, latest_version: "4.0.2", download_url: "" };
    h.checkForAppUpdate.mockResolvedValue({ ...found, version: "4.0.1" });
    await mount(<ManagerUpdateItem />);
    for (let i = 0; i < 4; i++) {
      await mount(<ManagerUpdateItem />);
      await act(async () => {});
    }
    expect(h.checkForAppUpdate).toHaveBeenCalledTimes(1);
  });

  it("keeps the GitHub link and never checks in the browser build", async () => {
    h.tauri = false;
    await mount(<ManagerUpdateItem />);
    expect(h.checkForAppUpdate).not.toHaveBeenCalled();
    expect(links()).toContain("Download manager update");
    expect(button("Check for updates")).toBeUndefined();
  });

  it("does not check when the backend reports no newer version", async () => {
    h.managerUpdate = { update_available: false, latest_version: "4.0.1", download_url: "" };
    await mount(<ManagerUpdateItem />);
    expect(h.checkForAppUpdate).not.toHaveBeenCalled();
  });
});

describe("Update now while a check runs", () => {
  async function checkingWithUpdate(ui: React.ReactNode) {
    h.checkForAppUpdate.mockResolvedValueOnce(found);
    await mount(ui);
    expect(button("Update now")?.disabled).toBe(false);
    // A second check that never finishes keeps `checking` true.
    h.checkForAppUpdate.mockReturnValueOnce(new Promise(() => {}));
    return act(async () => {
      button("Check for updates")?.click();
    });
  }

  it("disables Update now on the Updates view", async () => {
    await checkingWithUpdate(<ManagerUpdateItem />);
    expect(button("Update now")?.disabled).toBe(true);
  });

  it("disables Update now on the Dashboard banner", async () => {
    // The banner has no Check button once an update is known; start the check from a sibling.
    h.checkForAppUpdate.mockResolvedValueOnce(found);
    await mount(
      <>
        <ManagerUpdateItem />
        <ManagerUpdateBanner onNavigate={() => {}} />
      </>,
    );
    const banner = () =>
      [...container.querySelectorAll("button")].filter((b) => b.textContent === "Update now");
    expect(banner().every((b) => !b.disabled)).toBe(true);
    h.checkForAppUpdate.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => {
      button("Check for updates")?.click();
    });
    expect(banner()).toHaveLength(2);
    expect(banner().every((b) => b.disabled)).toBe(true);
  });
});

describe("manager update banner (Dashboard)", () => {
  it("desktop: auto-checks and shows Update now", async () => {
    h.checkForAppUpdate.mockResolvedValue(found);
    await mount(<ManagerUpdateBanner onNavigate={() => {}} />);
    expect(h.checkForAppUpdate).toHaveBeenCalledTimes(1);
    expect(button("Update now")).toBeTruthy();
    expect(links()).not.toContain("View release");
  });

  it("desktop: Check for updates button, with the release link only after a check found nothing", async () => {
    h.checkForAppUpdate.mockResolvedValue(null);
    await mount(<ManagerUpdateBanner onNavigate={() => {}} />);
    expect(button("Check for updates")).toBeTruthy();
    expect(links()).toContain("View release");
    await act(async () => button("Check for updates")?.click());
    expect(h.checkForAppUpdate).toHaveBeenCalledTimes(2);
  });

  it("desktop: a failed manual check shows the error and the releases link", async () => {
    h.checkForAppUpdate.mockResolvedValueOnce(null);
    await mount(<ManagerUpdateBanner onNavigate={() => {}} />);
    h.checkForAppUpdate.mockRejectedValueOnce(new Error("offline"));
    await act(async () => button("Check for updates")?.click());
    expect(container.textContent).toContain("Could not check for updates: offline");
    expect(links().filter((l) => l === "Open the releases page")).toHaveLength(1);
    expect(links()).not.toContain("View release");
  });

  it("browser build keeps the View release link only", async () => {
    h.tauri = false;
    await mount(<ManagerUpdateBanner onNavigate={() => {}} />);
    expect(links()).toEqual(["View release"]);
    expect(button("Check for updates")).toBeUndefined();
  });
});
