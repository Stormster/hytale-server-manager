import { invoke } from "@tauri-apps/api/core";

let _baseUrl: string | null = null;
let _portPromise: Promise<string> | null = null;
let _authToken: string | null = null;
let _authTokenPromise: Promise<string | null> | null = null;

/** Prefix of the get_backend_port error once the Tauri shell gave up restarting (src-tauri/src/lib.rs). */
const BACKEND_FAILED_PREFIX = "BACKEND_FAILED: ";

/** Clear cached backend URL so next request re-resolves port (e.g. after backend restart). */
export function clearBackendUrlCache(): void {
  _baseUrl = null;
  _portPromise = null;
  _authToken = null;
  _authTokenPromise = null;
}

function isTauriWebview(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function isConnectionError(err: unknown): boolean {
  if (
    err instanceof TypeError &&
    (err.message === "Failed to fetch" || err.message === "Load failed")
  ) {
    return true;
  }
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    if (
      msg.includes("network") ||
      msg.includes("connection") ||
      msg.includes("refused") ||
      msg.includes("timed out")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Get the backend base URL. In Tauri, polls until the backend reports its port (dynamic in dev).
 * Falls back to localhost:21342 only for browser / non-Tauri dev.
 * Exported for addon bridge (Addon.tsx) so addon scripts can call the backend.
 */
export async function getBaseUrl(): Promise<string> {
  if (_baseUrl) return _baseUrl;

  if (!_portPromise) {
    _portPromise = (async () => {
      // Browser / Vite without Tauri: no dynamic port — avoid polling invoke for a minute.
      if (!isTauriWebview()) {
        try {
          const port = await invoke<number>("get_backend_port");
          if (port) {
            _baseUrl = `http://127.0.0.1:${port}`;
            return _baseUrl;
          }
        } catch {
          // not in Tauri
        }
        _baseUrl = "http://127.0.0.1:21342";
        return _baseUrl;
      }

      // Tauri: get_backend_port throws until Python has printed BACKEND_READY (import can take 30s+ with addon wheel).
      const maxAttempts = 200;
      const delayMs = 300;
      for (let i = 0; i < maxAttempts; i++) {
        let fatal: string | null = null;
        try {
          const port = await invoke<number>("get_backend_port");
          if (port) {
            _baseUrl = `http://127.0.0.1:${port}`;
            return _baseUrl;
          }
        } catch (err) {
          // "Backend not ready yet" keeps polling. BACKEND_FAILED means the
          // shell stopped restarting a backend that kept crashing: no point
          // waiting out the full minute, show the reason now.
          if (typeof err === "string" && err.startsWith(BACKEND_FAILED_PREFIX)) {
            fatal = err.slice(BACKEND_FAILED_PREFIX.length);
          }
        }
        if (fatal) {
          _portPromise = null;
          throw new Error(fatal);
        }
        await new Promise((r) => setTimeout(r, delayMs));
      }

      _portPromise = null;
      throw new Error(
        "Backend did not become ready in time. If you use `tauri:dev:addons`, the first wheel build can be slow; close the app and run `npm run tauri:dev:addons` again, or click Retry.",
      );
    })();
  }

  return _portPromise;
}

/** Get backend auth token (when running under Tauri). Null in dev or when backend has no auth. */
export async function getBackendAuthToken(): Promise<string | null> {
  if (_authToken !== null) return _authToken;
  if (!_authTokenPromise) {
    _authTokenPromise = (async () => {
      try {
        const token = await invoke<string | null>("get_backend_auth_token");
        _authToken = token ?? null;
        return _authToken;
      } catch {
        return null;
      }
    })();
  }
  return _authTokenPromise;
}

/** Auth header (X-Backend-Token) when running under Tauri; empty object otherwise. Exported for addon bridge. */
export async function getAuthHeaders(): Promise<Record<string, string>> {
  const token = await getBackendAuthToken();
  return token ? { "X-Backend-Token": token } : {};
}

/**
 * Fetch a raw (non-JSON) response from the backend, with auth headers.
 * Used by addon loaders to fetch JS/CSS assets served by addons.
 */
export async function fetchRaw(path: string): Promise<Response> {
  const base = await getBaseUrl();
  const headers = await getAuthHeaders();
  return fetch(`${base}${path}`, { headers });
}

const FETCH_TIMEOUT_MS = 15_000;
/** Mod/addon uploads can be large; allow longer than JSON API calls. */
const UPLOAD_TIMEOUT_MS = 300_000;

/**
 * Typed fetch wrapper for the backend API.
 * Uses AbortController to enforce a timeout so we never hang indefinitely.
 */
export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const base = await getBaseUrl();
  const ctrl = new AbortController();
  const timeoutId = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const headers = {
      "Content-Type": "application/json",
      ...(await getAuthHeaders()),
      ...(options?.headers as Record<string, string>),
    };
    const res = await fetch(`${base}${path}`, {
      ...options,
      signal: ctrl.signal,
      headers,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.detail || body.error || `HTTP ${res.status}`);
    }
    return res.json();
  } catch (err) {
    if ((err as Error).name === "AbortError") {
      clearBackendUrlCache();
      throw new Error("Connection timed out");
    }
    // Network/connection failure – backend may have restarted with a new port
    if (isConnectionError(err)) {
      clearBackendUrlCache();
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Upload files (e.g. FormData). Does not set Content-Type so browser sets multipart boundary.
 */
export async function apiUpload<T>(
  path: string,
  body: FormData,
  options?: Omit<RequestInit, "body">,
): Promise<T> {
  const base = await getBaseUrl();
  const ctrl = new AbortController();
  const timeoutId = setTimeout(() => ctrl.abort(), UPLOAD_TIMEOUT_MS);
  try {
    const headers = {
      ...(await getAuthHeaders()),
      ...(options?.headers as Record<string, string>),
    };
    const res = await fetch(`${base}${path}`, {
      ...options,
      method: options?.method ?? "POST",
      body,
      headers,
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || data.detail || `HTTP ${res.status}`);
    }
    return res.json();
  } catch (err) {
    if ((err as Error).name === "AbortError") {
      clearBackendUrlCache();
      throw new Error("Upload timed out");
    }
    if (isConnectionError(err)) {
      clearBackendUrlCache();
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Subscribe to an SSE endpoint. Returns an abort function.
 * Uses native EventSource for GET requests (more reliable in Tauri WebView);
 * falls back to fetch for POST or when EventSource fails.
 */
export function subscribeSSE(
  path: string,
  handlers: {
    onEvent?: (event: string, data: unknown) => void;
    onError?: (err: Error) => void;
    onDone?: () => void;
  },
  options?: { method?: string; body?: string },
): () => void {
  const method = options?.method || "GET";
  const hasBody = !!options?.body;
  let closed = false;
  const controller = new AbortController();

  const doFetch = async (signal: AbortSignal) => {
    const base = await getBaseUrl();
    const headers: Record<string, string> = {
      ...(await getAuthHeaders()),
      ...(hasBody ? { "Content-Type": "application/json" } : {}),
    };
    try {
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        body: options?.body,
        signal,
      });

      if (!res.ok || !res.body) {
        throw new Error(`SSE request failed: ${res.status}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        let currentEvent = "message";
        for (const line of lines) {
          if (line.startsWith("event: ")) {
            currentEvent = line.slice(7).trim();
          } else if (line.startsWith("data: ")) {
            const raw = line.slice(6);
            try {
              const data = JSON.parse(raw);
              handlers.onEvent?.(currentEvent, data);
              if (currentEvent === "done") {
                handlers.onDone?.();
                return;
              }
            } catch {
              // ignore parse errors
            }
            currentEvent = "message";
          }
        }
      }
    } catch (err) {
      if (!closed && (err as Error).name !== "AbortError") {
        handlers.onError?.(err as Error);
      }
    }
  };

  // Use native EventSource for GET with no body - more reliable in WebView2
  if (method === "GET" && !hasBody) {
    let eventSource: EventSource | null = null;
    (async () => {
      try {
        const base = await getBaseUrl();
        const token = await getBackendAuthToken();
        // EventSource cannot send headers, so the token goes in ?token=. The backend
        // accepts that only for the GET SSE routes in SSE_QUERY_TOKEN_PATHS
        // (backend/auth_middleware.py); a new GET SSE route must be added there.
        const sep = path.includes("?") ? "&" : "?";
        const url = token
          ? `${base}${path}${sep}token=${encodeURIComponent(token)}`
          : `${base}${path}`;
        eventSource = new EventSource(url);

        eventSource.onerror = () => {
          if (closed) return;
          if (eventSource?.readyState === EventSource.CLOSED) return;
          handlers.onError?.(new Error("EventSource connection failed"));
          eventSource?.close();
        };

        for (const name of [
          "status",
          "progress",
          "done",
          "ping",
          "message",
          "output",
          // GET /api/server/events (src/components/DesktopNotifications.tsx)
          "crashed",
          "restarting",
          "gave_up",
          "restart_cancelled",
        ]) {
          eventSource.addEventListener(name, (e: MessageEvent) => {
            if (closed) return;
            if (name === "ping") return;
            try {
              const data = JSON.parse(String((e as MessageEvent).data || "{}"));
              handlers.onEvent?.(name, data);
              if (name === "done") {
                closed = true;
                handlers.onDone?.();
                eventSource?.close();
              }
            } catch {
              // ignore parse errors
            }
          });
        }
      } catch (err) {
        if (!closed) {
          handlers.onError?.(err as Error);
        }
      }
    })();

    return () => {
      closed = true;
      eventSource?.close();
    };
  }

  // Fallback to fetch for POST or when body is needed
  doFetch(controller.signal);
  return () => {
    closed = true;
    controller.abort();
  };
}
