import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export interface WorktreeInfo {
  taskId: string;
  repositoryRoot: string;
  path: string;
  baseCommit: string;
  createdAt: number;
}

const WORKTREE_DIR = ".pi/worktrees";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function validateTaskId(taskId: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(taskId))
    throw new Error("Invalid task id for worktree path");
}

function repoShortHash(repositoryRoot: string): string {
  return createHash("sha256").update(resolve(repositoryRoot)).digest("hex").slice(0, 8);
}

function ensureExcluded(root: string): void {
  const exclude = join(root, ".git", "info", "exclude");
  mkdirSync(dirname(exclude), { recursive: true });
  const current = existsSync(exclude) ? readFileSync(exclude, "utf-8") : "";
  const entry = `${WORKTREE_DIR}/`;
  if (!current.split(/\r?\n/).some((line) => line.trim() === entry))
    writeFileSync(
      exclude,
      `${current.trimEnd()}${current.trimEnd() ? "\n" : ""}${entry}\n`,
      "utf-8"
    );
}

export function getTaskWorktreeRoot(repositoryRoot: string): string {
  const externalRoot = (process.env.PI_WORKTREE_ROOT || "").trim();
  if (externalRoot) {
    return resolve(externalRoot, repoShortHash(repositoryRoot));
  }
  return resolve(repositoryRoot, WORKTREE_DIR);
}

function isWithinDirectory(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return Boolean(rel && !rel.startsWith("..") && !isAbsolute(rel));
}

export function createTaskWorktree(repositoryRoot: string, taskId: string): WorktreeInfo {
  validateTaskId(taskId);
  const requestedRoot = resolve(repositoryRoot);
  const root = realpathSync.native(requestedRoot);
  const resolvedRoot = realpathSync.native(git(root, ["rev-parse", "--show-toplevel"]));
  const sameRoot =
    process.platform === "win32"
      ? resolvedRoot.toLowerCase() === root.toLowerCase()
      : resolvedRoot === root;
  if (!sameRoot)
    throw new Error(`Worktree repository root must be the requested repository: ${requestedRoot}`);
  const baseCommit = git(root, ["rev-parse", "HEAD"]);
  const worktreeRoot = getTaskWorktreeRoot(requestedRoot);
  const worktreePath = resolve(worktreeRoot, taskId);
  if (!isWithinDirectory(worktreeRoot, worktreePath)) throw new Error("Invalid worktree path");

  if (existsSync(worktreePath)) {
    try {
      const normalizedTarget = realpathSync.native(worktreePath).toLowerCase();
      const registered = git(root, ["worktree", "list", "--porcelain"])
        .split(/\r?\n\r?\n/)
        .some((entry) => {
          const firstLine = entry.split(/\r?\n/)[0] || "";
          if (!firstLine.startsWith("worktree ")) return false;
          const listedPath = firstLine.slice("worktree ".length).trim();
          try {
            return realpathSync.native(listedPath).toLowerCase() === normalizedTarget;
          } catch {
            return resolve(listedPath).toLowerCase() === resolve(worktreePath).toLowerCase();
          }
        });
      if (!registered) throw new Error("Worktree path exists but is not a registered Git worktree");
      return {
        taskId,
        repositoryRoot: requestedRoot,
        path: worktreePath,
        baseCommit: git(worktreePath, ["rev-parse", "HEAD"]),
        createdAt: Date.now(),
      };
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  if (!process.env.PI_WORKTREE_ROOT) ensureExcluded(root);
  mkdirSync(dirname(worktreePath), { recursive: true });
  const addArgs =
    process.platform === "win32"
      ? ["-c", "core.longpaths=true", "worktree", "add", "--detach", worktreePath, baseCommit]
      : ["worktree", "add", "--detach", worktreePath, baseCommit];
  try {
    execFileSync("git", addArgs, {
      cwd: root,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if (existsSync(worktreePath)) rmSync(worktreePath, { recursive: true, force: true });
    throw error;
  }
  return {
    taskId,
    repositoryRoot: requestedRoot,
    path: worktreePath,
    baseCommit,
    createdAt: Date.now(),
  };
}

export function removeTaskWorktree(info: WorktreeInfo, force = false): void {
  const root = resolve(info.repositoryRoot);
  const path = resolve(info.path);
  const expectedRoot = getTaskWorktreeRoot(root);
  const rel = relative(expectedRoot, path);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel !== info.taskId)
    throw new Error("Refusing to remove worktree outside the task worktree directory");
  try {
    execFileSync("git", ["worktree", "remove", ...(force ? ["--force"] : []), path], {
      cwd: root,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if (!force) throw error;
    rmSync(path, { recursive: true, force: true });
    try {
      execFileSync("git", ["worktree", "prune"], { cwd: root, stdio: "ignore" });
    } catch {}
  }
}

export function cleanupTaskWorktree(info: WorktreeInfo, preserve = false): void {
  if (!preserve) removeTaskWorktree(info, true);
}
