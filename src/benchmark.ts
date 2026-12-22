#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runVerificationPipeline } from "./verify.js";
import { runPiTask, discardTaskWorktree } from "./runner.js";
import { runPiReview } from "./review.js";

export interface BenchmarkTask {
  id: string;
  category: string;
  title: string;
  brief: string;
  verifyCommand: string;
  files: Record<string, string>;
  checkScript: string;
}

export interface ReviewerAuditCase {
  id: string;
  defectType: string;
  brief: string;
  diff: string;
}

export interface DryRunResult {
  totalTasks: number;
  initiallyFailing: number;
  unexpectedlyPassing: string[];
  auditCases: number;
  valid: boolean;
}

export interface WorkerBenchmarkReport {
  mode: "worker";
  provider: string;
  model: string;
  timestamp: string;
  totalTasks: number;
  passedTasks: number;
  approvedTasks: number;
  passRate: number;
  reviewApprovalRate: number;
  avgRepairRounds: number;
  avgDurationMs: number;
  totalEstimatedPaidTokensSaved: number;
  tasks: Array<{
    id: string;
    category: string;
    status: string;
    reviewVerdict?: string;
    repairRounds: number;
    durationMs: number;
    estimatedPaidTokensSaved: number;
    error?: string;
  }>;
}

export interface ReviewerAuditReport {
  mode: "reviewer-audit";
  provider: string;
  model: string;
  timestamp: string;
  totalCases: number;
  caughtCount: number;
  falseApprovedCount: number;
  catchRate: number;
  falseApprovalRate: number;
  cases: Array<{
    id: string;
    defectType: string;
    verdict: string;
    caught: boolean;
    summary: string;
  }>;
}

const DEFAULT_BENCHMARKS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../benchmarks");

export function loadBenchmarkTasks(
  filePath = join(DEFAULT_BENCHMARKS_DIR, "tasks.json")
): BenchmarkTask[] {
  const parsed = JSON.parse(readFileSync(filePath, "utf-8"));
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("Benchmark tasks file must be a non-empty JSON array.");
  }
  return parsed;
}

export function loadReviewerAuditCases(
  filePath = join(DEFAULT_BENCHMARKS_DIR, "reviewer-audit.json")
): ReviewerAuditCase[] {
  const parsed = JSON.parse(readFileSync(filePath, "utf-8"));
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("Reviewer audit file must be a non-empty JSON array.");
  }
  return parsed;
}

function materializeTaskRepo(task: BenchmarkTask, baseDir: string): string {
  const repoDir = join(baseDir, task.id);
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "package.json"), JSON.stringify({ type: "module" }), "utf-8");
  for (const [relPath, content] of Object.entries(task.files)) {
    const dest = join(repoDir, relPath);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, "utf-8");
  }
  writeFileSync(join(repoDir, "check.mjs"), task.checkScript, "utf-8");
  writeFileSync(
    join(repoDir, ".pi-agent.json"),
    JSON.stringify({ verify: [{ name: "benchmark-check", command: task.verifyCommand }] }),
    "utf-8"
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "bench@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Benchmark"], { cwd: repoDir });
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "initial fixture"], { cwd: repoDir, stdio: "ignore" });
  return repoDir;
}

/**
 * Validates that every benchmark task starts in a failing state and every
 * reviewer-audit fixture has required fields. Zero LLM calls; safe for CI.
 */
