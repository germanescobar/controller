import { useEffect, useState } from "react";
import { RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { fetchSessionUsage, type Project } from "../api.ts";
import { allUsage, lastWeek, metadataKey, summarizeUsage, usageRange } from "../lib/session-usage.ts";
import { UsageTable, formatCost } from "./UsageTable.tsx";
import type { SessionUsage } from "../../../shared/session-usage.ts";

interface Props {
  projects: Project[];
  onOpenSession: (projectId: string, sessionId: string, worktreeId: string) => void;
}

const field = "mt-1 block h-9 w-full min-w-0 rounded-md border bg-background dark:[color-scheme:dark] px-2 text-sm text-foreground";
const metrics = [
  ["sessions", "Sessions"], ["prompts", "Prompts"],
  ["toolCalls", "Tool calls"], ["failures", "Recorded failures"],
] as const;

export function SessionUsagePage({ projects, onOpenSession }: Props) {
  const [dates, setDates] = useState(lastWeek);
  const [project, setProject] = useState("");
  const [filters, setFilters] = useState(allUsage);
  const [revision, refresh] = useState(0);
  const [rows, setRows] = useState<SessionUsage[] | null>(null);
  const [error, setError] = useState("");
  const { start, end } = usageRange(dates.from, dates.to) ?? {};

  useEffect(() => {
    setRows(null);
    setError("");
    if (start === undefined || end === undefined) return;
    const controller = new AbortController();
    fetchSessionUsage(start, end, project, controller.signal).then(data => {
      if (!controller.signal.aborted) setRows(data);
    }).catch(err => {
      if (!controller.signal.aborted) setError(err.message);
    });
    return () => controller.abort();
  }, [start, end, project, revision]);

  const names = new Map(projects.map(p => [p.id, p.name]));
  const worktrees = new Map((rows ?? []).map(r => [r.worktreeId, project ? r.worktreeName :
    `${names.get(r.projectId)} / ${r.worktreeName}`]));
  const report = summarizeUsage(rows ?? [], filters);
  const { usage, totals } = report;
  const status = start === undefined ? "Choose a valid date range." : error ||
    (rows === null ? "Loading activity…" : !report.totals.sessions ? "No recorded activity matches these filters." : "");

  return (
    <div className="flex-1 overflow-auto">
      <div className="mx-auto max-w-6xl space-y-6 p-4 md:p-8">
        <div className="flex items-center justify-between">
          <h1 className="text-xl font-semibold">Session Usage</h1>
          <Button variant="outline" size="sm" onClick={() => refresh(revision + 1)}>
            <RotateCw /> Refresh
          </Button>
        </div>
        <div className="grid grid-cols-2 gap-3 text-xs text-muted-foreground sm:grid-cols-3 xl:grid-cols-6">
          {(["from", "to"] as const).map(key => (
            <label key={key}>{key === "from" ? "From" : "Through"}
              <input type="date" className={field} value={dates[key]} onChange={e => {
                setDates({ ...dates, [key]: e.target.value });
                setFilters(allUsage);
              }} />
            </label>
          ))}
          <Filter label="Project" options={names} value={project} onChange={value => {
            setProject(value);
            setFilters(allUsage);
          }} />
          <Filter label="Worktree" options={worktrees} value={filters.worktree}
            onChange={worktree => setFilters({ ...filters, worktree })} />
          {(["provider", "model"] as const).map(key => (
            <Filter key={key} label={key === "provider" ? "Agent" : "Model"}
              options={new Map((rows ?? []).map(r => [metadataKey(r[key]), r[key] ?? "Unknown"]))}
              value={filters[key]} onChange={value => setFilters({ ...filters, [key]: value })} />
          ))}
        </div>
        {status ? <p role="status" className="py-8 text-center text-sm text-muted-foreground">{status}</p> : (
          <>
            <dl className="grid gap-3 sm:grid-cols-2">
              <div className="rounded-lg border bg-card p-4">
                <dt className="text-sm text-muted-foreground">Total tokens</dt>
                <dd className="my-1 text-2xl font-semibold tabular-nums">
                  {usage.measured ? usage.total.toLocaleString() : "Unavailable"}
                </dd>
                <dd className="text-xs text-muted-foreground">{usage.measured} of {totals.sessions} sessions measured</dd>
              </div>
              <div className="rounded-lg border bg-card p-4">
                <dt className="text-sm text-muted-foreground">Estimated API cost · USD</dt>
                <dd className="my-1 text-2xl font-semibold tabular-nums">
                  {usage.costUsd === null ? "Unavailable" : formatCost(usage.costUsd)}
                </dd>
                <dd className="text-xs text-muted-foreground">
                  {usage.priced} of {totals.sessions} sessions fully priced{usage.priced < totals.sessions && usage.costUsd !== null && " · Partial estimate"}
                </dd>
              </div>
            </dl>
            <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
              {metrics.map(([key, label]) => (
                <div key={key} className="flex gap-2">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="font-medium tabular-nums">{totals[key].toLocaleString()}</dd>
                </div>
              ))}
            </dl>
            <UsageTable report={report} names={names} project={project} onOpenSession={onOpenSession} />
          </>
        )}
        <div className="space-y-1 text-xs leading-relaxed text-muted-foreground">
          <p>Standard API rates as of Dec 14, 2026. Estimates exclude subscriptions and tool fees. Missing logs or prices appear as — and are excluded from totals.</p>
          <p>Input excludes cache reads and writes. Model breakdown uses logged models when available. Filters use saved settings.</p>
          <p>Dates include both days in local time. Prompts count user messages, including steering and automated sends. Recorded failures include run and queue errors. Older history may omit errors.</p>
        </div>
      </div>
    </div>
  );
}

function Filter({ label, options, value, onChange }: {
  label: string;
  options: Map<string, string>;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label>{label}
      <select aria-label={label} className={field} value={value} onChange={e => onChange(e.target.value)}>
        <option value="">All</option>
        {Array.from(options).sort((a, b) => a[1].localeCompare(b[1])).map(([id, name]) =>
          <option key={id} value={id}>{name}</option>)}
      </select>
    </label>
  );
}
