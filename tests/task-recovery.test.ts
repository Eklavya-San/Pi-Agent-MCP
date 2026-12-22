import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskWorktree } from "../src/worktree.js";
import { getTask, sweepStaleResources, upsertTask } from "../src/task-store.js";

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "base\n", "utf-8");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
}

describe("startup stale-lock and leftover worktree cleanup", () => {
  let tempDir: string;
  let storeFile: string;
  let origStore: string | undefined;
  let origTtl: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "pi-recovery-"));
    storeFile = join(tempDir, "tasks.json");
    origStore = process.env.PI_TASK_STORE;
    origTtl = process.env.PI_ORPHAN_WORKTREE_TTL_MS;
    process.env.PI_TASK_STORE = storeFile;
    delete process.env.PI_ORPHAN_WORKTREE_TTL_MS;
    delete process.env.PI_CLEANUP_ON_APPROVE;
  });

  afterEach(() => {
    if (origStore === undefined) delete process.env.PI_TASK_STORE;
    else process.env.PI_TASK_STORE = origStore;
    if (origTtl === undefined) delete process.env.PI_ORPHAN_WORKTREE_TTL_MS;
    else process.env.PI_ORPHAN_WORKTREE_TTL_MS = origTtl;
    delete process.env.PI_CLEANUP_ON_APPROVE;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("reclaims dead-PID locks immediately, marks interrupted tasks FAILED, and removes approved leftovers", () => {
    const repo = join(tempDir, "repo");
    mkdirSync(repo, { recursive: true });
    initGitRepo(repo);

    const approvedWt = createTaskWorktree(repo, "approved-leftover");
    const failedWt = createTaskWorktree(repo, "failed-retained");

    // Seed store directly with an interrupted task, an approved task whose worktree remained,
    // and a failed task whose worktree should be preserved when TTL is unset.
    writeFileSync(
      storeFile,
      JSON.stringify([
        {
          id: "interrupted-1",
          status: "RUNNING",
          task: "crash mid-run",
          cwd: repo,
          retryCount: 0,
          changedFiles: [],
        },
        {
          id: "approved-leftover",
          status: "APPROVED",
          task: "already approved",
          cwd: repo,
          worktree: approvedWt.path,
          retryCount: 0,
          changedFiles: [],
        },
        {
          id: "failed-retained",
          status: "FAILED",
          task: "inspect me",
          cwd: repo,
          worktree: failedWt.path,
          finishedAt: Date.now() - 10_000,
          retryCount: 0,
          changedFiles: [],
        },
      ]),
      "utf-8"
    );

    // Plant a fresh lock owned by a non-existent PID
    const lockDir = `${storeFile}.lock`;
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, "owner"), "999999\n1\n", "utf-8");

    // By default APPROVED worktrees are retained until explicitly applied/discarded
    const summary = sweepStaleResources();
    expect(summary.clearedLocks).toBe(1);
    expect(summary.recoveredTasks).toBe(1);
    expect(summary.removedWorktrees).toBe(0);
    expect(existsSync(lockDir)).toBe(false);
    expect(getTask("interrupted-1")?.status).toBe("FAILED");
    expect(existsSync(approvedWt.path)).toBe(true);
    expect(existsSync(failedWt.path)).toBe(true);

    // Opting into PI_CLEANUP_ON_APPROVE removes approved worktrees on sweep
    process.env.PI_CLEANUP_ON_APPROVE = "true";
    const approvedSweep = sweepStaleResources();
    expect(approvedSweep.removedWorktrees).toBe(1);
    expect(existsSync(approvedWt.path)).toBe(false);
    expect(existsSync(failedWt.path)).toBe(true);

    // TTL pruning removes old failed worktrees
    process.env.PI_ORPHAN_WORKTREE_TTL_MS = "100";
    const secondSweep = sweepStaleResources();
    expect(secondSweep.removedWorktrees).toBe(1);
    expect(existsSync(failedWt.path)).toBe(false);

    // Ensure store remains writable after lock cleanup
    upsertTask({
      id: "post-sweep",
      status: "QUEUED",
      task: "fresh task",
      cwd: repo,
      retryCount: 0,
      changedFiles: [],
    });
    expect(getTask("post-sweep")?.status).toBe("QUEUED");
  });
});
