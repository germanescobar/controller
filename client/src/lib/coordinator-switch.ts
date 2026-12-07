import { useRef, useState } from "react";

export interface CoordinatorSelection {
  provider: string;
  model: string;
}

/* Selection stays unchanged until replacement succeeds; cancellation never writes a draft. */
export function useCoordinatorSwitch(replace: (selection: CoordinatorSelection) => Promise<void>) {
  const [selection, setSelection] = useState<CoordinatorSelection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  return {
    selection, busy, error,
    request(current: CoordinatorSelection, next: CoordinatorSelection) {
      if (inFlight.current || (current.provider === next.provider && current.model === next.model)) return;
      setError(null);
      setSelection(next);
    },
    cancel() {
      if (!inFlight.current) { setSelection(null); setError(null); }
    },
    async confirm() {
      if (!selection || inFlight.current) return;
      inFlight.current = true;
      setBusy(true);
      setError(null);
      try {
        await replace(selection);
        setSelection(null);
      } catch (error) {
        setError(error instanceof Error ? error.message : "Failed to switch coordinator");
      } finally {
        inFlight.current = false;
        setBusy(false);
      }
    },
  };
}
