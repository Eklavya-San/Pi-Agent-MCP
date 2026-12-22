import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export type PersistedTaskStatus =
  | "QUEUED"
  | "RUNNING"
  | "VERIFYING"
  | "REVIEWING"
  | "APPROVED"
  | "NEEDS_REVISION"
  | "FAILED"
  | "CANCELLED";

export interface PersistedTask {
  id: string;
  status: PersistedTaskStatus;
  task: string;
  cwd: string;
  worktree?: string;
  provider?: string;
  model?: string;
  createdAt?: number;
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
  exitCode?: number | null;
  retryCount: number;
  changedFiles: string[];
  reviewStatus?: "APPROVED" | "NEEDS_REVISION";
  error?: string;
  totalOutputBytes?: number;
  estimatedTokens?: number;
  estimatedPaidTokensSaved?: number;
}

export interface StaleSweepSummary {
  recoveredTasks: number;
  removedWorktrees: number;
  clearedLocks: number;
}

const LOCK_TIMEOUT_MS = 30_000;
const LOCK_RETRY_MS = 25;

function getStorePath(): string {
  return process.env.PI_TASK_STORE || join(homedir(), ".pi-agent-mcp", "tasks.json");
}

function getLockPath(): string {
  return `${getStorePath()}.lock`;
}

const sleepSync = (ms: number): void => {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
};

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

function isLockOwnedByDeadProcess(lockPath: string): boolean {
  try {
    const ownerFile = join(lockPath, "owner");
    if (!existsSync(ownerFile)) return false;
    const firstLine = readFileSync(ownerFile, "utf-8").split(/\r?\n/)[0]?.trim() || "";
    const pid = parseInt(firstLine, 10);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    return !isPidAlive(pid);
  } catch {
    return false;
  }
}

function clearLockIfStale(lockPath: string): boolean {
  if (!existsSync(lockPath)) return false;
  try {
    if (
      isLockOwnedByDeadProcess(lockPath) ||
      Date.now() - statSync(lockPath).mtimeMs > LOCK_TIMEOUT_MS
    ) {
      rmSync(lockPath, { recursive: true, force: true });
      return true;
    }
  } catch {}
  return false;
}

