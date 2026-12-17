/**
 * Starts the user asked for that the status poll cannot show yet.
 *
 * The Start request returns only after the backend has checked, reserved the port and
 * built the java command, and the process shows up in `/api/server/status` a little
 * later. Until then the UI would look idle, so every Start entry point marks its
 * instance here and the status language reads it as "Starting" (see
 * withPendingStart in ./instanceStatus). It lives outside React state because the view
 * that clicked Start (the Dashboard) is replaced by the Console while the request is
 * still running.
 *
 * - "requested": the click happened; the request is on its way.
 * - "accepted": the backend accepted the start; the Console may attach to its output.
 *
 * An entry ends when the request fails, when the status shows the instance as no
 * longer stopped, or after PENDING_START_MAX_MS as a safety net.
 */
import { useSyncExternalStore } from "react";

export type PendingStartPhase = "requested" | "accepted";

/** An entry never outlives this, whatever the status says. */
export const PENDING_START_MAX_MS = 30_000;

const phases = new Map<string, PendingStartPhase>();
const since = new Map<string, number>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();
let names: ReadonlySet<string> = new Set();

function emit() {
  names = new Set(phases.keys());
  for (const l of [...listeners]) l();
}

function clearTimer(name: string) {
  const t = timers.get(name);
  if (t !== undefined) clearTimeout(t);
  timers.delete(name);
}

export function setStartPending(name: string, phase: PendingStartPhase = "requested"): void {
  if (phases.get(name) === phase) return;
  if (!phases.has(name)) since.set(name, Date.now());
  phases.set(name, phase);
  clearTimer(name);
  timers.set(
    name,
    setTimeout(() => clearStartPending(name), PENDING_START_MAX_MS),
  );
  emit();
}

export function clearStartPending(name: string): void {
  clearTimer(name);
  since.delete(name);
  if (phases.delete(name)) emit();
}

/** When the pending start was first requested (ms since the epoch). */
export function getStartPendingSince(name: string): number | undefined {
  return since.get(name);
}

export function pendingStartNames(): string[] {
  return [...phases.keys()];
}

export function getStartPending(name: string): PendingStartPhase | undefined {
  return phases.get(name);
}

/** Test hook: forget everything. */
export function resetPendingStarts(): void {
  for (const name of [...timers.keys()]) clearTimer(name);
  phases.clear();
  since.clear();
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Every instance with a pending start (a new Set whenever it changes). */
export function usePendingStartNames(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribe,
    () => names,
    () => names,
  );
}

/** The pending-start phase of `name`, or undefined. */
export function usePendingStart(name: string | null | undefined): PendingStartPhase | undefined {
  return useSyncExternalStore(
    subscribe,
    () => (name ? phases.get(name) : undefined),
    () => undefined,
  );
}
