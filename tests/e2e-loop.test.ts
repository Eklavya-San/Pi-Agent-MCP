import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import http from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetRecoveryState, runPiTask } from "../src/runner.js";
import { resetPiBinaryCache } from "../src/pi-bin.js";
import { getTask } from "../src/task-store.js";

function createTestRepo(dir: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }), "utf-8");
  writeFileSync(join(dir, "math.js"), "export function add(a, b) { return 0; }\n", "utf-8");
  writeFileSync(
    join(dir, "check.mjs"),
    `import { add } from "./math.js";
if (add(2, 3) !== 5) {
  console.error("Expected add(2, 3) === 5, got " + add(2, 3));
  process.exit(1);
}
console.log("CHECK PASSED");
`,
    "utf-8"
  );
  writeFileSync(
    join(dir, ".pi-agent.json"),
    JSON.stringify({
      verify: [{ name: "math-check", command: "node check.mjs", required: true }],
      maxIterations: 3,
    }),
    "utf-8"
  );
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
}

describe("end-to-end autonomous task loop", () => {
  let tempRoot: string;
  let repoDir: string;
  let fakePiPath: string;
  let counterFile: string;
  let reviewerServer: http.Server;
  let reviewerEndpoint: string;
  let reviewCalls: number;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "pi-e2e-loop-"));
    repoDir = join(tempRoot, "repo");
    execFileSync(process.execPath, [
      "-e",
      `require("node:fs").mkdirSync(${JSON.stringify(repoDir)}, { recursive: true })`,
    ]);
    createTestRepo(repoDir);

    counterFile = join(tempRoot, "attempts.txt");
    fakePiPath = join(tempRoot, "fake-pi.mjs");
    writeFileSync(
      fakePiPath,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const counterFile = ${JSON.stringify(counterFile)};
const count = existsSync(counterFile) ? parseInt(readFileSync(counterFile, "utf-8"), 10) + 1 : 1;
writeFileSync(counterFile, String(count), "utf-8");

const taskPrompt = process.argv[process.argv.length - 1] || "";

if (process.env.FAKE_PI_NOISY === "1") {
  process.stdout.write("x".repeat(8192));
  process.exit(0);
}

const target = join(process.cwd(), "math.js");
if (count === 1) {
  // Iteration 1: introduce a failing edit so deterministic verification rejects it
  writeFileSync(target, "export function add(a, b) { return a - b; }\\n", "utf-8");
  console.log("Attempt 1 complete (intentionally buggy)");
} else if (count === 2) {
  if (!taskPrompt.includes("failed verification")) {
    console.error("Expected verification failure context on retry 2");
    process.exit(2);
  }
  // Iteration 2: fix tests, leave a missing JSDoc comment for reviewer to flag
  writeFileSync(target, "export function add(a, b) { return a + b; }\\n", "utf-8");
  console.log("Attempt 2 complete (tests pass, awaiting review)");
} else {
  if (!taskPrompt.includes("failed review") || !taskPrompt.includes("Add JSDoc")) {
    console.error("Expected review failure context on retry 3");
    process.exit(3);
  }
  writeFileSync(
    target,
    "/** Adds two numbers. */\\nexport function add(a, b) { return a + b; }\\n",
    "utf-8"
  );
  console.log("Attempt 3 complete (review feedback addressed)");
}
`,
      "utf-8"
    );

    reviewCalls = 0;
    reviewerServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        reviewCalls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        const content =
          reviewCalls === 1
            ? JSON.stringify({
                verdict: "NEEDS_REVISION",
                summary: "Missing JSDoc on exported function.",
                specCompliance: {
                  compliant: true,
                  missingRequirements: [],
                  unrequestedChanges: [],
                },
                qualityAudit: {
                  issues: [
                    {
                      severity: "IMPORTANT",
                      description: "Add JSDoc comment to add()",
                      file: "math.js",
                    },
                  ],
                  strengths: ["Tests pass."],
                },
              })
            : JSON.stringify({
                verdict: "APPROVED",
                summary: "All requirements met and JSDoc added.",
                specCompliance: {
                  compliant: true,
                  missingRequirements: [],
                  unrequestedChanges: [],
                },
                qualityAudit: { issues: [], strengths: ["Clean fix and passing checks."] },
              });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
    });
    await new Promise<void>((resolve) =>
      reviewerServer.listen(0, "127.0.0.1", () => {
        const port = (reviewerServer.address() as any).port;
        reviewerEndpoint = `http://127.0.0.1:${port}/v1`;
        resolve();
      })
    );

    savedEnv = {
      PI_BIN: process.env.PI_BIN,
      PI_AGENT_DIR: process.env.PI_AGENT_DIR,
      PI_TASK_STORE: process.env.PI_TASK_STORE,
      FAKE_PI_NOISY: process.env.FAKE_PI_NOISY,
      PI_WORKER_ENV_ALLOWLIST: process.env.PI_WORKER_ENV_ALLOWLIST,
    };
    process.env.PI_BIN = fakePiPath;
    process.env.PI_AGENT_DIR = join(tempRoot, "agent");
    process.env.PI_TASK_STORE = join(tempRoot, "tasks.json");
    delete process.env.FAKE_PI_NOISY;
    resetPiBinaryCache();
    resetRecoveryState();
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => reviewerServer.close(() => resolve()));
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetPiBinaryCache();
    resetRecoveryState();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it("drives brief -> worktree -> verify fail -> retry -> review fail -> retry -> approve -> cleanup", async () => {
    const result = await runPiTask({
      cwd: repoDir,
      task: "Fix add(a, b) in math.js to return the sum and document it.",
      provider: "ollama",
      endpoint: reviewerEndpoint,
      timeoutMs: 30_000,
    });

    expect(result.status).toBe("SUCCESS");
    expect(result.iteration).toBe(3);
    expect(reviewCalls).toBe(2);
    expect(result.review?.verdict).toBe("APPROVED");
    expect(result.totalOutputBytes).toBeGreaterThan(0);
    expect(result.estimatedTokens).toBeGreaterThan(0);
    expect(result.rawDiff).toContain("/** Adds two numbers. */");

    // Primary working tree must remain untouched
    expect(readFileSync(join(repoDir, "math.js"), "utf-8")).toContain("return 0");

    // Approved task persisted and its worktree cleaned up
    const persisted = getTask(result.taskId);
    expect(persisted?.status).toBe("APPROVED");
    expect(persisted?.reviewStatus).toBe("APPROVED");
    if (persisted?.worktree) {
      expect(existsSync(persisted.worktree)).toBe(false);
    }
  });

  it("enforces maxOutputBytes and terminates runaway workers cleanly", async () => {
    process.env.PI_WORKER_ENV_ALLOWLIST = "FAKE_PI_NOISY";
    process.env.FAKE_PI_NOISY = "1";

    const result = await runPiTask({
      cwd: repoDir,
      task: "Run noisy worker",
      provider: "ollama",
      endpoint: reviewerEndpoint,
      maxOutputBytes: 1024,
      maxIterations: 1,
      timeoutMs: 10_000,
    });

    expect(result.status).toBe("FAILED");
    expect(result.limitExceeded).toBe("OUTPUT_BYTES");
    expect(result.error).toContain("output exceeded limit");
  });
});
