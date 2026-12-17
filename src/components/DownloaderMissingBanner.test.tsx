import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { warning } = vi.hoisted(() => ({ warning: vi.fn() }));
vi.mock("sonner", () => ({
  toast: { warning, success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/api/hooks/useInfo", () => ({
  useAppInfo: () => ({ data: { has_downloader: false } }),
}));
vi.mock("@/api/client", () => ({ subscribeSSE: vi.fn() }));

import { DownloaderMissingBanner } from "./DownloaderMissingBanner";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("DownloaderMissingBanner", () => {
  it("shows the banner without raising a duplicate toast", () => {
    act(() =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <DownloaderMissingBanner onNavigateToSettings={() => {}} />
        </QueryClientProvider>,
      ),
    );
    expect(container.textContent).toContain("Hytale downloader not found");
    expect(container.textContent).toContain("Download now");
    expect(warning).not.toHaveBeenCalled();
  });
});
