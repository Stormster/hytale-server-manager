// Tests for src/lib/serverActivity.ts: what counts as "busy" before the
// manager closes, restarts or installs an update. Node strips the types.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activityFromStatus,
  canExitAfter,
  countRunningFromStatus,
  createStopDeadline,
  DEFAULT_STOP_TIMEOUT_SECONDS,
  describeActivity,
  hasPendingRestart,
  IDLE,
  isBusy,
  KILL_GRACE_SECONDS,
  mergeActivity,
  remainingStopBudgetMs,
  STOP_WAIT_SLACK_SECONDS,
  stoppingServersFromStatus,
} from "../../src/lib/serverActivity.ts";

const status = (over) => ({
  running: false,
  running_instances: [],
  update_in_progress: null,
  ...over,
});

test("idle only when nothing runs, starts or updates", () => {
  assert.equal(isBusy(activityFromStatus(status({}))), false);
  assert.equal(isBusy(activityFromStatus(null)), false);
});

test("a starting server (running, empty list) is busy", () => {
  const a = activityFromStatus(status({ running: true }));
  assert.deepEqual(a, { running: 0, stopping: 0, starting: true, updating: null });
  assert.equal(isBusy(a), true);
  assert.equal(countRunningFromStatus(status({ running: true })), 1);
  assert.equal(describeActivity(a), "A server is starting");
});

test("listed servers are counted", () => {
  const s = status({ running: true, running_instances: [{ name: "a" }, { name: "b" }] });
  assert.deepEqual(activityFromStatus(s), {
    running: 2,
    stopping: 0,
    starting: false,
    updating: null,
  });
  assert.equal(countRunningFromStatus(s), 2);
  assert.equal(describeActivity(activityFromStatus(s)), "2 servers are running");
});

test("a game server update is busy, even with an empty instance name", () => {
  const named = activityFromStatus(status({ update_in_progress: "survival" }));
  assert.equal(isBusy(named), true);
  assert.equal(describeActivity(named), "A game server update is in progress (survival)");
  const unnamed = activityFromStatus(status({ update_in_progress: "" }));
  assert.equal(isBusy(unnamed), true, '"" must not read as no update');
  assert.equal(describeActivity(unnamed), "A game server update is in progress");
  assert.equal(countRunningFromStatus(status({ update_in_progress: "x" })), 0);
});

test("older status without running_instances falls back to running", () => {
  const s = { running: true, update_in_progress: null };
  assert.deepEqual(activityFromStatus(s), {
    running: 1,
    stopping: 0,
    starting: false,
    updating: null,
  });
});

test("merge keeps the busiest reading", () => {
  const starting = activityFromStatus(status({ running: true }));
  const two = activityFromStatus(status({ running: true, running_instances: [{}, {}] }));
  const updating = activityFromStatus(status({ update_in_progress: "x" }));
  assert.deepEqual(mergeActivity(IDLE, starting), starting);
  assert.deepEqual(mergeActivity(starting, two), two);
  assert.deepEqual(mergeActivity(updating, IDLE), updating);
  assert.equal(
    describeActivity(mergeActivity(two, updating)),
    "2 servers are running and a game server update is in progress (x)",
  );
});

// ---- Graceful stop: a stopping server is still busy, and waits cover the backend's window ----

const EXTRA_MS = (KILL_GRACE_SECONDS + STOP_WAIT_SLACK_SECONDS) * 1000;

const inst = (name, over = {}) => ({
  name,
  game_port: 5520,
  uptime_seconds: 10,
  ram_mb: 100,
  cpu_percent: 1,
  stopping: false,
  stop_elapsed_seconds: null,
  stop_timeout_seconds: 90,
  ...over,
});

test("a stopping server is still running and busy (close, restart and update must wait)", () => {
  const s = status({
    running: true,
    running_instances: [
      inst("world", { stopping: true, stop_elapsed_seconds: 12, stop_timeout_seconds: 90 }),
    ],
  });
  const a = activityFromStatus(s);
  assert.deepEqual(a, { running: 1, stopping: 1, starting: false, updating: null });
  assert.equal(isBusy(a), true);
  assert.equal(countRunningFromStatus(s), 1);
  assert.equal(describeActivity(a), "1 server is stopping (saving the world)");
  assert.deepEqual(stoppingServersFromStatus(s), [
    { name: "world", elapsedSeconds: 12, timeoutSeconds: 90 },
  ]);
});

test("mixed running and stopping servers are described and merged", () => {
  const s = status({
    running: true,
    running_instances: [inst("a", { stopping: true, stop_elapsed_seconds: 3 }), inst("b")],
  });
  const a = activityFromStatus(s);
  assert.equal(a.stopping, 1);
  assert.equal(describeActivity(a), "2 servers are running, 1 stopping");
  const merged = mergeActivity(
    a,
    activityFromStatus(status({ running: true, running_instances: [inst("a")] })),
  );
  assert.equal(merged.running, 2);
  assert.equal(merged.stopping, 1);
  assert.equal(isBusy(merged), true);
});

