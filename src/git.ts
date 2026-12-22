import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export interface GitSnapshot {
  commit: string;
  status: string;
  files: string[];
  gitRoot?: string;
  subRepos?: string[];
  fileHashes?: Record<string, string>;
}

export interface WorkerDiffResult {
  filesChanged: string[];
  diffSummary: string;
  rawDiff: string;
  diffTruncated: boolean;
  diffTotalBytes: number;
}

const DEFAULT_MAX_REVIEW_DIFF_CHARS = 64_000;

function getMaxReviewDiffChars(): number {
  const parsed = parseInt(process.env.PI_MAX_REVIEW_DIFF_CHARS || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_REVIEW_DIFF_CHARS;
}

function toPosixPath(value: string): string {
  return value.replace(/\\/g, "/");
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function parseStatusEntries(status: string): Array<{ code: string; file: string }> {
  return status
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => {
      const code = line.slice(0, 2);
      const payload = line.slice(3).trim();
      const chosen = payload.includes(" -> ") ? payload.split(" -> ").at(-1)! : payload;
      return { code, file: toPosixPath(chosen) };
    });
}

function statusFiles(status: string): string[] {
  return parseStatusEntries(status).map((entry) => entry.file);
}

function formatUntrackedFileDiff(repoRoot: string, relFile: string): string {
  const fullPath = resolve(repoRoot, relFile);
  if (!existsSync(fullPath)) return "";
  try {
    const stat = statSync(fullPath);
    if (!stat.isFile()) return "";
    const buf = readFileSync(fullPath);
    const isBinary = buf.includes(0);
    if (isBinary) {
      return (
        `diff --git a/${relFile} b/${relFile}\n` +
        `new file mode 100644\n` +
        `Binary files /dev/null and b/${relFile} differ\n`
      );
    }
    const text = buf.toString("utf-8");
    const lines = text.length === 0 ? [] : text.replace(/\r?\n$/, "").split(/\r?\n/);
    const body = lines.map((line) => `+${line}`).join("\n");
    return (
      `diff --git a/${relFile} b/${relFile}\n` +
      `new file mode 100644\n` +
      `--- /dev/null\n` +
      `+++ b/${relFile}\n` +
      `@@ -0,0 +1,${lines.length} @@\n` +
      `${body}${lines.length > 0 ? "\n" : ""}`
    );
  } catch {
    return "";
  }
}

function fileStateHash(root: string, file: string): string {
  try {
    const full = resolve(root, file);
    if (existsSync(full) && statSync(full).isFile()) return hashText(readFileSync(full, "utf-8"));
  } catch {}
  try {
    return hashText(runGit(root, ["diff", "HEAD", "--", file]));
  } catch {
    return "";
  }
}

export function isWorkingTreeDirty(cwd: string): { dirty: boolean; entries: string[] } {
  const root = findGitRoot(cwd);
  if (!root) return { dirty: false, entries: [] };
  try {
    const status = runGit(root, ["status", "--porcelain=v1", "-uall"]);
    const entries = status
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter(Boolean);
    return { dirty: entries.length > 0, entries };
  } catch {
    return { dirty: false, entries: [] };
  }
}

export function findGitRoot(cwd: string): string | null {
  try {
    return runGit(cwd, ["rev-parse", "--show-toplevel"]).trim();
  } catch {
    return null;
  }
}

export function findGitRepositories(cwd: string): string[] {
  const root = findGitRoot(cwd);
  if (root && resolve(root) === resolve(cwd)) return [root];
  const repos: string[] = [];
  try {
    for (const entry of readdirSync(cwd)) {
      if (entry === "node_modules" || entry === ".git") continue;
      const fullPath = join(cwd, entry);
      try {
        if (statSync(fullPath).isDirectory() && existsSync(join(fullPath, ".git")))
          repos.push(fullPath);
      } catch {}
    }
  } catch {}
  if (repos.length > 0) return repos;
  if (root) return [root];
  return repos;
}

function snapshotSingleRepo(root: string): GitSnapshot {
  let commit = "unknown";
  try {
    commit = runGit(root, ["rev-parse", "HEAD"]).trim();
  } catch {}
  let status = "";
  try {
    status = runGit(root, ["status", "--porcelain=v1", "-uall"]);
  } catch {}
  const files = statusFiles(status);
  const fileHashes: Record<string, string> = {};
  for (const file of files) fileHashes[file] = fileStateHash(root, file);
  return { commit, status, files, gitRoot: root, subRepos: [root], fileHashes };
}

export function snapshotGit(cwd: string): GitSnapshot {
  const repos = findGitRepositories(cwd);
  if (repos.length === 0)
    return { commit: "unknown", status: "", files: [], gitRoot: undefined, subRepos: [] };
  if (repos.length === 1) return snapshotSingleRepo(repos[0]);
  const allFiles: string[] = [];
  const statusLines: string[] = [];
  const commits: string[] = [];
  const fileHashes: Record<string, string> = {};
  for (const repo of repos) {
    const relPrefix = toPosixPath(relative(cwd, repo));
    const snap = snapshotSingleRepo(repo);
    commits.push(`${relPrefix}:${snap.commit.slice(0, 7)}`);
    for (const line of snap.status.split(/\r?\n/).filter(Boolean))
      statusLines.push(`${line.slice(0, 3)}${relPrefix}/${toPosixPath(line.slice(3).trim())}`);
    for (const file of snap.files) {
      const key = `${relPrefix}/${file}`;
      allFiles.push(key);
      fileHashes[key] = snap.fileHashes?.[file] || "";
    }
  }
  return {
    commit: commits.join(", ") || "multi-repo",
    status: statusLines.join("\n"),
    files: allFiles,
    gitRoot: cwd,
    subRepos: repos,
    fileHashes,
  };
}

function committedFiles(root: string, beforeCommit: string): string[] {
  if (!beforeCommit || beforeCommit === "unknown") return [];
  try {
    return runGit(root, ["diff", "--name-only", beforeCommit, "HEAD"])
      .split(/\r?\n/)
      .map((x) => toPosixPath(x.trim()))
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function diffWorkerChanges(cwd: string, before: GitSnapshot): WorkerDiffResult {
  const repos =
    before.subRepos && before.subRepos.length > 0 ? before.subRepos : findGitRepositories(cwd);
  if (repos.length === 0) {
    return {
      filesChanged: [],
      diffSummary: "No git repositories found in workspace",
      rawDiff: "",
      diffTruncated: false,
      diffTotalBytes: 0,
    };
  }
  const allFilesChanged: string[] = [];
  const summaryParts: string[] = [];
  let combinedRawDiff = "";
  for (const repo of repos) {
    const relPrefix = repos.length > 1 ? toPosixPath(relative(cwd, repo)) : "";
    const repoBeforeFiles = new Set<string>();
    for (const f of before.files)
      repoBeforeFiles.add(repos.length > 1 ? f.slice(`${relPrefix}/`.length) : f);
    const currentStatus = (() => {
      try {
        return runGit(repo, ["status", "--porcelain=v1", "-uall"]);
      } catch {
        return "";
      }
    })();
    const currentEntries = parseStatusEntries(currentStatus);
    const changed = new Set<string>();
    const changedUntracked: string[] = [];
    for (const file of committedFiles(repo, repos.length === 1 ? before.commit : "unknown"))
      changed.add(file);
    for (const entry of currentEntries) {
      const currentHash = fileStateHash(repo, entry.file);
      const beforeKey = repos.length > 1 ? `${relPrefix}/${entry.file}` : entry.file;
      const beforeHash = before.fileHashes?.[beforeKey];
      if (!repoBeforeFiles.has(entry.file) || beforeHash !== currentHash) {
        changed.add(entry.file);
        if (entry.code === "??") changedUntracked.push(entry.file);
      }
    }
    for (const file of changed) {
      const display = relPrefix ? `${relPrefix}/${file}` : file;
      if (!allFilesChanged.includes(display)) allFilesChanged.push(display);
    }
    try {
      const diffStat = runGit(repo, ["diff", "--stat", "HEAD"]).trim();
      const committedStat =
        repos.length === 1 && before.commit !== "unknown"
          ? runGit(repo, ["diff", "--stat", before.commit, "HEAD"]).trim()
          : "";
      const untrackedStat = changedUntracked.map((f) => ` ${f} | (new untracked file)`).join("\n");
      const stat = [committedStat, diffStat, untrackedStat].filter(Boolean).join("\n");
      if (stat) summaryParts.push(relPrefix ? `[${relPrefix}]:\n${stat}` : stat);
    } catch {}
    try {
      let raw = "";
      if (repos.length === 1 && before.commit !== "unknown")
        raw += runGit(repo, ["diff", before.commit, "HEAD"]);
      raw += runGit(repo, ["diff", "HEAD"]);
      raw += runGit(repo, ["diff", "--cached"]);
      for (const newFile of changedUntracked) {
        raw += formatUntrackedFileDiff(repo, newFile);
      }
      if (raw) combinedRawDiff += (relPrefix ? `\n# Diff for ${relPrefix}\n` : "") + raw;
    } catch {}
  }

  const maxChars = getMaxReviewDiffChars();
  const diffTotalBytes = Buffer.byteLength(combinedRawDiff, "utf-8");
  const diffTruncated = combinedRawDiff.length > maxChars;
  return {
    filesChanged: allFilesChanged,
    diffSummary:
      summaryParts.join("\n\n") ||
      (allFilesChanged.length > 0
        ? `${allFilesChanged.length} file(s) changed by worker`
        : "No worker git changes"),
    rawDiff: diffTruncated ? combinedRawDiff.slice(0, maxChars) : combinedRawDiff,
    diffTruncated,
    diffTotalBytes,
  };
}

export function ensureLocalGitExclude(repoRoot: string, entry = ".pi-live.md"): boolean {
  try {
    const gitDir = join(repoRoot, ".git");
    if (!existsSync(gitDir) || !statSync(gitDir).isDirectory()) return false;
    const infoDir = join(gitDir, "info");
    const excludeFile = join(infoDir, "exclude");
    if (!existsSync(infoDir)) mkdirSync(infoDir, { recursive: true });
    const existing = existsSync(excludeFile) ? readFileSync(excludeFile, "utf-8") : "";
    if (
      existing
        .split(/\r?\n/)
        .map((l) => l.trim())
        .includes(entry)
    )
      return false;
    writeFileSync(
      excludeFile,
      existing ? `${existing.trimEnd()}\n${entry}\n` : `${entry}\n`,
      "utf-8"
    );
    return true;
  } catch {
    return false;
  }
}
