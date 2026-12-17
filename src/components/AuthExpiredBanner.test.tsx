import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { error } = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({
  toast: { error, success: vi.fn(), warning: vi.fn() },
}));
vi.mock("@/api/hooks/useAuth", () => ({
  useAuthHealth: () => ({ data: { auth_expired: true, error: "Token refresh rejected (401)" } }),
}));
vi.mock("@/api/client", () => ({ api: vi.fn(), subscribeSSE: vi.fn() }));

import { AuthExpiredBanner } from "./AuthExpiredBanner";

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

describe("AuthExpiredBanner", () => {
  it("shows the banner with the error detail and raises no duplicate toast", () => {
    act(() =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <AuthExpiredBanner onNavigateToSettings={() => {}} />
        </QueryClientProvider>,
      ),
    );
    expect(container.textContent).toContain("Hytale auth expired");
    expect(container.textContent).toContain("Token refresh rejected (401)");
    expect(error).not.toHaveBeenCalled();
  });
});