test("stop budget covers the backend's whole graceful window plus the kill phase", () => {
  assert.equal(remainingStopBudgetMs(status({})), 0);
  // Not stopping yet: the full configured window.
  const fresh = status({
    running: true,
    running_instances: [inst("a", { stop_timeout_seconds: 300 })],
  });
  assert.equal(remainingStopBudgetMs(fresh), 300_000 + EXTRA_MS);
  // Part-way through a stop: only what is left of it.
  const midway = status({
    running: true,
    running_instances: [
      inst("a", { stopping: true, stop_elapsed_seconds: 30, stop_timeout_seconds: 90 }),
    ],
  });
  assert.equal(remainingStopBudgetMs(midway), 60_000 + EXTRA_MS);
  // The slowest server sets the budget (they stop in parallel).
  const two = status({
    running: true,
    running_instances: [
      inst("a", { stop_timeout_seconds: 20 }),
      inst("b", { stop_timeout_seconds: 120 }),
    ],
  });
  assert.equal(remainingStopBudgetMs(two), 120_000 + EXTRA_MS);
  // Starting (not listed yet) or no timeout reported: the backend default.
  assert.equal(
    remainingStopBudgetMs(status({ running: true })),
    DEFAULT_STOP_TIMEOUT_SECONDS * 1000 + EXTRA_MS,
  );
  const legacy = status({ running: true, running_instances: [{ name: "old" }] });
  assert.equal(remainingStopBudgetMs(legacy), DEFAULT_STOP_TIMEOUT_SECONDS * 1000 + EXTRA_MS);
});

test("the default wait is never shorter than the backend may take", () => {
  // The old close flow gave up after 15 s while the backend could take longer.
  const s = status({ running: true, running_instances: [inst("a")] });
  assert.ok(remainingStopBudgetMs(s) >= (DEFAULT_STOP_TIMEOUT_SECONDS + KILL_GRACE_SECONDS) * 1000);
  // The update flow's old 2 min bound is not a cap any more: a 10 min window is honoured.
  const long = status({
    running: true,
    running_instances: [inst("a", { stop_timeout_seconds: 600 })],
  });
  assert.ok(remainingStopBudgetMs(long) > 600_000);
});

test("stop deadline: late servers get their own window, a stuck one can't extend it forever", () => {
  const t0 = 1_000_000;
  const deadlineFor = createStopDeadline(t0);
  const first = status({
    running: true,
    running_instances: [inst("a", { stop_timeout_seconds: 60 })],
  });
  const d1 = deadlineFor(first, t0);
  assert.equal(d1, t0 + 60_000 + EXTRA_MS);

  // Still stopping 50 s later: the deadline doesn't move.
  const later = status({
    running: true,
    running_instances: [
      inst("a", { stopping: true, stop_elapsed_seconds: 50, stop_timeout_seconds: 60 }),
    ],
  });
  assert.equal(deadlineFor(later, t0 + 50_000), d1);

  // A server that was starting shows up after 40 s: it gets a full window from then.
  const withB = status({
    running: true,
    running_instances: [
      inst("a", { stopping: true, stop_elapsed_seconds: 40, stop_timeout_seconds: 60 }),
      inst("b", { stop_timeout_seconds: 90 }),
    ],
  });
  const d2 = deadlineFor(withB, t0 + 40_000);
  assert.equal(d2, t0 + 40_000 + 90_000 + EXTRA_MS);

  // A process that never dies, with the backend starting a new stop each time:
  // the deadline stays put, so the wait ends and the user is asked.
  const restarted = status({
    running: true,
    running_instances: [
      inst("a", { stopping: true, stop_elapsed_seconds: 1, stop_timeout_seconds: 60 }),
      inst("b", { stopping: true, stop_elapsed_seconds: 1, stop_timeout_seconds: 90 }),
    ],
  });
  assert.equal(deadlineFor(restarted, t0 + 500_000), d2);
});

test("close/restart exits only once servers are confirmed stopped", () => {
  assert.equal(canExitAfter({ kind: "stopped" }), true);
  // Still saving after the whole window: ask the user, never exit (the Job Object would kill it).
  assert.equal(canExitAfter({ kind: "timed_out", remaining: ["a"] }), false);
  // Backend lost after it reported running servers: ask, don't exit.
  assert.equal(canExitAfter({ kind: "unreachable", sawServers: true }), false);
  // Backend never answered: nothing known to be running (previous behaviour).
  assert.equal(canExitAfter({ kind: "unreachable", sawServers: false }), true);
  assert.equal(canExitAfter({ kind: "aborted" }), false);
});

test("a crashed server waiting for its automatic restart counts as starting", () => {
  const pending = status({ auto_restart: { A: { restart_pending: true } } });
  const a = activityFromStatus(pending);
  assert.equal(hasPendingRestart(pending), true);
  assert.deepEqual(a, { running: 0, stopping: 0, starting: true, updating: null });
  assert.equal(isBusy(a), true);
  assert.equal(countRunningFromStatus(pending), 1);
  assert.ok(remainingStopBudgetMs(pending) > 0);
  // Crashed but given up or cancelled: nothing will start, so idle.
  const settled = status({ auto_restart: { A: { restart_pending: false } } });
  assert.equal(isBusy(activityFromStatus(settled)), false);
  assert.equal(remainingStopBudgetMs(settled), 0);
  // A listed server still decides the count.
  const both = status({
    running: true,
    running_instances: [{ name: "B" }],
    auto_restart: { A: { restart_pending: true } },
  });
  assert.equal(activityFromStatus(both).running, 1);
});
