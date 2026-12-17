import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import type { MissingInstances } from "@/api/types";
import { MissingServersNotice } from "./MissingServersNotice";

vi.mock("@/api/client", () => ({ api: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.mocked(api).mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

async function renderNotice(payload: MissingInstances) {
  vi.mocked(api).mockImplementation(async (path: string) => {
    if (path === "/api/instances/missing/forget") return { ...payload, missing: [] };
    return payload;
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <MissingServersNotice />
      </QueryClientProvider>,
    );
  });
  // Let the query resolve and the notice render.
  for (let i = 0; i < 20 && !vi.mocked(api).mock.results.length; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
}

const button = (label: string) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(label));

describe("MissingServersNotice", () => {
  it("renders nothing when nothing is missing", async () => {
    await renderNotice({ root_dir: "C:\\Servers", root_exists: true, missing: [] });
    expect(container.textContent).toBe("");
  });

  it("lists the missing names and says nothing was deleted", async () => {
    await renderNotice({
      root_dir: "C:\\Servers",
      root_exists: true,
      missing: ["Hytopia", "Friends & Family"],
    });
    const text = container.textContent ?? "";
    expect(text).toContain("2 servers weren't found in");
    expect(text).toContain("C:\\Servers");
    expect(text).toContain("Hytopia");
    expect(text).toContain("Friends & Family");
    expect(text).toContain("Nothing has been deleted by the manager.");
    expect(button("Forget these")).toBeTruthy();
  });

  it("uses the singular for one missing server", async () => {
    await renderNotice({ root_dir: "C:\\Servers", root_exists: true, missing: ["Solo"] });
    expect(container.textContent).toContain("1 server wasn't found in");
  });

  it("shows the root-missing variant without a forget action", async () => {
    await renderNotice({ root_dir: "E:\\Servers", root_exists: false, missing: [] });
    const text = container.textContent ?? "";
    expect(text).toContain("can't be found");
    expect(text).toContain("connect it and this will clear");
    expect(button("Forget these")).toBeUndefined();
  });

  it("hides desktop-only buttons in a browser and shows them in the desktop app", async () => {
    await renderNotice({ root_dir: "C:\\Servers", root_exists: true, missing: ["A"] });
    expect(button("Choose servers folder")).toBeUndefined();
    expect(button("Open folder")).toBeUndefined();
    act(() => root.unmount());
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    root = createRoot(container);
    await renderNotice({ root_dir: "C:\\Servers", root_exists: true, missing: ["A"] });
    expect(button("Choose servers folder")).toBeTruthy();
    expect(button("Open folder")).toBeTruthy();
  });

  it("forget asks to confirm, then calls the API with the names", async () => {
    await renderNotice({ root_dir: "C:\\Servers", root_exists: true, missing: ["A", "B"] });
    await act(async () => button("Forget these")?.click());
    expect(document.body.textContent).toContain(
      "Remove 2 servers from the manager's list? No files are touched, and their saved settings are kept in case you bring them back.",
    );
    expect(vi.mocked(api).mock.calls.some(([p]) => p === "/api/instances/missing/forget")).toBe(
      false,
    );
    const confirm = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "Forget",
    );
    await act(async () => confirm?.click());
    const call = vi.mocked(api).mock.calls.find(([p]) => p === "/api/instances/missing/forget");
    expect(call).toBeTruthy();
    expect(JSON.parse((call as unknown as [string, { body: string }])[1].body)).toEqual({
      names: ["A", "B"],
    });
  });
});
