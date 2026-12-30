import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { AgentEvent } from "../api.ts";
import { stitchPaginatedEvents, TAIL_DEDUPE_OVERLAP } from "../../../shared/events-pagination.ts";

type EventsUpdate = (current: AgentEvent[]) => AgentEvent[];

export interface TranscriptPagingOptions {
  sessionId?: string;
  /* The transcript currently rendered, oldest first. */
  events: AgentEvent[];
  /* The initial tail page is still loading; paging waits for it. */
  initialLoading: boolean;
  scrollContainerRef: RefObject<HTMLElement | null>;
  /* Fetch the page of events strictly older than `before`. */
  fetchOlder: (sessionId: string, before: string) => Promise<AgentEvent[]>;
  commit: (sessionId: string, update: EventsUpdate) => void;
  /* Cap on pages fetched to fill a viewport that does not overflow. */
  maxAutoloadPages?: number;
}

/* Distance from the top, in px, that counts as "scrolled to the top". */
const TOP_THRESHOLD = 32;

/*
 * "Load earlier" paging for a tail-paginated transcript (issues #404, #563).
 * Prepends older pages when the reader scrolls to the top, keeps their
 * reading position, and keeps fetching while the rendered transcript is too
 * short to scroll. Pages that resolve after a session switch are discarded.
 */
export function useTranscriptPaging({
  sessionId,
  events,
  initialLoading,
  scrollContainerRef,
  fetchOlder,
  commit,
  maxAutoloadPages = 10,
}: TranscriptPagingOptions) {
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  // Latches once the file's head is reached so a nudge of the scrollbar at
  // the top does not refetch. Cleared by `resetPaging` on session switch.
  const [reachedTranscriptStart, setReachedTranscriptStart] = useState(false);
  const eventsRef = useRef(events);
  eventsRef.current = events;
  const generationRef = useRef(0);
  useEffect(() => {
    generationRef.current += 1;
  }, [sessionId]);

  const resetPaging = useCallback(() => {
    setLoadingEarlier(false);
    setReachedTranscriptStart(false);
  }, []);

  // Resolves true when a page was prepended. `eventsRef` is read after the
  // await so a chained autoload stitches against the latest commit.
  const loadEarlierOnePage = async (): Promise<boolean> => {
    const el = scrollContainerRef.current;
    if (!el || !sessionId) return false;
    const anchor = eventsRef.current[0]?.id;
    if (!anchor) return false;
    const generation = generationRef.current;
    setLoadingEarlier(true);
    // After a prepend the same scrollTop sits further down the timeline.
    const previousScrollHeight = el.scrollHeight;
    try {
      const page = await fetchOlder(sessionId, anchor);
      // Autoload and scroll can request the same page before React renders
      // the prepend. Only stitch against the head this request was for.
      if (generation !== generationRef.current || eventsRef.current[0]?.id !== anchor) return false;
      if (page.length === 0) {
        setReachedTranscriptStart(true);
        return false;
      }
      const stitch = stitchPaginatedEvents(page, eventsRef.current.slice(0, TAIL_DEDUPE_OVERLAP));
      if (stitch.noMoreOlderEvents) {
        setReachedTranscriptStart(true);
        return false;
      }
      // Drop loaded head entries the seam dedupe merged into the new page.
      const prepend = (previous: AgentEvent[]) => previous[0]?.id !== anchor ? previous : [
        ...stitch.newPage,
        ...previous.filter((event) => !stitch.consumedHeadIds.has(event.id)),
      ];
      // The autoload loop can continue before React commits this update.
      eventsRef.current = prepend(eventsRef.current);
      commit(sessionId, prepend);
      requestAnimationFrame(() => {
        const after = scrollContainerRef.current;
        if (!after || after.scrollTop === 0) return;
        after.scrollTop += after.scrollHeight - previousScrollHeight;
      });
      return true;
    } catch {
      // Recoverable: the reader can scroll to the top again to retry.
      return false;
    } finally {
      if (generation === generationRef.current) setLoadingEarlier(false);
    }
  };

  /* Call from the scroll handler. */
  const loadIfAtTop = (el: HTMLElement) => {
    if (
      sessionId &&
      !reachedTranscriptStart &&
      !loadingEarlier &&
      !initialLoading &&
      el.scrollTop <= TOP_THRESHOLD &&
      events.length > 0
    ) {
      void loadEarlierOnePage();
    }
  };

  // A tail shorter than the viewport has no scrollbar, so the reader could
  // never trigger the scroll handler. Keep loading until it overflows, the
  // head is reached, or the page cap is hit.
  const autoloadInFlightRef = useRef(false);
  useEffect(() => {
    if (!sessionId || initialLoading || reachedTranscriptStart) return;
    if (events.length === 0 || autoloadInFlightRef.current) return;
    const overflows = (el: HTMLElement) => el.scrollHeight - el.clientHeight > 1;
    const el = scrollContainerRef.current;
    if (!el || overflows(el)) return;
    autoloadInFlightRef.current = true;
    (async () => {
      try {
        for (let pages = 0; pages < maxAutoloadPages; pages += 1) {
          const container = scrollContainerRef.current;
          if (!container || overflows(container)) break;
          if (!await loadEarlierOnePage()) break;
        }
      } finally {
        autoloadInFlightRef.current = false;
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [events, initialLoading, sessionId]);

  return { loadingEarlier, reachedTranscriptStart, resetPaging, loadEarlierOnePage, loadIfAtTop };
}
