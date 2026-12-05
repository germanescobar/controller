import type { TaskView } from "../../../shared/tasks.ts";

export interface BoardDoneHistory {
  tasks: TaskView[];
  acknowledged: ReadonlyMap<string, TaskView>;
}

/* Serialize history refreshes so polling cannot starve a slow response. Local
 * mutations made during a request stay pending until the next response. */
export function createBoardDoneLoader(
  fetchHistory: () => Promise<TaskView[]>,
  getRecent: () => ReadonlyMap<string, TaskView>,
  onLoad: (history: BoardDoneHistory) => void,
  onError: (error: unknown) => void,
  onSettled: () => void,
) {
  let disposed = false;
  let inFlight = false;
  let pending = false;

  async function refresh(): Promise<void> {
    if (disposed) return;
    if (inFlight) {
      pending = true;
      return;
    }
    inFlight = true;
    const acknowledged = new Map(getRecent());
    try {
      const tasks = await fetchHistory();
      if (!disposed) onLoad({ tasks, acknowledged });
    } catch (error: unknown) {
      if (!disposed) onError(error);
    } finally {
      inFlight = false;
      if (!disposed) onSettled();
      if (pending && !disposed) {
        pending = false;
        void refresh();
      }
    }
  }

  return { refresh, dispose: () => { disposed = true; } };
}
