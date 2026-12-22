import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { snapshotGit, diffWorkerChanges, findGitRoot, findGitRepositories } from "../src/git.js";
import { mkdirSync, writeFileSync, rmSync } from "fs";
import { join } from "path";
import { execSync } from "child_process";

describe("Git Engine", () => {
  it("should capture git commit hash and status in a valid git repo", () => {
    const snapshot = snapshotGit(process.cwd());
    expect(snapshot.commit).toBeDefined();
    expect(snapshot.commit).not.toBe("unknown");
    expect(Array.isArray(snapshot.files)).toBe(true);
  });

  it("should handle non-git directory gracefully without throwing", () => {
    const snapshot = snapshotGit("/tmp");
    expect(snapshot.commit).toBe("unknown");
    expect(snapshot.status).toBe("");
    expect(snapshot.files).toEqual([]);
  });

  it("should calculate diff correctly without throwing", () => {
    const before = snapshotGit(process.cwd());
    const result = diffWorkerChanges(process.cwd(), before);
    expect(result.diffSummary).toBeDefined();
    expect(Array.isArray(result.filesChanged)).toBe(true);
  });

  it("should find git root correctly", () => {
    const root = findGitRoot(process.cwd());
    expect(root).toBeDefined();
    expect(typeof root).toBe("string");
  });
});

describe("Multi-Repo Git Traversal", () => {
  const testDir = join(process.cwd(), "tests", "scratch-multi-repo");

  beforeEach(() => {
    rmSync(testDir, { recursive: true, force: true });
    mkdirSync(join(testDir, "repo-frontend"), { recursive: true });
    mkdirSync(join(testDir, "repo-backend"), { recursive: true });

    // Initialize sub-repos
    execSync("git init", { cwd: join(testDir, "repo-frontend"), stdio: "ignore" });
    execSync("git init", { cwd: join(testDir, "repo-backend"), stdio: "ignore" });

    writeFileSync(join(testDir, "repo-frontend", "fileA.txt"), "hello frontend");
    writeFileSync(join(testDir, "repo-backend", "fileB.txt"), "hello backend");
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it("should discover multiple sub-repositories when cwd is a non-git parent", () => {
    const repos = findGitRepositories(testDir);
    expect(repos.length).toBe(2);
    expect(repos.some((r) => r.endsWith("repo-frontend"))).toBe(true);
    expect(repos.some((r) => r.endsWith("repo-backend"))).toBe(true);
  });

  it("should snapshot and diff files across multiple child repositories", () => {
    const before = snapshotGit(testDir);
    expect(Array.isArray(before.files)).toBe(true);

    // Modify a file in repo-frontend
    writeFileSync(join(testDir, "repo-frontend", "fileA.txt"), "modified frontend");

    const diff = diffWorkerChanges(testDir, before);
    expect(diff.filesChanged.length).toBeGreaterThan(0);
    expect(diff.diffSummary).not.toBe("Unable to calculate git diff");
  });
});

describe("Untracked files and diff truncation tracking", () => {
  it("includes new untracked files in rawDiff and flags truncated diffs", () => {
    const dir = join(process.cwd(), "tests", `scratch-untracked-${Date.now()}`);
    const savedMax = process.env.PI_MAX_REVIEW_DIFF_CHARS;
    mkdirSync(dir, { recursive: true });
    try {
      execSync("git init -b main", { cwd: dir, stdio: "ignore" });
      execSync("git config user.email test@example.com", { cwd: dir });
      execSync("git config user.name Test", { cwd: dir });
      writeFileSync(join(dir, "base.txt"), "base\n", "utf-8");
      execSync("git add base.txt", { cwd: dir });
      execSync("git commit -m initial", { cwd: dir, stdio: "ignore" });

      const before = snapshotGit(dir);
      writeFileSync(join(dir, "new.js"), "export const secret = 42;\n", "utf-8");

      const full = diffWorkerChanges(dir, before);
      expect(full.filesChanged).toContain("new.js");
      expect(full.rawDiff).toContain("new file mode 100644");
      expect(full.rawDiff).toContain("+export const secret = 42;");
      expect(full.diffTruncated).toBe(false);

      process.env.PI_MAX_REVIEW_DIFF_CHARS = "16";
      const truncated = diffWorkerChanges(dir, before);
      expect(truncated.diffTruncated).toBe(true);
      expect(truncated.rawDiff.length).toBe(16);
      expect(truncated.diffTotalBytes).toBeGreaterThan(16);
    } finally {
      if (savedMax === undefined) delete process.env.PI_MAX_REVIEW_DIFF_CHARS;
      else process.env.PI_MAX_REVIEW_DIFF_CHARS = savedMax;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