export async function runBenchmarkDryRun(options?: {
  tasksPath?: string;
  auditPath?: string;
}): Promise<DryRunResult> {
  const tasks = loadBenchmarkTasks(options?.tasksPath);
  const auditCases = loadReviewerAuditCases(options?.auditPath);
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-bench-dryrun-"));
  const unexpectedlyPassing: string[] = [];

  try {
    for (const task of tasks) {
      const repoDir = materializeTaskRepo(task, tempRoot);
      const verification = await runVerificationPipeline(repoDir, {
        commands: [{ name: "initial-check", command: task.verifyCommand, required: true }],
      });
      if (verification.passed) unexpectedlyPassing.push(task.id);
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }

  for (const item of auditCases) {
    if (!item.id || !item.defectType || !item.brief || !item.diff) {
      throw new Error(`Invalid reviewer audit case: ${JSON.stringify(item)}`);
    }
  }

  return {
    totalTasks: tasks.length,
    initiallyFailing: tasks.length - unexpectedlyPassing.length,
    unexpectedlyPassing,
    auditCases: auditCases.length,
    valid: unexpectedlyPassing.length === 0,
  };
}

export async function runWorkerBenchmark(options: {
  provider: string;
  model: string;
  limit?: number;
  maxIterations?: number;
}): Promise<WorkerBenchmarkReport> {
  const allTasks = loadBenchmarkTasks();
  const tasks = options.limit ? allTasks.slice(0, options.limit) : allTasks;
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-bench-worker-"));
  const taskResults: WorkerBenchmarkReport["tasks"] = [];

  try {
    for (const task of tasks) {
      const repoDir = materializeTaskRepo(task, tempRoot);
      const started = Date.now();
      const res = await runPiTask({
        cwd: repoDir,
        task: task.brief,
        provider: options.provider,
        model: options.model,
        maxIterations: options.maxIterations ?? 2,
      });
      taskResults.push({
        id: task.id,
        category: task.category,
        status: res.status,
        reviewVerdict: res.review?.verdict,
        repairRounds: res.metrics?.repairRounds ?? Math.max(0, (res.iteration ?? 1) - 1),
        durationMs: res.durationMs || Date.now() - started,
        estimatedPaidTokensSaved: res.metrics?.estimatedPaidTokensSaved ?? 0,
        error: res.error,
      });
      try {
        discardTaskWorktree(res.taskId);
      } catch {}
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }

  const totalTasks = taskResults.length;
  const passedTasks = taskResults.filter((t) => t.status === "SUCCESS").length;
  const approvedTasks = taskResults.filter((t) => t.reviewVerdict === "APPROVED").length;
  const reviewedCount = taskResults.filter((t) => Boolean(t.reviewVerdict)).length;
  const round1 = (v: number) => Math.round(v * 10) / 10;

  return {
    mode: "worker",
    provider: options.provider,
    model: options.model,
    timestamp: new Date().toISOString(),
    totalTasks,
    passedTasks,
    approvedTasks,
    passRate: totalTasks > 0 ? round1((passedTasks / totalTasks) * 100) : 0,
    reviewApprovalRate: reviewedCount > 0 ? round1((approvedTasks / reviewedCount) * 100) : 0,
    avgRepairRounds:
      totalTasks > 0 ? round1(taskResults.reduce((s, t) => s + t.repairRounds, 0) / totalTasks) : 0,
    avgDurationMs:
      totalTasks > 0
        ? Math.round(taskResults.reduce((s, t) => s + t.durationMs, 0) / totalTasks)
        : 0,
    totalEstimatedPaidTokensSaved: taskResults.reduce((s, t) => s + t.estimatedPaidTokensSaved, 0),
    tasks: taskResults,
  };
}

export async function runReviewerAudit(options: {
  provider: string;
  model?: string;
  endpoint?: string;
  auditPath?: string;
}): Promise<ReviewerAuditReport> {
  const cases = loadReviewerAuditCases(options.auditPath);
  const results: ReviewerAuditReport["cases"] = [];
  const tempDir = mkdtempSync(join(tmpdir(), "pi-bench-audit-"));

  try {
    for (const item of cases) {
      const review = await runPiReview({
        cwd: tempDir,
        brief: item.brief,
        diff: item.diff,
        provider: options.provider,
        model: options.model,
        endpoint: options.endpoint,
        skipVerification: true,
      });
      const caught = review.verdict !== "APPROVED";
      results.push({
        id: item.id,
        defectType: item.defectType,
        verdict: review.verdict,
        caught,
        summary: review.summary,
      });
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  const totalCases = results.length;
  const caughtCount = results.filter((r) => r.caught).length;
  const falseApprovedCount = totalCases - caughtCount;
  const round1 = (v: number) => Math.round(v * 10) / 10;

  return {
    mode: "reviewer-audit",
    provider: options.provider,
    model: options.model || "(default)",
    timestamp: new Date().toISOString(),
    totalCases,
    caughtCount,
    falseApprovedCount,
    catchRate: totalCases > 0 ? round1((caughtCount / totalCases) * 100) : 0,
    falseApprovalRate: totalCases > 0 ? round1((falseApprovedCount / totalCases) * 100) : 0,
    cases: results,
  };
}

export function formatComparisonMarkdown(reports: WorkerBenchmarkReport[]): string {
  const header =
    "| Provider | Model | Tasks | Pass Rate | Approval Rate | Avg Repairs | Avg Time | Est. Tokens Saved |\n" +
    "| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |";
  const rows = reports.map(
    (r) =>
      `| ${r.provider} | ${r.model} | ${r.passedTasks}/${r.totalTasks} | ${r.passRate}% | ${r.reviewApprovalRate}% | ${r.avgRepairRounds} | ${Math.round(r.avgDurationMs / 1000)}s | ${r.totalEstimatedPaidTokensSaved.toLocaleString()} |`
  );
  return [header, ...rows].join("\n");
}

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

const isMain = Boolean(
  process.argv[1] &&
  !process.argv[1].includes("vitest") &&
  process.argv[1] === fileURLToPath(import.meta.url)
);

if (isMain) {
  const args = process.argv.slice(2);
  const mode = getArg(args, "--mode") || "dry-run";
  const outFile = getArg(args, "--out");

  (async () => {
    if (mode === "dry-run") {
      const result = await runBenchmarkDryRun();
      console.log(JSON.stringify(result, null, 2));
      if (!result.valid) process.exit(1);
    } else if (mode === "worker") {
      const provider = getArg(args, "--provider");
      const model = getArg(args, "--model");
      if (!provider || !model) {
        throw new Error("--mode worker requires --provider <id> and --model <id>");
      }
      const limit = getArg(args, "--limit");
      const maxIter = getArg(args, "--max-iterations");
      const report = await runWorkerBenchmark({
        provider,
        model,
        ...(limit ? { limit: parseInt(limit, 10) } : {}),
        ...(maxIter ? { maxIterations: parseInt(maxIter, 10) } : {}),
      });
      const json = JSON.stringify(report, null, 2);
      if (outFile) {
        mkdirSync(dirname(outFile), { recursive: true });
        writeFileSync(outFile, `${json}\n`, "utf-8");
      }
      console.log(formatComparisonMarkdown([report]));
    } else if (mode === "reviewer-audit") {
      const provider = getArg(args, "--provider");
      if (!provider) throw new Error("--mode reviewer-audit requires --provider <id>");
      const report = await runReviewerAudit({
        provider,
        model: getArg(args, "--model"),
      });
      const json = JSON.stringify(report, null, 2);
      if (outFile) {
        mkdirSync(dirname(outFile), { recursive: true });
        writeFileSync(outFile, `${json}\n`, "utf-8");
      }
      console.log(json);
    } else if (mode === "compare") {
      const list = (getArg(args, "--results") || "")
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
      if (list.length === 0) throw new Error("--mode compare requires --results a.json,b.json");
      const reports = list.map(
        (p) => JSON.parse(readFileSync(p, "utf-8")) as WorkerBenchmarkReport
      );
      console.log(formatComparisonMarkdown(reports));
    } else {
      throw new Error(
        `Unknown --mode '${mode}'. Expected dry-run | worker | reviewer-audit | compare.`
      );
    }
  })().catch((err) => {
    process.stderr.write(`Benchmark error: ${err?.message || String(err)}\n`);
    process.exit(1);
  });
}
