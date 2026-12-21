/**
 * Changes tab diff polling (issue #562).
 *
 * The Changes tab is fed by two independent sources: the local
 * working-tree diff and the branch diff (PR view). Each source is
 * polled on its own cadence. This module owns the rules that keep
 * those polls from racing each other:
 *
 *   - A source never has two requests in flight. A tick that fires
 *     while the previous request is still pending is skipped, so a
 *     slow response can't land after (and overwrite) a newer one.
 *   - Disposing a poller aborts its in-flight request and drops any
 *     response that still arrives, so a result for a previous
 *     worktree (or a torn-down effect) is never applied.
 *   - Each source reports `loading`, `ready` or `error`. A failed
 *     request keeps the last known files and is never treated as a
 *     confirmed empty diff.
 *   - Changes only auto-closes when *both* sources are `ready`, idle
 *     and empty. When one source's changes disappear, the other
 *     source must also confirm empty with a request started after
 *     that point. Otherwise an old "branch is empty" result could
 *     confirm closure the moment the local diff goes empty, for
 *     example right after committing the last local edit on a feature
 *     branch, before the branch diff picks up the new commit.
 */

export type DiffSourceStatus = "loading" | "ready" | "error";

export interface DiffSourceState<T> {
  status: DiffSourceStatus;
  /** Last successfully loaded files. Kept across errors. */
  files: T[];
  /** A request for this source is in flight. */
  pending: boolean;
  /** Logical time the current or most recent request started. */
  requestedAt: number;
  /** Logical time the request behind `files` started (-1 if none). */
  loadedRequestedAt: number;
  /**
   * An empty result only confirms this source when its request
   * started after this time. Set when the *other* source's changes
   * disappear.
   */
  freshAfter: number;
}

export interface ChangesDiffState<T> {
  /** Identity of the worktree the state belongs to. */
  key: string;
  local: DiffSourceState<T>;
  branch: DiffSourceState<T>;
  /** Logical clock, advanced on every request start and result. */
  clock: number;
}

export type DiffSourceName = "local" | "branch";

export type DiffSourceUpdate<T> =
  | { type: "started" }
  | { type: "loaded"; files: T[] }
  | { type: "failed" };

export function initialDiffSourceState<T>(): DiffSourceState<T> {
  return { status: "loading", files: [], pending: false, requestedAt: -1, loadedRequestedAt: -1, freshAfter: -1 };
}

export function initialChangesDiffState<T>(key: string): ChangesDiffState<T> {
  return {
    key,
    local: initialDiffSourceState(),
    branch: initialDiffSourceState(),
    clock: 0,
  };
}

export function changesDiffKey(projectId: string, worktreeId: string | undefined): string {
  return `${projectId}\u0000${worktreeId ?? ""}`;
}

/**
 * Returns the state for `key`, discarding state that belongs to a
 * different worktree so a previous worktree's files are never shown
 * (or used to decide closure) for the current one.
 */
export function changesDiffStateFor<T>(
  state: ChangesDiffState<T>,
  key: string,
): ChangesDiffState<T> {
  return state.key === key ? state : initialChangesDiffState(key);
}

export function applyDiffSourceUpdate<T>(
  state: ChangesDiffState<T>,
  key: string,
  source: DiffSourceName,
  update: DiffSourceUpdate<T>,
): ChangesDiffState<T> {
  const current = changesDiffStateFor(state, key);
  const previous = current[source];
  const now = current.clock;
  const clock = now + 1;
  switch (update.type) {
    case "started":
      return { ...current, clock, [source]: { ...previous, pending: true, requestedAt: now } };
    case "loaded": {
      const other: DiffSourceName = source === "local" ? "branch" : "local";
      const changesDisappeared = previous.files.length > 0 && update.files.length === 0;
      return {
        ...current,
        clock,
        [other]: changesDisappeared
          ? { ...current[other], freshAfter: now }
          : current[other],
        [source]: {
          ...previous,
          status: "ready",
          files: update.files,
          pending: false,
          loadedRequestedAt: previous.requestedAt,
        },
      };
    }
    case "failed":
      return { ...current, clock, [source]: { ...previous, status: "error", pending: false } };
  }
}

export function hasChanges<T>(state: Pick<ChangesDiffState<T>, "local" | "branch">): boolean {
  return state.local.files.length > 0 || state.branch.files.length > 0;
}

function sourceConfirmsEmpty<T>(source: DiffSourceState<T>): boolean {
  return (
    source.status === "ready" &&
    !source.pending &&
    source.files.length === 0 &&
    source.loadedRequestedAt > source.freshAfter
  );
}

/**
 * True only when both sources confirmed an empty diff, neither is
 * refreshing, and neither result predates the other source's changes
 * disappearing. Loading, refreshing, failed or outdated results are
 * unknown, not empty.
 */
export function isConfirmedEmpty<T>(state: Pick<ChangesDiffState<T>, "local" | "branch">): boolean {
  return sourceConfirmsEmpty(state.local) && sourceConfirmsEmpty(state.branch);
}

export interface DiffSourcePoller {
  /** Starts a request unless one is already in flight. */
  poll(): void;
  /** Aborts any in-flight request and ignores late results. */
  dispose(): void;
}

export function createDiffSourcePoller<T>(options: {
  fetchDiff: (signal: AbortSignal) => Promise<{ diff: string }>;
  parse: (diff: string) => T[];
  onUpdate: (update: DiffSourceUpdate<T>) => void;
}): DiffSourcePoller {
  let disposed = false;
  let inFlight: AbortController | null = null;
  let sequence = 0;

  return {
    poll() {
      if (disposed || inFlight) return;
      const controller = new AbortController();
      const requestId = ++sequence;
      inFlight = controller;
      const isCurrent = () => !disposed && requestId === sequence && !controller.signal.aborted;
      options.onUpdate({ type: "started" });
      void (async () => {
        let update: DiffSourceUpdate<T>;
        try {
          const { diff } = await options.fetchDiff(controller.signal);
          update = { type: "loaded", files: options.parse(diff) };
        } catch {
          update = { type: "failed" };
        } finally {
          if (inFlight === controller) inFlight = null;
        }
        if (isCurrent()) options.onUpdate(update);
      })();
    },
    dispose() {
      disposed = true;
      inFlight?.abort();
      inFlight = null;
    },
  };
}
