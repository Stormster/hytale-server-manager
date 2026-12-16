import { useEffect, useRef } from "react";
import { clearBackendUrlCache, subscribeSSE } from "@/api/client";
import { useSettings } from "@/api/hooks/useSettings";
import { EventFilter, noticeFor, SERVER_EVENTS_PATH } from "@/lib/desktopNotifications";
import { appStartedAt, isDesktopApp, notify } from "@/lib/desktopShell";

/** Fallback start time outside the desktop app. */
const LOADED_AT = Date.now();
/** After a dropped stream, connect again after this long. */
const RECONNECT_MS = 5_000;
/**
 * Reconnect this often even without an error: subscribeSSE reports no error
 * when the browser gives up on its own (e.g. an HTTP error status), and the
 * replay plus EventFilter make an extra connect harmless.
 */
const REFRESH_MS = 120_000;

/**
 * Crash and auto-restart desktop notifications, app-wide (mounted once, in
 * AppLifecycleProvider). Renders nothing. Events keep being read while
 * notifications are off, so turning them on never replays old ones.
 */
export function DesktopNotifications() {
  const { data: settings } = useSettings();
  const enabledRef = useRef(true);
  enabledRef.current = settings?.desktop_notifications ?? true;

  useEffect(() => {
    if (!isDesktopApp()) return;
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let refresh: ReturnType<typeof setInterval> | null = null;
    let filter: EventFilter | null = null;

    const disconnect = () => {
      unsubscribe?.();
      unsubscribe = null;
    };

    const connect = () => {
      if (cancelled || filter === null) return;
      disconnect();
      const active = filter;
      unsubscribe = subscribeSSE(SERVER_EVENTS_PATH, {
        onEvent: (name, data) => {
          if (!active.accept(name, data)) return;
          if (!enabledRef.current) return;
          const notice = noticeFor(name, data);
          if (notice) void notify(notice.title, notice.body);
        },
        onError: () => {
          disconnect();
          if (cancelled || retry !== null) return;
          // The backend may have been restarted on another port.
          clearBackendUrlCache();
          retry = setTimeout(() => {
            retry = null;
            connect();
          }, RECONNECT_MS);
        },
      });
    };

    void (async () => {
      const startedAt = (await appStartedAt()) ?? LOADED_AT;
      if (cancelled) return;
      filter = new EventFilter(startedAt);
      connect();
      refresh = setInterval(connect, REFRESH_MS);
    })();

    return () => {
      cancelled = true;
      if (retry !== null) clearTimeout(retry);
      if (refresh !== null) clearInterval(refresh);
      disconnect();
    };
  }, []);

  return null;
}
