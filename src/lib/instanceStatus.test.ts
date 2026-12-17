import { describe, expect, it } from "vitest";
import type { ServerStatus } from "@/api/types";
import {
  formatCountdown,
  instanceStatusFromServerStatus,
  statusText,
  withPendingStart,
} from "./instanceStatus";

function status(over: Partial<ServerStatus> = {}): ServerStatus {
  return {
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
    ...over,
  };
}

const row = (name: string, stopping = false) => ({
  name,
  game_port: 5520,
  uptime_seconds: 10,
  ram_mb: 1,
  cpu_percent: 1,
  stopping,
});

describe("instanceStatusFromServerStatus", () => {
  it("is stopped with no data", () => {
    expect(instanceStatusFromServerStatus(undefined, "A")).toEqual({ state: "stopped" });
  });

  it("reads each instance from running_instances, not the global running flag", () => {
    const s = status({ running: true, running_instances: [row("A"), row("B", true)] });
    expect(instanceStatusFromServerStatus(s, "A").state).toBe("running");
    expect(instanceStatusFromServerStatus(s, "B").state).toBe("stopping");
    expect(instanceStatusFromServerStatus(s, "C").state).toBe("stopped");
  });

  it("shows a server an old backend is still stopping as stopping", () => {
    const s = status({ stopping_elsewhere: ["A"] });
    expect(instanceStatusFromServerStatus(s, "A").state).toBe("stopping");
  });

  it("shows a pending crash restart with its countdown", () => {
    const s = status({
      auto_restart: {
        A: { restart_pending: true, restart_in_seconds: 30 } as { restart_pending: boolean },
      },
    });
    expect(instanceStatusFromServerStatus(s, "A")).toEqual({
      state: "restarting",
      countdownSeconds: 30,
    });
  });

  it("shows a crash with no restart pending as crashed", () => {
    const s = status({
      auto_restart: {
        A: { restart_pending: false, crashed: true } as { restart_pending: boolean },
      },
    });
    expect(instanceStatusFromServerStatus(s, "A").state).toBe("crashed");
  });

  it("running wins over stale crash info", () => {
    const s = status({
      running_instances: [row("A")],
      auto_restart: {
        A: { restart_pending: false, crashed: true } as { restart_pending: boolean },
      },
    });
    expect(instanceStatusFromServerStatus(s, "A").state).toBe("running");
  });

  it("shows starting only for the instance the backend names", () => {
    const s = status({ running: true, running_instance: "A", running_instances: [] });
    expect(instanceStatusFromServerStatus(s, "A").state).toBe("starting");
    expect(instanceStatusFromServerStatus(s, "B").state).toBe("stopped");
  });
});

describe("statusText", () => {
  it("labels every state, with a countdown for restarting", () => {
    expect(statusText("running")).toBe("Running");
    expect(statusText("stopped")).toBe("Stopped");
    expect(statusText("restarting")).toBe("Restarting");
    expect(statusText("restarting", 30)).toBe("Restarting in 30s");
    expect(statusText("restarting", 75)).toBe("Restarting in 1m 15s");
    expect(statusText("update")).toBe("Update available");
  });

  it("formats countdowns", () => {
    expect(formatCountdown(0)).toBe("0s");
    expect(formatCountdown(59.4)).toBe("59s");
    expect(formatCountdown(60)).toBe("1m 00s");
    expect(formatCountdown(-3)).toBe("0s");
  });
});

describe("withPendingStart", () => {
  it("reads a stopped instance as starting while a start is pending", () => {
    const stopped = instanceStatusFromServerStatus(status(), "A");
    expect(withPendingStart(stopped, true).state).toBe("starting");
    expect(withPendingStart(stopped, false).state).toBe("stopped");
  });

  it("reads a crashed instance as starting while it is started again", () => {
    const crashed = instanceStatusFromServerStatus(
      status({ auto_restart: { A: { crashed: true } } as never }),
      "A",
    );
    expect(crashed.state).toBe("crashed");
    expect(withPendingStart(crashed, true).state).toBe("starting");
    expect(withPendingStart(crashed, false).state).toBe("crashed");
  });

  it("does not override a crash restart that is waiting", () => {
    expect(withPendingStart({ state: "restarting", countdownSeconds: 5 }, true).state).toBe(
      "restarting",
    );
  });

  it("lets anything the status already knows win", () => {
    const running = instanceStatusFromServerStatus(
      status({
        running: true,
        running_instance: "A",
        running_instances: [
          { name: "A", game_port: 5520, uptime_seconds: 1, ram_mb: 1, cpu_percent: 0 },
        ],
      }),
      "A",
    );
    expect(withPendingStart(running, true).state).toBe("running");
    expect(withPendingStart({ state: "stopping" }, true).state).toBe("stopping");
  });
});
