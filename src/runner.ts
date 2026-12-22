import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  snapshotGit,
  diffWorkerChanges,
  findGitRepositories,
  findGitRoot,
  ensureLocalGitExclude,
  isWorkingTreeDirty,
  type GitSnapshot,
} from "./git.js";
import { cleanupTaskWorktree, createTaskWorktree, type WorktreeInfo } from "./worktree.js";
import { resolvePiBinary } from "./pi-bin.js";
import { resolveProvider, validateEndpointOverride } from "./providers.js";
import {
  cleanupTaskWorktreeByPath,
  getTask,
  sweepStaleResources,
  upsertTask,
} from "./task-store.js";
import { runVerificationPipeline } from "./verify.js";
import { runPiReview } from "./review.js";
import { sanitizedEnvironment } from "./security.js";
import { resolveSandboxInvocation } from "./sandbox.js";
import { loadRepoConfig } from "./repo-config.js";
import { buildTaskMetrics } from "./metrics.js";
import type {
  DshTaskOptions,
  DshTaskResult,
  PiLimitExceeded,
  PiTaskOptions,
  PiTaskResult,
} from "./types.js";
import { emitTaskEvent } from "./web.js";

const DEFAULT_TIMEOUT_MS = 1_800_000; // 30 minutes
const MAX_TIMEOUT_MS = 7_200_000; // 2 hours
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_MAX_TOKENS_ESTIMATE = 250_000;

export interface ActiveTaskRecord {
  child: ChildProcess;
  cwd: string;
  task: string;
  startTime: number;
  worktree?: WorktreeInfo;
}

const activeTasks = new Map<string, ActiveTaskRecord>();
const activeVerificationControllers = new Map<string, AbortController>();
const cancelledTaskIds = new Set<string>();
const taskBaselines = new Map<string, GitSnapshot>();
let recovered = false;

function ensureRecovered(): void {
  if (!recovered) {
    sweepStaleResources();
    recovered = true;
  }
}

export function resetRecoveryState(): void {
  recovered = false;
}

export function registerActiveTask(taskId: string, record: ActiveTaskRecord): void {
  activeTasks.set(taskId, record);
}

export function unregisterActiveTask(taskId: string): void {
  activeTasks.delete(taskId);
}

export function listActiveTasks(): Array<{
  taskId: string;
  cwd: string;
  task: string;
  runningSec: number;
}> {
  ensureRecovered();
  const now = Date.now();
  return [...activeTasks.entries()].map(([taskId, record]) => ({
    taskId,
    cwd: record.cwd,
    task: record.task,
    runningSec: Math.floor((now - record.startTime) / 1000),
  }));
}

function isChildAlive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

function killChildProcess(child: ChildProcess, graceMs = 3000): void {
  try {
    child.kill("SIGTERM");
  } catch {}
  const killer = setTimeout(() => {
    try {
      if (isChildAlive(child)) child.kill("SIGKILL");
    } catch {}
  }, graceMs);
  killer.unref();
}

export function cancelPiTask(taskId: string): boolean {
  const record = activeTasks.get(taskId);
  const verifyController = activeVerificationControllers.get(taskId);
  if (!record && !verifyController) return false;

  cancelledTaskIds.add(taskId);
  if (verifyController) {
    verifyController.abort();
    activeVerificationControllers.delete(taskId);
  }
  if (record) {
    killChildProcess(record.child, 1000);
    activeTasks.delete(taskId);
    taskBaselines.delete(taskId);
    upsertTask({
      id: taskId,
      status: "CANCELLED",
      task: record.task,
      cwd: record.cwd,
      worktree: record.worktree?.path,
      createdAt: record.startTime,
      startedAt: record.startTime,
      finishedAt: Date.now(),
      retryCount: 0,
      changedFiles: [],
    });
  }
  emitTaskEvent({ type: "task_cancelled", taskId });
  return true;
}

/** @deprecated Use `cancelPiTask`. Will be removed in the next release. */
export const cancelDshTask = cancelPiTask;

