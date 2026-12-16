/**
 * Text and state for a server's crash auto-restart (backend/services/autorestart.py), shown on
 * the dashboard card. Pure, so it is unit-tested.
 */
import type { AutoRestartState } from "@/api/types";
import { formatCountdown } from "@/lib/instanceStatus";

export type AutoRestartKind = "restarting" | "postponed" | "gave_up" | "crashed";

export interface AutoRestartView {
  kind: AutoRestartKind;
  /** The headline: "Restarting in 30s", "Crashed", "Gave up after 5 attempts". */
  label: string;
  /** Second line: attempt count, exit code, or why it waits. */
  detail: string | null;
  /** Seconds left, for a live countdown. Only for "restarting". */
  countdownSeconds: number | null;
  /** Whether "Cancel restart" applies. */
  cancellable: boolean;
}

const POSTPONED_TEXT: Record<string, string> = {
  updating: "an update is running",
  backing_up: "a backup is running",
  restoring: "a backup is being restored",
  deleting: "the instance is being deleted",
  renaming: "the instance is being renamed",
  stopping_elsewhere: "the server is still stopping",
};

/** Seconds until an ISO UTC time (never negative); null when the time is missing or invalid. */
export function secondsUntil(
  iso: string | null | undefined,
  now: number = Date.now(),
): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

function attemptText(state: AutoRestartState): string | null {
  const max = state.max_attempts;
  if (!state.attempt || !max) return null;
  return `Attempt ${state.attempt} of ${max}`;
}

/**
 * What to show for one instance's auto_restart entry, or null when there is nothing to say
 * (no crash, or it recovered). `now` only matters for a countdown taken from restart_at.
 */
export function autoRestartView(
  state: AutoRestartState | null | undefined,
  now: number = Date.now(),
): AutoRestartView | null {
  if (!state) return null;
  if (state.restart_pending) {
    if (state.postponed_reason) {
      const why =
        POSTPONED_TEXT[state.postponed_reason] ?? state.postponed_reason.replace(/_/g, " ");
      return {
        kind: "postponed",
        label: "Restart waiting",
        detail: `Waiting: ${why}`,
        countdownSeconds: null,
        cancellable: true,
      };
    }
    const seconds = secondsUntil(state.restart_at, now) ?? state.restart_in_seconds ?? null;
    return {
      kind: "restarting",
      label: seconds === null ? "Restarting soon" : `Restarting in ${formatCountdown(seconds)}`,
      detail: attemptText(state),
      countdownSeconds: seconds,
      cancellable: true,
    };
  }
  if (state.gave_up) {
    const n = state.attempt || state.max_attempts || 0;
    return {
      kind: "gave_up",
      label:
        n > 0 ? `Gave up after ${n} ${n === 1 ? "attempt" : "attempts"}` : "Gave up restarting",
      detail: state.message ?? null,
      countdownSeconds: null,
      cancellable: false,
    };
  }
  if (state.crashed) {
    return {
      kind: "crashed",
      label: "Crashed",
      detail:
        state.message ??
        (state.last_exit_code != null ? `Exit code ${state.last_exit_code}` : null),
      countdownSeconds: null,
      cancellable: false,
    };
  }
  return null;
}
