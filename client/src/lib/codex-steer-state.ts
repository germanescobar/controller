export type NativeSteerState = "unknown" | "active" | "terminal";

/* Unknown includes active turns observed only through polling. The server is
 * authoritative for those turns, so only an observed terminal SSE event
 * should bypass native steering and enqueue directly. */
export function shouldEnqueueCodexSteer(state: NativeSteerState): boolean {
  return state === "terminal";
}

export function hideReplayedCodexSteers<T extends { type: string; eventId?: string }>(
  items: T[],
  events: readonly { id: string }[],
): T[] {
  if (!items.some((item) => item.type === "user_message" && item.eventId)) return items;
  const persistedIds = new Set(events.map((event) => event.id));
  return items.filter((item) =>
    item.type !== "user_message" || !item.eventId || !persistedIds.has(item.eventId)
  );
}