function validateWorkspace(cwd: string): string {
  if (!isAbsolute(cwd)) throw new Error("Workspace path must be absolute");
  const resolved = resolve(cwd);
  const configured = (process.env.PI_WORKSPACE_ROOTS || "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean)
    .map((v) => resolve(v));
  if (
    configured.length &&
    !configured.some((root) => {
      const rel = relative(root, resolved);
      return resolved === root || (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel));
    })
  )
    throw new Error(`Workspace is outside the configured allowlist: ${resolved}`);
  return resolved;
}

export function buildPiRunnerEnv(
  options: PiTaskOptions & { endpoint?: string; apiKey?: string }
): NodeJS.ProcessEnv {
  const providerConfig = resolveProvider(options.provider);
  const { baseUrl, allowProviderApiKey } = validateEndpointOverride(
    options.endpoint,
    providerConfig
  );
  const apiKey = options.apiKey || (allowProviderApiKey ? providerConfig.apiKey : undefined);
  const env: NodeJS.ProcessEnv = { ...sanitizedEnvironment(), OPENAI_BASE_URL: baseUrl };
  if (apiKey) env.OPENAI_API_KEY = apiKey;
  if (providerConfig.id === "nvidia-nim" && apiKey) env.NVIDIA_API_KEY = apiKey;
  if (providerConfig.id === "openrouter" && apiKey) env.OPENROUTER_API_KEY = apiKey;
  if (providerConfig.id === "freetoken") {
    env.FREETOKEN_BASE_URL = baseUrl;
    if (apiKey) env.FREETOKEN_API_KEY = apiKey;
  }
  return env;
}

export const buildRunnerEnv = buildPiRunnerEnv;

function estimateTokensFromChars(chars: number): number {
  return Math.ceil(Math.max(0, chars) / 4);
}

function resolvePositiveInt(
  value: number | undefined,
  envVal: string | undefined,
  fallback: number
): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  const parsed = parseInt(envVal || "", 10);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return fallback;
}

function buildSpawnInvocation(
  piBin: string,
  piArgs: string[],
  childEnv: NodeJS.ProcessEnv,
  agentCwd: string
): { command: string; args: string[]; env: NodeJS.ProcessEnv; shell: boolean } {
  const invocation = resolveSandboxInvocation(piBin, piArgs, childEnv, agentCwd);
  if (invocation.mode === "none" && /\.(mjs|cjs|js)$/i.test(invocation.command)) {
    return {
      command: process.execPath,
      args: [invocation.command, ...invocation.args],
      env: invocation.env,
      shell: false,
    };
  }
  const useShell =
    invocation.mode === "none" &&
    process.platform === "win32" &&
    /\.(cmd|bat)$/i.test(invocation.command);
  return {
    command: invocation.command,
    args: invocation.args,
    env: invocation.env,
    shell: useShell,
  };
}

interface ExecuteOnceContext {
  taskId: string;
  taskText: string;
  iteration: number;
  remainingMs: number;
  maxOutputBytes: number;
  maxTokensEstimate: number;
  priorOutputBytes: number;
  priorPromptAndOutputChars: number;
  warnings: string[];
}

