/** @deprecated Use `PiTaskOptions`. Will be removed in the next release. */
export interface DshTaskOptions {
  cwd: string;
  task: string;
  model?: string;
  endpoint?: string;
  apiKey?: string;
  profile?: string;
  timeoutMs?: number;
  verbose?: boolean;
  maxIterations?: number;
}
/** @deprecated Use `PiTaskResult`. Will be removed in the next release. */
export interface DshTaskResult {
  status: "SUCCESS" | "FAILED" | "TIMED_OUT" | "CANCELLED";
  taskId: string;
  cwd: string;
  task: string;
  durationMs: number;
  summary: string;
  reasoning: string;
  filesChanged: string[];
  gitDiffSummary: string;
  exitCode: number | null;
  error?: string;
  rawOutput?: string;
}
/** @deprecated Use `PiDoctorReport`. Will be removed in the next release. */
export interface DshDoctorReport {
  status: "HEALTHY" | "DEGRADED" | "DOWN";
  dshBinary: { installed: boolean; path?: string; version?: string };
  settings: { found: boolean; path: string; defaultModel?: { provider: string; model: string } };
  modelEndpoint: { url: string; reachable: boolean; statusCode?: number; error?: string };
  webUi: { running: boolean; port: number; url: string; pid?: number };
}
/** @deprecated Legacy DSH session metadata. Will be removed in the next release. */
export interface DshSessionInfo {
  sessionId: string;
  workspace: string;
  directory: string;
  lastModified: string;
  sizeBytes: number;
}
export interface PiWebStatus {
  running: boolean;
  port: number;
  url: string;
  pid?: number;
  activeTasksCount?: number;
}
/** @deprecated Use `PiWebStatus`. Will be removed in the next release. */
export interface DshWebStatus extends PiWebStatus {
  recentSessionsCount?: number;
}
export interface VerificationCheck {
  name: string;
  command: string;
  required: boolean;
  passed: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}
export interface VerificationResult {
  passed: boolean;
  checks: VerificationCheck[];
}
/** @deprecated Use `PiReviewOptions`. Will be removed in the next release. */
export interface DshReviewOptions {
  cwd: string;
  brief: string;
  diff?: string;
  testCommand?: string;
  model?: string;
  endpoint?: string;
}
/** @deprecated Use `PiReviewResult`. Will be removed in the next release. */
export interface DshReviewResult {
  verdict: "APPROVED" | "NEEDS_REVISION";
  summary: string;
  diffInspected: string;
  specCompliance: {
    compliant: boolean;
    missingRequirements: string[];
    unrequestedChanges: string[];
  };
  qualityAudit: {
    issues: Array<{
      severity: "CRITICAL" | "IMPORTANT" | "MINOR";
      description: string;
      file?: string;
    }>;
    strengths: string[];
  };
  testResults?: { command: string; passed: boolean; output: string };
  verification?: VerificationResult;
}
export interface ProviderConfig {
  id: string;
  name: string;
  baseUrl: string;
  defaultModel: string;
  apiKey?: string;
  authHeader?: string;
}
export interface PiTaskOptions {
  cwd: string;
  task: string;
  provider?: string;
  model?: string;
  endpoint?: string;
  apiKey?: string;
  timeoutMs?: number;
  verbose?: boolean;
  maxIterations?: number;
  maxOutputBytes?: number;
  maxTokensEstimate?: number;
}
export interface TaskMetricsSummary {
  repairRounds: number;
  durationMs: number;
  estimatedWorkerTokens: number;
  estimatedPaidTokensSaved: number;
}
export type PiLimitExceeded = "TIMEOUT" | "OUTPUT_BYTES" | "TOKENS_ESTIMATE";
export interface PiTaskResult {
  status: "SUCCESS" | "FAILED" | "TIMED_OUT" | "CANCELLED";
  taskId: string;
  cwd: string;
  task: string;
  durationMs: number;
  filesChanged: string[];
  diffSummary: string;
  rawDiff: string;
  diffTruncated?: boolean;
  diffTotalBytes?: number;
  worktreePath?: string;
  warnings?: string[];
  output: string;
  error?: string;
  verification?: VerificationResult;
  review?: PiReviewResult;
  iteration?: number;
  totalOutputBytes?: number;
  estimatedTokens?: number;
  metrics?: TaskMetricsSummary;
  limitExceeded?: PiLimitExceeded;
}
export interface PiReviewOptions {
  cwd: string;
  brief: string;
  diff?: string;
  diffTruncated?: boolean;
  testCommand?: string;
  provider?: string;
  model?: string;
  endpoint?: string;
  apiKey?: string;
  skipVerification?: boolean;
}
export interface PiReviewResult {
  verdict: "APPROVED" | "NEEDS_REVISION";
  summary: string;
  diffInspected: string;
  specCompliance: {
    compliant: boolean;
    missingRequirements: string[];
    unrequestedChanges: string[];
  };
  qualityAudit: {
    issues: Array<{
      severity: "CRITICAL" | "IMPORTANT" | "MINOR";
      description: string;
      file?: string;
    }>;
    strengths: string[];
  };
  testResults?: { command: string; passed: boolean; output: string };
  verification?: VerificationResult;
}
export interface PiDoctorReport {
  status: "HEALTHY" | "DEGRADED" | "DOWN";
  piBinary: { installed: boolean; path?: string; version?: string };
  providers: Array<{
    id: string;
    name: string;
    baseUrl: string;
    model: string;
    reachable: boolean;
    latencyMs?: number;
    error?: string;
  }>;
}
