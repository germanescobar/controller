export interface UsageCounts {
  prompts: number;
  toolCalls: number;
  failures: number;
}

export interface SessionUsage extends UsageCounts {
  projectId: string;
  worktreeId: string;
  worktreeName: string;
  sessionId: string;
  title?: string;
  provider: string | null;
  model: string | null;
  lastActivity: number;
}
