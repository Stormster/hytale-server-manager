import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import type { ServerStatus } from "@/api/types";
import {
  resetStatusPollingBoost,
  STATUS_POLL_IDLE_MS,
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

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let statusCalls: number;
const handles: {
  start?: ReturnType<typeof useStartServer>;
  stop?: ReturnType<typeof useStopServer>;
} = {};

function Probe() {
  useServerStatus();
  handles.start = useStartServer();
  handles.stop = useStopServer();
  return null;
}

async function flush() {
  // Let queued fetches and their React updates settle.
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

/** Wait until settings have loaded and the status query for instance "A" has data. */
async function waitForStatus() {
  for (let i = 0; i < 50; i++) {
    const q = client.getQueryCache().find({ queryKey: ["server", "status", "A"] });
    if (q?.state.data && q.observers.length > 0) return;
    await flush();
  }
  throw new Error("status query never loaded");
}

function statusQuery() {
  const q = client.getQueryCache().find({ queryKey: ["server", "status", "A"] });
  if (!q) throw new Error("status query missing");
  return q;
}

/** Interval the mounted observer would use now (the option is a function of the query). */
function currentInterval(): number {
  const q = statusQuery();
  const opt = q.observers[0]?.options.refetchInterval;
  if (typeof opt !== "function") throw new Error("refetchInterval should be adaptive");
  return opt(q as never) as number;
}

beforeEach(async () => {
  resetStatusPollingBoost();
  statusCalls = 0;
  vi.mocked(api).mockImplementation(async (path: string) => {
    if (path === "/api/settings") return { active_instance: "A" } as never;
    if (path === "/api/server/status") {
      statusCalls++;
      return IDLE as never;
    }
    return { ok: true } as never;
  });
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    ),
  );
  await waitForStatus();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
  resetStatusPollingBoost();
});

describe("useServerStatus polling", () => {
  it("polls at the idle cadence when nothing runs", () => {
    expect(statusCalls).toBeGreaterThanOrEqual(1);
    expect(currentInterval()).toBe(STATUS_POLL_IDLE_MS);
  });

  it("pauses while the window is hidden and catches up when it is shown", () => {
    const opts = statusQuery().observers[0].options;
    expect(opts.refetchIntervalInBackground).toBe(false);
    // Overrides the app-wide refetchOnWindowFocus: false for this query only.
    expect(opts.refetchOnWindowFocus).toBe(true);
  });

  it("starting a server refetches at once and polls fast afterwards", async () => {
    const before = statusCalls;
    await act(async () => {
      await handles.start?.mutateAsync("A");
    });
    await flush();
    expect(statusCalls).toBeGreaterThan(before);
    expect(currentInterval()).toBe(STATUS_POLL_TRANSITION_MS);
  });

  it("stopping a server refetches at once and polls fast afterwards", async () => {
    const before = statusCalls;
    await act(async () => {
      await handles.stop?.mutateAsync("A");
    });
    await flush();
    expect(statusCalls).toBeGreaterThan(before);
    expect(currentInterval()).toBe(STATUS_POLL_TRANSITION_MS);
  });
});
