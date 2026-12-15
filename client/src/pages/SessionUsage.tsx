import { Fragment, useEffect, useState } from "react";
import { ArrowUpRight, ChevronRight, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { fetchSessionUsage, type Project } from "../api.ts";
import { allUsage, lastWeek, metadataKey, summarizeUsage, usageRange } from "../lib/session-usage.ts";
import type { SessionUsage, UsageCounts } from "../../../shared/session-usage.ts";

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
  const [expanded, setExpanded] = useState("");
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
            setExpanded(value);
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
            <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {metrics.map(([key, label]) => (
                <div key={key} className="rounded-lg border bg-card p-4">
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="mt-1 text-2xl font-semibold tabular-nums">{report.totals[key].toLocaleString()}</dd>
                </div>
              ))}
            </dl>
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-right text-sm tabular-nums [&_tr]:border-b [&_tr:last-child]:border-0 [&_td]:px-4 [&_td]:py-3 [&_th]:px-4 [&_th]:py-3">
                <thead className="bg-muted/50 text-xs text-muted-foreground">
                  <tr><th className="text-left">Project</th>{metrics.map(([key, label]) => <th key={key}>{label}</th>)}</tr>
                </thead>
                <tbody>
                  {report.projects.map(({ id, counts, sessions }) => (
                    <Fragment key={id}>
                      <tr className="font-medium">
                        <td className="text-left">
                          <button className="flex items-center gap-2 hover:underline" aria-expanded={expanded === id}
                            onClick={() => setExpanded(expanded === id ? "" : id)}>
                            <ChevronRight className={expanded === id ? "size-4 rotate-90" : "size-4"} />
                            {names.get(id) ?? id}
                          </button>
                        </td>
                        <td>{counts.sessions}</td>
                        <CountCells counts={counts} />
                      </tr>
                      {expanded === id && sessions.map(row => (
                        <tr key={row.sessionId} className="bg-muted/20">
                          <td colSpan={2} className="text-left">
                            <div className="ml-6 min-w-52 break-words">
                              <button className="text-left text-primary hover:underline"
                                onClick={() => onOpenSession(id, row.sessionId, row.worktreeId)}>
                                {row.title || row.sessionId} <ArrowUpRight className="inline size-3" />
                              </button>
                              <div className="mt-1 text-xs text-muted-foreground">
                                {row.worktreeName} · {row.provider ?? "Unknown"} · {row.model ?? "Unknown"}
                              </div>
                            </div>
                          </td>
                          <CountCells counts={row} />
                        </tr>
                      ))}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        <div className="space-y-1 text-xs leading-relaxed text-muted-foreground">
          <p>Dates include both days in local time. Agent and model reflect saved session settings.</p>
          <p>Prompts count user messages, including steering and automated sends. Recorded failures include run and queue errors. Older history may omit errors.</p>
        </div>
      </div>
    </div>
  );
}

function CountCells({ counts }: { counts: UsageCounts }) {
  return <>
    <td>{counts.prompts.toLocaleString()}</td>
    <td>{counts.toolCalls.toLocaleString()}</td>
    <td>{counts.failures.toLocaleString()}</td>
  </>;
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
