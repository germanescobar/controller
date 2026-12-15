import { Fragment, useState } from "react";
import { ArrowUpRight, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { tokenTotals, type summarizeUsage } from "../lib/session-usage.ts";
import type { UsageCounts } from "../../../shared/session-usage.ts";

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
  const activity = view === "Activity";
  const models = view === "Models";
  const groups = models ? report.models : report.projects.map(group => ({
    ...group, name: names.get(group.id) ?? group.id,
  }));
  const headers = activity ? ["Prompts", "Tool calls", "Recorded failures"] : columns;
  return (
    <section className="space-y-3">
      <div className="flex gap-1">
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
      {groups.length > 0 && (
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-right text-sm tabular-nums [&_tr]:border-b [&_tr:last-child]:border-0 [&_td]:p-3 [&_th]:p-3">
            <thead className="bg-muted/50 text-xs text-muted-foreground">
              <tr>
                <th className="text-left">{models ? "Model" : "Project"}</th>
                <th>Sessions</th>
                {headers.map(label => <th key={label}>{label}</th>)}
              </tr>
            </thead>
            <tbody>
              {groups.map(({ id, name, counts, sessions }) => (
                <Fragment key={id}>
                  <tr className="font-medium">
                    <td className="text-left">
                      <button className="flex items-center gap-2 text-left [overflow-wrap:anywhere] hover:underline" aria-expanded={expanded === id}
                        onClick={() => setExpanded(expanded === id ? "" : id)}>
                        <ChevronRight className={expanded === id ? "size-4 shrink-0 rotate-90" : "size-4 shrink-0"} />
                        {name}
                      </button>
                    </td>
                    <td>{counts.sessions}</td>
                    {activity ? <ActivityCells counts={counts} /> : <TokenCells usage={tokenTotals(sessions)} sessions={sessions.length} />}
                  </tr>
                  {expanded === id && sessions.map(row => (
                    <tr key={row.sessionId} className="bg-muted/20">
                      <td colSpan={2} className="text-left">
                        <div className="ml-6 min-w-44 [overflow-wrap:anywhere]">
                          <button className="text-left text-primary hover:underline"
                            onClick={() => onOpenSession(row.projectId, row.sessionId, row.worktreeId)}>
                            {row.title || row.sessionId} <ArrowUpRight className="inline size-3" />
                          </button>
                          <div className="mt-1 text-xs text-muted-foreground">
                            {models && (names.get(row.projectId) ?? row.projectId) + " / "}{row.worktreeName} · {row.provider ?? "Unknown"} · {row.model ?? "Unknown"}
                          </div>
                        </div>
                      </td>
                      {activity ? <ActivityCells counts={row} /> : <TokenCells usage={tokenTotals([row])} sessions={1} />}
                    </tr>
                  ))}
                </Fragment>
              ))}
            </tbody>
            <tfoot className="border-t bg-muted/30 font-medium">
              <tr>
                <th scope="row" className="text-left">Total</th>
                <td>{models ? report.usage.measured : report.totals.sessions}</td>
                {activity ? <ActivityCells counts={report.totals} /> :
                  <TokenCells usage={report.usage} sessions={models ? report.usage.measured : report.totals.sessions} />}
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </section>
  );
}

function TokenCells({ usage, sessions }: { usage: ReturnType<typeof tokenTotals>; sessions: number }) {
  return <>
    {[usage.input, usage.cached, usage.writes, usage.output, usage.total].map((value, i) => (
      <td key={columns[i]} title={usage.measured ? value.toLocaleString() : "No usage data"}>
        {usage.measured ? compact.format(value) : "—"}
      </td>
    ))}
    <td className="whitespace-nowrap font-medium">
      {formatCost(usage.costUsd)}
      {usage.costUsd !== null && usage.priced < sessions &&
        <div className="text-xs font-normal text-muted-foreground">Partial</div>}
    </td>
  </>;
}

function ActivityCells({ counts }: { counts: UsageCounts }) {
  return <>
    <td>{counts.prompts.toLocaleString()}</td>
    <td>{counts.toolCalls.toLocaleString()}</td>
    <td>{counts.failures.toLocaleString()}</td>
  </>;
}

export function formatCost(usd: number | null) {
  if (usd === null) return "—";
  if (usd > 0 && usd < 0.01) return "<$0.01";
  return usd.toLocaleString("en-US", { style: "currency", currency: "USD" });
}
