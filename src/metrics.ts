import type { PersistedTask } from "./task-store.js";

export interface TaskMetrics {
  repairRounds: number;
  durationMs: number;
  estimatedWorkerTokens: number;
  estimatedPaidTokensSaved: number;
}

export interface AggregateMetrics {
  totalTasks: number;
  completedTasks: number;
  approvedTasks: number;
  failedTasks: number;
  cancelledTasks: number;
  reviewedTasks: number;
  passRate: number;
  reviewApprovalRate: number;
  avgRepairRounds: number;
  avgDurationMs: number;
  totalEstimatedWorkerTokens: number;
  totalEstimatedPaidTokensSaved: number;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Estimates paid frontier tokens avoided compared with the planner emitting
 * the diff and task output directly. Transparently approximate (chars / 4).
 */
export function estimatePaidTokensSaved(brief: string, diff: string, output: string): number {
  const briefTokens = Math.ceil(brief.length / 4);
  const generatedTokens = Math.ceil((diff.length + output.length) / 4);
  return Math.max(0, generatedTokens - briefTokens);
}

export function buildTaskMetrics(params: {
  brief: string;
  diff: string;
  output: string;
  durationMs: number;
  repairRounds: number;
  estimatedWorkerTokens: number;
}): TaskMetrics {
  return {
    repairRounds: Math.max(0, params.repairRounds),
    durationMs: Math.max(0, params.durationMs),
    estimatedWorkerTokens: Math.max(0, params.estimatedWorkerTokens),
    estimatedPaidTokensSaved: estimatePaidTokensSaved(params.brief, params.diff, params.output),
  };
}

export function computeAggregateMetrics(tasks: PersistedTask[]): AggregateMetrics {
  const totalTasks = tasks.length;
  const completed = tasks.filter((t) =>
    ["APPROVED", "NEEDS_REVISION", "FAILED", "CANCELLED"].includes(t.status)
  );
  const completedTasks = completed.length;
  const approvedTasks = tasks.filter((t) => t.status === "APPROVED").length;
  const failedTasks = tasks.filter(
    (t) => t.status === "FAILED" || t.status === "NEEDS_REVISION"
  ).length;
  const cancelledTasks = tasks.filter((t) => t.status === "CANCELLED").length;
  const reviewed = tasks.filter(
    (t) => t.reviewStatus === "APPROVED" || t.reviewStatus === "NEEDS_REVISION"
  );
  const reviewedTasks = reviewed.length;
  const reviewApproved = reviewed.filter((t) => t.reviewStatus === "APPROVED").length;

  const totalRepairRounds = completed.reduce((sum, t) => sum + Math.max(0, t.retryCount || 0), 0);
  const durationItems = tasks.filter(
    (t) => typeof t.durationMs === "number" && Number.isFinite(t.durationMs)
  );
  const totalDurationMs = durationItems.reduce((sum, t) => sum + (t.durationMs || 0), 0);

  const totalEstimatedWorkerTokens = tasks.reduce(
    (sum, t) => sum + Math.max(0, t.estimatedTokens || 0),
    0
  );
  const totalEstimatedPaidTokensSaved = tasks.reduce(
    (sum, t) => sum + Math.max(0, t.estimatedPaidTokensSaved || 0),
    0
  );

  return {
    totalTasks,
    completedTasks,
    approvedTasks,
    failedTasks,
    cancelledTasks,
    reviewedTasks,
    passRate: completedTasks > 0 ? round1((approvedTasks / completedTasks) * 100) : 0,
    reviewApprovalRate: reviewedTasks > 0 ? round1((reviewApproved / reviewedTasks) * 100) : 0,
    avgRepairRounds: completedTasks > 0 ? round1(totalRepairRounds / completedTasks) : 0,
    avgDurationMs:
      durationItems.length > 0 ? Math.round(totalDurationMs / durationItems.length) : 0,
    totalEstimatedWorkerTokens,
    totalEstimatedPaidTokensSaved,
  };
}
