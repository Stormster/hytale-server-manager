import { afterEach, describe, expect, it } from "vitest";
import type { ServerStatus } from "@/api/types";
import {
  boostStatusPolling,
  isStatusTransitioning,
  resetStatusPollingBoost,
  STATUS_POLL_BOOST_MS,
  STATUS_POLL_IDLE_MS,
  STATUS_POLL_RUNNING_MS,
  STATUS_POLL_TRANSITION_MS,
  statusPollInterval,
} from "./statusPolling";

const NOW = 1_000_000;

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

const listed = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  game_port: 5520,
  uptime_seconds: 600,
  ram_mb: 2048,
  cpu_percent: 12,
  ...extra,
});

afterEach(() => resetStatusPollingBoost());

describe("statusPollInterval", () => {
  it("polls slowly when nothing runs", () => {
    expect(statusPollInterval(status(), NOW)).toBe(STATUS_POLL_IDLE_MS);
    expect(STATUS_POLL_IDLE_MS).toBeGreaterThanOrEqual(3000);
    expect(STATUS_POLL_IDLE_MS).toBeLessThanOrEqual(5000);
  });

  it("polls slowly with no data yet (first load, or the request failed)", () => {
    expect(statusPollInterval(undefined, NOW)).toBe(STATUS_POLL_IDLE_MS);
    expect(statusPollInterval(null, NOW)).toBe(STATUS_POLL_IDLE_MS);
  });

  it("uses the running cadence while a server runs steadily", () => {
    const s = status({ running: true, running_instance: "A", running_instances: [listed("A")] });
    expect(statusPollInterval(s, NOW)).toBe(STATUS_POLL_RUNNING_MS);
    expect(STATUS_POLL_RUNNING_MS).toBeGreaterThan(STATUS_POLL_TRANSITION_MS);
  });

  it("polls every second while a server is stopping", () => {
    const s = status({
      running: true,
      running_instances: [listed("A", { stopping: true, stop_elapsed_seconds: 3 })],
    });
    expect(isStatusTransitioning(s)).toBe(true);
    expect(statusPollInterval(s, NOW)).toBe(STATUS_POLL_TRANSITION_MS);
  });

  it("polls every second while a server is starting (running, nothing listed yet)", () => {
    const s = status({ running: true, running_instances: [] });
    expect(statusPollInterval(s, NOW)).toBe(STATUS_POLL_TRANSITION_MS);
  });

  it("polls every second while a crash restart is pending, even next to a running server", () => {
    const alone = status({ auto_restart: { B: { restart_pending: true } } });
    expect(statusPollInterval(alone, NOW)).toBe(STATUS_POLL_TRANSITION_MS);
    const besideRunning = status({
      running: true,
      running_instances: [listed("A")],
      auto_restart: { B: { restart_pending: true } },
    });
    expect(statusPollInterval(besideRunning, NOW)).toBe(STATUS_POLL_TRANSITION_MS);
  });

  it("does not treat a finished crash (no restart pending) as a transition", () => {
    const s = status({ auto_restart: { B: { restart_pending: false } } });
    expect(statusPollInterval(s, NOW)).toBe(STATUS_POLL_IDLE_MS);
  });

  it("polls every second during a game server update, including an unnamed one", () => {
    expect(statusPollInterval(status({ update_in_progress: "A" }), NOW)).toBe(
      STATUS_POLL_TRANSITION_MS,
    );
    // "" means an update with no active instance; only null means none.
    expect(statusPollInterval(status({ update_in_progress: "" }), NOW)).toBe(
      STATUS_POLL_TRANSITION_MS,
    );
  });

  it("polls every second while an old backend is still stopping a server", () => {
    expect(statusPollInterval(status({ stopping_elsewhere: ["A"] }), NOW)).toBe(
      STATUS_POLL_TRANSITION_MS,
    );
    expect(statusPollInterval(status({ stopping_elsewhere: [] }), NOW)).toBe(STATUS_POLL_IDLE_MS);
  });

  it("stays fast for a while after a start or stop is requested, then slows down", () => {
    const steady = status({ running: true, running_instances: [listed("A")] });
    boostStatusPolling(NOW);
    expect(statusPollInterval(steady, NOW)).toBe(STATUS_POLL_TRANSITION_MS);
    expect(statusPollInterval(status(), NOW + STATUS_POLL_BOOST_MS - 1)).toBe(
      STATUS_POLL_TRANSITION_MS,
    );
    expect(statusPollInterval(steady, NOW + STATUS_POLL_BOOST_MS)).toBe(STATUS_POLL_RUNNING_MS);
    expect(statusPollInterval(status(), NOW + STATUS_POLL_BOOST_MS)).toBe(STATUS_POLL_IDLE_MS);
  });

  it("a later boost extends, an earlier one never shortens", () => {
    boostStatusPolling(NOW + 10_000);
    boostStatusPolling(NOW);
    expect(statusPollInterval(status(), NOW + 10_000 + STATUS_POLL_BOOST_MS - 1)).toBe(
      STATUS_POLL_TRANSITION_MS,
    );
  });
});