async function executeOnce(options: PiTaskOptions, ctx: ExecuteOnceContext): Promise<PiTaskResult> {
  const { cwd } = options;
  const { taskId, taskText, iteration, remainingMs, maxOutputBytes, maxTokensEstimate, warnings } =
    ctx;
  const startTime = Date.now();
  const providerConfig = resolveProvider(options.provider);
  const effectiveModel = options.model
    ? options.provider && !options.model.includes("/")
      ? `${providerConfig.id}/${options.model}`
      : options.model
    : `${providerConfig.id}/${providerConfig.defaultModel}`;
  const childEnv = buildPiRunnerEnv(options);
  const repositoryRoot = findGitRoot(cwd);
  let worktree: WorktreeInfo | undefined;
  let agentCwd = cwd;
  if (repositoryRoot) {
    worktree = createTaskWorktree(repositoryRoot, taskId);
    const cwdRelativeToRoot = relative(
      realpathSync.native(repositoryRoot),
      realpathSync.native(cwd)
    );
    agentCwd = cwdRelativeToRoot ? join(worktree.path, cwdRelativeToRoot) : worktree.path;
  }
  const repos = findGitRepositories(agentCwd);
  for (const repo of repos) ensureLocalGitExclude(repo, ".pi-live.md");
  const beforeSnapshot = taskBaselines.get(taskId) || snapshotGit(agentCwd);
  if (!taskBaselines.has(taskId)) taskBaselines.set(taskId, beforeSnapshot);
  upsertTask({
    id: taskId,
    status: "RUNNING",
    task: taskText,
    cwd,
    worktree: worktree?.path,
    provider: providerConfig.id,
    model: effectiveModel,
    createdAt: startTime,
    startedAt: startTime,
    retryCount: Math.max(0, iteration - 1),
    changedFiles: [],
  });
  emitTaskEvent({ type: "task_running", taskId, iteration, cwd: agentCwd, model: effectiveModel });

  return new Promise<PiTaskResult>((resolveResult) => {
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let promptAndOutputChars = ctx.priorPromptAndOutputChars + taskText.length;
    let timedOut = false;
    let limitExceeded: PiLimitExceeded | undefined;
    let limitError: string | undefined;
    let settled = false;

    const finish = async (
      status: "SUCCESS" | "FAILED" | "TIMED_OUT",
      code: number | null,
      error?: string
    ) => {
      if (settled) return;
      settled = true;
      unregisterActiveTask(taskId);
      const durationMs = Date.now() - startTime;
      const totalOutputBytes = ctx.priorOutputBytes + outputBytes;
      const estimatedTokens = estimateTokensFromChars(promptAndOutputChars);

      if (cancelledTaskIds.has(taskId)) {
        upsertTask({
          id: taskId,
          status: "CANCELLED",
          task: taskText,
          cwd,
          worktree: worktree?.path,
          provider: providerConfig.id,
          model: effectiveModel,
          createdAt: startTime,
          startedAt: startTime,
          finishedAt: Date.now(),
          durationMs,
          exitCode: code,
          retryCount: Math.max(0, iteration - 1),
          changedFiles: [],
          error: "Task cancelled by caller.",
          totalOutputBytes,
          estimatedTokens,
        });
        resolveResult({
          status: "CANCELLED",
          taskId,
          cwd,
          task: taskText,
          durationMs,
          filesChanged: [],
          diffSummary: "Task cancelled",
          rawDiff: "",
          diffTruncated: false,
          diffTotalBytes: 0,
          worktreePath: worktree?.path,
          warnings: warnings.length > 0 ? warnings : undefined,
          output: stdout.trim(),
          error: "Task cancelled by caller.",
          iteration,
          totalOutputBytes,
          estimatedTokens,
        });
        return;
      }

      const d = diffWorkerChanges(agentCwd, beforeSnapshot);
      const verifyController = new AbortController();
      activeVerificationControllers.set(taskId, verifyController);
      let verification;
      try {
        verification =
          limitExceeded || status === "TIMED_OUT"
            ? { passed: false, checks: [] }
            : await runVerificationPipeline(agentCwd, { signal: verifyController.signal });
      } finally {
        activeVerificationControllers.delete(taskId);
      }

      if (cancelledTaskIds.has(taskId)) {
        resolveResult({
          status: "CANCELLED",
          taskId,
          cwd,
          task: taskText,
          durationMs: Date.now() - startTime,
          filesChanged: d.filesChanged,
          diffSummary: d.diffSummary,
          rawDiff: d.rawDiff,
          diffTruncated: d.diffTruncated,
          diffTotalBytes: d.diffTotalBytes,
          worktreePath: worktree?.path,
          warnings: warnings.length > 0 ? warnings : undefined,
          output: stdout.trim(),
          error: "Task cancelled by caller.",
          verification,
          iteration,
          totalOutputBytes,
          estimatedTokens,
        });
        return;
      }

      const finalStatus = status === "SUCCESS" && !verification.passed ? "FAILED" : status;
      const finalError =
        limitError ||
        (finalStatus === "FAILED" && status === "SUCCESS"
          ? "Deterministic verification failed"
          : error);
      emitTaskEvent({ type: "task_verifying", taskId, iteration, verification });
      emitTaskEvent({
        type: "task_finished",
        taskId,
        status: finalStatus,
        durationMs,
        filesChanged: d.filesChanged,
        verification,
      });
      upsertTask({
        id: taskId,
        status: finalStatus === "SUCCESS" ? "REVIEWING" : "FAILED",
        task: taskText,
        cwd,
        worktree: worktree?.path,
        provider: providerConfig.id,
        model: effectiveModel,
        createdAt: startTime,
        startedAt: startTime,
        finishedAt: finalStatus === "SUCCESS" ? undefined : Date.now(),
        durationMs,
        exitCode: code,
        retryCount: Math.max(0, iteration - 1),
        changedFiles: d.filesChanged,
        error: finalError,
        totalOutputBytes,
        estimatedTokens,
      });
      if (worktree && finalStatus !== "SUCCESS") {
        try {
          cleanupTaskWorktree(worktree, true);
        } catch {}
      }
      resolveResult({
        status: finalStatus,
        taskId,
        cwd,
        task: taskText,
        durationMs,
        filesChanged: d.filesChanged,
        diffSummary: d.diffSummary,
        rawDiff: d.rawDiff,
        diffTruncated: d.diffTruncated,
        diffTotalBytes: d.diffTotalBytes,
        worktreePath: worktree?.path,
        warnings: warnings.length > 0 ? warnings : undefined,
        output: stdout.trim(),
        error: finalError,
        verification,
        iteration,
        totalOutputBytes,
        estimatedTokens,
        ...(limitExceeded ? { limitExceeded } : {}),
      });
    };

    try {
      const piBin = resolvePiBinary() || "pi";
      const piArgs = ["--print", "--no-session", "--model", effectiveModel, taskText];
      const spawnSpec = buildSpawnInvocation(piBin, piArgs, childEnv, agentCwd);
      const child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd: agentCwd,
        env: spawnSpec.env,
        shell: spawnSpec.shell,
        stdio: ["ignore", "pipe", "pipe"],
      });
      registerActiveTask(taskId, { child, cwd: agentCwd, task: taskText, startTime, worktree });
      emitTaskEvent({
        type: "task_started",
        taskId,
        iteration,
        cwd: agentCwd,
        task: taskText,
        model: effectiveModel,
        startTime,
      });

      const timer = setTimeout(
        () => {
          timedOut = true;
          limitExceeded = "TIMEOUT";
          limitError = `Task exceeded wall-clock timeout (${remainingMs}ms)`;
          killChildProcess(child);
        },
        Math.max(100, remainingMs)
      );

      const onOutput = (chunk: Buffer, target: "stdout" | "stderr") => {
        const text = chunk.toString("utf-8");
        outputBytes += chunk.byteLength;
        promptAndOutputChars += text.length;

        if (!limitExceeded) {
          if (ctx.priorOutputBytes + outputBytes > maxOutputBytes) {
            limitExceeded = "OUTPUT_BYTES";
            limitError = `Task output exceeded limit (${maxOutputBytes} bytes)`;
            killChildProcess(child);
            return;
          }
          if (estimateTokensFromChars(promptAndOutputChars) > maxTokensEstimate) {
            limitExceeded = "TOKENS_ESTIMATE";
            limitError = `Task exceeded estimated token budget (${maxTokensEstimate} tokens)`;
            killChildProcess(child);
            return;
          }
        } else {
          return;
        }

        if (target === "stdout") stdout += text;
        else stderr += text;
        emitTaskEvent({ type: "log_delta", taskId, delta: text });
      };

      child.stdout.on("data", (chunk: Buffer) => onOutput(chunk, "stdout"));
      child.stderr.on("data", (chunk: Buffer) => onOutput(chunk, "stderr"));

      child.on("close", (code) => {
        clearTimeout(timer);
        if (timedOut) {
          void finish("TIMED_OUT", code, limitError);
        } else if (limitExceeded) {
          void finish("FAILED", code, limitError);
        } else {
          void finish(
            code === 0 ? "SUCCESS" : "FAILED",
            code,
            code !== 0 ? stderr.trim() || `Process exited with code ${code}` : undefined
          );
        }
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        void finish("FAILED", -1, `Failed to spawn Pi process ('${piBin}'): ${err.message}`);
      });
    } catch (error) {
      void finish("FAILED", -1, error instanceof Error ? error.message : String(error));
    }
  });
}

