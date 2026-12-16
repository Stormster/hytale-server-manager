import { describe, expect, it } from "vitest";
import type { AutoRestartState } from "@/api/types";
import { autoRestartView, secondsUntil } from "./autoRestart";

const NOW = Date.parse("2026-12-16T10:00:00Z");

function state(over: Partial<AutoRestartState> = {}): AutoRestartState {
  return { restart_pending: false, attempt: 0, max_attempts: 5, ...over };
}

describe("secondsUntil", () => {
  it("counts up to the next second and never goes negative", () => {
    expect(secondsUntil("2026-12-16T10:00:30Z", NOW)).toBe(30);
    expect(secondsUntil("2026-12-16T10:00:29.200Z", NOW)).toBe(30);
    expect(secondsUntil("2026-12-16T09:59:00Z", NOW)).toBe(0);
    expect(secondsUntil(null, NOW)).toBeNull();
    expect(secondsUntil("junk", NOW)).toBeNull();
  });
});

describe("autoRestartView", () => {
  it("has nothing to say without a crash", () => {
    expect(autoRestartView(undefined, NOW)).toBeNull();
    expect(autoRestartView(state({ attempt: 2 }), NOW)).toBeNull();
  });

  it("shows a live countdown from restart_at", () => {
    const v = autoRestartView(
      state({
        crashed: true,
        restart_pending: true,
        restart_at: "2026-12-16T10:00:30Z",
        attempt: 1,
      }),
      NOW,
    );
    expect(v).toMatchObject({
      kind: "restarting",
      label: "Restarting in 30s",
      detail: "Attempt 1 of 5",
      countdownSeconds: 30,
      cancellable: true,
    });
    expect(
      autoRestartView(
        state({ restart_pending: true, restart_at: "2026-12-16T10:01:05Z", attempt: 2 }),
        NOW,
      )?.label,
    ).toBe("Restarting in 1m 05s");
  });

  it("falls back to restart_in_seconds, then to a plain label", () => {
    expect(
      autoRestartView(state({ restart_pending: true, restart_in_seconds: 10 }), NOW)?.label,
    ).toBe("Restarting in 10s");
    expect(autoRestartView(state({ restart_pending: true }), NOW)?.label).toBe("Restarting soon");
  });

  it("explains a postponed restart and still lets the user cancel", () => {
    const v = autoRestartView(
      state({
        restart_pending: true,
        postponed_reason: "updating",
        restart_at: "2026-12-16T10:00:30Z",
      }),
      NOW,
    );
    expect(v).toMatchObject({
      kind: "postponed",
      detail: "Waiting: an update is running",
      cancellable: true,
    });
  });

  it("reports giving up with the attempt count", () => {
    const v = autoRestartView(state({ crashed: true, gave_up: true, attempt: 5 }), NOW);
    expect(v).toMatchObject({
      kind: "gave_up",
      label: "Gave up after 5 attempts",
      cancellable: false,
    });
    expect(autoRestartView(state({ gave_up: true, attempt: 0 }), NOW)?.label).toBe(
      "Gave up after 5 attempts",
    );
  });

  it("reports a crash that will not restart, with the backend's message", () => {
    const v = autoRestartView(
      state({
        crashed: true,
        cancelled: true,
        last_exit_code: 1,
        message: "not restarted: it was stopped",
      }),
      NOW,
    );
    expect(v).toMatchObject({
      kind: "crashed",
      label: "Crashed",
      detail: "not restarted: it was stopped",
      cancellable: false,
    });
    expect(autoRestartView(state({ crashed: true, last_exit_code: 137 }), NOW)?.detail).toBe(
      "Exit code 137",
    );
  });
});
