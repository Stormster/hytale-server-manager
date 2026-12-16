import { useEffect, useState } from "react";

/** Current time in ms, re-rendered every `intervalMs` while `active`. Idle when not active. */
export function useNow(intervalMs: number, active = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs, active]);
  // Not ticking: the stored value is stale, so read the clock instead.
  return active ? now : Date.now();
}
