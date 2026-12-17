import { DndContext } from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { api } from "@/api/client";
import { useSetActiveInstance } from "@/api/hooks/useInstances";
import { useStartServer, useStopServer } from "@/api/hooks/useServer";
import type { Instance, ServerStatus } from "@/api/types";
import type { ViewName } from "@/components/AppSidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { resetPendingStarts, setStartPending } from "@/lib/pendingStart";
import { resetStatusPollingBoost } from "@/lib/statusPolling";
import { ServerCard } from "./ServerCard";

vi.mock("@/api/client", () => ({ api: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const INST: Instance = { name: "A", installed: true, version: "1.0.0", patchline: "release" };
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
let status: ServerStatus;
let onNavigate: Mock<(view: ViewName) => void>;
let startResolve: (v: unknown) => void;
let startReject: (e: Error) => void;
let activeCalls: string[];

function Card({ active }: { active: string }) {
  const startServer = useStartServer();
  const stopServer = useStopServer();
  const setActive = useSetActiveInstance();
  return (
    <ServerCard
      inst={INST}
      activeInstance={active}
      serverStatus={status}
      spark={undefined}
      schedule={undefined}
      autoRestartSetting={undefined}
      restarting={false}
      updateAvailable={false}
      hasUpdateStatus={false}
      onNavigate={onNavigate}
      onRestart={() => {}}
      onCreateBackup={() => {}}
      onOpenFolder={() => {}}
      onInstall={() => {}}
      onSelect={() => {}}
      setActive={setActive}
      startServer={startServer}
      stopServer={stopServer}
      createBackup={{ isPending: false, mutate: () => {} } as never}
    />
  );
}

function mount(active: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <DndContext>
            <SortableContext items={[INST.name]}>
              <Card active={active} />
            </SortableContext>
          </DndContext>
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
}

const startButton = () =>
  [...container.querySelectorAll("button")].find((b) =>
    /^(Start|Starting…)$/.test(b.textContent?.trim() ?? ""),
  ) as HTMLButtonElement | undefined;

const click = (el: Element) =>
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

beforeEach(() => {
  status = IDLE;
  activeCalls = [];
  onNavigate = vi.fn();
  vi.mocked(toast.error).mockClear();
  resetPendingStarts();
  resetStatusPollingBoost();
  vi.mocked(api).mockImplementation((path: string, init?: RequestInit) => {
    if (path === "/api/server/start") {
      return new Promise((resolve, reject) => {
        startResolve = resolve;
        startReject = reject;
      }) as never;
    }
    if (path === "/api/instances/active") {
      activeCalls.push(String(init?.body));
      return Promise.resolve({ ok: true }) as never;
    }
    return Promise.resolve({ ok: true }) as never;
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  resetPendingStarts();
  resetStatusPollingBoost();
});

describe("ServerCard Start feedback", () => {
  it("shows a spinner, 'Starting…' and the Starting status, and opens the Console, on click", async () => {
    mount("A");
    expect(startButton()?.textContent?.trim()).toBe("Start");
    expect(container.textContent).toContain("Stopped");

    click(startButton() as Element);

    // The request has not answered yet.
    const btn = startButton();
    expect(btn?.textContent?.trim()).toBe("Starting…");
    expect(btn?.disabled).toBe(true);
    expect(btn?.querySelector("svg.animate-spin")).not.toBeNull();
    expect(container.textContent).toContain("Starting");
    expect(container.textContent).not.toContain("Stopped");
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith("server");
    await flush();
    expect(vi.mocked(api)).toHaveBeenCalledWith(
      "/api/server/start",
      expect.objectContaining({ method: "POST" }),
    );
    await act(async () => startResolve({ ok: true }));
  });

  it("switches the active instance first when the card is not the active one", async () => {
    mount("B");
    click(startButton() as Element);
    expect(onNavigate).toHaveBeenCalledWith("server");
    expect(startButton()?.textContent?.trim()).toBe("Starting…");
    await flush();
    expect(activeCalls).toEqual([JSON.stringify({ name: "A" })]);
    expect(vi.mocked(api)).toHaveBeenCalledWith("/api/server/start", expect.anything());
    await act(async () => startResolve({ ok: true }));
  });

  it("returns to Stopped with an error toast when the start is refused", async () => {
    mount("A");
    click(startButton() as Element);
    expect(startButton()?.textContent?.trim()).toBe("Starting…");
    await flush();

    await act(async () => startReject(new Error("Port 5520 is already in use")));
    await flush();

    expect(toast.error).toHaveBeenCalledWith(
      "Failed to start server",
      expect.objectContaining({ description: "Port 5520 is already in use" }),
    );
    expect(startButton()?.textContent?.trim()).toBe("Start");
    expect(startButton()?.disabled).toBe(false);
    expect(container.textContent).toContain("Stopped");
  });

  it("clears 'Starting' once the status shows the server running", async () => {
    mount("A");
    click(startButton() as Element);
    await flush();
    await act(async () => startResolve({ ok: true }));
    // Accepted but not in the status yet: still Starting.
    expect(container.textContent).toContain("Starting");
    status = {
      ...IDLE,
      running: true,
      running_instance: "A",
      running_instances: [
        { name: "A", game_port: 5520, uptime_seconds: 1, ram_mb: 1, cpu_percent: 0 },
      ],
    };
    mount("A");
    expect(container.textContent).toContain("Running");
    expect(container.textContent).not.toContain("Starting");
  });

  it("reads as Starting, not Crashed, when started again after a crash", async () => {
    status = {
      ...IDLE,
      auto_restart: { A: { crashed: true } } as never,
      last_exits: { A: { exit_time: new Date(Date.now() - 60_000).toISOString(), exit_code: 1 } },
    };
    mount("A");
    expect(container.textContent).toContain("Crashed");

    click(startButton() as Element);

    expect(startButton()?.textContent?.trim()).toBe("Starting…");
    expect(container.textContent).toContain("Starting");
    expect(container.textContent).not.toContain("Crashed");
    await flush();
    await act(async () => startResolve({ ok: true }));
  });

  it("hides the previous run's non-zero exit once started again", async () => {
    status = {
      ...IDLE,
      last_exits: { A: { exit_time: new Date(Date.now() - 60_000).toISOString(), exit_code: 1 } },
    };
    mount("A");
    expect(container.textContent).toContain("Crashed");

    click(startButton() as Element);

    expect(startButton()?.textContent?.trim()).toBe("Starting…");
    expect(container.textContent).not.toContain("Crashed");
    await flush();
    await act(async () => startResolve({ ok: true }));
  });

  it("does not hide a server that is running", async () => {
    status = {
      ...IDLE,
      running: true,
      running_instance: "A",
      running_instances: [
        { name: "A", game_port: 5520, uptime_seconds: 1, ram_mb: 1, cpu_percent: 0 },
      ],
    };
    setStartPending("A");
    mount("A");
    expect(container.textContent).toContain("Running");
    expect(container.textContent).not.toContain("Starting");
  });
});
