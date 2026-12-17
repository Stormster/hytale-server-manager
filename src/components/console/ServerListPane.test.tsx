import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerStatus } from "@/api/types";
import { resetPendingStarts, setStartPending } from "@/lib/pendingStart";
import { ServerListPane } from "./ServerListPane";

let status: ServerStatus;

vi.mock("@/api/hooks/useInstances", () => ({
  useInstances: () => ({
    data: [{ name: "A", installed: true, version: "1.0.0", patchline: "release" }],
  }),
  useSetActiveInstance: () => ({ mutate: () => {} }),
}));
vi.mock("@/api/hooks/useMetrics", () => ({ useSparklines: () => ({ data: undefined }) }));
vi.mock("@/api/hooks/useServer", () => ({ useServerStatus: () => ({ data: status }) }));
vi.mock("@/api/hooks/useSettings", () => ({
  useSettings: () => ({ data: { active_instance: "A" } }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE: ServerStatus = {
  installed: true,
  running: false,
  running_instance: null,
  running_instances: [],
  uptime_seconds: null,
  last_exit_time: null,
  last_exit_code: null,
  ram_mb: null,
  cpu_percent: null,
  players: null,
  update_in_progress: null,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  resetPendingStarts();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  resetPendingStarts();
});

const render = () => act(() => root.render(<ServerListPane />));

describe("ServerListPane status after a crash", () => {
  const crashed: Partial<ServerStatus> = {
    last_exits: { A: { exit_time: "2026-01-01T00:00:00Z", exit_code: 1 } },
  };

  it("shows Crashed until a start is pending", () => {
    status = { ...BASE, ...crashed };
    render();
    expect(container.textContent).toContain("Crashed");
  });

  it("shows Starting, not Crashed, while a start is pending", () => {
    status = { ...BASE, ...crashed };
    setStartPending("A");
    render();
    expect(container.textContent).toContain("Starting");
    expect(container.textContent).not.toContain("Crashed");
  });

  it("does not override a running server", () => {
    status = {
      ...BASE,
      running_instances: [
        { name: "A", game_port: 5520, uptime_seconds: 1, ram_mb: 1, cpu_percent: 0 },
      ],
    };
    setStartPending("A");
    render();
    expect(container.textContent).toContain("Running");
  });
});