export async function runPiTask(options: PiTaskOptions): Promise<PiTaskResult> {
  ensureRecovered();
  const cwd = validateWorkspace(options.cwd);
  const warnings: string[] = [];

  const dirtyCheck = isWorkingTreeDirty(cwd);
  if (dirtyCheck.dirty) {
    if (process.env.PI_REQUIRE_CLEAN_WORKTREE === "true") {
      throw new Error(
        `Repository has ${dirtyCheck.entries.length} uncommitted change(s) and PI_REQUIRE_CLEAN_WORKTREE=true. Commit or stash changes first.`
      );
    }
    warnings.push(
      `Primary working tree has ${dirtyCheck.entries.length} uncommitted change(s); the isolated worktree starts from HEAD and excludes those local edits.`
    );
  }

  const repoConfig = loadRepoConfig(cwd);
  const configuredIterations =
    options.maxIterations ??
    repoConfig?.maxIterations ??
    parseInt(process.env.PI_MAX_ITERATIONS || "1", 10);
  const maxIterations = Math.max(1, Math.min(configuredIterations || 1, 3));

  const configuredTimeoutMs = resolvePositiveInt(
    options.timeoutMs ?? repoConfig?.timeoutMs,
    process.env.PI_MAX_TASK_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS
  );
  const totalTimeoutMs = Math.min(configuredTimeoutMs, MAX_TIMEOUT_MS);
  const maxOutputBytes = resolvePositiveInt(
    options.maxOutputBytes ?? repoConfig?.maxOutputBytes,
    process.env.PI_MAX_OUTPUT_BYTES,
    DEFAULT_MAX_OUTPUT_BYTES
  );
  const maxTokensEstimate = resolvePositiveInt(
    options.maxTokensEstimate ?? repoConfig?.maxTokensEstimate,
    process.env.PI_MAX_TASK_TOKENS,
    DEFAULT_MAX_TOKENS_ESTIMATE
  );

  const taskStartTime = Date.now();
  const deadlineAt = taskStartTime + totalTimeoutMs;
  const taskId = `pi-${taskStartTime.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  let prompt = options.task;
  let totalOutputBytes = 0;
  let totalChars = 0;
  let result: PiTaskResult | undefined;

  try {
    for (let iteration = 1; iteration <= maxIterations; iteration++) {
      if (cancelledTaskIds.has(taskId)) {
        break;
      }

      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        if (result) {
          result.status = "TIMED_OUT";
          result.limitExceeded = "TIMEOUT";
          result.error = `Task exceeded wall-clock timeout (${totalTimeoutMs}ms)`;
        }
        break;
      }

      result = await executeOnce(
        { ...options, cwd },
        {
          taskId,
          taskText: prompt,
          iteration,
          remainingMs,
          maxOutputBytes,
          maxTokensEstimate,
          priorOutputBytes: totalOutputBytes,
          priorPromptAndOutputChars: totalChars,
          warnings,
        }
      );
      totalOutputBytes = result.totalOutputBytes ?? totalOutputBytes;
      totalChars = (result.estimatedTokens ?? 0) * 4;

      if (result.status === "CANCELLED" || cancelledTaskIds.has(taskId)) {
        result.status = "CANCELLED";
        taskBaselines.delete(taskId);
        cancelledTaskIds.delete(taskId);
        return result;
      }

      if (result.limitExceeded) {
        taskBaselines.delete(taskId);
        return result;
      }

      if (result.status === "SUCCESS" && result.verification?.passed) {
        upsertTask({
          id: taskId,
          status: "REVIEWING",
          task: options.task,
          cwd,
          worktree: result.worktreePath,
          createdAt: taskStartTime,
          retryCount: iteration - 1,
          changedFiles: result.filesChanged,
          totalOutputBytes,
          estimatedTokens: result.estimatedTokens,
        });
        emitTaskEvent({ type: "task_reviewing", taskId, iteration });
        // Verification already ran against the isolated worktree inside executeOnce().
        const review = await runPiReview({
          cwd: result.worktreePath || result.cwd,
          brief: options.task,
          diff: result.rawDiff,
          diffTruncated: result.diffTruncated,
          provider: options.provider,
          model: options.model,
          endpoint: options.endpoint,
          apiKey: options.apiKey,
          skipVerification: true,
        });
        result.review = review;
        const totalDurationMs = Date.now() - taskStartTime;
        const metrics = buildTaskMetrics({
          brief: options.task,
          diff: result.rawDiff,
          output: result.output,
          durationMs: totalDurationMs,
          repairRounds: iteration - 1,
          estimatedWorkerTokens: result.estimatedTokens ?? 0,
        });
        result.metrics = metrics;
        if (review.verdict === "APPROVED") {
          upsertTask({
            id: taskId,
            status: "APPROVED",
            task: options.task,
            cwd,
            worktree: result.worktreePath,
            finishedAt: Date.now(),
            durationMs: totalDurationMs,
            retryCount: iteration - 1,
            changedFiles: result.filesChanged,
            reviewStatus: "APPROVED",
            totalOutputBytes,
            estimatedTokens: result.estimatedTokens,
            estimatedPaidTokensSaved: metrics.estimatedPaidTokensSaved,
          });
          taskBaselines.delete(taskId);
          return result;
        }
        upsertTask({
          id: taskId,
          status: "NEEDS_REVISION",
          task: options.task,
          cwd,
          worktree: result.worktreePath,
          finishedAt: Date.now(),
          durationMs: totalDurationMs,
          retryCount: iteration - 1,
          changedFiles: result.filesChanged,
          reviewStatus: "NEEDS_REVISION",
          error: review.summary,
          totalOutputBytes,
          estimatedTokens: result.estimatedTokens,
          estimatedPaidTokensSaved: metrics.estimatedPaidTokensSaved,
        });
        if (iteration >= maxIterations) {
          result.status = "FAILED";
          result.error = `Reviewer requested revision: ${review.summary}`;
          taskBaselines.delete(taskId);
          return result;
        }
        const reviewFindings = review.qualityAudit.issues
          .map((issue) => `${issue.severity}: ${issue.description}`)
          .join("\n");
        prompt = `${options.task}\n\nPrevious iteration failed review. Repair the implementation and re-run the required checks.\n\nReviewer findings:\n${reviewFindings.slice(0, 8000)}\n\nReviewer summary:\n${review.summary}`;
        emitTaskEvent({
          type: "task_retry",
          taskId,
          iteration: iteration + 1,
          reason: reviewFindings.slice(0, 2000),
        });
        continue;
      }

      if (iteration < maxIterations && !cancelledTaskIds.has(taskId)) {
        const failures =
          result.verification?.checks
            .filter((check) => check.required && !check.passed)
            .map((check) => `${check.name}: ${check.stderr || check.stdout}`)
            .join("\n") ||
          result.error ||
          "Unknown failure";
        prompt = `${options.task}\n\nPrevious iteration failed verification. Repair the implementation and re-run the required checks.\n\nVerification findings:\n${failures.slice(0, 8000)}`;
        emitTaskEvent({
          type: "task_retry",
          taskId,
          iteration: iteration + 1,
          reason: failures.slice(0, 2000),
        });
      }
    }
    taskBaselines.delete(taskId);
    cancelledTaskIds.delete(taskId);
    if (result && !result.metrics) {
      result.metrics = buildTaskMetrics({
        brief: options.task,
        diff: result.rawDiff,
        output: result.output,
        durationMs: Date.now() - taskStartTime,
        repairRounds: Math.max(0, (result.iteration ?? 1) - 1),
        estimatedWorkerTokens: result.estimatedTokens ?? 0,
      });
    }
    return result!;
  } catch (error) {
    taskBaselines.delete(taskId);
    cancelledTaskIds.delete(taskId);
    throw error;
  }
}

export function applyTaskWorktree(
  taskId: string,
  force = false
): { taskId: string; applied: boolean; filesApplied: string[]; message: string } {
  const task = getTask(taskId);
  if (!task) throw new Error(`Task '${taskId}' not found.`);
  if (!task.worktree || !existsSync(task.worktree)) {
    throw new Error(`No retained worktree found for task '${taskId}'.`);
  }

  const targetCwd = validateWorkspace(task.cwd);
  if (!force) {
    const dirty = isWorkingTreeDirty(targetCwd);
    if (dirty.dirty) {
      throw new Error(
        `Primary workspace has ${dirty.entries.length} uncommitted change(s). Commit/stash them or pass force: true.`
      );
    }
  }

  const patch = execFileSync("git", ["diff", "--binary", "HEAD"], {
    cwd: task.worktree,
    encoding: "buffer",
  });
  const untrackedRaw = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], {
    cwd: task.worktree,
    encoding: "utf-8",
  });
  const untrackedFiles = untrackedRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const filesApplied: string[] = [];

  if (patch.length > 0) {
    const applyRes = spawnSync("git", ["apply", "--binary", "-"], {
      cwd: targetCwd,
      input: patch,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (applyRes.status !== 0) {
      const stderr = String(applyRes.stderr || "").trim();
      throw new Error(`Failed to apply worktree patch: ${stderr || `exit ${applyRes.status}`}`);
    }
    const statOut = execFileSync("git", ["diff", "--name-only", "HEAD"], {
      cwd: task.worktree,
      encoding: "utf-8",
    });
    for (const file of statOut
      .split(/\r?\n/)
      .map((f) => f.trim())
      .filter(Boolean)) {
      filesApplied.push(file);
    }
  }

  for (const relFile of untrackedFiles) {
    const src = resolve(task.worktree, relFile);
    const dst = resolve(targetCwd, relFile);
    const relCheck = relative(targetCwd, dst);
    if (!relCheck || relCheck.startsWith("..") || isAbsolute(relCheck)) {
      throw new Error(`Refusing to copy file outside target workspace: ${relFile}`);
    }
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    if (!filesApplied.includes(relFile)) filesApplied.push(relFile);
  }

  cleanupTaskWorktreeByPath(task.worktree, targetCwd);
  upsertTask({ ...task, worktree: undefined });

  return {
    taskId,
    applied: true,
    filesApplied,
    message: `Applied ${filesApplied.length} file(s) from task ${taskId} and removed its worktree.`,
  };
}

export function discardTaskWorktree(taskId: string): {
  taskId: string;
  discarded: boolean;
  message: string;
} {
  const task = getTask(taskId);
  if (!task) throw new Error(`Task '${taskId}' not found.`);

  const removed = task.worktree ? cleanupTaskWorktreeByPath(task.worktree, task.cwd) : false;
  upsertTask({
    ...task,
    status: "CANCELLED",
    worktree: undefined,
    finishedAt: Date.now(),
    error: "Worktree discarded by caller.",
  });

  return {
    taskId,
    discarded: removed,
    message: removed
      ? `Discarded worktree for task ${taskId}.`
      : `Task ${taskId} had no remaining worktree on disk; marked discarded.`,
  };
}

/** @deprecated Use `runPiTask`. Will be removed in the next release. */
export async function runDshTask(options: DshTaskOptions): Promise<DshTaskResult & PiTaskResult> {
  const piResult = await runPiTask({
    cwd: options.cwd,
    task: options.task,
    model: options.model,
    endpoint: options.endpoint,
    apiKey: options.apiKey,
    timeoutMs: options.timeoutMs,
    verbose: options.verbose,
    maxIterations: options.maxIterations,
  });
  return {
    ...piResult,
    summary:
      piResult.output ||
      (piResult.status === "SUCCESS" ? "Task completed successfully." : "Task failed."),
    reasoning: "",
    gitDiffSummary: piResult.diffSummary,
    exitCode: piResult.status === "SUCCESS" ? 0 : 1,
    rawOutput: options.verbose ? piResult.output : undefined,
  };
}
