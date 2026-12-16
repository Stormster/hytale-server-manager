import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import type { ServerStatus } from "@/api/types";
import {
  resetStatusPollingBoost,
  STATUS_POLL_BOOST_MS,
  STATUS_POLL_IDLE_MS,
  STATUS_POLL_RUNNING_MS,
  STATUS_POLL_TRANSITION_MS,
} from "@/lib/statusPolling";
import { useServerStatus, useStartServer, useStopServer } from "./useServer";

vi.mock("@/api/client", () => ({ api: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const IDLE: ServerStatus = {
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

const RUNNING: ServerStatus = {
  ...IDLE,
  running: true,
  running_instance: "A",
  running_instances: [
    { name: "A", game_port: 5520, uptime_seconds: 600, ram_mb: 2048, cpu_percent: 10 },
  ],
};

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let statusCalls: number;
let nextStatus: ServerStatus;
const handles: {
  start?: ReturnType<typeof useStartServer>;
  stop?: ReturnType<typeof useStopServer>;
} = {};

/** Several components share the query in the app; mount two observers to match. */
function Probe() {
  useServerStatus();
  useServerStatus();
  handles.start = useStartServer();
  handles.stop = useStopServer();
  return null;
}

function statusQuery() {
  return client.getQueryCache().find({ queryKey: ["server", "status", "A"] });
}

/** Interval the mounted observer would pick now (the option is a function of the query). */
function currentInterval(): number {
  const q = statusQuery();
  if (!q) throw new Error("status query missing");
  const opt = q.observers[0]?.options.refetchInterval;
  if (typeof opt !== "function") throw new Error("refetchInterval should be adaptive");
  return opt(q as never) as number;
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** Mount with fake timers and wait until settings and the first status reading have loaded. */
async function mount() {
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    ),
  );
  for (let i = 0; i < 100; i++) {
    const q = statusQuery();
    if (q?.state.data && q.observers.length > 0) return;
    await advance(10);
  }
  throw new Error("status query never loaded");
}

beforeEach(() => {
  vi.useFakeTimers();
  resetStatusPollingBoost();
  statusCalls = 0;
  nextStatus = IDLE;
  vi.mocked(api).mockImplementation(async (path: string) => {
    if (path === "/api/settings") return { active_instance: "A" } as never;
    if (path === "/api/server/status") {
      statusCalls++;
      return nextStatus as never;
    }
    return { ok: true } as never;
  });
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
  focusManager.setFocused(undefined);
  resetStatusPollingBoost();
  vi.useRealTimers();
});

describe("useServerStatus polling", () => {
  it("polls once per idle interval, not once per mounted component", async () => {
    await mount();
    expect(currentInterval()).toBe(STATUS_POLL_IDLE_MS);
    const start = statusCalls;
    await advance(STATUS_POLL_IDLE_MS - 200);
    expect(statusCalls).toBe(start);
    await advance(400);
    expect(statusCalls).toBe(start + 1);
    await advance(STATUS_POLL_IDLE_MS * 2);
    expect(statusCalls).toBe(start + 3);
  });

  it("follows the reading: 3 s while a server runs, 1 s while it stops", async () => {
    nextStatus = RUNNING;
    await mount();
    const start = statusCalls;
    await advance(STATUS_POLL_RUNNING_MS * 2 + 100);
    expect(statusCalls).toBe(start + 2);

    nextStatus = {
      ...RUNNING,
      running_instances: [{ ...RUNNING.running_instances[0], stopping: true }],
    };
    await advance(STATUS_POLL_RUNNING_MS); // picks up the stopping reading
    const afterStopSeen = statusCalls;
    await advance(STATUS_POLL_TRANSITION_MS * 3 + 100);
    expect(statusCalls).toBe(afterStopSeen + 3);
  });

  it("skips ticks while the window is hidden and refetches once it is shown", async () => {
    await mount();
    const start = statusCalls;
    act(() => focusManager.setFocused(false));
    await advance(STATUS_POLL_IDLE_MS * 4);
    expect(statusCalls).toBe(start);
    act(() => focusManager.setFocused(true));
    await advance(10);
    expect(statusCalls).toBe(start + 1);
  });

  it("starting a server refetches at once, polls every second, then slows down", async () => {
    await mount();
    const before = statusCalls;
    await act(async () => {
      await handles.start?.mutateAsync("A");
    });
    await advance(10);
    expect(statusCalls).toBe(before + 1); // immediate refetch
    expect(currentInterval()).toBe(STATUS_POLL_TRANSITION_MS);

    const fast = statusCalls;
    await advance(STATUS_POLL_TRANSITION_MS * 3 + 100);
    expect(statusCalls).toBe(fast + 3);

    // After the boost window the idle reading slows polling down again (the timer is re-read on
    // each fetch, so one more 1 s tick runs before it switches).
    await advance(STATUS_POLL_BOOST_MS + STATUS_POLL_TRANSITION_MS + 100);
    expect(currentInterval()).toBe(STATUS_POLL_IDLE_MS);
    const slow = statusCalls;
    await advance(STATUS_POLL_IDLE_MS * 2);
    expect(statusCalls).toBe(slow + 2);
  });

  it("stopping a server refetches at once and polls every second", async () => {
    await mount();
    const before = statusCalls;
    await act(async () => {
      await handles.stop?.mutateAsync("A");
    });
    await advance(10);
    expect(statusCalls).toBe(before + 1);
    const fast = statusCalls;
    await advance(STATUS_POLL_TRANSITION_MS * 2 + 100);
    expect(statusCalls).toBe(fast + 2);
  });
});
