// Tests for src/lib/serverActivity.ts: what counts as "busy" before the
// manager closes, restarts or installs an update. Node strips the types.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  IDLE,
  activityFromStatus,
  countRunningFromStatus,
  describeActivity,
  isBusy,
  mergeActivity,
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
  assert.deepEqual(a, { running: 0, starting: true, updating: null });
  assert.equal(isBusy(a), true);
  assert.equal(countRunningFromStatus(status({ running: true })), 1);
  assert.equal(describeActivity(a), "A server is starting");
});

test("listed servers are counted", () => {
  const s = status({ running: true, running_instances: [{ name: "a" }, { name: "b" }] });
  assert.deepEqual(activityFromStatus(s), { running: 2, starting: false, updating: null });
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
  assert.deepEqual(activityFromStatus(s), { running: 1, starting: false, updating: null });
});

test("merge keeps the busiest reading", () => {
  const starting = activityFromStatus(status({ running: true }));
  const two = activityFromStatus(status({ running: true, running_instances: [{}, {}] }));
  const updating = activityFromStatus(status({ update_in_progress: "x" }));
  assert.deepEqual(mergeActivity(IDLE, starting), starting);
  assert.deepEqual(mergeActivity(starting, two), two);
  assert.deepEqual(mergeActivity(updating, IDLE), updating);
  assert.equal(describeActivity(mergeActivity(two, updating)), "2 servers are running and a game server update is in progress (x)");
});
