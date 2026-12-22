import { useEffect, useRef, type DependencyList } from "react";

/*
 * Run `poll` every `intervalMs` while `enabled` (issue #563).
 *
 * - Ticks never overlap: a tick that fires while the previous poll is still
 *   awaiting is skipped, so a slow server cannot pile up requests.
 * - `isCurrent()` turns false once the poll is superseded (disabled, a
 *   dependency changed or the component unmounted); a poll must check it
 *   after every await before touching state.
 * - Changing `deps` restarts the cycle. The latest `poll` closure always runs,
 *   so callers do not need to list every value it reads.
 */
export function useSerialPolling(
  poll: (isCurrent: () => boolean) => Promise<void> | void,
  options: { enabled: boolean; intervalMs: number; immediate?: boolean },
  deps: DependencyList,
): void {
  const latest = useRef(poll);
  latest.current = poll;
  const { enabled, intervalMs, immediate = false } = options;

  useEffect(() => {
    if (!enabled) return;
    let current = true;
    let inFlight = false;
    const isCurrent = () => current;
    const tick = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        await latest.current(isCurrent);
      } catch {
        // A poll owns its error handling; a rejection must not stop the cycle.
      } finally {
        inFlight = false;
      }
    };
    const interval = window.setInterval(() => void tick(), intervalMs);
    if (immediate) void tick();
    return () => {
      current = false;
      window.clearInterval(interval);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, intervalMs, immediate, ...deps]);
}