function readStore(): PersistedTask[] {
  try {
    const parsed = JSON.parse(readFileSync(getStorePath(), "utf-8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeStore(tasks: PersistedTask[]): void {
  const storePath = getStorePath();
  mkdirSync(dirname(storePath), { recursive: true });
  const temp = `${storePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, JSON.stringify(tasks.slice(-500), null, 2), { mode: 0o600 });
  renameSync(temp, storePath);
}

function acquireLock(): () => void {
  const lockPath = getLockPath();
  mkdirSync(dirname(lockPath), { recursive: true });
  const started = Date.now();
  while (true) {
    try {
      mkdirSync(lockPath);
      writeFileSync(join(lockPath, "owner"), `${process.pid}\n${Date.now()}\n`, { mode: 0o600 });
      return () => {
        try {
          rmSync(lockPath, { recursive: true, force: true });
        } catch {}
      };
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
      if (clearLockIfStale(lockPath)) continue;
      if (Date.now() - started >= LOCK_TIMEOUT_MS)
        throw new Error("Timed out acquiring task-store lock", { cause: error });
      sleepSync(LOCK_RETRY_MS);
    }
  }
}

export function cleanupTaskWorktreeByPath(worktreePath?: string, repositoryCwd?: string): boolean {
  if (!worktreePath || !isAbsolute(worktreePath)) return false;
  const path = resolve(worktreePath);
  const taskId = path.split(/[\\/]/).pop() || "";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(taskId)) return false;
  const worktreesRoot = resolve(path, "..");
  if (relative(worktreesRoot, path) !== taskId) return false;

  let workspaceRoot: string | undefined;
  const externalRoot = (process.env.PI_WORKTREE_ROOT || "").trim();
  const isDefaultLayout =
    worktreesRoot.split(/[\\/]/).pop() === "worktrees" &&
    [".pi", ".dsh"].includes(resolve(worktreesRoot, "..").split(/[\\/]/).pop() || "");

  if (isDefaultLayout) {
    workspaceRoot = resolve(worktreesRoot, "..", "..");
  } else if (externalRoot && repositoryCwd && isAbsolute(repositoryCwd)) {
    const relToExternal = relative(resolve(externalRoot), path);
    if (relToExternal && !relToExternal.startsWith("..") && !isAbsolute(relToExternal)) {
      workspaceRoot = resolve(repositoryCwd);
    }
  }

  if (!workspaceRoot || !existsSync(path)) return false;
  try {
    execFileSync("git", ["worktree", "remove", "--force", path], {
      cwd: workspaceRoot,
      encoding: "utf-8",
      stdio: "ignore",
    });
    return true;
  } catch {
    try {
      rmSync(path, { recursive: true, force: true });
      execFileSync("git", ["worktree", "prune"], { cwd: workspaceRoot, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }
}

export function upsertTask(task: PersistedTask): void {
  const release = acquireLock();
  try {
    const tasks = readStore();
    const index = tasks.findIndex((item) => item.id === task.id);
    const merged = index >= 0 ? { ...tasks[index], ...task } : task;
    if (index >= 0) tasks[index] = merged;
    else tasks.push(merged);
    writeStore(tasks);
    if (merged.status === "APPROVED" && process.env.PI_CLEANUP_ON_APPROVE === "true") {
      cleanupTaskWorktreeByPath(merged.worktree, merged.cwd);
    }
  } finally {
    release();
  }
}

export function getTask(taskId: string): PersistedTask | undefined {
  return readStore().find((task) => task.id === taskId);
}

export function listPersistedTasks(limit = 100): PersistedTask[] {
  return readStore()
    .slice(-Math.max(1, Math.min(limit, 500)))
    .reverse();
}

export function recoverInterruptedTasks(): PersistedTask[] {
  const release = acquireLock();
  try {
    const tasks = readStore();
    let changed = false;
    for (const task of tasks) {
      if (["QUEUED", "RUNNING", "VERIFYING", "REVIEWING"].includes(task.status)) {
        task.status = "FAILED";
        task.finishedAt = Date.now();
        task.error = "Task interrupted by process restart.";
        changed = true;
      }
    }
    if (changed) writeStore(tasks);
    return tasks;
  } finally {
    release();
  }
}

/**
 * Reclaims stale dead-PID lock files, marks interrupted tasks as FAILED,
 * removes leftover worktrees for APPROVED tasks, and optionally prunes
 * FAILED/CANCELLED worktrees older than `PI_ORPHAN_WORKTREE_TTL_MS`.
 */
export function sweepStaleResources(): StaleSweepSummary {
  const clearedLocks = clearLockIfStale(getLockPath()) ? 1 : 0;
  const ttlRaw = parseInt(process.env.PI_ORPHAN_WORKTREE_TTL_MS || "", 10);
  const orphanTtlMs = Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : null;
  const now = Date.now();

  const release = acquireLock();
  let recoveredTasks = 0;
  let removedWorktrees = 0;
  try {
    const tasks = readStore();
    let changed = false;
    for (const task of tasks) {
      if (["QUEUED", "RUNNING", "VERIFYING", "REVIEWING"].includes(task.status)) {
        task.status = "FAILED";
        task.finishedAt = now;
        task.error = "Task interrupted by process restart.";
        recoveredTasks += 1;
        changed = true;
      }
      if (
        task.status === "APPROVED" &&
        task.worktree &&
        process.env.PI_CLEANUP_ON_APPROVE === "true"
      ) {
        if (cleanupTaskWorktreeByPath(task.worktree, task.cwd)) removedWorktrees += 1;
      } else if (
        orphanTtlMs !== null &&
        (task.status === "FAILED" || task.status === "CANCELLED" || task.status === "APPROVED") &&
        task.worktree &&
        task.finishedAt &&
        now - task.finishedAt > orphanTtlMs
      ) {
        if (cleanupTaskWorktreeByPath(task.worktree, task.cwd)) removedWorktrees += 1;
      }
    }
    if (changed) writeStore(tasks);
  } finally {
    release();
  }

  return { recoveredTasks, removedWorktrees, clearedLocks };
}
