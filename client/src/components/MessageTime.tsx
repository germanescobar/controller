import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

const LocalDay = createContext<Date | null>(null);

// One timer per transcript, including when the next local day is 23 or 25 hours away.
export function MessageClock({ children }: { children: ReactNode }) {
  const [today, setToday] = useState(() => new Date());
  useEffect(() => {
    const midnight = new Date(today);
    midnight.setHours(24, 0, 0, 0);
    const timer = window.setTimeout(() => setToday(new Date()), midnight.getTime() - Date.now());
    return () => window.clearTimeout(timer);
  }, [today]);
  return <LocalDay.Provider value={today}>{children}</LocalDay.Provider>;
}

const time = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function MessageTime({ timestamp, user }: { timestamp: string | number | undefined; user?: boolean }) {
  const today = useContext(LocalDay) ?? new Date();
  if (timestamp === undefined) return null;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  const full = dateTime.format(date);
  return (
    <time
      dateTime={date.toISOString()}
      title={full}
      aria-label={full}
      className={`block text-xs text-muted-foreground tabular-nums${user ? " mt-1 text-right" : ""}`}
    >
      {date.toDateString() === today.toDateString() ? time.format(date) : full}
    </time>
  );
}
