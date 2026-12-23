import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { groupTasks, tokenTotals, type summarizeUsage } from "../lib/session-usage.ts";
import type { SessionUsage, UsageCounts } from "../../../shared/session-usage.ts";

interface Props {
  report: ReturnType<typeof summarizeUsage>;
  names: Map<string, string>;
  project: string;
  onOpenSession: (projectId: string, sessionId: string, worktreeId: string) => void;
}

const views = ["Projects", "Models", "Activity"] as const;
const columns = ["Input", "Cache reads", "Cache writes", "Output", "Total tokens", "Est. USD"];
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 2 });

export function UsageTable({ report, names, project, onOpenSession }: Props) {
  const [view, setView] = useState<typeof views[number]>("Projects");
  const [expanded, setExpanded] = useState(project);
  const section = useRef<HTMLElement>(null);
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    // The Settings sidebar and split panes can leave much less room than the viewport.
    const element = section.current!;
    const measure = () => setNarrow(element.clientWidth < 896);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const activity = view === "Activity";
  const models = view === "Models";
  const groups = models ? report.models : report.projects.map(group => ({
    ...group, name: names.get(group.id) ?? group.id,
  }));
  const headers = activity ? activityColumns : columns;
  const totalSessions = models ? report.usage.measured : report.totals.sessions;
  const totals = activity ? activityMetrics(report.totals) : tokenMetrics(report.usage, totalSessions);
  const rows = groups.map(group => (
    <GroupRow key={group.id} group={group} narrow={narrow} activity={activity}
      open={expanded === group.id} toggle={() => setExpanded(expanded === group.id ? "" : group.id)}>
      {models
        ? <SessionRows narrow={narrow} sessions={group.sessions} names={names} onOpenSession={onOpenSession} />
        : <TaskRows narrow={narrow} sessions={group.sessions} activity={activity} onOpenSession={onOpenSession} />}
    </GroupRow>
  ));
  return (
    <section ref={section} className="space-y-3">
      <div className="flex flex-wrap gap-1">
        {views.map(label => (
          <Button key={label} size="sm" variant={label === view ? "secondary" : "ghost"}
            aria-pressed={label === view} onClick={() => {
              setView(label);
              if ((label === "Models") !== models) setExpanded(label === "Models" ? "" : project);
            }}>{label}</Button>
        ))}
      </div>
      {models && <p className="text-xs text-muted-foreground">
        Only measured sessions appear here. A session that used multiple models appears under each with its own usage.
      </p>}
      {groups.length > 0 && (narrow ? (
        <div className="divide-y rounded-lg border text-sm tabular-nums [overflow-wrap:anywhere]">
          <ul className="divide-y">{rows}</ul>
          <div className="bg-muted/30 p-3">
            <p className="mb-2 font-medium">Total · {sessionCount(totalSessions)}</p>
            <MetricGrid metrics={totals} />
          </div>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-right text-sm tabular-nums [&_tr]:border-b [&_tr:last-child]:border-0 [&_td]:p-3 [&_th]:p-3">
            <thead className="bg-muted/50 text-xs text-muted-foreground">
              <tr>
                <th className="text-left">{models ? "Model" : "Project"}</th>
                <th>Sessions</th>
                {headers.map(label => <th key={label}>{label}</th>)}
              </tr>
            </thead>
            <tbody>{rows}</tbody>
            <tfoot className="border-t bg-muted/30 font-medium">
              <tr>
                <th scope="row" className="text-left">Total</th>
                <td>{totalSessions}</td>
                <MetricCells metrics={totals} />
              </tr>
            </tfoot>
          </table>
        </div>
      ))}
    </section>
  );
}

function sessionCount(count: number) {
  return count === 1 ? "1 session" : `${count} sessions`;
}

interface GroupProps {
  group: ReturnType<typeof groupTasks>[number];
  narrow: boolean;
  activity?: boolean;
  task?: boolean;
  open: boolean;
  toggle: () => void;
  children: ReactNode;
}

function GroupRow({ group, narrow, activity, task, open, toggle, children }: GroupProps) {
  const { name, counts, sessions } = group;
  const metrics = activity ? activityMetrics(counts) : tokenMetrics(tokenTotals(sessions), counts.sessions);
  const chevron = <ChevronRight aria-hidden className={open ? "size-4 shrink-0 rotate-90" : "size-4 shrink-0"} />;
  if (narrow) return (
    <li className={task ? "bg-muted/20" : undefined}>
      <button type="button" aria-expanded={open} onClick={toggle}
        className="flex w-full items-start gap-2 p-3 text-left hover:bg-muted/50 focus-visible:outline-offset-[-2px]">
        <span className="mt-0.5">{chevron}</span>
        <span className="min-w-0 font-medium">
          {name}
          <span className="mt-1 block text-xs font-normal text-muted-foreground">
            {sessionCount(counts.sessions)} · {metrics[0].label} {metrics[0].value}
          </span>
        </span>
      </button>
      {open && <>
        <div className="px-3 pb-3"><MetricGrid metrics={metrics} /></div>
        <ul className="divide-y border-t">{children}</ul>
      </>}
    </li>
  );
  return <>
    <tr className={task ? "bg-muted/20" : "font-medium"}>
      <td className="text-left">
        <button className={`flex items-center gap-2 text-left [overflow-wrap:anywhere] hover:underline ${task ? "ml-5" : ""}`}
          aria-expanded={open} onClick={toggle}>
          {chevron}{name}
        </button>
      </td>
      <td>{counts.sessions}</td>
      <MetricCells metrics={metrics} />
    </tr>
    {open && children}
  </>;
}

