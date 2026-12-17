import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  download: vi.fn(),
}));

vi.mock("@/api/hooks/useInfo", () => ({
  useManagerUpdate: () => ({ data: undefined }),
  useAppInfo: () => ({ data: undefined }),
}));
vi.mock("@/components/AppLifecycleProvider", () => ({
  useAppLifecycle: () => ({ requestUpdate: async (start: () => void) => start() }),
}));
vi.mock("@/lib/appUpdater", async (orig) => ({
  ...(await orig<typeof import("@/lib/appUpdater")>()),
  isTauri: () => true,
  checkForAppUpdate: async () => ({
    version: "4.0.2",
    current_version: "4.0.1",
    date: null,
    notes: null,
    installer: "nsis",
  }),
  downloadAndInstallAppUpdate: h.download,
}));

import { AppUpdateProvider, useAppUpdate } from "@/components/AppUpdateProvider";
import type { UpdatePhase } from "@/lib/appUpdater";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Trigger() {
  const app = useAppUpdate();
  return (
    <>
      <button type="button" id="check" onClick={() => void app.checkNow()} />
      <button type="button" id="go" onClick={app.startUpdate} />
    </>
  );
}

let container: HTMLDivElement;
let root: Root;
let finish: () => void;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  h.download.mockReset();
});
afterEach(() => {
  finish?.();
  act(() => root.unmount());
  container.remove();
});

async function start(phases: UpdatePhase[]) {
  h.download.mockImplementation(
    async (handlers: { onPhase: (p: UpdatePhase) => void }) =>
      new Promise<void>((resolve) => {
        finish = resolve;
        (async () => {
          for (const p of phases) await act(async () => handlers.onPhase(p));
        })();
      }),
  );
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <AppUpdateProvider>
          <Trigger />
        </AppUpdateProvider>
      </QueryClientProvider>,
    );
  });
  await act(async () => container.querySelector<HTMLElement>("#check")?.click());
  await act(async () => container.querySelector<HTMLElement>("#go")?.click());
  await act(async () => {});
}

const dialogText = () => document.body.textContent ?? "";

describe("update dialog server step", () => {
  it("is neutral while downloading", async () => {
    await start(["downloading"]);
    expect(dialogText()).toContain("Stop running servers, if any");
    expect(dialogText()).not.toContain("Stopping your servers");
  });

  it("reads No servers were running when the stopping phase was skipped", async () => {
    await start(["downloading", "installing"]);
    expect(dialogText()).toContain("No servers were running");
    expect(dialogText()).not.toContain("Stopping your servers");
    expect(dialogText()).not.toContain("Stop your servers safely");
  });

  it("keeps the stopping texts when servers were stopped", async () => {
    await start(["downloading", "stopping"]);
    expect(dialogText()).toContain("Stopping your servers safely…");
    await act(async () => {
      const handlers = h.download.mock.calls[0][0] as { onPhase: (p: UpdatePhase) => void };
      handlers.onPhase("installing");
    });
    expect(dialogText()).toContain("Stop your servers safely");
    expect(dialogText()).not.toContain("No servers were running");
  });
});
