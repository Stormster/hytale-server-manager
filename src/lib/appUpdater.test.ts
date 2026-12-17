import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  stopAll: vi.fn(),
  statuses: [] as Array<Record<string, unknown>>,
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: h.invoke,
  Channel: class {
    onmessage: unknown;
  },
}));
vi.mock("@/api/client", () => ({
  getBaseUrl: async () => "http://127.0.0.1:1",
  getAuthHeaders: async () => ({}),
}));
vi.mock("@/lib/appLifecycle", () => ({ stopAllServersAndWait: h.stopAll }));

import {
  AppUpdateCancelled,
  AppUpdateError,
  downloadAndInstallAppUpdate,
  isNewerVersion,
  type UpdatePhase,
} from "./appUpdater";

const IDLE_STATUS = { running: false, running_instances: [] };
const BUSY_STATUS = { running: true, running_instances: [{ name: "a" }] };

async function run() {
  const phases: UpdatePhase[] = [];
  const result = downloadAndInstallAppUpdate({
    onPhase: (p) => phases.push(p),
    onProgress: () => {},
  });
  return { phases, result };
}

beforeEach(() => {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  h.invoke.mockReset().mockResolvedValue(undefined);
  h.stopAll.mockReset().mockResolvedValue("stopped");
  h.statuses = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => h.statuses.shift() ?? IDLE_STATUS,
    })),
  );
});
afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.unstubAllGlobals();
});

describe("downloadAndInstallAppUpdate phases", () => {
  it("goes straight from downloading to installing when nothing is running", async () => {
    h.statuses = [IDLE_STATUS];
    const { phases, result } = await run();
    await result;
    expect(phases).toEqual(["downloading", "installing", "restarting"]);
    expect(h.stopAll).not.toHaveBeenCalled();
    expect(h.invoke).toHaveBeenCalledWith("install_app_update");
  });

  it("stops servers first when they are running, then installs once confirmed idle", async () => {
    h.statuses = [BUSY_STATUS, IDLE_STATUS];
    const { phases, result } = await run();
    await result;
    expect(phases).toEqual(["downloading", "stopping", "installing", "restarting"]);
    expect(h.stopAll).toHaveBeenCalledTimes(1);
  });

  it("refuses to install when servers are still running after the stop", async () => {
    h.statuses = [BUSY_STATUS, BUSY_STATUS];
    const { phases, result } = await run();
    await expect(result).rejects.toBeInstanceOf(AppUpdateError);
    expect(phases).toEqual(["downloading", "stopping"]);
    expect(h.invoke).not.toHaveBeenCalledWith("install_app_update");
  });

  it("refuses while a game server update is running, without stopping anything", async () => {
    h.statuses = [{ ...IDLE_STATUS, update_in_progress: "main" }];
    const { phases, result } = await run();
    await expect(result).rejects.toThrow(/update was not installed/);
    expect(phases).toEqual(["downloading"]);
    expect(h.stopAll).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalledWith("install_app_update");
  });

  it("blocks the install when the activity check itself fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 500 })),
    );
    const { phases, result } = await run();
    await expect(result).rejects.toThrow(/Could not confirm/);
    expect(phases).toEqual(["downloading"]);
    expect(h.invoke).not.toHaveBeenCalledWith("install_app_update");
  });

  it("honours Cancel pressed while the server check is running, stopping nothing", async () => {
    const ctrl = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        ctrl.abort();
        return { ok: true, json: async () => BUSY_STATUS };
      }),
    );
    const phases: UpdatePhase[] = [];
    await expect(
      downloadAndInstallAppUpdate({
        onPhase: (p) => phases.push(p),
        onProgress: () => {},
        signal: ctrl.signal,
      }),
    ).rejects.toBeInstanceOf(AppUpdateCancelled);
    expect(phases).toEqual(["downloading"]);
    expect(h.stopAll).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalledWith("install_app_update");
  });

  it("honours Cancel pressed during the check on an idle manager, never installing", async () => {
    const ctrl = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        ctrl.abort();
        return { ok: true, json: async () => IDLE_STATUS };
      }),
    );
    const phases: UpdatePhase[] = [];
    await expect(
      downloadAndInstallAppUpdate({
        onPhase: (p) => phases.push(p),
        onProgress: () => {},
        signal: ctrl.signal,
      }),
    ).rejects.toBeInstanceOf(AppUpdateCancelled);
    expect(phases).toEqual(["downloading"]);
    expect(h.invoke).not.toHaveBeenCalledWith("install_app_update");
  });

  it("blocks the install when the check after stopping servers fails", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        ++calls === 1 ? { ok: true, json: async () => BUSY_STATUS } : { ok: false, status: 503 },
      ),
    );
    const { phases, result } = await run();
    await expect(result).rejects.toThrow(/Could not confirm/);
    expect(phases).toEqual(["downloading", "stopping"]);
    expect(h.stopAll).toHaveBeenCalledTimes(1);
    expect(h.invoke).not.toHaveBeenCalledWith("install_app_update");
  });
});

describe("isNewerVersion", () => {
  it("compares numerically, not as strings", () => {
    expect(isNewerVersion("4.0.10", "4.0.9")).toBe(true);
    expect(isNewerVersion("4.0.9", "4.0.10")).toBe(false);
    expect(isNewerVersion("v4.1", "4.0.9")).toBe(true);
    expect(isNewerVersion("4.0.1", "4.0.1")).toBe(false);
    expect(isNewerVersion("4.0.1", "4.0.1-beta.1")).toBe(false);
  });
});