interface RowsProps {
  sessions: SessionUsage[];
  narrow: boolean;
  activity?: boolean;
  onOpenSession: Props["onOpenSession"];
}

function TaskRows({ sessions, narrow, activity, onOpenSession }: RowsProps) {
  const groups = groupTasks(sessions);
  const [expanded, setExpanded] = useState(groups.length === 1 ? groups[0].id : "");
  return groups.map(group => (
    <GroupRow key={group.id} group={group} narrow={narrow} activity={activity} task
      open={expanded === group.id} toggle={() => setExpanded(expanded === group.id ? "" : group.id)}>
      <SessionRows narrow={narrow} sessions={group.sessions} activity={activity} onOpenSession={onOpenSession} />
    </GroupRow>
  ));
}

function SessionRows({ sessions, narrow, activity, names, onOpenSession }: RowsProps & { names?: Props["names"] }) {
  return sessions.map(row => {
    const { worktreeId } = row;
    const metrics = activity ? activityMetrics(row) : tokenMetrics(tokenTotals([row]), 1);
    const info = <>
      {worktreeId ? (
        <button className="text-left text-primary hover:underline"
          onClick={() => onOpenSession(row.projectId, row.sessionId, worktreeId)}>
          {row.title || row.sessionId} <ArrowUpRight className="inline size-3" />
        </button>
      ) : <span className="text-muted-foreground">Deleted session · {row.sessionId.slice(0, 8)}</span>}
      <div className="mt-1 text-xs text-muted-foreground">
        {names && `${names.get(row.projectId) ?? row.projectId} / ${row.task?.title ?? "Unassigned"} · `}
        {row.provider ?? "Unknown"} · {row.model ?? "Unknown"}
      </div>
    </>;
    return narrow ? (
      <li key={row.sessionId} className="space-y-2 bg-background p-3">
        {info}
        <MetricGrid metrics={metrics} />
      </li>
    ) : (
      <tr key={row.sessionId}>
        <td colSpan={2} className="text-left">
          <div className={`min-w-44 [overflow-wrap:anywhere] ${names ? "ml-6" : "ml-11"}`}>{info}</div>
        </td>
        <MetricCells metrics={metrics} />
      </tr>
    );
  });
}

interface Metric {
  label: string;
  value: string;
  title?: string;
  partial?: boolean;
}

const activityColumns = ["Prompts", "Tool calls", "Recorded failures"];

function activityMetrics(counts: UsageCounts): Metric[] {
  return [counts.prompts, counts.toolCalls, counts.failures].map((value, i) => ({
    label: activityColumns[i], value: value.toLocaleString(),
  }));
}

function tokenMetrics(usage: ReturnType<typeof tokenTotals>, sessions: number): Metric[] {
  return [
    ...[usage.input, usage.cached, usage.writes, usage.output, usage.total].map((value, i) => ({
      label: columns[i],
      title: usage.measured ? value.toLocaleString() : "No usage data",
      value: usage.measured ? compact.format(value) : "—",
    })),
    { label: columns[5], value: formatCost(usage.costUsd), partial: usage.costUsd !== null && usage.priced < sessions },
  ];
}

function MetricCells({ metrics }: { metrics: Metric[] }) {
  return metrics.map(({ label, title, value, partial }) => (
    <td key={label} title={title} className={label === "Est. USD" ? "whitespace-nowrap font-medium" : undefined}>
      {value}
      {partial && <div className="text-xs font-normal text-muted-foreground">Partial</div>}
    </td>
  ));
}

function MetricGrid({ metrics }: { metrics: Metric[] }) {
  return (
    <dl className="grid grid-cols-2 gap-x-3 gap-y-2">
      {metrics.map(({ label, title, value, partial }) => (
        <div key={label}>
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd title={title} className="font-medium">{value}
            {partial && <span className="ml-1 text-xs font-normal text-muted-foreground">Partial</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function formatCost(usd: number | null) {
  if (usd === null) return "—";
  if (usd > 0 && usd < 0.01) return "<$0.01";
  return usd.toLocaleString("en-US", { style: "currency", currency: "USD" });
}
